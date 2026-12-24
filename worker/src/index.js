/**
 * 公文小老師 AI 檢核系統 — Cloudflare Worker 雙軌階梯與地區容錯代理
 * 1. 免費金鑰池優先（前 N-1 把為免費池，最後 1 把為付費保底；僅 1 把時直接使用）
 * 2. 免費層遇 503 尖峰滿載時進行 1 次極短 250ms 重試；遇 429 額滿時標記 60 秒冷卻跳過，不浪費延遲
 * 3. 跨區節點備援：解決香港/受限節點呼叫 Google API 偶發之 400 User location is not supported
 * 4. 模型白名單與參數相容：3.5-flash-lite 自動移除不支援參數；gemini-helium 預設 medium 思考深度
 * 5. 資安防護：動態 Origin 白名單 (403)、方法限制 (405)、封包實際大小 <= 5MB (413)
 * 6. 整合共享歷史紀錄 API (/api/history) 與 Google 權限控管介面 (auth.js)
 */

import { authenticateRequest } from './auth.js';
import { handleAudioRequest } from './audio.js';
import { callGeminiWithFailover, resetKeyCooldownsForTest } from './gemini.js';
import { handleHistoryRequest } from './history.js';
import { handlePermissionsRequest, handleProjectsRequest } from './projects.js';
import { handleSpecsRequest } from './specs.js';
import { handleUsageReportRequest } from './usage.js';
import { handleAppraisalRequest, runAppraisalDailyCron } from './appraisal.js';
import { handleWorkRequest, materializeRecurringWorkTasks, sendTeamsDueReminder } from './work.js';

export { resetKeyCooldownsForTest };

const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024; // 20MB (對齊 Google generateContent inline 上限)

const DEFAULT_ALLOWED_ORIGINS = [
  'https://doc-checker-7el.pages.dev',
  'https://doc-checker.pages.dev',
  'https://dereklutw11.github.io',
  'https://ona.ceci.com.tw',
  'https://nts1191.ceci.com.tw',
  'http://localhost:3000',
  'http://127.0.0.1:5500',
  'http://127.0.0.1:3000'
];

function getAllowedOrigins(env) {
  if (!env?.ALLOWED_ORIGINS) return DEFAULT_ALLOWED_ORIGINS;
  const parsed = env.ALLOWED_ORIGINS.split(',')
    .map(item => item.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_ALLOWED_ORIGINS;
}

function buildCorsHeaders(origin, allowedOrigins) {
  const isAllowed = allowedOrigins.includes(origin);
  return {
    isAllowed,
    headers: {
      'Access-Control-Allow-Origin': isAllowed ? origin : allowedOrigins[0],
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, X-Upload-Url, X-Upload-Offset, X-Upload-Command, X-User-Email, Cf-Access-Jwt-Assertion',
      'Access-Control-Expose-Headers': 'X-Model-Used, X-Key-Tier, X-Key-Tier-Final',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    }
  };
}

function jsonError(message, status, extraHeaders = {}) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      ...extraHeaders,
      'Content-Type': 'application/json; charset=utf-8'
    }
  });
}

async function handleGeminiProxy(request, env, corsHeaders, user = null, ctx = null) {
  if (request.method !== 'POST') {
    return jsonError('Method Not Allowed. 請使用 POST 發送請求。', 405, corsHeaders);
  }

  const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
  if (contentLength > MAX_PAYLOAD_BYTES) {
    return jsonError('Payload Too Large: 單次請求封包不得超過 20MB。', 413, corsHeaders);
  }

  const rawBuffer = await request.arrayBuffer();
  if (rawBuffer.byteLength > MAX_PAYLOAD_BYTES) {
    return jsonError('Payload Too Large: 單次請求封包不得超過 20MB。', 413, corsHeaders);
  }

  let clientPayload;
  try {
    const decoded = new TextDecoder().decode(rawBuffer);
    clientPayload = JSON.parse(decoded);
  } catch {
    return jsonError('Bad Request: 請求內容必須為合法 JSON。', 400, corsHeaders);
  }

  const requestedModel = clientPayload.model || 'gemini-3.5-flash-lite';
  const result = await callGeminiWithFailover(env, requestedModel, clientPayload, { user, ctx });

  if (result.error && result.tier === 'None') {
    return jsonError(result.error, result.status, corsHeaders);
  }

  if (result.ok) {
    return new Response(JSON.stringify(result.data), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'X-Model-Used': result.targetModel,
        'X-Key-Tier': result.tier
      }
    });
  }

  return new Response(JSON.stringify(result.data), {
    status: result.status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'X-Model-Used': result.targetModel,
      'X-Key-Tier-Final': result.tier
    }
  });
}

export default {
  async fetch(request, env, ctx) {
    const allowedOrigins = getAllowedOrigins(env);
    const origin = request.headers.get('Origin') || '';
    const { isAllowed, headers: corsHeaders } = buildCorsHeaders(origin, allowedOrigins);

    if (request.method === 'OPTIONS') {
      if (!isAllowed) {
        return jsonError('Forbidden: 拒絕未經授權的外部網域預檢。', 403);
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (!isAllowed) {
      return jsonError('Forbidden: 拒絕未經授權的外部網域呼叫。', 403);
    }

    const auth = await authenticateRequest(request, env);
    if (!auth.ok) {
      return jsonError(auth.error, auth.status, corsHeaders);
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (pathname === '/api/me' && request.method === 'GET') {
        return new Response(
          JSON.stringify({
            authRequired: String(env.AUTH_REQUIRED || 'false').toLowerCase() === 'true',
            jwtRequired: String(env.CF_ACCESS_JWT_REQUIRED || 'false').toLowerCase() === 'true',
            user: auth.user,
            d1Enabled: Boolean(env.DB)
          }),
          {
            status: 200,
            headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' }
          }
        );
      }

      if (pathname.startsWith('/api/audio/')) {
        return await handleAudioRequest(request, env, corsHeaders, auth.user, ctx);
      }

      if (pathname === '/api/history' || pathname.startsWith('/api/history/')) {
        return await handleHistoryRequest(request, env, corsHeaders, auth.user);
      }

      if (pathname === '/api/projects' || pathname.startsWith('/api/projects/')) {
        return await handleProjectsRequest(request, env, corsHeaders, auth.user, ctx);
      }

      if (pathname === '/api/permissions' || pathname.startsWith('/api/permissions/')) {
        return await handlePermissionsRequest(request, env, corsHeaders, auth.user);
      }

      if (pathname === '/api/specs' || pathname.startsWith('/api/specs/')) {
        return await handleSpecsRequest(request, env, corsHeaders, auth.user);
      }

      if (pathname === '/api/work' || pathname.startsWith('/api/work/')) {
        return await handleWorkRequest(request, env, corsHeaders, auth.user, ctx);
      }

      if (pathname === '/api/appraisal' || pathname.startsWith('/api/appraisal/')) {
        return await handleAppraisalRequest(request, env, corsHeaders, auth.user, ctx);
      }

      if (pathname === '/api/usage/report' && request.method === 'POST') {
        return await handleUsageReportRequest(request, env, corsHeaders, auth.user);
      }

      if (pathname === '/') {
        return await handleGeminiProxy(request, env, corsHeaders, auth.user, ctx);
      }

      return jsonError('Not Found', 404, corsHeaders);
    } catch {
      return jsonError('Worker 內部處理異常，請稍後再試。', 500, corsHeaders);
    }
  },

  async scheduled(_event, env, ctx) {
    if (env.DB) {
      ctx.waitUntil(
        (async () => {
          try {
            await materializeRecurringWorkTasks(env);
          } catch {
            // 例行排程失敗不阻斷當日 Teams 預警推播
          }
          await sendTeamsDueReminder(env, { isTest: false, triggerSource: 'cron' });
          try {
            await runAppraisalDailyCron(env);
          } catch {
            // 考核提醒失敗不阻斷既有工作推播
          }
        })()
      );
    }
  }
};
