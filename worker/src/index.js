/**
 * 公文小老師 AI 檢核系統 — Cloudflare Worker 雙軌階梯與地區容錯代理
 * 1. 優先使用第 1 組免費金鑰，僅遇 HTTP 429 (配額耗盡) 或 503 (滿載) 才自動切換第 2 組付費金鑰
 * 2. 跨區節點備援：解決香港/受限節點呼叫 Google API 偶發之 400 User location is not supported
 * 3. 模型白名單與參數相容：呼叫 gemini-3.5-flash-lite 自動移除 temperature/topP/topK
 * 4. 資安防護：動態 Origin 白名單 (403)、方法限制 (405)、封包實際大小 <= 5MB (413)
 * 5. 整合共享歷史紀錄 API (/api/history) 與 Google 權限控管介面 (auth.js)
 */

import { authenticateRequest } from './auth.js';
import { handleHistoryRequest } from './history.js';

const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024; // 5MB
const ALLOWED_MODELS = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen'];
const DEFAULT_ALLOWED_ORIGINS = [
  'https://doc-checker-7el.pages.dev',
  'https://doc-checker.pages.dev',
  'https://dereklutw11.github.io',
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
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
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

async function handleGeminiProxy(request, env, corsHeaders) {
  if (request.method !== 'POST') {
    return jsonError('Method Not Allowed. 請使用 POST 發送請求。', 405, corsHeaders);
  }

  // 第一層檢查 Content-Length
  const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
  if (contentLength > MAX_PAYLOAD_BYTES) {
    return jsonError('Payload Too Large: 單次上傳圖文封包不得超過 5MB。', 413, corsHeaders);
  }

  // 第二層檢查實際封包位元組大小（防範 chunked 傳輸繞過）
  const rawBuffer = await request.arrayBuffer();
  if (rawBuffer.byteLength > MAX_PAYLOAD_BYTES) {
    return jsonError('Payload Too Large: 單次上傳圖文封包不得超過 5MB。', 413, corsHeaders);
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

  // 模型參數最佳化：
  // 1. gemini-3.5-flash-lite 不支援 temperature / topP / topK / thinkingConfig，自動移除避免 400 錯誤
  // 2. gemini-4-hydrogen 預設 thinkingLevel 為 high，改為 medium 兼顧高精準度與避免 Cloudflare 524 逾時
  if (targetModel === 'gemini-3.5-flash-lite' && clientPayload.generationConfig) {
    delete clientPayload.generationConfig.temperature;
    delete clientPayload.generationConfig.topP;
    delete clientPayload.generationConfig.topK;
    delete clientPayload.generationConfig.thinkingConfig;
  } else if (targetModel === 'gemini-4-hydrogen') {
    clientPayload.generationConfig = clientPayload.generationConfig || {};
    if (!clientPayload.generationConfig.thinkingConfig) {
      clientPayload.generationConfig.thinkingConfig = { thinkingLevel: 'medium' };
    }
  }

  let lastResponseData = null;
  let lastStatus = 500;
  let usedKeyIndex = 0;

  // 雙軌階梯分流：優先使用第 1 組 (免費)，僅遇 429/503 才切換第 2 組 (付費)
  for (let i = 0; i < keyList.length; i++) {
    const apiKey = keyList[i];
    usedKeyIndex = i;

    const apiEndpoints = [
      `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`,
      `https://us-generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`,
      `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`
    ];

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
        lastResponseData = JSON.parse(responseText);
      } catch {
        lastResponseData = { raw: responseText };
      }
      lastStatus = googleResponse.status;

      if (googleResponse.ok) {
        return new Response(JSON.stringify(lastResponseData), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json; charset=utf-8',
            'X-Model-Used': targetModel,
            'X-Key-Tier': i === 0 ? 'Free-Tier' : 'Paid-Tier'
          }
        });
      }

      // 429 (配額耗盡) 或 503 (滿載)：中斷端點重試，立即切換下一組金鑰
      if (googleResponse.status === 429 || googleResponse.status === 503) {
        break;
      }

      // 非地區限制錯誤（如參數格式錯誤）：不重試其他端點
      const isLocationError = responseText.includes('User location is not supported');
      if (!isLocationError) {
        break;
      }

      await new Promise(resolve => setTimeout(resolve, 150));
    }

    // 若非 429 / 503 失敗，不浪費下一把付費金鑰
    if (lastStatus !== 429 && lastStatus !== 503) {
      break;
    }
  }

  return new Response(JSON.stringify(lastResponseData), {
    status: lastStatus,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'X-Model-Used': targetModel,
      'X-Key-Tier-Final': usedKeyIndex === 0 ? 'Free-Tier' : 'Paid-Tier'
    }
  });
}

export default {
  async fetch(request, env) {
    const allowedOrigins = getAllowedOrigins(env);
    const origin = request.headers.get('Origin') || '';
    const { isAllowed, headers: corsHeaders } = buildCorsHeaders(origin, allowedOrigins);

    // 處理預檢請求 (OPTIONS)
    if (request.method === 'OPTIONS') {
      if (!isAllowed) {
        return jsonError('Forbidden: 拒絕未經授權的外部網域預檢。', 403);
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 資安防護：非允許來源一律 403 阻斷
    if (!isAllowed) {
      return jsonError('Forbidden: 拒絕未經授權的外部網域呼叫。', 403);
    }

    // 身分驗證與 Google 權限控管（預設關閉，AUTH_REQUIRED="true" 時強制攔截）
    const auth = await authenticateRequest(request, env);
    if (!auth.ok) {
      return jsonError(auth.error, auth.status, corsHeaders);
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // 身分狀態查詢（供未來前端判斷登入者）
      if (pathname === '/api/me' && request.method === 'GET') {
        return new Response(
          JSON.stringify({
            authRequired: String(env.AUTH_REQUIRED || 'false').toLowerCase() === 'true',
            user: auth.user,
            d1Enabled: Boolean(env.DB)
          }),
          {
            status: 200,
            headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' }
          }
        );
      }

      // 共享歷史紀錄 API (/api/history)
      if (pathname === '/api/history' || pathname.startsWith('/api/history/')) {
        return await handleHistoryRequest(request, env, corsHeaders, auth.user);
      }

      // 主 AI 檢核代理端點 (/)
      if (pathname === '/') {
        return await handleGeminiProxy(request, env, corsHeaders);
      }

      return jsonError('Not Found', 404, corsHeaders);
    } catch {
      return jsonError('Worker 內部處理異常，請稍後再試。', 500, corsHeaders);
    }
  }
};
