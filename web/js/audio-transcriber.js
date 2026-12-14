/**
 * 會議錄音檔分塊續傳（至多 200MB）與 AI 逐字稿＋發言者辨識模組
 * - 使用 Google 官方 Gemini Files API Resumable Upload（每塊 4MB，單塊失敗自動重試 3 次）
 * - 語音轉錄預設走 gemini-3.5-flash-lite（快速省費），可由使用者手動切換為 gemini-4-hydrogen
 */

import { DEFAULT_MODEL, PROXY_BASE_URL, STORAGE_KEYS } from './config.js';
import { requestCloudAiProxy } from './api-client.js';

export const MAX_AUDIO_BYTES = 200 * 1024 * 1024; // 200MB
const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;       // 8MB（符合 Google Files API 8,388,608 bytes 最小分塊粒度）
const MAX_CHUNK_RETRIES = 3;

export function validateAudioFile(file) {
  if (!file) return { ok: false, message: '未選擇錄音檔案' };
  const ext = (file.name || '').split('.').pop().toLowerCase();
  const validExt = ['mp3', 'm4a', 'wav', 'ogg', 'webm', 'aac', 'flac', 'mp4'].includes(ext);
  const validMime = file.type.startsWith('audio/') || file.type === 'video/mp4' || file.type === 'video/webm';
  if (!validExt && !validMime) {
    return { ok: false, message: '僅支援錄音檔格式（.mp3 / .m4a / .wav / .ogg / .webm）' };
  }
  if (file.size > MAX_AUDIO_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return { ok: false, message: `錄音檔「${file.name}」為 ${mb}MB，超過 200MB 上限。` };
  }
  return { ok: true };
}

export function formatSecondsToTimestamp(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

async function uploadChunkWithRetry({ uploadUrl, offset, command, chunkBlob }) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/audio/chunk`, {
        method: 'POST',
        headers: {
          'X-Upload-Url': uploadUrl,
          'X-Upload-Offset': String(offset),
          'X-Upload-Command': command
        },
        body: chunkBlob
      });

      const data = await res.json();
      if (res.ok) return data;
      lastError = new Error(data?.error || `分塊上傳失敗 (${res.status})`);
    } catch (err) {
      lastError = err;
    }
    await new Promise(resolve => setTimeout(resolve, 600 * attempt));
  }
  throw lastError || new Error('分塊上傳重試失敗');
}

export async function uploadAudioResumable(file, onProgress = () => {}) {
  const mimeType = file.type || 'audio/mpeg';

  // 1. 初始化 Google Resumable Upload Session
  onProgress({ percent: 2, stage: '正在初始化雲端上傳通道...' });
  const initRes = await fetch(`${PROXY_BASE_URL}/api/audio/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: file.name,
      mimeType,
      fileSize: file.size
    })
  });
  const initData = await initRes.json();
  if (!initRes.ok || !initData.uploadUrl) {
    throw new Error(initData?.error || `無法初始化錄音上傳 (${initRes.status})`);
  }

  const { uploadUrl, keyIndex, chunkGranularity } = initData;
  const chunkSize =
    Number.isFinite(chunkGranularity) && chunkGranularity > 0 && chunkGranularity <= 10 * 1024 * 1024
      ? chunkGranularity
      : DEFAULT_CHUNK_SIZE;

  // 2. 逐塊 8MB 續傳
  let offset = 0;
  let uploadedFile = null;
  while (offset < file.size) {
    const end = Math.min(offset + chunkSize, file.size);
    const isFinal = end >= file.size;
    const chunkBlob = file.slice(offset, end);
    const command = isFinal ? 'upload, finalize' : 'upload';

    const chunkResult = await uploadChunkWithRetry({ uploadUrl, offset, command, chunkBlob });
    offset = end;

    const pct = Math.min(90, Math.round((offset / file.size) * 85) + 5);
    const uploadedMb = (offset / (1024 * 1024)).toFixed(1);
    const totalMb = (file.size / (1024 * 1024)).toFixed(1);
    onProgress({ percent: pct, stage: `正在分塊上傳錄音檔（${uploadedMb} / ${totalMb} MB）...` });

    if (isFinal && chunkResult.file) {
      uploadedFile = chunkResult.file;
    }
  }

  if (!uploadedFile?.uri) {
    throw new Error('錄音檔上傳完成但未取得雲端檔案 URI，請重試');
  }

  // 3. 輪詢等待 Google 後端音訊解碼轉為 ACTIVE
  let fileState = uploadedFile.state || 'PROCESSING';
  let polls = 0;
  while (fileState === 'PROCESSING' && polls < 30) {
    onProgress({ percent: 94, stage: '雲端正在準備音訊串流，即將開始語音辨識...' });
    await new Promise(resolve => setTimeout(resolve, 2000));
    const statusRes = await fetch(`${PROXY_BASE_URL}/api/audio/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: uploadedFile.name, keyIndex })
    });
    if (statusRes.ok) {
      const statusData = await statusRes.json();
      fileState = statusData.state || 'ACTIVE';
    }
    polls += 1;
  }

  if (fileState === 'FAILED') {
    throw new Error('Google 雲端音訊處理失敗，請確認錄音檔格式未損毀');
  }

  onProgress({ percent: 100, stage: '上傳完成，正在執行 AI 語音轉錄與發言者辨識...' });
  return {
    fileUri: uploadedFile.uri,
    mimeType: uploadedFile.mimeType || mimeType
  };
}

export async function transcribeUploadedAudio({ fileUri, mimeType, modelId = DEFAULT_MODEL }) {
  const prompt = `請仔細聆聽這段會議錄音，產出完整的正體中文「逐字稿」並精準區分不同「發言者」。
【嚴格要求】：
1. 依時間先後切分每一段發言，標註準確的開始秒數（startSec，整數秒）與結束秒數（endSec，整數秒）。
2. 自動辨識並區分不同聲音的發言者，以「發言人 A」、「發言人 B」、「發言人 C」等一致的代號標記（同一人的聲音必須維持同一個代號）。
3. 忠實轉錄為繁體中文（台灣公務／工程用語，例如「台9線」、「計畫」、「品質」），保留重點細節，去除無意義口頭禪。
4. 嚴格以 JSON 格式輸出 segments 陣列與 speakers 清單。`;

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: prompt },
          { fileData: { mimeType, fileUri } }
        ]
      }
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          speakers: {
            type: 'ARRAY',
            items: { type: 'STRING' },
            description: '辨識出的所有發言人代號清單，例如 ["發言人 A", "發言人 B"]'
          },
          segments: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                startSec: { type: 'NUMBER', description: '該段發言開始秒數' },
                endSec: { type: 'NUMBER', description: '該段發言結束秒數' },
                speakerId: { type: 'STRING', description: '發言人代號，如 發言人 A' },
                text: { type: 'STRING', description: '該段發言的正體中文逐字內容' }
              },
              required: ['startSec', 'endSec', 'speakerId', 'text']
            }
          }
        },
        required: ['speakers', 'segments']
      }
    }
  };

  const apiKey = (localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '').trim();
  const { parsed, usedModel } = await requestCloudAiProxy(modelId, payload, apiKey);

  const segments = (parsed.segments || []).map(seg => ({
    startSec: Number(seg.startSec) || 0,
    endSec: Number(seg.endSec) || 0,
    timestamp: formatSecondsToTimestamp(seg.startSec),
    speakerId: String(seg.speakerId || '發言人 A').trim(),
    text: String(seg.text || '').trim()
  }));

  const uniqueSpeakers = Array.from(
    new Set([
      ...(parsed.speakers || []).map(s => String(s).trim()).filter(Boolean),
      ...segments.map(s => s.speakerId)
    ])
  );

  return { segments, speakers: uniqueSpeakers, usedModel };
}

export function buildTranscriptPlainText(segments, speakerMap = {}) {
  return segments
    .map(seg => {
      const displayName = (speakerMap[seg.speakerId] || '').trim() || seg.speakerId;
      return `[${seg.timestamp}] ${displayName}：${seg.text}`;
    })
    .join('\n');
}
