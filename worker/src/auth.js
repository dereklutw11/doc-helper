/**
 * 身分驗證與 Google 權限控管模組
 *
 * 支援兩種授權模式（當 env.AUTH_REQUIRED === "true" 時生效）：
 * 1. Cloudflare Access (Zero Trust + Google OAuth)：
 *    Cloudflare 會在邊緣驗證完成後自動注入 Cf-Access-Authenticated-User-Email 標頭。
 * 2. Google Identity Services (ID Token)：
 *    前端透過 Authorization: Bearer <google_id_token> 傳遞，由 Worker 向 Google tokeninfo 驗證。
 *
 * 白名單比對支援完整 Email（user@agency.gov.tw）或網域前綴（@agency.gov.tw）。
 */

export function isEmailAllowed(email, rawAllowedList) {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  const entries = (rawAllowedList || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);

  // 若啟用驗證但未指定白名單，僅允許已驗證身分通過（建議務必設定 ALLOWED_EMAILS）
  if (entries.length === 0) return true;

  return entries.some(rule => {
    if (rule.startsWith('@')) {
      return normalized.endsWith(rule);
    }
    return normalized === rule;
  });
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

  // 1. 優先讀取 Cloudflare Access (Zero Trust) 注入的已驗證 Email
  const cfAccessEmail = request.headers.get('Cf-Access-Authenticated-User-Email');
  if (cfAccessEmail) {
    if (!isEmailAllowed(cfAccessEmail, env.ALLOWED_EMAILS)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: 您的 Google 帳號尚未列入允許存取名單，請聯繫系統管理員開通權限。'
      };
    }
    return {
      ok: true,
      user: { email: cfAccessEmail.trim().toLowerCase(), provider: 'cloudflare-access' }
    };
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
        return { ok: true, user: verified };
      } catch {
        return { ok: false, status: 401, error: 'Unauthorized: 無法驗證 Google 登入憑證。' };
      }
    }
  }

  // 3. 若已啟用強制驗證但未攜帶憑證，直接阻斷
  if (authRequired) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: 本系統已啟用 Google 權限控管，請先以授權帳號登入後再檢視。'
    };
  }

  // 4. 尚未啟用 Worker 端強制驗證時，讀取前端由 Cloudflare Access get-identity 帶入的登入帳號
  const hintedEmail = (request.headers.get('X-User-Email') || '').trim().toLowerCase();
  if (hintedEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hintedEmail)) {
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
