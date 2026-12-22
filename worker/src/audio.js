/**
 * Gemini Files API 錄音檔分塊續傳代理模組（支援至多 200MB）
 * - POST /api/audio/init   ：初始化 Google Resumable Upload Session（檢查 <= 200MB）
 * - POST /api/audio/chunk  ：轉發單塊 4MB 音檔位元組至 Google（嚴格驗證 URL 防 SSRF）
 * - POST /api/audio/status ：查詢上傳檔案是否已轉為 ACTIVE 狀態可供轉錄
 */

import { extractGeminiUsage, recordTokenUsage } from './usage.js';

const MAX_AUDIO_BYTES = 200 * 1024 * 1024; // 200MB
const MAX_CHUNK_BYTES = 10 * 1024 * 1024;  // 單塊上限 10MB（Google Resumable Upload 規定每塊須為 8MB 整數倍）
const ALLOWED_TRANSCRIBE_MODELS = ['gemini-transcribe-1', 'gemini-3.5-transcribe'];
const ALLOWED_UPLOAD_PREFIXES = [
  'https://generativelanguage.googleapis.com/upload/',
  'https://us-generativelanguage.googleapis.com/upload/'
];

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8'
    }
  });
}

function getPrimaryKey(env) {
  const rawKeys = env.GEMINI_API_KEY || '';
  const keys = rawKeys
    .split(',')
    .map(k => k.trim())
    .filter(Boolean);
  return keys;
}

export async function handleAudioRequest(request, env, corsHeaders, user = null, ctx = null) {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method Not Allowed' }, 405, corsHeaders);
  }

  const keys = getPrimaryKey(env);
  if (keys.length === 0) {
    return jsonResponse({ error: '伺服器未設定 GEMINI_API_KEY 環境變數。' }, 500, corsHeaders);
  }

  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '');

  // 1. POST /api/audio/init — 建立 Google Resumable Upload Session
  if (pathname === '/api/audio/init') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Bad Request: 需提供合法 JSON' }, 400, corsHeaders);
    }

    const fileSize = Number(body.fileSize || 0);
    const mimeType = String(body.mimeType || 'audio/mpeg').trim();
    const displayName = String(body.fileName || 'meeting-audio').slice(0, 120);

    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      return jsonResponse({ error: '無效的音檔大小' }, 400, corsHeaders);
    }
    if (fileSize > MAX_AUDIO_BYTES) {
      return jsonResponse({ error: '音檔大小超過 200MB 上限' }, 413, corsHeaders);
    }
    if (
      !mimeType.startsWith('audio/') &&
      mimeType !== 'video/mp4' &&
      mimeType !== 'video/webm' &&
      mimeType !== 'application/pdf'
    ) {
      return jsonResponse(
        { error: '僅支援音訊格式（.mp3 / .m4a / .wav / .ogg / .webm）或 PDF 技術文件' },
        400,
        corsHeaders
      );
    }

    // 依序嘗試金鑰（優先免費層，429/503 切換下一把）
    let lastStatus = 500;
    let lastErr = '';
    for (let i = 0; i < keys.length; i++) {
      const apiKey = keys[i];
      const initRes = await fetch(
        `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: {
            'X-Goog-Upload-Protocol': 'resumable',
            'X-Goog-Upload-Command': 'start',
            'X-Goog-Upload-Header-Content-Length': String(fileSize),
            'X-Goog-Upload-Header-Content-Type': mimeType,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ file: { display_name: displayName } })
        }
      );

      lastStatus = initRes.status;
      if (initRes.ok) {
        const uploadUrl = initRes.headers.get('x-goog-upload-url');
        const granularity = parseInt(initRes.headers.get('x-goog-upload-chunk-granularity') || '8388608', 10);
        if (!uploadUrl) {
          return jsonResponse({ error: 'Google Files API 未回傳上傳網址' }, 502, corsHeaders);
        }
        return jsonResponse(
          {
            uploadUrl,
            chunkGranularity: Number.isFinite(granularity) && granularity > 0 ? granularity : 8388608,
            keyIndex: i,
            tier: i === keys.length - 1 && keys.length > 1 ? 'Paid-Tier' : 'Free-Tier'
          },
          200,
          corsHeaders
        );
      }

      lastErr = await initRes.text();
      if (initRes.status !== 429 && initRes.status !== 503) {
        break;
      }
    }

    return jsonResponse({ error: `無法初始化音檔上傳 (${lastStatus}): ${lastErr.slice(0, 200)}` }, lastStatus, corsHeaders);
  }

  // 2. POST /api/audio/chunk — 轉發單塊位元組至 Google Resumable URL
  if (pathname === '/api/audio/chunk') {
    const uploadUrl = request.headers.get('X-Upload-Url') || '';
    const offset = request.headers.get('X-Upload-Offset') || '0';
    const command = request.headers.get('X-Upload-Command') || 'upload';

    // SSRF 防護：僅允許轉發至 Google 官方上傳網域
    const isAllowedUploadUrl = ALLOWED_UPLOAD_PREFIXES.some(prefix => uploadUrl.startsWith(prefix));
    if (!isAllowedUploadUrl) {
      return jsonResponse({ error: 'Forbidden: 非法的上傳目標網址' }, 403, corsHeaders);
    }

    const chunkBuf = await request.arrayBuffer();
    if (chunkBuf.byteLength > MAX_CHUNK_BYTES) {
      return jsonResponse({ error: '單一分塊大小不得超過 10MB' }, 413, corsHeaders);
    }

    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'Content-Length': String(chunkBuf.byteLength),
        'X-Goog-Upload-Offset': offset,
        'X-Goog-Upload-Command': command
      },
      body: chunkBuf
    });

    const uploadStatus = res.headers.get('x-goog-upload-status') || '';
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = { raw: rawText };
    }

    if (!res.ok) {
      return jsonResponse(
        { error: `分塊上傳失敗 (${res.status})`, details: parsed },
        res.status,
        corsHeaders
      );
    }

    return jsonResponse(
      {
        uploadStatus,
        file: parsed?.file || null
      },
      200,
      corsHeaders
    );
  }

  // 3. POST /api/audio/status — 查詢音檔處理狀態是否 ACTIVE
  if (pathname === '/api/audio/status') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Bad Request' }, 400, corsHeaders);
    }

    const fileName = String(body.fileName || '').trim();
    const keyIndex = Number(body.keyIndex || 0);
    if (!/^files\/[a-zA-Z0-9_-]+$/.test(fileName)) {
      return jsonResponse({ error: '無效的檔案識別碼' }, 400, corsHeaders);
    }

    const effectiveKeyIndex =
      Number.isInteger(keyIndex) && keyIndex >= 0 && keyIndex < keys.length ? keyIndex : 0;
    const apiKey = keys[effectiveKeyIndex];
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${encodeURIComponent(apiKey)}`
    );
    const data = await res.json();
    return jsonResponse(
      {
        state: data?.state || 'UNKNOWN',
        uri: data?.uri || '',
        mimeType: data?.mimeType || ''
      },
      res.ok ? 200 : res.status,
      corsHeaders
    );
  }

  // 4. POST /api/audio/transcribe — 透過 Google Interactions API 呼叫專用轉錄模型（Gemini Transcribe 1）
  if (pathname === '/api/audio/transcribe') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Bad Request' }, 400, corsHeaders);
    }

    const fileUri = String(body.fileUri || '').trim();
    const requestedModel = String(body.model || 'gemini-transcribe-1').trim();
    const keyIndex = Number(body.keyIndex || 0);

    if (!fileUri.startsWith('https://generativelanguage.googleapis.com/')) {
      return jsonResponse({ error: '無效的雲端音檔 URI' }, 400, corsHeaders);
    }
    const targetModel = ALLOWED_TRANSCRIBE_MODELS.includes(requestedModel)
      ? requestedModel
      : 'gemini-transcribe-1';

    const effectiveKeyIndex =
      Number.isInteger(keyIndex) && keyIndex >= 0 && keyIndex < keys.length ? keyIndex : 0;
    const isFreeKey = keys.length === 1 || effectiveKeyIndex < keys.length - 1;
    const apiKey = keys[effectiveKeyIndex];
    const candidateModels =
      targetModel === 'gemini-transcribe-1'
        ? ['gemini-transcribe-1', 'gemini-3.5-transcribe']
        : [targetModel];

    let lastStatus = 500;
    let lastErrorText = '';

    for (const modelName of candidateModels) {
      const interactionPayload = {
        model: `models/${modelName}`,
        input: [
          {
            type: 'file',
            file_uri: fileUri
          }
        ],
        generation_config: {
          transcription_config: {
            mode: {
              type: 'verbatim',
              diarization_mode: 'speaker',
              timestamp_granularities: ['word']
            }
          }
        }
      };

      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(interactionPayload)
      });

      lastStatus = res.status;
      if (res.ok) {
        const data = await res.json();
        const usage = extractGeminiUsage(data);
        const logPromise = recordTokenUsage(env.DB, {
          email: user?.email,
          keyTier: isFreeKey ? 'free' : 'paid',
          promptTokens: usage.promptTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens
        });
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(logPromise);
        } else {
          await logPromise;
        }
        return jsonResponse({ interaction: data, usedModel: modelName }, 200, corsHeaders);
      }

      lastErrorText = await res.text();
      if (res.status !== 404 && res.status !== 400) {
        break;
      }
    }

    return jsonResponse(
      { error: `專用轉錄 API 失敗 (${lastStatus}): ${lastErrorText.slice(0, 240)}` },
      lastStatus,
      corsHeaders
    );
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
