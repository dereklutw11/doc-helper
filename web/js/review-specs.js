/**
 * 技術文件「審查」專用模組：
 * 1. 標案招標文件／契約規範庫（Cloudflare D1 全組共用，純文字輕量化儲存）
 * 2. 50MB 以內掃描 PDF 直傳 Google Gemini Files API（8MB 分塊續傳，不佔 D1 空間）
 * 3. 制式《計畫審查意見表》互動表格與即時編輯（對應 formet/計畫審查意見表範本.doc）
 */

import { PROXY_BASE_URL } from './config.js';
import { appState } from './state.js';
import { resolveCurrentUserIdentity } from './history.js';
import { extractTextFromFileObj, validateDocFileSize } from './file-parser.js';
import { escapeHtml, showToast } from './ui-renderer.js';

let cachedSpecs = [];
let cachedRecentProjects = [];
let selectedSpecFileName = '';
const cachedSpecContents = new Map();

function buildAuthHeaders(extra = {}) {
  const headers = { ...extra };
  if (appState.currentUserEmail) {
    headers['X-User-Email'] = appState.currentUserEmail;
  }
  return headers;
}

export async function loadTenderSpecsList() {
  await resolveCurrentUserIdentity();
  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/specs`, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    if (!res.ok) return;
    const data = await res.json();
    cachedSpecs = Array.isArray(data.specs) ? data.specs : [];
    cachedRecentProjects = Array.isArray(data.recentProjects) ? data.recentProjects : [];
    renderTenderSpecsSelector();
    populateSpecProjectDropdown();
  } catch {
    // silent fallback
  }
}

export function renderTenderSpecsSelector() {
  const listEl = document.getElementById('tender-specs-list');
  const countEl = document.getElementById('tender-specs-count');
  if (countEl) {
    countEl.textContent =
      appState.selectedSpecIds.length > 0
        ? `已套用 ${appState.selectedSpecIds.length} 份`
        : `${cachedSpecs.length} 份可用`;
  }
  if (!listEl) return;

  if (cachedSpecs.length === 0) {
    listEl.innerHTML = `<div class="text-[11px] text-stone-400 py-2 text-center">尚無儲存的標案招標規範，點擊右上角「+ 上傳規範」建立後，全組皆可直接勾選套用。</div>`;
    return;
  }

  const isAdmin = appState.projectAccess?.role === 'admin';
  const myEmail = (appState.currentUserEmail || '').toLowerCase();

  listEl.innerHTML = cachedSpecs
    .map(sp => {
      const checked = appState.selectedSpecIds.includes(sp.id) ? 'checked' : '';
      const canDel = isAdmin || (myEmail && sp.uploadedBy && sp.uploadedBy.toLowerCase() === myEmail);
      const kb = Math.max(1, Math.round((sp.charCount || 0) / 1000));
      const ver = Math.max(1, Number(sp.version || 1));
      const ts = sp.updatedAt ? new Date(sp.updatedAt).toLocaleString('zh-TW', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      return `
        <div class="flex items-center justify-between gap-2 px-2 py-1.5 rounded-md bg-white dark:bg-stone-900 border border-stone-200/80 dark:border-stone-700 text-[11px]">
          <label class="flex items-center gap-1.5 min-w-0 flex-1 cursor-pointer">
            <input type="checkbox" data-spec-toggle="${sp.id}" ${checked} class="accent-brand-600 rounded shrink-0" />
            <span class="px-1.5 py-0.5 rounded bg-brand-50 dark:bg-brand-900/40 text-brand-700 dark:text-brand-400 font-mono text-[10px] font-semibold shrink-0">${escapeHtml(sp.projectTag)}</span>
            <span class="truncate text-stone-700 dark:text-stone-200 font-medium" title="${escapeHtml(sp.title)}">${escapeHtml(sp.title)}</span>
            <span class="px-1 py-0.2 rounded bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 font-mono text-[9px] shrink-0">v${ver}</span>
            <span class="text-[10px] text-stone-400 font-mono shrink-0" title="字數 ${kb}K，最後更新 ${ts}">${ts}</span>
          </label>
          ${
            canDel
              ? `<button type="button" data-spec-delete="${sp.id}" class="text-stone-400 hover:text-rose-600 dark:hover:text-rose-400 px-1 shrink-0" title="刪除此規範">✕</button>`
              : ''
          }
        </div>
      `;
    })
    .join('');
}

export async function getSelectedTenderSpecsText() {
  if (!appState.selectedSpecIds || appState.selectedSpecIds.length === 0) return '';
  const blocks = [];
  for (const id of appState.selectedSpecIds) {
    let spec = cachedSpecContents.get(id);
    if (!spec) {
      try {
        const res = await fetch(`${PROXY_BASE_URL}/api/specs/${id}`, {
          method: 'GET',
          headers: buildAuthHeaders({ Accept: 'application/json' })
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.spec) {
            spec = data.spec;
            cachedSpecContents.set(id, spec);
          }
        }
      } catch {
        // ignore single fetch failure
      }
    }
    if (spec?.contentText) {
      blocks.push(
        `【標案招標規範／契約依據：${spec.projectTag} — ${spec.title}】\n${spec.contentText.slice(0, 60000)}`
      );
    }
  }
  return blocks.join('\n\n');
}

/**
 * 50MB 以內掃描／大檔 PDF 分塊續傳至 Google Gemini Files API（不佔 D1 空間、48 小時自動清除）
 */
export async function uploadPdfToGeminiFilesApi(file, onProgress) {
  const report = (pct, text) => {
    if (typeof onProgress === 'function') onProgress(pct, text);
  };

  report(5, '正在建立安全傳輸通道（Google Files API）...');
  const initRes = await fetch(`${PROXY_BASE_URL}/api/audio/init`, {
    method: 'POST',
    headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      fileSize: file.size,
      mimeType: 'application/pdf',
      fileName: file.name || 'technical-doc.pdf'
    })
  });
  const initData = await initRes.json();
  if (!initRes.ok || !initData.uploadUrl) {
    throw new Error(initData?.error || '無法初始化 PDF 雲端暫存上傳');
  }

  const chunkSize = Math.min(8 * 1024 * 1024, Math.max(256 * 1024, Number(initData.chunkGranularity) || 8 * 1024 * 1024));
  let offset = 0;
  let uploadedFileMeta = null;

  while (offset < file.size) {
    const end = Math.min(offset + chunkSize, file.size);
    const isFinal = end >= file.size;
    const blob = file.slice(offset, end);
    const pct = Math.min(85, Math.round(10 + (end / file.size) * 75));
    report(pct, `正在上傳 PDF 至 AI 暫存空間（${(end / (1024 * 1024)).toFixed(1)} / ${(file.size / (1024 * 1024)).toFixed(1)} MB）...`);

    const chunkRes = await fetch(`${PROXY_BASE_URL}/api/audio/chunk`, {
      method: 'POST',
      headers: buildAuthHeaders({
        'X-Upload-Url': initData.uploadUrl,
        'X-Upload-Offset': String(offset),
        'X-Upload-Command': isFinal ? 'upload, finalize' : 'upload'
      }),
      body: blob
    });
    const chunkData = await chunkRes.json();
    if (!chunkRes.ok) {
      throw new Error(chunkData?.error || 'PDF 分塊上傳失敗，請重試');
    }
    if (isFinal) {
      uploadedFileMeta = chunkData?.file || chunkData;
    }
    offset = end;
  }

  if (!uploadedFileMeta?.uri) {
    throw new Error('Google Files API 未回傳檔案 URI');
  }

  // 等待 Google 轉為 ACTIVE 狀態
  report(90, '正在等待 AI 解析 PDF 頁面...');
  const fileNameId = uploadedFileMeta.name;
  for (let i = 0; i < 20; i++) {
    if (uploadedFileMeta.state === 'ACTIVE') break;
    await new Promise(r => setTimeout(r, 1500));
    const stRes = await fetch(`${PROXY_BASE_URL}/api/audio/status`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fileName: fileNameId, keyIndex: initData.keyIndex || 0 })
    });
    if (stRes.ok) {
      const stData = await stRes.json();
      if (stData?.state === 'ACTIVE') {
        uploadedFileMeta.state = 'ACTIVE';
        break;
      }
      if (stData?.state === 'FAILED') {
        throw new Error('PDF 檔案解析失敗，請確認 PDF 未加密損毀');
      }
    }
  }

  report(100, 'PDF 已就緒，正在執行專業工程審查...');
  return {
    fileUri: uploadedFileMeta.uri,
    mimeType: 'application/pdf',
    name: file.name
  };
}

/**
 * 渲染右側互動式《計畫審查意見表》（完全對齊 formet/計畫審查意見表範本.doc）
 */
export function renderReviewSheetEditor(reviewSheet) {
  const box = document.getElementById('review-sheet-editor-container');
  const improvedBox = document.getElementById('improved-text-box');
  if (!box) return;

  if (appState.currentMode !== 'review' || !reviewSheet) {
    box.classList.add('hidden');
    box.innerHTML = '';
    improvedBox?.classList.remove('hidden');
    return;
  }

  improvedBox?.classList.add('hidden');
  box.classList.remove('hidden');

  const todayRoc = (() => {
    const d = new Date();
    return `${d.getFullYear() - 1911}年${d.getMonth() + 1}月${d.getDate()}日`;
  })();

  const sheet = {
    submitDate: reviewSheet.submitDate || todayRoc,
    submitVersion: reviewSheet.submitVersion || '第1版',
    projectName: reviewSheet.projectName || '',
    agencyName: reviewSheet.agencyName || '',
    supervisorUnit: reviewSheet.supervisorUnit || '台灣世曦工程顧問股份有限公司',
    contractorName: reviewSheet.contractorName || '',
    reviewItem: reviewSheet.reviewItem || '技術文件審查',
    items: Array.isArray(reviewSheet.items) ? reviewSheet.items : []
  };

  if (appState.lastAuditResult) {
    appState.lastAuditResult.reviewSheet = sheet;
  }

  const rowsHtml =
    sheet.items.length > 0
      ? sheet.items
          .map(
            (item, idx) => `
          <tr data-review-row="${idx}" class="align-top border-b border-stone-200 dark:border-stone-800">
            <td class="p-2 text-center font-mono text-xs text-stone-600 dark:text-stone-300 w-12">${idx + 1}</td>
            <td class="p-1.5 w-32">
              <input type="text" data-review-field="pageRef" data-idx="${idx}" value="${escapeHtml(item.pageRef || '')}" placeholder="例：P.12 / 表3-1" class="w-full px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs font-mono" />
            </td>
            <td class="p-1.5">
              <textarea rows="2" data-review-field="comment" data-idx="${idx}" class="w-full px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs leading-relaxed resize-y">${escapeHtml(item.comment || '')}</textarea>
            </td>
            <td class="p-1.5 w-28">
              <input type="text" data-review-field="remark" data-idx="${idx}" value="${escapeHtml(item.remark || '')}" placeholder="重大/一般" class="w-full px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
            </td>
            <td class="p-1.5 w-8 text-center">
              <button type="button" data-review-del="${idx}" class="text-stone-400 hover:text-rose-600 text-xs" title="刪除此列">✕</button>
            </td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="5" class="p-6 text-center text-xs text-stone-400">尚無審查意見，可點擊下方「+ 新增一筆意見」手動補充</td></tr>`;

  box.innerHTML = `
    <div class="rounded-lg border border-stone-200 dark:border-stone-800 bg-stone-50/60 dark:bg-stone-950/40 p-3.5 space-y-3">
      <div class="flex items-center justify-between flex-wrap gap-2">
        <span class="text-xs font-bold text-stone-800 dark:text-stone-100">計畫審查意見表（可直接編輯各欄，匯出 Word／PDF 自動套用貴組制式範本）</span>
        <button type="button" id="btn-add-review-row" class="px-2.5 py-1 rounded-md bg-brand-600 hover:bg-brand-700 text-white text-[11px] font-semibold transition">+ 新增一筆意見</button>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
        <label class="flex flex-col gap-0.5">
          <span class="text-[10px] text-stone-500">工程名稱</span>
          <input type="text" data-sheet-meta="projectName" value="${escapeHtml(sheet.projectName)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-[10px] text-stone-500">主辦機關</span>
          <input type="text" data-sheet-meta="agencyName" value="${escapeHtml(sheet.agencyName)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-[10px] text-stone-500">監造單位</span>
          <input type="text" data-sheet-meta="supervisorUnit" value="${escapeHtml(sheet.supervisorUnit)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-[10px] text-stone-500">承攬廠商</span>
          <input type="text" data-sheet-meta="contractorName" value="${escapeHtml(sheet.contractorName)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-[10px] text-stone-500">審查項目</span>
          <input type="text" data-sheet-meta="reviewItem" value="${escapeHtml(sheet.reviewItem)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
        </label>
        <div class="grid grid-cols-2 gap-1.5">
          <label class="flex flex-col gap-0.5">
            <span class="text-[10px] text-stone-500">送審日期</span>
            <input type="text" data-sheet-meta="submitDate" value="${escapeHtml(sheet.submitDate)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
          </label>
          <label class="flex flex-col gap-0.5">
            <span class="text-[10px] text-stone-500">送審版次</span>
            <input type="text" data-sheet-meta="submitVersion" value="${escapeHtml(sheet.submitVersion)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
          </label>
        </div>
      </div>

      <div class="overflow-x-auto rounded-lg border border-stone-200 dark:border-stone-800 bg-white dark:bg-stone-900">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="bg-stone-100/90 dark:bg-stone-800/80 border-b border-stone-200 dark:border-stone-700 text-[11px] text-stone-600 dark:text-stone-300">
              <th class="py-2 px-2 text-center w-12">序號</th>
              <th class="py-2 px-2 w-32">頁碼或圖表編號</th>
              <th class="py-2 px-2">審查意見</th>
              <th class="py-2 px-2 w-28">備註</th>
              <th class="py-2 px-1 w-8"></th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    </div>
  `;

  box.querySelectorAll('[data-sheet-meta]').forEach(el => {
    el.addEventListener('input', () => {
      const k = el.dataset.sheetMeta;
      sheet[k] = el.value;
    });
  });
  box.querySelectorAll('[data-review-field]').forEach(el => {
    el.addEventListener('input', () => {
      const idx = Number(el.dataset.idx);
      const field = el.dataset.reviewField;
      if (sheet.items[idx]) sheet.items[idx][field] = el.value;
    });
  });
  box.querySelectorAll('[data-review-del]').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.reviewDel);
      sheet.items.splice(idx, 1);
      renderReviewSheetEditor(sheet);
    });
  });
  document.getElementById('btn-add-review-row')?.addEventListener('click', () => {
    sheet.items.push({ seq: sheet.items.length + 1, pageRef: '', comment: '', remark: '' });
    renderReviewSheetEditor(sheet);
  });
}

function findSimilarProjectTags(input) {
  const clean = String(input || '').replace(/\s+/g, '').toLowerCase();
  if (clean.length < 2) return [];
  const allTags = Array.from(new Set(cachedSpecs.map(s => s.projectTag).filter(Boolean)));
  const numMatch = clean.match(/\d{4,6}/);
  const inputNum = numMatch ? numMatch[0] : '';

  return allTags.filter(tag => {
    const tClean = tag.replace(/\s+/g, '').toLowerCase();
    if (tClean === clean) return false;
    if (inputNum && tClean.includes(inputNum)) return true;
    if (tClean.includes(clean) || clean.includes(tClean)) return true;
    // 2-gram overlap check for Chinese project names
    const grams = new Set();
    for (let i = 0; i < clean.length - 1; i++) grams.add(clean.slice(i, i + 2));
    let hit = 0;
    for (const g of grams) {
      if (tClean.includes(g)) hit += 1;
    }
    return grams.size > 0 && hit / grams.size >= 0.5;
  });
}

function renderExistingProjectFiles(projectTag) {
  const box = document.getElementById('spec-existing-files-box');
  if (!box) return;
  const tag = String(projectTag || '').trim();
  if (!tag || tag === '__new__') {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const files = cachedSpecs.filter(s => s.projectTag === tag);
  box.classList.remove('hidden');
  if (files.length === 0) {
    box.innerHTML = `<div class="text-[11px] text-stone-400">此標案目前尚未上傳任何規範文件。</div>`;
    return;
  }
  box.innerHTML = `
    <div class="text-[11px] font-semibold text-stone-700 dark:text-stone-200 mb-1">「${escapeHtml(tag)}」目前已上傳文件（共 ${files.length} 份，上傳同名將自動升版）：</div>
    <div class="space-y-1 max-h-28 overflow-y-auto custom-scrollbar">
      ${files
        .map(f => {
          const ts = f.updatedAt ? new Date(f.updatedAt).toLocaleString('zh-TW', { hour12: false }) : '';
          return `<div class="flex items-center justify-between gap-2 text-[11px] bg-white dark:bg-stone-900 px-2 py-1 rounded border border-stone-200/70 dark:border-stone-700">
            <span class="truncate text-stone-700 dark:text-stone-200">${escapeHtml(f.title)}</span>
            <span class="shrink-0 font-mono text-[10px] text-stone-500">
              <span class="px-1 py-0.2 rounded bg-brand-50 dark:bg-brand-900/40 text-brand-700 dark:text-brand-400 font-semibold mr-1">v${Math.max(1, Number(f.version || 1))}</span>${escapeHtml(ts)}
            </span>
          </div>`;
        })
        .join('')}
    </div>
  `;
}

function populateSpecProjectDropdown() {
  const sel = document.getElementById('spec-project-select');
  if (!sel) return;
  const prevVal = sel.value;
  const options = [
    '<option value="__new__">＋ 新增標案名稱...</option>',
    ...cachedRecentProjects.slice(0, 10).map(
      tag => `<option value="${escapeHtml(tag)}">${escapeHtml(tag)}</option>`
    )
  ];
  sel.innerHTML = options.join('');
  if (prevVal && cachedRecentProjects.includes(prevVal)) {
    sel.value = prevVal;
  } else if (cachedRecentProjects.length > 0 && !prevVal) {
    sel.value = cachedRecentProjects[0];
  }
  syncSpecProjectInputUI();
}

function syncSpecProjectInputUI() {
  const sel = document.getElementById('spec-project-select');
  const customWrap = document.getElementById('spec-project-custom-wrap');
  const customInput = document.getElementById('spec-project-custom-input');
  const warnBox = document.getElementById('spec-similar-warning');
  if (!sel) return;
  const isNew = sel.value === '__new__';
  customWrap?.classList.toggle('hidden', !isNew);
  if (customInput) customInput.required = isNew;
  if (!isNew) {
    warnBox?.classList.add('hidden');
    renderExistingProjectFiles(sel.value);
  } else {
    renderExistingProjectFiles(customInput?.value || '');
  }
}

export function bindTenderSpecsEvents() {
  document.getElementById('tender-specs-list')?.addEventListener('change', e => {
    const cb = e.target.closest('[data-spec-toggle]');
    if (!cb) return;
    const id = Number(cb.dataset.specToggle);
    if (cb.checked) {
      if (!appState.selectedSpecIds.includes(id)) appState.selectedSpecIds.push(id);
    } else {
      appState.selectedSpecIds = appState.selectedSpecIds.filter(x => x !== id);
    }
    renderTenderSpecsSelector();
  });

  document.getElementById('tender-specs-list')?.addEventListener('click', async e => {
    const delBtn = e.target.closest('[data-spec-delete]');
    if (!delBtn) return;
    const id = Number(delBtn.dataset.specDelete);
    if (!window.confirm('確定要從雲端標案規範庫刪除此份規範嗎？')) return;
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/specs/${id}`, {
        method: 'DELETE',
        headers: buildAuthHeaders()
      });
      if (res.ok) {
        appState.selectedSpecIds = appState.selectedSpecIds.filter(x => x !== id);
        cachedSpecContents.delete(id);
        showToast('已刪除標案規範');
        await loadTenderSpecsList();
      } else {
        const d = await res.json();
        showToast(d?.error || '刪除失敗');
      }
    } catch {
      showToast('刪除失敗，請檢查網路');
    }
  });

  const modal = document.getElementById('modal-add-spec');
  const specFileDropzone = document.getElementById('spec-file-dropzone');
  const specFileDropzoneLabel = document.getElementById('spec-file-dropzone-label');
  const DEFAULT_DROPZONE_TEXT = '點擊或拖曳 PDF / Word (.docx) / 文字檔自動擷取條文（單檔上限 50MB）';
  const DRAG_HIGHLIGHT_CLASSES = ['border-brand-600', 'bg-brand-100/60', 'dark:bg-brand-900/40', 'ring-2', 'ring-brand-500/40'];
  const resetSpecFileState = () => {
    selectedSpecFileName = '';
    if (specFileDropzoneLabel) specFileDropzoneLabel.textContent = DEFAULT_DROPZONE_TEXT;
    specFileDropzone?.classList.remove(...DRAG_HIGHLIGHT_CLASSES);
  };
  const closeModal = () => {
    resetSpecFileState();
    modal?.classList.add('hidden');
  };
  document.getElementById('btn-open-add-spec')?.addEventListener('click', async e => {
    e.preventDefault();
    e.stopPropagation();
    resetSpecFileState();
    await loadTenderSpecsList();
    modal?.classList.remove('hidden');
  });
  document.getElementById('btn-close-add-spec')?.addEventListener('click', closeModal);
  document.getElementById('btn-cancel-add-spec')?.addEventListener('click', closeModal);
  modal?.addEventListener('click', e => {
    if (e.target === modal) closeModal();
  });

  document.getElementById('spec-project-select')?.addEventListener('change', syncSpecProjectInputUI);
  document.getElementById('spec-project-custom-input')?.addEventListener('input', e => {
    const val = e.target.value.trim();
    renderExistingProjectFiles(val);
    const warnBox = document.getElementById('spec-similar-warning');
    if (!warnBox) return;
    const matches = findSimilarProjectTags(val);
    if (matches.length > 0) {
      warnBox.classList.remove('hidden');
      warnBox.innerHTML = `
        <span>⚠ 偵測到系統已有類似標案名稱（避免同案異名），點擊直接沿用：</span>
        <div class="flex flex-wrap gap-1 mt-1">
          ${matches
            .slice(0, 5)
            .map(
              m =>
                `<button type="button" data-use-similar-tag="${escapeHtml(m)}" class="px-2 py-0.5 rounded bg-amber-200/80 dark:bg-amber-900/70 hover:bg-amber-300 text-amber-950 dark:text-amber-100 font-semibold text-[11px] transition">${escapeHtml(m)}</button>`
            )
            .join('')}
        </div>
      `;
    } else {
      warnBox.classList.add('hidden');
      warnBox.innerHTML = '';
    }
  });
  document.getElementById('spec-similar-warning')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-use-similar-tag]');
    if (!btn) return;
    const tag = btn.dataset.useSimilarTag;
    const sel = document.getElementById('spec-project-select');
    if (sel) {
      if (![...sel.options].some(o => o.value === tag)) {
        const opt = document.createElement('option');
        opt.value = tag;
        opt.textContent = tag;
        sel.appendChild(opt);
      }
      sel.value = tag;
      syncSpecProjectInputUI();
      showToast(`已切換沿用既有標案「${tag}」`);
    }
  });

  const specFileInput = document.getElementById('spec-file-input');
  async function handleSpecFileSelection(file) {
    if (!file) return false;
    if (!/\.(pdf|docx|txt)$/i.test(file.name)) {
      showToast('僅支援 .pdf、.docx、.txt 檔案');
      return false;
    }
    const check = validateDocFileSize(file);
    if (!check.ok) {
      showToast(check.message);
      return false;
    }
    selectedSpecFileName = file.name;
    if (specFileDropzoneLabel) {
      specFileDropzoneLabel.textContent = `已選取：${file.name}（解析中...）`;
    }
    showToast(`正在解析規範檔案「${file.name}」文字內容...`);
    try {
      const text = await extractTextFromFileObj(file);
      const titleInput = document.getElementById('spec-title-input');
      const textInput = document.getElementById('spec-content-input');
      if (titleInput && !titleInput.value.trim()) {
        titleInput.value = file.name.replace(/\.[^.]+$/, '');
      }
      if (textInput) textInput.value = text;
      if (specFileDropzoneLabel) {
        specFileDropzoneLabel.textContent = `已擷取：${file.name}（${text.length.toLocaleString('zh-TW')} 字）`;
      }
      showToast(`已擷取 ${text.length.toLocaleString('zh-TW')} 字，可按下儲存加入標案規範庫！`);
      return true;
    } catch (err) {
      selectedSpecFileName = '';
      if (specFileDropzoneLabel) specFileDropzoneLabel.textContent = DEFAULT_DROPZONE_TEXT;
      showToast(`解析規範檔案失敗：${err?.message || '請確認檔案格式'}`);
      return false;
    }
  }

  specFileInput?.addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    const ok = await handleSpecFileSelection(file);
    if (!ok) e.target.value = '';
  });

  if (specFileDropzone) {
    ['dragenter', 'dragover'].forEach(evtName => {
      specFileDropzone.addEventListener(evtName, e => {
        e.preventDefault();
        e.stopPropagation();
        specFileDropzone.classList.add(...DRAG_HIGHLIGHT_CLASSES);
        if (specFileDropzoneLabel && !selectedSpecFileName) {
          specFileDropzoneLabel.textContent = '放開以上傳檔案';
        }
      });
    });
    specFileDropzone.addEventListener('dragleave', e => {
      e.preventDefault();
      e.stopPropagation();
      if (!specFileDropzone.contains(e.relatedTarget)) {
        specFileDropzone.classList.remove(...DRAG_HIGHLIGHT_CLASSES);
        if (specFileDropzoneLabel && !selectedSpecFileName) {
          specFileDropzoneLabel.textContent = DEFAULT_DROPZONE_TEXT;
        }
      }
    });
    specFileDropzone.addEventListener('drop', async e => {
      e.preventDefault();
      e.stopPropagation();
      specFileDropzone.classList.remove(...DRAG_HIGHLIGHT_CLASSES);
      const file = e.dataTransfer?.files?.[0];
      if (!file) {
        if (specFileDropzoneLabel && !selectedSpecFileName) {
          specFileDropzoneLabel.textContent = DEFAULT_DROPZONE_TEXT;
        }
        return;
      }
      await handleSpecFileSelection(file);
    });
  }

  document.getElementById('form-add-spec')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const selVal = String(document.getElementById('spec-project-select')?.value || '__new__');
    const projectTag =
      selVal === '__new__'
        ? String(document.getElementById('spec-project-custom-input')?.value || '').trim()
        : selVal.trim();
    const title = String(fd.get('title') || '').trim();
    const contentText = String(fd.get('contentText') || '').trim();
    const fileName = selectedSpecFileName || specFileInput?.files?.[0]?.name || '';
    if (!projectTag || !title || !contentText) {
      showToast('請完整填寫標案名稱／編號、規範標題與內容');
      return;
    }
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/specs`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ projectTag, title, fileName, contentText })
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '儲存規範失敗');
        return;
      }
      e.target.reset();
      resetSpecFileState();
      closeModal();
      if (data?.spec?.id && !appState.selectedSpecIds.includes(data.spec.id)) {
        appState.selectedSpecIds.push(data.spec.id);
      }
      cachedSpecContents.delete(data?.spec?.id);
      showToast(
        data?.isVersionUpdate
          ? `已更新「${projectTag} — ${title}」至 v${data.spec.version} 並自動勾選套用！`
          : `已新增標案規範「${projectTag} — ${title} (v1)」並自動勾選套用！`
      );
      await loadTenderSpecsList();
    } catch {
      showToast('儲存規範失敗，請檢查網路');
    }
  });
}
