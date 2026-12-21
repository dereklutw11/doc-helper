/**
 * 共用前端身分驗證標頭模組
 * - 自動從 Cloudflare Zero Trust 的 CF_Authorization Cookie 讀取 JWT，
 *   並透過 Cf-Access-Jwt-Assertion 標頭送交 Worker 後端進行 RS256 加密驗證。
 * - 同時保留 X-User-Email 供未啟用強制 JWT 之本機預覽相容。
 */

import { appState } from './state.js';

export function getCloudflareAccessJwt() {
  if (typeof document === 'undefined' || !document.cookie) return '';
  const pairs = document.cookie.split(';');
  for (const raw of pairs) {
    const idx = raw.indexOf('=');
    if (idx <= 0) continue;
    const name = raw.slice(0, idx).trim();
    if (name === 'CF_Authorization') {
      try {
        return decodeURIComponent(raw.slice(idx + 1).trim());
      } catch {
        return raw.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

export function buildAuthHeaders(extra = {}) {
  const headers = { ...extra };
  const jwt = getCloudflareAccessJwt();
  if (jwt) {
    headers['Cf-Access-Jwt-Assertion'] = jwt;
  }
  if (appState.currentUserEmail) {
    headers['X-User-Email'] = appState.currentUserEmail;
  }
  return headers;
}
