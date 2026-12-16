/**
 * 共享歷史紀錄與自動分類模組
 * - 優先連線 Cloudflare Worker D1 (/api/history) 實現跨同仁共享紀錄庫
 * - 若 D1 尚未綁定或離線，自動降級為瀏覽器 localStorage 暫存，確保功能立即可用
 */

import { PROXY_BASE_URL, STORAGE_KEYS } from './config.js';
import { appState } from './state.js';

const MAX_LOCAL_RECORDS = 50;

export async function resolveCurrentUserIdentity() {
  if (appState.currentUserEmail) return appState.currentUserEmail;
  try {
    const res = await fetch('/cdn-cgi/access/get-identity', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    });
    if (res.ok) {
      const data = await res.json();
      const email = String(data?.email || '').trim().toLowerCase();
      if (email) {
        appState.currentUserEmail = email;
        return email;
      }
    }
  } catch {
    // 非 Zero Trust 環境（如本機預覽）時忽略
  }
  return '';
}

function buildHistoryHeaders(extra = {}) {
  const headers = { ...extra };
  if (appState.currentUserEmail) {
    headers['X-User-Email'] = appState.currentUserEmail;
  }
  return headers;
}

export function extractCategoriesFromResult(result) {
  const tags = new Set();
  if (!result) return ['合規通過'];

  if (
    (Array.isArray(result.securityAlerts) && result.securityAlerts.length > 0) ||
    (Array.isArray(result.imageAnomalies) && result.imageAnomalies.length > 0)
  ) {
    tags.add('國安與視覺告警');
  }

  if (result._missingAttachment) {
    tags.add('附件漏傳');
  }

  const allText = [
    ...(result.typos || []).map(t => `${t.errorCategory || ''} ${t.original || ''} ${t.suggested || ''}`),
    ...(result.issues || []).map(i => `${i.category || ''} ${i.comment || ''}`)
  ].join(' ');

  if (/簡體|大陸|中國用語|質量|項目|激活|視頻/.test(allText)) {
    tags.add('簡體與大陸用語');
  }
  if (/統一用字|計畫|紀錄|公布|身分|澈底|省道|台\d+線/.test(allText)) {
    tags.add('法律統一用字');
  }
  if ((Array.isArray(result.typos) && result.typos.length > 0) || /錯字|錯別字|同音|誤用/.test(allText)) {
    tags.add('錯別字與語境誤用');
  }
  if (Array.isArray(result.issues) && result.issues.length > 0 && tags.size === 0) {
    tags.add('體例與用語');
  }

  if (tags.size === 0) {
    tags.add('合規通過');
  }

  return Array.from(tags);
}

export function buildRecordTitle(rawText, fallbackName) {
  const firstLine = (rawText || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(Boolean);
  if (firstLine) {
    return firstLine.length > 36 ? `${firstLine.slice(0, 36)}...` : firstLine;
  }
  if (fallbackName) {
    return `圖檔／檔案：${fallbackName}`;
  }
  return 'AI 內容檢核紀錄';
}

function readLocalHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.LOCAL_HISTORY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalHistory(items) {
  try {
    localStorage.setItem(STORAGE_KEYS.LOCAL_HISTORY, JSON.stringify(items.slice(0, MAX_LOCAL_RECORDS)));
  } catch {
    // 忽略容量上限錯誤
  }
}

function filterLocalHistory(items, { mode, category, keyword }) {
  const kw = (keyword || '').trim().toLowerCase();
  return items.filter(item => {
    if (mode && mode !== 'all' && item.mode !== mode) return false;
    if (category && category !== 'all' && !(item.categories || []).includes(category)) return false;
    if (kw) {
      const hay = `${item.title || ''} ${item.inputSummary || ''} ${(item.categories || []).join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
}

export async function loadHistoryList(filter = appState.historyFilter) {
  await resolveCurrentUserIdentity();
  const params = new URLSearchParams();
  if (filter.mode && filter.mode !== 'all') params.set('mode', filter.mode);
  if (filter.category && filter.category !== 'all') params.set('category', filter.category);
  if (filter.keyword && filter.keyword.trim()) params.set('q', filter.keyword.trim());
  params.set('limit', '50');

  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/history?${params.toString()}`, {
      method: 'GET',
      headers: buildHistoryHeaders({ Accept: 'application/json' })
    });

    if (res.ok) {
      const data = await res.json();
      appState.historyStorage = 'd1';
      appState.historyItems = Array.isArray(data.items) ? data.items : [];
      return { items: appState.historyItems, storage: 'd1' };
    }
  } catch {
    // 無法連線或 D1 未啟用時優雅降級至本機紀錄
  }

  appState.historyStorage = 'local';
  const localAll = readLocalHistory();
  appState.historyItems = filterLocalHistory(localAll, filter);
  return { items: appState.historyItems, storage: 'local' };
}

export async function saveHistoryRecord({ mode, title, inputSummary, modelUsed, result }) {
  await resolveCurrentUserIdentity();
  const categories = extractCategoriesFromResult(result);
  const payload = {
    mode,
    title,
    inputSummary: (inputSummary || '').slice(0, 300),
    categories,
    score: typeof result.score === 'number' ? result.score : 85,
    status: result.status || '已完成',
    modelUsed: modelUsed || '',
    result
  };

  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/history`, {
      method: 'POST',
      headers: buildHistoryHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      const created = await res.json();
      appState.historyStorage = 'd1';
      return { record: created, storage: 'd1' };
    }
  } catch {
    // 降級寫入本機
  }

  const localRecord = {
    id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ...payload,
    authorEmail: 'local-browser',
    createdAt: new Date().toISOString()
  };
  const existing = readLocalHistory();
  writeLocalHistory([localRecord, ...existing]);
  appState.historyStorage = 'local';
  return { record: localRecord, storage: 'local' };
}

export async function fetchHistoryDetail(id) {
  await resolveCurrentUserIdentity();
  if (appState.historyStorage === 'd1' && !String(id).startsWith('local-')) {
    const res = await fetch(`${PROXY_BASE_URL}/api/history/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: buildHistoryHeaders({ Accept: 'application/json' })
    });
    if (res.ok) {
      return await res.json();
    }
  }

  const localAll = readLocalHistory();
  return localAll.find(item => item.id === id) || null;
}

export async function removeHistoryRecord(id) {
  await resolveCurrentUserIdentity();
  if (appState.historyStorage === 'd1' && !String(id).startsWith('local-')) {
    const res = await fetch(`${PROXY_BASE_URL}/api/history/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: buildHistoryHeaders()
    });
    if (res.ok) return true;
  }

  const localAll = readLocalHistory().filter(item => item.id !== id);
  writeLocalHistory(localAll);
  return true;
}
