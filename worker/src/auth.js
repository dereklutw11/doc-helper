/**
 * 身分驗證與 Google / Cloudflare Access JWT 加密權限控管模組
 *
 * 授權優先順序：
 * 1. Cloudflare Access JWT (Cf-Access-Jwt-Assertion)：
 *    使用 Web Crypto RS256 向 https://<teamDomain>/cdn-cgi/access/certs 驗證簽章、iss、exp、nbf（及選填 aud）。
 *    不可偽造，一旦提供無效／過期憑證立即回傳 401。
 * 2. Google Identity Services (Bearer ID Token)：
 *    向 Google oauth2 tokeninfo 驗證。
 * 3. 當 env.CF_ACCESS_JWT_REQUIRED === "true" 時，強制拒絕未攜帶有效加密憑證之所有請求，
 *    不再信任可偽造的 X-User-Email 或未驗證標頭。
 * 4. 僅在未啟用強制 JWT（如本機預覽或舊版測試）時，保留原有相容邏輯。
 */

const DEFAULT_CF_ACCESS_TEAM_DOMAIN = 'ceci-doc.cloudflareaccess.com';
const DEFAULT_ADMIN_EMAILS = ['derek.lu@ceci.com.tw'];
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const jwksCache = new Map();

function isConfiguredAdminEmail(email, env) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return false;
  const raw = String(env?.ADMIN_EMAILS || '').trim();
  const list = raw
    ? raw
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean)
    : DEFAULT_ADMIN_EMAILS;
  return list.includes(normalized);
}

async function checkUserOnLeave(env, email) {
  if (!env?.DB || !email || email === 'anonymous') return false;
  if (isConfiguredAdminEmail(email, env)) return false;
  try {
    const row = await env.DB.prepare('SELECT is_on_leave FROM user_permissions WHERE email = ?')
      .bind(String(email).trim().toLowerCase())
      .first();
    return Number(row?.is_on_leave || 0) === 1;
  } catch {
    // 相容舊版資料庫或測試 mock DB（尚未執行 migration 0019）
    return false;
  }
}

export function resetJwksCacheForTest() {
  jwksCache.clear();
}

export function isEmailAllowed(email, rawAllowedList) {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  const entries = (rawAllowedList || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);

  if (entries.length === 0) return true;

  return entries.some(rule => {
    if (rule.startsWith('@')) {
      return normalized.endsWith(rule);
    }
    return normalized === rule;
  });
}

function base64UrlToUint8Array(str) {
  const padded = String(str || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const b64 = padded + '='.repeat(padLen);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson(str) {
  try {
    const bytes = base64UrlToUint8Array(str);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function fetchAccessJwks(teamDomain, forceRefresh = false) {
  const now = Date.now();
  const cached = jwksCache.get(teamDomain);
  if (!forceRefresh && cached && now < cached.expiresAt) {
    return cached.keys;
  }

  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
    method: 'GET',
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) return [];

  const data = await res.json();
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  jwksCache.set(teamDomain, { keys, expiresAt: now + JWKS_CACHE_TTL_MS });
  return keys;
}

function isAudAllowed(tokenAud, envAudRaw) {
  const allowed = String(envAudRaw || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  if (Array.isArray(tokenAud)) {
    return tokenAud.some(a => allowed.includes(String(a || '').trim()));
  }
  return allowed.includes(String(tokenAud || '').trim());
}

/**
 * 透過 Web Crypto RS256 驗證 Cloudflare Access JWT（Cf-Access-Jwt-Assertion / CF_Authorization）
 */
export async function verifyCloudflareAccessJwt(jwt, env) {
  if (!jwt || typeof jwt !== 'string') return null;
  const parts = jwt.trim().split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) return null;
  if (header.alg !== 'RS256' || !header.kid) return null;

  const email = String(payload.email || '').trim().toLowerCase();
  if (!email) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || nowSec >= payload.exp) return null;
  if (typeof payload.nbf === 'number' && nowSec < payload.nbf - 60) return null;

  const teamDomain = String(env?.CF_ACCESS_TEAM_DOMAIN || DEFAULT_CF_ACCESS_TEAM_DOMAIN)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const expectedIssuer = `https://${teamDomain}`;
  if (String(payload.iss || '').replace(/\/+$/, '') !== expectedIssuer) return null;

  if (!isAudAllowed(payload.aud, env?.CF_ACCESS_AUD)) return null;

  let keys = await fetchAccessJwks(teamDomain, false);
  let jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) {
    // 支援 Cloudflare 公鑰輪替：若 kid 未命中，強制重抓一次最新 JWKS
    keys = await fetchAccessJwks(teamDomain, true);
    jwk = keys.find(k => k.kid === header.kid);
  }
  if (!jwk) return null;

  try {
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToUint8Array(sigB64);
    const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, sigBytes, signedData);
    if (!valid) return null;

    return {
      email,
      name: String(payload.name || email),
      provider: 'cloudflare-access-jwt',
      exp: payload.exp
    };
  } catch {
    return null;
  }
}

async function verifyGoogleIdToken(token, expectedClientId) {
  const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`;
  const res = await fetch(url);
  if (!res.ok) return null;

  const payload = await res.json();
  if (!payload || payload.email_verified !== 'true') return null;
  if (expectedClientId && payload.aud !== expectedClientId) return null;

  return {
    email: payload.email,
    name: payload.name || payload.email,
    provider: 'google-id-token'
  };
}

export async function authenticateRequest(request, env) {
  const authRequired = String(env.AUTH_REQUIRED || 'false').toLowerCase() === 'true';
  const cfJwtRequired = String(env.CF_ACCESS_JWT_REQUIRED || 'false').toLowerCase() === 'true';

  // 1. 優先驗證 Cloudflare Access 簽發之加密 JWT (Cf-Access-Jwt-Assertion)
  const cfJwt = (request.headers.get('Cf-Access-Jwt-Assertion') || '').trim();
  if (cfJwt) {
    const verified = await verifyCloudflareAccessJwt(cfJwt, env);
    if (!verified) {
      return {
        ok: false,
        status: 401,
        error: 'Unauthorized: Cloudflare Access 登入憑證無效或已過期，請重新整理頁面以重新登入。'
      };
    }
    if (env.ALLOWED_EMAILS && !isEmailAllowed(verified.email, env.ALLOWED_EMAILS)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: 您的帳號尚未列入允許存取名單，請聯繫系統管理員開通權限。'
      };
    }
    if (await checkUserOnLeave(env, verified.email)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: 此帳號目前為留職停薪狀態，系統存取權限已暫時停用；復職後將自動恢復。'
      };
    }
    return { ok: true, user: verified };
  }

  // 2. 檢查 Bearer Token (Google ID Token)
  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      try {
        const verified = await verifyGoogleIdToken(token, env.GOOGLE_CLIENT_ID);
        if (!verified) {
          return { ok: false, status: 401, error: 'Unauthorized: Google 登入憑證無效或已過期，請重新登入。' };
        }
        if (!isEmailAllowed(verified.email, env.ALLOWED_EMAILS)) {
          return {
            ok: false,
            status: 403,
            error: 'Forbidden: 您的 Google 帳號尚未列入允許存取名單，請聯繫系統管理員開通權限。'
          };
        }
        if (await checkUserOnLeave(env, verified.email)) {
          return {
            ok: false,
            status: 403,
            error: 'Forbidden: 此帳號目前為留職停薪狀態，系統存取權限已暫時停用；復職後將自動恢復。'
          };
        }
        return { ok: true, user: verified };
      } catch {
        return { ok: false, status: 401, error: 'Unauthorized: 無法驗證 Google 登入憑證。' };
      }
    }
  }

  // 3. 正式環境啟用強制 Cloudflare Access JWT 驗證：嚴格拒絕任何未附有效加密憑證之請求
  if (cfJwtRequired) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: 本系統後端已啟用 Cloudflare Access JWT 加密驗證，拒絕未攜帶有效憑證之請求。'
    };
  }

  // 4. 以下僅供未啟用強制 JWT 之本機預覽或舊版測試使用
  const cfAccessEmail = request.headers.get('Cf-Access-Authenticated-User-Email');
  if (cfAccessEmail) {
    if (!isEmailAllowed(cfAccessEmail, env.ALLOWED_EMAILS)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: 您的 Google 帳號尚未列入允許存取名單，請聯繫系統管理員開通權限。'
      };
    }
    const normalizedCfEmail = cfAccessEmail.trim().toLowerCase();
    if (await checkUserOnLeave(env, normalizedCfEmail)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: 此帳號目前為留職停薪狀態，系統存取權限已暫時停用；復職後將自動恢復。'
      };
    }
    return {
      ok: true,
      user: { email: normalizedCfEmail, provider: 'cloudflare-access' }
    };
  }

  if (authRequired) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: 本系統已啟用 Google 權限控管，請先以授權帳號登入後再檢視。'
    };
  }

  const hintedEmail = (request.headers.get('X-User-Email') || '').trim().toLowerCase();
  if (hintedEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hintedEmail)) {
    if (await checkUserOnLeave(env, hintedEmail)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: 此帳號目前為留職停薪狀態，系統存取權限已暫時停用；復職後將自動恢復。'
      };
    }
    return {
      ok: true,
      user: { email: hintedEmail, provider: 'access-identity' }
    };
  }

  return {
    ok: true,
    user: { email: 'anonymous', provider: 'none' }
  };
}
