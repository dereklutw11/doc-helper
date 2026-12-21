/**
 * 會議錄音檔分塊續傳（至多 200MB）與長錄音自動分段（每 10 分鐘切片）轉錄模組
 * - 短錄音（≤ 10 分鐘）：直接分塊上傳並單次辨識
 * - 長錄音（> 10 分鐘，如 2 小時會議）：在瀏覽器以 16kHz 單聲道 WAV 每 10 分鐘自動切片，
 *   逐段上傳與辨識、自動校正全域時間軸偏移（sliceOffsetSec + localSec），並即時回傳進度渲染
 * - 語音轉錄預設走 gemini-3.5-flash-lite（快速省費），可由使用者手動切換為 gemini-helium
 */

import { DEFAULT_MODEL, PROXY_BASE_URL, STORAGE_KEYS } from './config.js';
import { requestCloudAiProxy } from './api-client.js';
import { buildAuthHeaders } from './auth-client.js';

export const MAX_AUDIO_BYTES = 200 * 1024 * 1024; // 200MB
const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;       // 8MB（符合 Google Files API 8,388,608 bytes 最小分塊粒度）
const MAX_CHUNK_RETRIES = 3;
const TRANSCRIBE_ENGINE_MODELS = ['gemini-transcribe-1', 'gemini-3.5-transcribe'];
const VAD_FRAME_SEC = 0.1;                        // 100ms 能量偵測視窗
const TARGET_SAMPLE_RATE = 16000;                 // 16kHz 語音辨識最佳取樣率（大幅降低記憶體與上傳體積）
const MAX_SLICE_TRANSCRIBE_RETRIES = 2;

function isDedicatedTranscribeModel(modelId) {
  return TRANSCRIBE_ENGINE_MODELS.includes(modelId);
}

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

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function encodeMonoWavSlice(audioBuffer, startSample, endSample, fileName) {
  const sampleRate = audioBuffer.sampleRate;
  const numChannels = audioBuffer.numberOfChannels;
  const safeStart = Math.max(0, Math.min(audioBuffer.length, startSample));
  const safeEnd = Math.max(safeStart + 1, Math.min(audioBuffer.length, endSample));
  const frameCount = safeEnd - safeStart;

  const channelDatas = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channelDatas.push(audioBuffer.getChannelData(ch));
  }

  const dataByteLength = frameCount * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);            // PCM chunk size
  view.setUint16(20, 1, true);             // AudioFormat: PCM
  view.setUint16(22, 1, true);             // NumChannels: Mono
  view.setUint32(24, sampleRate, true);    // SampleRate
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true);             // BlockAlign
  view.setUint16(34, 16, true);            // BitsPerSample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let writeOffset = 44;
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      sum += channelDatas[ch][safeStart + i];
    }
    const sample = Math.max(-1, Math.min(1, sum / numChannels));
    const int16 = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
    view.setInt16(writeOffset, int16, true);
    writeOffset += 2;
  }

  return new File([buffer], fileName, { type: 'audio/wav' });
}

async function decodeAudioAtLowRate(file) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('瀏覽器不支援 Web Audio API');
  }

  let ctx;
  try {
    ctx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
  } catch {
    ctx = new AudioCtx();
  }

  try {
    const arrayBuffer = await file.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    return audioBuffer;
  } finally {
    if (ctx && typeof ctx.close === 'function') {
      ctx.close().catch(() => {});
    }
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('已由使用者停止語音轉錄');
    err.name = 'AbortError';
    throw err;
  }
}

async function uploadChunkWithRetry({ uploadUrl, offset, command, chunkBlob, signal }) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    throwIfAborted(signal);
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/audio/chunk`, {
        method: 'POST',
        headers: buildAuthHeaders({
          'X-Upload-Url': uploadUrl,
          'X-Upload-Offset': String(offset),
          'X-Upload-Command': command
        }),
        body: chunkBlob,
        signal
      });

      const data = await res.json();
      if (res.ok) return data;
      lastError = new Error(data?.error || `分塊上傳失敗 (${res.status})`);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      lastError = err;
    }
    await new Promise(resolve => setTimeout(resolve, 600 * attempt));
  }
  throw lastError || new Error('分塊上傳重試失敗');
}

export async function uploadAudioResumable(file, onProgress = () => {}, { signal } = {}) {
  throwIfAborted(signal);
  const mimeType = file.type || 'audio/mpeg';

  // 1. 初始化 Google Resumable Upload Session
  onProgress({ percent: 2, stage: '正在初始化雲端上傳通道...' });
  const initRes = await fetch(`${PROXY_BASE_URL}/api/audio/init`, {
    method: 'POST',
    headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      fileName: file.name,
      mimeType,
      fileSize: file.size
    }),
    signal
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
    throwIfAborted(signal);
    const end = Math.min(offset + chunkSize, file.size);
    const isFinal = end >= file.size;
    const chunkBlob = file.slice(offset, end);
    const command = isFinal ? 'upload, finalize' : 'upload';

    const chunkResult = await uploadChunkWithRetry({ uploadUrl, offset, command, chunkBlob, signal });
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
    throwIfAborted(signal);
    onProgress({ percent: 94, stage: '雲端正在準備音訊串流，即將開始語音辨識...' });
    await new Promise(resolve => setTimeout(resolve, 2000));
    const statusRes = await fetch(`${PROXY_BASE_URL}/api/audio/status`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fileName: uploadedFile.name, keyIndex }),
      signal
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
    mimeType: uploadedFile.mimeType || mimeType,
    keyIndex
  };
}

function parseGoogleDurationSec(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  const str = String(val || '').trim();
  if (!str) return 0;
  const cleaned = str.endsWith('s') || str.endsWith('S') ? str.slice(0, -1) : str;
  const num = Number(cleaned);
  return Number.isFinite(num) ? Math.max(0, num) : 0;
}

function mapRawSpeakerLabel(rawSpeaker, speakerLabelMap) {
  const key = String(rawSpeaker || 'spk_1').trim() || 'spk_1';
  if (!speakerLabelMap.has(key)) {
    const idx = speakerLabelMap.size;
    const letter = idx < 26 ? String.fromCharCode(65 + idx) : String(idx + 1);
    speakerLabelMap.set(key, `發言人 ${letter}`);
  }
  return speakerLabelMap.get(key);
}

/**
 * 解析 Gemini Transcribe 1 (Interactions API) 回傳的 WordInfo 字級時間軸與聲紋標記，
 * 依發言人切換、停頓間隔 (>1.8s) 與中文句尾標點自動群組為自然易讀的段落。
 */
function parseInteractionsTranscript(interaction, sliceOffsetSec, sliceDurationSec) {
  const outputs = Array.isArray(interaction?.outputs) ? interaction.outputs : [];
  const words = [];
  let fallbackFullText = '';

  for (const out of outputs) {
    if (typeof out?.text === 'string' && out.text.trim()) {
      fallbackFullText += (fallbackFullText ? '\n' : '') + out.text.trim();
    }
    const annotations = Array.isArray(out?.annotations) ? out.annotations : [];
    for (const ann of annotations) {
      if (ann && typeof ann.text === 'string' && ann.text.length > 0 && (ann.start_offset || ann.speaker)) {
        words.push({
          text: ann.text,
          startSec: parseGoogleDurationSec(ann.start_offset),
          endSec: parseGoogleDurationSec(ann.end_offset || ann.start_offset),
          speaker: ann.speaker || 'spk_1'
        });
      }
    }
  }

  const speakerLabelMap = new Map();
  if (words.length === 0) {
    if (!fallbackFullText) return { segments: [], speakers: [] };
    const startSec = Math.round(sliceOffsetSec);
    return {
      segments: [
        {
          startSec,
          endSec: Math.round(sliceOffsetSec + (sliceDurationSec || 10)),
          timestamp: formatSecondsToTimestamp(startSec),
          speakerId: '發言人 A',
          text: fallbackFullText
        }
      ],
      speakers: ['發言人 A']
    };
  }

  const segments = [];
  let current = null;

  const flushCurrent = () => {
    if (!current) return;
    const text = current.text.trim();
    if (text) {
      const globalStart = Math.round(sliceOffsetSec + current.startSec);
      const globalEnd = Math.round(sliceOffsetSec + current.endSec);
      segments.push({
        startSec: globalStart,
        endSec: Math.max(globalStart, globalEnd),
        timestamp: formatSecondsToTimestamp(globalStart),
        speakerId: current.speakerId,
        text
      });
    }
    current = null;
  };

  for (const w of words) {
    const spLabel = mapRawSpeakerLabel(w.speaker, speakerLabelMap);
    const shouldSplit =
      !current ||
      current.speakerId !== spLabel ||
      w.startSec - current.endSec > 1.8 ||
      (current.text.length >= 24 && /[。！？!?]$/.test(current.text.trim())) ||
      current.text.length >= 120;

    if (shouldSplit) {
      flushCurrent();
      current = {
        startSec: w.startSec,
        endSec: Math.max(w.startSec, w.endSec),
        speakerId: spLabel,
        text: w.text
      };
    } else {
      const needsSpace = /[A-Za-z0-9]$/.test(current.text) && /^[A-Za-z0-9]/.test(w.text);
      current.text += (needsSpace ? ' ' : '') + w.text;
      current.endSec = Math.max(current.endSec, w.endSec);
    }
  }
  flushCurrent();

  const uniqueSpeakers = Array.from(new Set(segments.map(s => s.speakerId)));
  return { segments, speakers: uniqueSpeakers };
}

async function transcribeWithDedicatedEngine({
  fileUri,
  mimeType,
  keyIndex,
  modelId,
  sliceOffsetSec,
  sliceDurationSec,
  signal
}) {
  const res = await fetch(`${PROXY_BASE_URL}/api/audio/transcribe`, {
    method: 'POST',
    headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      fileUri,
      mimeType,
      keyIndex,
      model: modelId
    }),
    signal
  });

  const data = await res.json();
  if (!res.ok || !data?.interaction) {
    throw new Error(data?.error || `專用轉錄服務異常 (${res.status})`);
  }

  const parsed = parseInteractionsTranscript(data.interaction, sliceOffsetSec, sliceDurationSec);
  return {
    ...parsed,
    usedModel: data.usedModel || modelId
  };
}

/**
 * 計算每 100ms 的 RMS 能量曲線，並找出真實人聲起點與靜音切點：
 * 1. 於 45~75 秒區間內尋找最安靜的 0.5 秒停頓處切段（不截斷字句）。
 * 2. 每段自動裁切開頭與結尾靜音，以「真實開口秒數」作為精準 offset，徹底消除靜音造成的整體偏移。
 */
function buildSilenceAlignedSlices(audioBuffer, { targetSec = 60, minSec = 45, maxSec = 75 } = {}) {
  const sampleRate = audioBuffer.sampleRate;
  const totalSamples = audioBuffer.length;
  const totalDurationSec = audioBuffer.duration;
  const frameSamples = Math.max(1, Math.floor(sampleRate * VAD_FRAME_SEC));
  const numFrames = Math.ceil(totalSamples / frameSamples);
  const channel = audioBuffer.getChannelData(0);

  const rmsList = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const start = f * frameSamples;
    const end = Math.min(totalSamples, start + frameSamples);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const v = channel[i];
      sumSq += v * v;
    }
    rmsList[f] = Math.sqrt(sumSq / Math.max(1, end - start));
  }

  // 取第 15 百分位估算底噪，建立自適應人聲門檻
  const sorted = Array.from(rmsList).sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.15)] || 0.002;
  const speechThreshold = Math.max(0.008, noiseFloor * 2.6);

  const slices = [];
  let cursorSec = 0;

  while (cursorSec < totalDurationSec - 0.5) {
    let rawEndSec = totalDurationSec;
    if (totalDurationSec - cursorSec > maxSec) {
      const searchStartFrame = Math.min(numFrames - 1, Math.floor((cursorSec + minSec) / VAD_FRAME_SEC));
      const searchEndFrame = Math.min(numFrames - 1, Math.floor((cursorSec + maxSec) / VAD_FRAME_SEC));
      let bestFrame = Math.min(numFrames - 1, Math.floor((cursorSec + targetSec) / VAD_FRAME_SEC));
      let bestEnergy = Infinity;

      // 找 0.5 秒（5 格）平均能量最低的停頓點
      for (let f = searchStartFrame; f <= searchEndFrame - 4; f++) {
        const avg = (rmsList[f] + rmsList[f + 1] + rmsList[f + 2] + rmsList[f + 3] + rmsList[f + 4]) / 5;
        if (avg < bestEnergy) {
          bestEnergy = avg;
          bestFrame = f + 2;
        }
      }
      rawEndSec = Math.min(totalDurationSec, bestFrame * VAD_FRAME_SEC);
    }

    const startFrame = Math.floor(cursorSec / VAD_FRAME_SEC);
    const endFrame = Math.min(numFrames - 1, Math.ceil(rawEndSec / VAD_FRAME_SEC));

    // 偵測本段真實人聲起點與終點，精準對齊開頭靜音
    let firstSpeechFrame = -1;
    let lastSpeechFrame = -1;
    for (let f = startFrame; f <= endFrame; f++) {
      if (rmsList[f] >= speechThreshold) {
        if (firstSpeechFrame === -1) firstSpeechFrame = f;
        lastSpeechFrame = f;
      }
    }

    if (firstSpeechFrame !== -1 && lastSpeechFrame >= firstSpeechFrame) {
      const trimmedStartSec = Math.max(cursorSec, firstSpeechFrame * VAD_FRAME_SEC - 0.2);
      const trimmedEndSec = Math.min(rawEndSec, (lastSpeechFrame + 1) * VAD_FRAME_SEC + 0.3);
      if (trimmedEndSec - trimmedStartSec >= 0.8) {
        slices.push({
          startSec: trimmedStartSec,
          endSec: trimmedEndSec,
          durationSec: trimmedEndSec - trimmedStartSec
        });
      }
    }

    cursorSec = rawEndSec;
  }

  return slices;
}

function parseRawSeconds(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  const str = String(val ?? '').trim();
  if (!str) return 0;
  if (str.includes(':')) {
    const parts = str.split(':');
    if ((parts.length === 2 || parts.length === 3) && parts.every(p => /^\d{1,3}$/.test(p))) {
      const nums = parts.map(Number);
      return nums.length === 2 ? nums[0] * 60 + nums[1] : nums[0] * 3600 + nums[1] * 60 + nums[2];
    }
  }
  const num = Number(str);
  return Number.isFinite(num) ? Math.max(0, num) : 0;
}

/**
 * 三道時間軸校準防呆：
 * 1. 若模型估計時間超出本段長度，改採「等比例縮放」而非硬性截斷，避免多句擠在切片邊界（例如 03:00 / 10:00）。
 * 2. 確保時間單調遞增，不出現倒退。
 * 3. 若偵測到連續多句完全相同秒數（如皆回傳 0），依該區間與各句字數比例自動插值分配。
 */
function normalizeSliceSegments(rawSegments, sliceDurationSec, sliceOffsetSec) {
  const cleaned = (rawSegments || [])
    .filter(seg => String(seg.text || '').trim().length > 0)
    .map(seg => {
      const start = parseRawSeconds(seg.startSec);
      const end = Math.max(start, parseRawSeconds(seg.endSec));
      return {
        localStart: start,
        localEnd: end,
        speakerId: String(seg.speakerId || '發言人 A').trim(),
        text: String(seg.text || '').trim()
      };
    });

  if (cleaned.length === 0) return [];

  // 1. 等比例縮放（取代硬性截斷）
  if (sliceDurationSec > 0) {
    const maxStart = Math.max(...cleaned.map(s => s.localStart));
    const maxEnd = Math.max(...cleaned.map(s => s.localEnd));
    const maxObserved = Math.max(maxStart, maxEnd);
    if (maxObserved > sliceDurationSec) {
      const scale = sliceDurationSec / maxObserved;
      cleaned.forEach(s => {
        s.localStart *= scale;
        s.localEnd *= scale;
      });
    }
  }

  // 2. 確保單調不倒退
  for (let i = 1; i < cleaned.length; i++) {
    if (cleaned[i].localStart < cleaned[i - 1].localStart) {
      cleaned[i].localStart = cleaned[i - 1].localStart;
    }
    if (cleaned[i].localEnd < cleaned[i].localStart) {
      cleaned[i].localEnd = cleaned[i].localStart;
    }
  }

  // 3. 連續同秒數自動依字數比例插值展開
  let idx = 0;
  while (idx < cleaned.length) {
    let runEnd = idx + 1;
    while (
      runEnd < cleaned.length &&
      Math.round(cleaned[runEnd].localStart) === Math.round(cleaned[idx].localStart)
    ) {
      runEnd += 1;
    }
    const runLen = runEnd - idx;
    if (runLen > 1) {
      const baseSec = cleaned[idx].localStart;
      const nextBound =
        runEnd < cleaned.length
          ? cleaned[runEnd].localStart
          : sliceDurationSec > baseSec
            ? sliceDurationSec
            : baseSec + runLen * 8;
      const span = Math.max(0, nextBound - baseSec);
      if (span > 0) {
        const weights = cleaned.slice(idx, runEnd).map(s => Math.max(4, s.text.length));
        const totalWeight = weights.reduce((a, b) => a + b, 0);
        let acc = 0;
        for (let k = 0; k < runLen; k++) {
          const startPos = baseSec + (acc / totalWeight) * span;
          acc += weights[k];
          const endPos = baseSec + (acc / totalWeight) * span;
          cleaned[idx + k].localStart = startPos;
          cleaned[idx + k].localEnd = Math.max(startPos, endPos);
        }
      }
    }
    idx = runEnd;
  }

  // 4. 加上全域偏移量並格式化
  return cleaned.map(seg => {
    const clampedStart =
      sliceDurationSec > 0 ? Math.min(sliceDurationSec, Math.max(0, seg.localStart)) : seg.localStart;
    const clampedEnd =
      sliceDurationSec > 0 ? Math.min(sliceDurationSec, Math.max(clampedStart, seg.localEnd)) : seg.localEnd;
    const globalStart = Math.round(sliceOffsetSec + clampedStart);
    const globalEnd = Math.round(sliceOffsetSec + clampedEnd);
    return {
      startSec: globalStart,
      endSec: globalEnd,
      timestamp: formatSecondsToTimestamp(globalStart),
      speakerId: seg.speakerId,
      text: seg.text
    };
  });
}

export async function transcribeUploadedAudio({
  fileUri,
  mimeType,
  modelId = DEFAULT_MODEL,
  sliceIndex = 0,
  totalSlices = 1,
  sliceOffsetSec = 0,
  sliceDurationSec = 0,
  knownSpeakers = [],
  previousTailLines = []
}) {
  const durationHint =
    sliceDurationSec > 0
      ? `本段音檔為完整會議錄音的第 ${sliceIndex + 1}/${totalSlices} 段，本段長度約 ${Math.round(sliceDurationSec)} 秒（對應原始錄音 ${formatSecondsToTimestamp(sliceOffsetSec)} ～ ${formatSecondsToTimestamp(sliceOffsetSec + sliceDurationSec)}）。`
      : '請完整轉錄這段會議錄音。';

  const continuityHint =
    knownSpeakers.length > 0
      ? `\n【延續前段脈絡】：前段已出現的發言人代號包含：${knownSpeakers.join('、')}。若聲音與前段相同請盡量沿用相同代號；若出現新聲音則依序往後編號。${
          previousTailLines.length > 0 ? `\n前段結尾內容供銜接參考：\n${previousTailLines.join('\n')}` : ''
        }`
      : '';

  const prompt = `請仔細聆聽這段會議錄音，從頭到尾完整產出正體中文「逐字稿」並精準區分不同「發言者」。
${durationHint}${continuityHint}

【嚴格要求】：
1. 必須完整轉錄本段音檔「從第 0 秒到結尾」的所有發言，切勿中途省略、濃縮或提前結束。
2. 依時間先後切分每一段發言，startSec 與 endSec 必須是「相對於本段音檔開頭（0 秒起算）」的準確整數秒數${
    sliceDurationSec > 0 ? `（範圍 0 ～ ${Math.ceil(sliceDurationSec)} 秒）` : ''
  }。
3. 自動辨識並區分不同聲音的發言者，以「發言人 A」、「發言人 B」、「發言人 C」等一致的代號標記（同一人的聲音必須維持同一個代號）。
4. 忠實轉錄為繁體中文（台灣公務／工程用語，例如「台9線」、「計畫」、「品質」），保留重點細節，去除無意義口頭禪。
5. 若本段音檔完全沒有人聲（例如純靜音），請回傳空的 segments 陣列。
6. 嚴格以 JSON 格式輸出 segments 陣列與 speakers 清單。`;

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
                startSec: { type: 'NUMBER', description: '該段發言相對於本音檔開頭的開始秒數' },
                endSec: { type: 'NUMBER', description: '該段發言相對於本音檔開頭的結束秒數' },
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

  const segments = normalizeSliceSegments(parsed.segments || [], sliceDurationSec, sliceOffsetSec);

  const uniqueSpeakers = Array.from(
    new Set([
      ...(parsed.speakers || []).map(s => String(s).trim()).filter(Boolean),
      ...segments.map(s => s.speakerId)
    ])
  );

  return { segments, speakers: uniqueSpeakers, usedModel };
}

/**
 * 智慧長錄音分段轉錄主流程：
 * - 自動解析錄音總長度；若超過 10 分鐘，依每 10 分鐘切片為 16kHz 單聲道 WAV 逐段上傳辨識
 * - 每完成一段立刻呼叫 onChunkComplete，讓畫面即時呈現逐字稿並支援點擊對齊播放
 * - 支援 AbortSignal 中斷（保留已完成段落）
 */
export async function transcribeAudioSmart(
  file,
  {
    modelId = DEFAULT_MODEL,
    onProgress = () => {},
    onChunkComplete = () => {},
    signal
  } = {}
) {
  throwIfAborted(signal);
  onProgress({ percent: 2, stage: '正在本機解析錄音長度與音軌（不消耗流量）...' });

  let audioBuffer = null;
  try {
    audioBuffer = await decodeAudioAtLowRate(file);
  } catch (decodeErr) {
    console.warn('Web Audio 解碼失敗，退回單檔直接上傳模式：', decodeErr);
  }

  throwIfAborted(signal);

  // 若瀏覽器無法解碼，退回單檔直接上傳模式
  if (!audioBuffer) {
    const { fileUri, mimeType } = await uploadAudioResumable(
      file,
      ({ percent, stage }) => onProgress({ percent: Math.round(percent * 0.8), stage }),
      { signal }
    );
    onProgress({ percent: 88, stage: '上傳完成，正在執行 AI 語音轉錄與發言者辨識...' });
    const result = await transcribeUploadedAudio({
      fileUri,
      mimeType,
      modelId,
      sliceIndex: 0,
      totalSlices: 1,
      sliceOffsetSec: 0,
      sliceDurationSec: 0
    });
    onProgress({ percent: 100, stage: '語音辨識完成！' });
    onChunkComplete({
      segments: result.segments,
      speakers: result.speakers,
      sliceIndex: 0,
      totalSlices: 1,
      usedModel: result.usedModel
    });
    return {
      ...result,
      totalSlices: 1,
      completedSlices: 1,
      aborted: false
    };
  }

  // 專用轉錄模型（Gemini Transcribe 1）原生支援 15 分鐘內精準字級時間軸與聲紋分離，改採 10~12 分鐘靜音切段；
  // 一般 LLM（Flash Lite / Helium）則維持 60 秒靜音切段以壓低時間漂移。
  const useDedicated = isDedicatedTranscribeModel(modelId);
  const sampleRate = audioBuffer.sampleRate;
  const slices = buildSilenceAlignedSlices(
    audioBuffer,
    useDedicated
      ? { targetSec: 660, minSec: 540, maxSec: 780 }
      : { targetSec: 60, minSec: 45, maxSec: 75 }
  );
  if (slices.length === 0) {
    audioBuffer = null;
    throw new Error('錄音檔中未偵測到明顯人聲，請確認檔案內容');
  }
  const totalSlices = slices.length;
  const baseName = (file.name || 'meeting').replace(/\.[^.]+$/, '');

  const allSegments = [];
  const speakerSet = new Set();
  let lastUsedModel = modelId;
  let completedSlices = 0;

  try {
    for (let i = 0; i < totalSlices; i++) {
      throwIfAborted(signal);

      const { startSec: sliceOffsetSec, endSec: sliceEndSec, durationSec: sliceDurationSec } = slices[i];
      const rangeLabel = `${formatSecondsToTimestamp(sliceOffsetSec)}–${formatSecondsToTimestamp(sliceEndSec)}`;
      const basePct = Math.round((i / totalSlices) * 100);

      onProgress({
        percent: Math.max(3, basePct),
        stage: `第 ${i + 1}/${totalSlices} 段（${rangeLabel}）：正在依靜音點封裝音訊...`
      });

      const startSample = Math.floor(sliceOffsetSec * sampleRate);
      const endSample = Math.min(audioBuffer.length, Math.floor(sliceEndSec * sampleRate));
      const sliceFile = encodeMonoWavSlice(
        audioBuffer,
        startSample,
        endSample,
        `${baseName}_part${i + 1}.wav`
      );

      let sliceResult = null;
      let lastSliceError = null;

      for (let attempt = 1; attempt <= MAX_SLICE_TRANSCRIBE_RETRIES; attempt++) {
        throwIfAborted(signal);
        try {
          const { fileUri, mimeType, keyIndex } = await uploadAudioResumable(
            sliceFile,
            ({ percent }) => {
              const sliceShare = 100 / totalSlices;
              const overall = Math.min(99, Math.round(basePct + (percent / 100) * sliceShare * 0.45));
              onProgress({
                percent: overall,
                stage: `第 ${i + 1}/${totalSlices} 段（${rangeLabel}）：上傳中 ${percent}%...`
              });
            },
            { signal }
          );

          const aiPct = Math.min(99, Math.round(basePct + (100 / totalSlices) * 0.6));
          onProgress({
            percent: aiPct,
            stage: `第 ${i + 1}/${totalSlices} 段（${rangeLabel}）：${useDedicated ? 'Gemini Transcribe 1 精準辨識字級時間軸與聲紋中...' : 'AI 正在辨識語音與時間軸...'}`
          });

          if (useDedicated) {
            try {
              sliceResult = await transcribeWithDedicatedEngine({
                fileUri,
                mimeType,
                keyIndex,
                modelId,
                sliceOffsetSec,
                sliceDurationSec,
                signal
              });
            } catch (dedicatedErr) {
              if (dedicatedErr.name === 'AbortError') throw dedicatedErr;
              console.warn('專用轉錄引擎異常，自動降級使用 3.5 Flash Lite：', dedicatedErr);
              sliceResult = await transcribeUploadedAudio({
                fileUri,
                mimeType,
                modelId: DEFAULT_MODEL,
                sliceIndex: i,
                totalSlices,
                sliceOffsetSec,
                sliceDurationSec,
                knownSpeakers: Array.from(speakerSet),
                previousTailLines: allSegments
                  .slice(-2)
                  .map(seg => `[${seg.timestamp}] ${seg.speakerId}：${seg.text}`)
              });
            }
          } else {
            const previousTailLines = allSegments
              .slice(-2)
              .map(seg => `[${seg.timestamp}] ${seg.speakerId}：${seg.text}`);

            sliceResult = await transcribeUploadedAudio({
              fileUri,
              mimeType,
              modelId,
              sliceIndex: i,
              totalSlices,
              sliceOffsetSec,
              sliceDurationSec,
              knownSpeakers: Array.from(speakerSet),
              previousTailLines
            });
          }
          break;
        } catch (err) {
          if (err.name === 'AbortError') throw err;
          lastSliceError = err;
          if (attempt < MAX_SLICE_TRANSCRIBE_RETRIES) {
            onProgress({
              percent: Math.max(3, basePct),
              stage: `第 ${i + 1}/${totalSlices} 段暫時異常，2 秒後自動重試（第 ${attempt + 1} 次）...`
            });
            await new Promise(resolve => setTimeout(resolve, 2000));
          }
        }
      }

      if (!sliceResult) {
        const partialErr = new Error(
          `第 ${i + 1}/${totalSlices} 段（${rangeLabel}）轉錄失敗：${lastSliceError?.message || '網路異常'}（前 ${completedSlices} 段已完成內容已保留）`
        );
        partialErr.partialSegments = [...allSegments];
        partialErr.partialSpeakers = Array.from(speakerSet);
        throw partialErr;
      }

      allSegments.push(...sliceResult.segments);
      sliceResult.speakers.forEach(sp => speakerSet.add(sp));
      lastUsedModel = sliceResult.usedModel || lastUsedModel;
      completedSlices += 1;

      const donePct = Math.round((completedSlices / totalSlices) * 100);
      onProgress({
        percent: donePct,
        stage:
          completedSlices === totalSlices
            ? `全部 ${totalSlices} 段轉錄完成！共 ${allSegments.length} 段發言`
            : `已完成第 ${completedSlices}/${totalSlices} 段（${rangeLabel}），累計 ${allSegments.length} 段發言...`
      });

      onChunkComplete({
        segments: [...allSegments],
        speakers: Array.from(speakerSet),
        sliceIndex: i,
        totalSlices,
        usedModel: lastUsedModel
      });
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      return {
        segments: allSegments,
        speakers: Array.from(speakerSet),
        usedModel: lastUsedModel,
        totalSlices,
        completedSlices,
        aborted: true
      };
    }
    throw err;
  } finally {
    // 釋放解碼後的 AudioBuffer 記憶體
    audioBuffer = null;
  }

  return {
    segments: allSegments,
    speakers: Array.from(speakerSet),
    usedModel: lastUsedModel,
    totalSlices,
    completedSlices,
    aborted: false
  };
}

export function buildTranscriptPlainText(segments, speakerMap = {}) {
  return segments
    .map(seg => {
      const displayName = (speakerMap[seg.speakerId] || '').trim() || seg.speakerId;
      return `[${seg.timestamp}] ${displayName}：${seg.text}`;
    })
    .join('\n');
}
