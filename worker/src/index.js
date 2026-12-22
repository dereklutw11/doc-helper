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
import { handleHistoryRequest } from './history.js';
import { handlePermissionsRequest, handleProjectsRequest } from './projects.js';
import { handleSpecsRequest } from './specs.js';
import { extractGeminiUsage, handleUsageReportRequest, recordTokenUsage } from './usage.js';
import { handleWorkRequest, sendTeamsDueReminder } from './work.js';

const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024; // 20MB (對齊 Google generateContent inline 上限)
const ALLOWED_MODELS = ['gemini-3.5-flash-lite', 'gemini-helium'];
const FREE_KEY_COOLDOWN_MS = 60 * 1000; // 免費金鑰遇 429 後冷卻 60 秒
const FREE_503_RETRY_DELAY_MS = 250;    // 免費金鑰遇 503 尖峰先極短等待 250ms 重試 1 次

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

// Isolate 內免費金鑰冷卻表與輪詢指標（避免重複撞擊剛滿額的免費金鑰）
const freeKeyCooldownUntil = new Map();
let freePoolCursor = 0;

export function resetKeyCooldownsForTest() {
  freeKeyCooldownUntil.clear();
  freePoolCursor = 0;
}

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

function buildCandidateKeys(keyList) {
  if (keyList.length === 1) {
    return [{ apiKey: keyList[0], tier: 'Free-Tier', isFree: true }];
  }

  const paidKey = keyList[keyList.length - 1];
  const freeKeys = keyList.slice(0, -1);
  const now = Date.now();

  // 從免費池輪詢起點排序，並跳過正在 429 冷卻中的免費金鑰
  const start = freePoolCursor % freeKeys.length;
  freePoolCursor = (freePoolCursor + 1) % freeKeys.length;

  const orderedFree = [];
  for (let offset = 0; offset < freeKeys.length; offset++) {
    const key = freeKeys[(start + offset) % freeKeys.length];
    const cooldownEnd = freeKeyCooldownUntil.get(key) || 0;
    if (now >= cooldownEnd) {
      orderedFree.push({ apiKey: key, tier: 'Free-Tier', isFree: true });
    }
  }

  return [...orderedFree, { apiKey: paidKey, tier: 'Paid-Tier', isFree: false }];
}

async function callWithLocationFallback(apiKey, targetModel, clientPayload) {
  const apiEndpoints = [
    `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`,
    `https://us-generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`,
    `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`
  ];

  let lastData = null;
  let lastStatus = 500;

  for (const endpoint of apiEndpoints) {
    const googleResponse = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Client': 'gl-js/cloudflare-worker'
      },
      body: JSON.stringify(clientPayload)
    });

    const responseText = await googleResponse.text();
    try {
      lastData = JSON.parse(responseText);
    } catch {
      lastData = { raw: responseText };
    }
    lastStatus = googleResponse.status;

    if (googleResponse.ok) {
      return { ok: true, status: 200, data: lastData };
    }

    if (googleResponse.status === 429 || googleResponse.status === 503) {
      return { ok: false, status: googleResponse.status, data: lastData };
    }

    const isLocationError = responseText.includes('User location is not supported');
    if (!isLocationError) {
      return { ok: false, status: googleResponse.status, data: lastData };
    }

    await new Promise(resolve => setTimeout(resolve, 150));
  }

  return { ok: false, status: lastStatus, data: lastData };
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

  const rawKeys = env.GEMINI_API_KEY || '';
  const keyList = rawKeys
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);

  if (keyList.length === 0) {
    return jsonError('伺服器未設定 GEMINI_API_KEY 環境變數。', 500, corsHeaders);
  }

  let clientPayload;
  try {
    const decoded = new TextDecoder().decode(rawBuffer);
    clientPayload = JSON.parse(decoded);
  } catch {
    return jsonError('Bad Request: 請求內容必須為合法 JSON。', 400, corsHeaders);
  }

  const requestedModel = clientPayload.model || 'gemini-3.5-flash-lite';
  const targetModel = ALLOWED_MODELS.includes(requestedModel)
    ? requestedModel
    : 'gemini-3.5-flash-lite';

  delete clientPayload.model;

  if (targetModel === 'gemini-3.5-flash-lite' && clientPayload.generationConfig) {
    delete clientPayload.generationConfig.temperature;
    delete clientPayload.generationConfig.topP;
    delete clientPayload.generationConfig.topK;
    delete clientPayload.generationConfig.thinkingConfig;
  } else if (targetModel === 'gemini-helium') {
    clientPayload.generationConfig = clientPayload.generationConfig || {};
    if (!clientPayload.generationConfig.thinkingConfig) {
      clientPayload.generationConfig.thinkingConfig = { thinkingLevel: 'medium' };
    }
  }

  const candidates = buildCandidateKeys(keyList);
  let lastResponseData = null;
  let lastStatus = 500;
  let finalTier = 'Free-Tier';

  for (const candidate of candidates) {
    finalTier = candidate.tier;
    let attempt = await callWithLocationFallback(candidate.apiKey, targetModel, clientPayload);

    // 免費層遇 503 瞬間尖峰：等待 250ms 快速重試 1 次，提高免費成功率且幾乎無感
    if (!attempt.ok && attempt.status === 503 && candidate.isFree) {
      await new Promise(resolve => setTimeout(resolve, FREE_503_RETRY_DELAY_MS));
      attempt = await callWithLocationFallback(candidate.apiKey, targetModel, clientPayload);
    }

    lastResponseData = attempt.data;
    lastStatus = attempt.status;

    if (attempt.ok) {
      const usage = extractGeminiUsage(attempt.data);
      const logPromise = recordTokenUsage(env.DB, {
        email: user?.email,
        keyTier: candidate.isFree ? 'free' : 'paid',
        promptTokens: usage.promptTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens
      });
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(logPromise);
      } else {
        await logPromise;
      }
      return new Response(JSON.stringify(attempt.data), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          'X-Model-Used': targetModel,
          'X-Key-Tier': candidate.tier
        }
      });
    }

    // 免費金鑰遇 429 額滿：標記冷卻 60 秒，避免後續請求重複浪費時間
    if (attempt.status === 429 && candidate.isFree) {
      freeKeyCooldownUntil.set(candidate.apiKey, Date.now() + FREE_KEY_COOLDOWN_MS);
    }

    // 若非 429 / 503 失敗（例如參數錯誤），直接中止不浪費下一把付費金鑰
    if (attempt.status !== 429 && attempt.status !== 503) {
      break;
    }
  }

  return new Response(JSON.stringify(lastResponseData), {
    status: lastStatus,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'X-Model-Used': targetModel,
      'X-Key-Tier-Final': finalTier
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
        return await handleProjectsRequest(request, env, corsHeaders, auth.user);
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
      ctx.waitUntil(sendTeamsDueReminder(env, { isTest: false }));
    }
  }
};
