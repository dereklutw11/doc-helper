/**
 * 共用 Gemini 雙軌金鑰容錯呼叫模組（供根代理與後端內建 AI 問答端點共用）
 * - 免費金鑰池輪詢優先、付費保底
 * - 免費層遇 503 等待 250ms 重試 1 次；遇 429 標記冷卻 60 秒
 * - 跨區節點備援，並自動將成功呼叫記錄至 ai_token_usage_daily
 */

import { extractGeminiUsage, recordTokenUsage } from './usage.js';

export const ALLOWED_MODELS = ['gemini-3.5-flash-lite', 'gemini-helium'];
const FREE_KEY_COOLDOWN_MS = 60 * 1000;
const FREE_503_RETRY_DELAY_MS = 250;

const freeKeyCooldownUntil = new Map();
let freePoolCursor = 0;

export function resetKeyCooldownsForTest() {
  freeKeyCooldownUntil.clear();
  freePoolCursor = 0;
}

export function normalizeModelAndPayload(requestedModel, rawPayload) {
  const targetModel = ALLOWED_MODELS.includes(requestedModel)
    ? requestedModel
    : 'gemini-3.5-flash-lite';

  const payload = { ...rawPayload };
  delete payload.model;

  if (targetModel === 'gemini-3.5-flash-lite' && payload.generationConfig) {
    payload.generationConfig = { ...payload.generationConfig };
    delete payload.generationConfig.temperature;
    delete payload.generationConfig.topP;
    delete payload.generationConfig.topK;
    delete payload.generationConfig.thinkingConfig;
  } else if (targetModel === 'gemini-helium') {
    payload.generationConfig = { ...(payload.generationConfig || {}) };
    if (!payload.generationConfig.thinkingConfig) {
      payload.generationConfig.thinkingConfig = { thinkingLevel: 'medium' };
    }
  }

  return { targetModel, payload };
}

function buildCandidateKeys(keyList) {
  if (keyList.length === 1) {
    return [{ apiKey: keyList[0], tier: 'Free-Tier', isFree: true }];
  }

  const paidKey = keyList[keyList.length - 1];
  const freeKeys = keyList.slice(0, -1);
  const now = Date.now();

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

async function callWithLocationFallback(apiKey, targetModel, payload) {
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
      body: JSON.stringify(payload)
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

export async function callGeminiWithFailover(
  env,
  requestedModel,
  rawPayload,
  { user = null, ctx = null } = {}
) {
  const rawKeys = env?.GEMINI_API_KEY || '';
  const keyList = rawKeys
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);

  if (keyList.length === 0) {
    return {
      ok: false,
      status: 500,
      data: { error: '伺服器未設定 GEMINI_API_KEY 環境變數。' },
      targetModel: requestedModel || 'gemini-3.5-flash-lite',
      tier: 'None',
      isFree: false,
      error: '伺服器未設定 GEMINI_API_KEY 環境變數。'
    };
  }

  const { targetModel, payload } = normalizeModelAndPayload(requestedModel, rawPayload);
  const candidates = buildCandidateKeys(keyList);
  let lastResponseData = null;
  let lastStatus = 500;
  let finalTier = 'Free-Tier';
  let finalIsFree = true;

  for (const candidate of candidates) {
    finalTier = candidate.tier;
    finalIsFree = candidate.isFree;
    let attempt = await callWithLocationFallback(candidate.apiKey, targetModel, payload);

    if (!attempt.ok && attempt.status === 503 && candidate.isFree) {
      await new Promise(resolve => setTimeout(resolve, FREE_503_RETRY_DELAY_MS));
      attempt = await callWithLocationFallback(candidate.apiKey, targetModel, payload);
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
      return {
        ok: true,
        status: 200,
        data: attempt.data,
        targetModel,
        tier: candidate.tier,
        isFree: candidate.isFree
      };
    }

    if (attempt.status === 429 && candidate.isFree) {
      freeKeyCooldownUntil.set(candidate.apiKey, Date.now() + FREE_KEY_COOLDOWN_MS);
    }

    if (attempt.status !== 429 && attempt.status !== 503) {
      break;
    }
  }

  return {
    ok: false,
    status: lastStatus,
    data: lastResponseData,
    targetModel,
    tier: finalTier,
    isFree: finalIsFree
  };
}
