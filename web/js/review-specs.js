/**
 * 技術文件「審查」專用模組：
 * 1. 標案招標文件／契約規範庫（Cloudflare D1 全組共用，純文字輕量化儲存）
 *    - 支援「先搜尋選標案（預設最新 10 件）→ 再勾選該案規範」與跨標案加選
 *    - 顯示版次、文件日期、上傳時間、上傳者中文姓名，並提供歷次版本紀錄檢視
 *    - 上傳前自動偵測內容完全重複／疑似更舊版次（跳出對照警示，使用者仍可強制確認上傳）
 *    - 支援拖曳上傳、ODF (.odt/.ods/.odp) 解析與內嵌圖片 AI OCR
 * 2. 50MB 以內掃描 PDF 直傳 Google Gemini Files API（8MB 分塊續傳，不佔 D1 空間）
 * 3. 制式《計畫審查意見表》互動表格與即時編輯（對應 formet/計畫審查意見表範本.doc）
 */

import { DEFAULT_MODEL, PROXY_BASE_URL, STORAGE_KEYS } from './config.js';
import { appState } from './state.js';
import { resolveCurrentUserIdentity } from './history.js';
import { buildAuthHeaders } from './auth-client.js';
import { buildBaselineExtractionPayload, requestCloudAiProxy } from './api-client.js';
import {
  OFFICE_IMAGE_OCR_EXTS,
  extractEmbeddedImagesFromOfficeFile,
  extractTextFromFileObj,
  formatSkippedImagesNote,
  isImageFile,
  isPdfFile,
  ocrEmbeddedImages,
  ocrScannedPdfViaGemini,
  ocrSingleImageFile,
  updateTextWithSkippedImagesNote,
  validateDocFileSize
} from './file-parser.js';
import { escapeHtml, showToast } from './ui-renderer.js';

const LAST_SPEC_PROJECT_KEY = 'DOC_CHECKER_LAST_SPEC_PROJECT';
const SPEC_FILE_ACCEPT_REGEX = /\.(pdf|docx|xlsx|pptx|odt|ods|odp|txt|png|jpe?g|webp|bmp)$/i;

let cachedSpecs = [];
let cachedRecentProjects = [];
let cachedAllProjects = [];
let cachedBaselines = {};
let activeSpecProjectTag = '';
let isSpecListExpanded = false;
let autoSelectedProjectTag = '';
let selectedSpecFileName = '';
let pendingSkippedSpecImages = [];
let pendingSpecTinyCount = 0;
let pendingConflictPayload = null;
const cachedSpecContents = new Map();

function loadLastSpecProject() {
  try {
    return localStorage.getItem(LAST_SPEC_PROJECT_KEY) || '';
  } catch {
    return '';
  }
}

function saveLastSpecProject(tag) {
  try {
    if (tag) localStorage.setItem(LAST_SPEC_PROJECT_KEY, tag);
  } catch {
    // ignore storage errors
  }
}

function formatSpecTimestamp(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('zh-TW', {
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatShortTimestamp(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('zh-TW', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function getOrderedProjectsForDropdown() {
  const byTag = new Map();
  for (const p of cachedAllProjects) {
    if (p?.projectTag) byTag.set(p.projectTag, p);
  }
  if (byTag.size === 0) {
    for (const sp of cachedSpecs) {
      if (!sp.projectTag) continue;
      if (!byTag.has(sp.projectTag)) {
        byTag.set(sp.projectTag, { projectTag: sp.projectTag, count: 1, lastUpdatedAt: sp.updatedAt || sp.createdAt || '' });
      } else {
        byTag.get(sp.projectTag).count += 1;
      }
    }
  }
  const sorted = Array.from(byTag.values()).sort((a, b) =>
    String(b.lastUpdatedAt).localeCompare(String(a.lastUpdatedAt))
  );
  const lastTag = loadLastSpecProject();
  if (lastTag && byTag.has(lastTag)) {
    const idx = sorted.findIndex(x => x.projectTag === lastTag);
    if (idx > 0) {
      const [picked] = sorted.splice(idx, 1);
      sorted.unshift(picked);
    }
  }
  return sorted;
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
    cachedAllProjects = Array.isArray(data.allProjects) ? data.allProjects : [];
    cachedBaselines = data.baselines && typeof data.baselines === 'object' ? data.baselines : {};

    const ordered = getOrderedProjectsForDropdown();
    const availableTags = new Set(ordered.map(p => p.projectTag));
    // 每次進入審查分頁預設「未選擇標案（通案模式）」，避免張冠李戴套錯前案規範
    if (activeSpecProjectTag && !availableTags.has(activeSpecProjectTag)) {
      activeSpecProjectTag = '';
      autoSelectedProjectTag = '';
    }

    renderTenderSpecsSelector();
    populateSpecProjectDropdown();
  } catch {
    // silent fallback
  }
}

function renderSelectedSpecPills() {
  const pillsEl = document.getElementById('tender-specs-selected-pills');
  if (!pillsEl) return;
  const selectedIds = appState.selectedSpecIds || [];
  if (selectedIds.length === 0) {
    pillsEl.classList.add('hidden');
    pillsEl.innerHTML = '';
    return;
  }
  const specById = new Map(cachedSpecs.map(s => [s.id, s]));
  // 僅顯示跨標案額外加選的標籤，避免目前標案預設全選時重複洗版
  const items = selectedIds
    .map(id => specById.get(id))
    .filter(sp => sp && sp.projectTag !== activeSpecProjectTag);
  if (items.length === 0) {
    pillsEl.classList.add('hidden');
    pillsEl.innerHTML = '';
    return;
  }
  pillsEl.classList.remove('hidden');
  pillsEl.innerHTML = items
    .map(sp => {
      const ver = Math.max(1, Number(sp.version || 1));
      return `
        <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-brand-100/80 dark:bg-brand-900/50 text-brand-900 dark:text-brand-200 text-xs font-medium max-w-full">
          <span class="font-mono font-semibold shrink-0">${escapeHtml(sp.projectTag)}</span>
          <span class="truncate max-w-[120px]" title="${escapeHtml(sp.title)}">${escapeHtml(sp.title)}</span>
          <span class="font-mono opacity-80 shrink-0">v${ver}</span>
          <button type="button" data-spec-unselect="${sp.id}" class="hover:text-rose-600 dark:hover:text-rose-400 font-bold ml-0.5 shrink-0" title="移除套用">×</button>
        </span>
      `;
    })
    .join('');
}

function syncProjectFilterInput() {
  const inp = document.getElementById('spec-filter-project-input');
  if (!inp) return;
  if (!activeSpecProjectTag) {
    inp.value = '不套用標案（通案法規審查）';
    return;
  }
  const ordered = getOrderedProjectsForDropdown();
  const cur = ordered.find(p => p.projectTag === activeSpecProjectTag);
  inp.value = cur ? `${cur.projectTag}（${cur.count} 份）` : activeSpecProjectTag;
}

function renderProjectFilterMenu(keyword = '') {
  const menu = document.getElementById('spec-filter-project-menu');
  if (!menu) return;
  const ordered = getOrderedProjectsForDropdown();
  const q = String(keyword || '').trim().toLowerCase();
  const filtered = q
    ? ordered.filter(p => p.projectTag.toLowerCase().includes(q))
    : ordered.slice(0, 10);

  const isGeneralMode = !activeSpecProjectTag;
  const generalCls = isGeneralMode
    ? 'bg-sky-50 dark:bg-sky-950/50 text-sky-800 dark:text-sky-200 font-semibold'
    : 'text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800';
  const generalOptionHtml = `
    <div data-pick-spec-project="" class="px-2.5 py-1.5 cursor-pointer flex items-center justify-between gap-2 border-b border-stone-100 dark:border-stone-800 ${generalCls}">
      <span class="truncate">不套用標案（僅依國家法令與通案規範審查）</span>
      <span class="text-xs px-1.5 py-0.2 rounded bg-sky-100 dark:bg-sky-900/60 text-sky-800 dark:text-sky-200 shrink-0">通案模式</span>
    </div>
  `;

  if (filtered.length === 0) {
    menu.innerHTML =
      generalOptionHtml +
      `<div class="px-3 py-2 text-[0.8125rem] text-stone-600 dark:text-stone-300 text-center">${q ? '找不到符合的施工標案' : '尚無任何施工標案'}</div>`;
    return;
  }

  const hint =
    !q && ordered.length > 10
      ? `<div class="px-2.5 py-1 text-xs text-stone-600 dark:text-stone-300 border-t border-stone-100 dark:border-stone-800">預設顯示最新 10 件（共 ${ordered.length} 件），輸入關鍵字可搜尋全部標案</div>`
      : '';

  menu.innerHTML =
    generalOptionHtml +
    filtered
      .map(p => {
        const isActive = p.projectTag === activeSpecProjectTag;
        const cls = isActive
          ? 'bg-brand-50 dark:bg-brand-900/40 text-brand-700 dark:text-brand-300 font-semibold'
          : 'text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800';
        return `
          <div data-pick-spec-project="${escapeHtml(p.projectTag)}" class="px-2.5 py-1.5 cursor-pointer flex items-center justify-between gap-2 ${cls}">
            <span class="truncate">${escapeHtml(p.projectTag)}</span>
            <span class="text-xs font-mono text-stone-600 dark:text-stone-300 shrink-0">${p.count} 份</span>
          </div>
        `;
      })
      .join('') +
    hint;
}

function renderBaselinePanel(projectSpecs = []) {
  const panel = document.getElementById('tender-baseline-panel');
  if (!panel) return;
  if (!activeSpecProjectTag || projectSpecs.length === 0) {
    panel.classList.add('hidden');
    panel.innerHTML = '';
    return;
  }
  const bl = cachedBaselines[activeSpecProjectTag];
  panel.classList.remove('hidden');

  if (!bl) {
    panel.className = 'px-2 py-1.5 rounded-md border border-stone-200/80 dark:border-stone-700 bg-white/70 dark:bg-stone-900/50 text-xs flex flex-wrap items-center justify-between gap-2';
    panel.innerHTML = `
      <span class="text-stone-600 dark:text-stone-300">階段一審查基準：尚未建立（建立後全組共用）</span>
      <button type="button" id="btn-build-project-baseline" class="px-2 py-1 min-h-[26px] rounded bg-brand-600 hover:bg-brand-700 text-white font-semibold transition shrink-0">建立本案審查基準</button>
    `;
    return;
  }

  if (bl.isStale) {
    const changeParts = [];
    if (bl.newOrUpdatedCount > 0) changeParts.push(`${bl.newOrUpdatedCount} 份新檔／新版`);
    if (bl.removedCount > 0) changeParts.push(`移除 ${bl.removedCount} 份`);
    const changeText = changeParts.length > 0 ? changeParts.join('、') : '規範已有異動';
    panel.className = 'px-2 py-1.5 rounded-md border border-amber-300 dark:border-amber-700/80 bg-amber-50/70 dark:bg-amber-950/35 text-xs flex flex-wrap items-center justify-between gap-2';
    panel.innerHTML = `
      <span class="text-amber-900 dark:text-amber-200 font-medium">⚠️ 有 ${escapeHtml(changeText)}尚未納入基準</span>
      <div class="flex items-center gap-1 shrink-0">
        <button type="button" id="btn-view-project-baseline" class="py-1 px-1.5 min-h-[26px] text-stone-700 dark:text-stone-200 hover:underline font-medium">檢視／微調</button>
        <button type="button" id="btn-build-project-baseline" class="px-2 py-1 min-h-[26px] rounded bg-amber-600 hover:bg-amber-700 text-white font-semibold transition">一鍵更新基準</button>
      </div>
    `;
    return;
  }

  const coveredCount = Array.isArray(bl.coveredSpecs) ? bl.coveredSpecs.length : projectSpecs.length;
  panel.className = 'px-2 py-1.5 rounded-md border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/60 dark:bg-emerald-950/30 text-xs flex flex-wrap items-center justify-between gap-2';
  panel.innerHTML = `
    <span class="text-emerald-800 dark:text-emerald-200 font-medium">✓ 已建審查基準（涵蓋 ${coveredCount} 份檔）</span>
    <div class="flex items-center gap-1 shrink-0">
      <button type="button" id="btn-view-project-baseline" class="py-1 px-1.5 min-h-[26px] text-emerald-900 dark:text-emerald-200 hover:underline font-semibold">檢視／微調</button>
      <button type="button" id="btn-build-project-baseline" class="py-1 px-1.5 min-h-[26px] text-stone-600 dark:text-stone-300 hover:text-brand-700 dark:hover:text-brand-400 hover:underline font-medium">重新整理</button>
    </div>
  `;
}

export function renderTenderSpecsSelector() {
  const listEl = document.getElementById('tender-specs-list');
  const countEl = document.getElementById('tender-specs-count');
  const headerEl = document.getElementById('tender-specs-current-header');
  const headerTitle = document.getElementById('tender-specs-current-title');
  const toggleAllBtn = document.getElementById('btn-toggle-all-project-specs');
  const filterWrap = document.getElementById('spec-filter-project-wrap');

  if (countEl) {
    countEl.textContent =
      appState.selectedSpecIds.length > 0
        ? `已套用 ${appState.selectedSpecIds.length} 份`
        : !activeSpecProjectTag
          ? `通案模式（${cachedSpecs.length} 份可選）`
          : `未套用（${cachedSpecs.length} 份可用）`;
  }

  renderSelectedSpecPills();
  syncProjectFilterInput();

  if (!listEl) return;

  if (cachedSpecs.length === 0) {
    filterWrap?.classList.add('hidden');
    headerEl?.classList.add('hidden');
    renderBaselinePanel([]);
    listEl.innerHTML = `<div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 py-2 text-center">尚無儲存的標案招標規範，目前採「通案法規審查」；點擊右上角「+ 上傳規範」建立後，全組皆可直接套用個案審查。</div>`;
    return;
  }

  filterWrap?.classList.remove('hidden');
  const projectSpecs = activeSpecProjectTag
    ? cachedSpecs.filter(sp => sp.projectTag === activeSpecProjectTag)
    : [];

  renderBaselinePanel(projectSpecs);

  if (headerEl && headerTitle && toggleAllBtn) {
    const expandBtn = document.getElementById('btn-toggle-spec-list-expand');
    const expandedToolbar = document.getElementById('tender-specs-expanded-toolbar');
    if (activeSpecProjectTag && projectSpecs.length > 0) {
      headerEl.classList.remove('hidden');
      const selectedInProj = projectSpecs.filter(sp => appState.selectedSpecIds.includes(sp.id)).length;
      headerTitle.textContent = `${activeSpecProjectTag}（已套用 ${selectedInProj} / ${projectSpecs.length} 份）`;
      if (expandBtn) {
        expandBtn.textContent = isSpecListExpanded ? '收合明細' : `展開調整 (${projectSpecs.length})`;
      }
      toggleAllBtn.textContent = selectedInProj > 0 ? '全部取消' : '全部套用';
      expandedToolbar?.classList.toggle('hidden', !isSpecListExpanded);
      listEl.classList.toggle('hidden', !isSpecListExpanded);
    } else {
      headerEl.classList.add('hidden');
      expandedToolbar?.classList.add('hidden');
      listEl.classList.remove('hidden');
    }
  }

  if (!activeSpecProjectTag) {
    listEl.innerHTML = `<div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 py-2 text-center">目前未選取標案（僅依國家法令與通案規範審查）；點上方選單選擇標案即可切換個案契約審查。</div>`;
    return;
  }

  if (projectSpecs.length === 0) {
    listEl.innerHTML = `<div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 py-2 text-center">請先於上方選取施工標案，或點「+ 上傳規範」建立。</div>`;
    return;
  }

  const isAdmin = appState.projectAccess?.role === 'admin';
  const myEmail = (appState.currentUserEmail || '').toLowerCase();

  listEl.innerHTML = projectSpecs
    .map(sp => {
      const checked = appState.selectedSpecIds.includes(sp.id) ? 'checked' : '';
      const canDel = isAdmin || (myEmail && sp.uploadedBy && sp.uploadedBy.toLowerCase() === myEmail);
      const kb = Math.max(1, Math.round((sp.charCount || 0) / 1000));
      const ver = Math.max(1, Number(sp.version || 1));
      const ts = formatShortTimestamp(sp.updatedAt);
      const uploaderName = sp.uploadedByName || sp.uploadedBy || '未知';
      const metaBits = [
        sp.docVersionLabel ? `文件 ${sp.docVersionLabel}` : '',
        sp.docDate ? `日期 ${sp.docDate}` : '',
        `${uploaderName}`,
        ts,
        `${kb}K 字`
      ].filter(Boolean);

      return `
        <div class="flex items-start justify-between gap-2 px-2 py-1.5 rounded-md bg-white dark:bg-stone-900 border border-stone-200/80 dark:border-stone-700 text-[0.8125rem]">
          <label class="flex items-start gap-1.5 min-w-0 flex-1 cursor-pointer">
            <input type="checkbox" data-spec-toggle="${sp.id}" ${checked} class="accent-brand-600 rounded shrink-0 mt-0.5" />
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="truncate text-stone-800 dark:text-stone-100 font-medium" title="${escapeHtml(sp.fileName ? `${sp.title}（${sp.fileName}）` : sp.title)}">${escapeHtml(sp.title)}</span>
                <button type="button" data-spec-history="${sp.id}" class="px-1 py-0.2 rounded bg-stone-100 dark:bg-stone-800 hover:bg-brand-100 dark:hover:bg-brand-900/50 text-stone-600 dark:text-stone-300 font-mono text-xs shrink-0 transition" title="查看版本歷史紀錄">v${ver}</button>
              </div>
              <div class="text-xs text-stone-600 dark:text-stone-300 truncate mt-0.5" title="${escapeHtml(metaBits.join(' ｜ '))}">${escapeHtml(metaBits.join(' ｜ '))}</div>
            </div>
          </label>
          <div class="flex items-center gap-0.5 shrink-0">
            <button type="button" data-spec-history="${sp.id}" class="text-stone-600 dark:text-stone-300 hover:text-brand-600 dark:hover:text-brand-400 px-1 text-xs" title="版本歷史">歷史</button>
            ${
              canDel
                ? `<button type="button" data-spec-delete="${sp.id}" class="text-stone-600 dark:text-stone-300 hover:text-rose-600 dark:hover:text-rose-400 px-1" title="刪除此規範">✕</button>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');
}

async function fetchSpecFullById(id) {
  let spec = cachedSpecContents.get(id);
  if (spec) return spec;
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
        return spec;
      }
    }
  } catch {
    // ignore single fetch failure
  }
  return null;
}

export async function getSelectedTenderSpecsContext() {
  const selectedIds = Array.isArray(appState.selectedSpecIds) ? appState.selectedSpecIds : [];
  if (!activeSpecProjectTag && selectedIds.length === 0) {
    return { isProjectMode: false, activeProjectTag: '', combinedSpecText: '' };
  }

  const blocks = [];
  const bl = activeSpecProjectTag ? cachedBaselines[activeSpecProjectTag] : null;
  const coveredMap = new Map(
    (bl?.coveredSpecs || []).map(c => [Number(c.id), Math.max(1, Number(c.version || 1))])
  );

  if (bl?.baselineText) {
    blocks.push(
      `【階段一：本案已建檔審查基準與關鍵履約要件（${activeSpecProjectTag}）】\n${bl.baselineText}`
    );
  }

  for (const id of selectedIds) {
    const spec = await fetchSpecFullById(id);
    if (spec?.contentText) {
      const ver = Math.max(1, Number(spec.version || 1));
      const isUncoveredOrNewer =
        Boolean(bl) &&
        spec.projectTag === activeSpecProjectTag &&
        (!coveredMap.has(Number(spec.id)) || coveredMap.get(Number(spec.id)) !== ver);
      const label = isUncoveredOrNewer
        ? `【新增／尚未納入基準之最新規範原文：${spec.projectTag} — ${spec.title} (v${ver})】`
        : `【標案招標規範／契約依據：${spec.projectTag} — ${spec.title} (v${ver})】`;
      blocks.push(`${label}\n${spec.contentText.slice(0, 60000)}`);
    }
  }

  return {
    isProjectMode: blocks.length > 0 || Boolean(activeSpecProjectTag),
    activeProjectTag: activeSpecProjectTag || '',
    combinedSpecText: blocks.join('\n\n')
  };
}

export async function getSelectedTenderSpecsText() {
  const ctx = await getSelectedTenderSpecsContext();
  return ctx.combinedSpecText;
}

async function buildOrRefreshProjectBaseline(projectTag) {
  if (!projectTag) return;
  const projectSpecs = cachedSpecs.filter(sp => sp.projectTag === projectTag);
  if (projectSpecs.length === 0) {
    showToast('此標案尚無規範檔案可建立審查基準');
    return;
  }

  const btn = document.getElementById('btn-build-project-baseline');
  const prevLabel = btn?.textContent || '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '建立中...';
  }
  showToast(`正在執行階段一研讀「${projectTag}」（共 ${projectSpecs.length} 份文件）...`);

  try {
    const fullSpecs = [];
    for (const summary of projectSpecs) {
      const full = await fetchSpecFullById(summary.id);
      if (full?.contentText) {
        fullSpecs.push(full);
      }
    }
    if (fullSpecs.length === 0) {
      throw new Error('無法讀取規範全文內容，請稍後再試');
    }

    const payload = buildBaselineExtractionPayload({ projectTag, specs: fullSpecs });
    const selectedModel = document.getElementById('ai-model-select')?.value || DEFAULT_MODEL;
    const apiKey = (localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '').trim();
    const { parsed } = await requestCloudAiProxy(selectedModel, payload, apiKey);
    const baselineText = String(parsed?.baselineMarkdown || '').trim();
    if (!baselineText) {
      throw new Error('AI 未回傳有效的審查基準內容');
    }

    const saveRes = await fetch(`${PROXY_BASE_URL}/api/specs/baseline`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projectTag, baselineText })
    });
    const saveData = await saveRes.json();
    if (!saveRes.ok || !saveData?.baseline) {
      throw new Error(saveData?.error || '儲存審查基準至雲端失敗');
    }

    cachedBaselines[projectTag] = saveData.baseline;
    renderTenderSpecsSelector();
    showToast(`已完成「${projectTag}」審查基準建檔（涵蓋 ${fullSpecs.length} 份文件）！`);
  } catch (err) {
    console.error('建立審查基準失敗:', err);
    showToast(`建立審查基準失敗：${err?.message || '請稍後再試'}`);
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevLabel || '建立本案審查基準';
    }
  }
}

function openProjectBaselineModal(projectTag) {
  const modal = document.getElementById('modal-project-baseline');
  const titleEl = document.getElementById('baseline-modal-title');
  const metaEl = document.getElementById('baseline-modal-meta');
  const textarea = document.getElementById('baseline-edit-textarea');
  if (!modal || !textarea) return;
  const bl = cachedBaselines[projectTag];
  if (!bl) return;

  modal.dataset.projectTag = projectTag;
  if (titleEl) titleEl.textContent = `階段一審查基準：${projectTag}`;
  if (metaEl) {
    const chips = (bl.coveredSpecs || []).map(
      c => `<span class="px-1.5 py-0.5 rounded bg-stone-100 dark:bg-stone-800 text-stone-700 dark:text-stone-200 font-mono">${escapeHtml(c.title || c.fileName || '')} v${Math.max(1, Number(c.version || 1))}</span>`
    );
    const updater = bl.updatedByName || bl.updatedBy || '未知';
    metaEl.innerHTML = `<span class="font-medium">更新者：${escapeHtml(updater)}（${escapeHtml(formatSpecTimestamp(bl.updatedAt))}）</span>${chips.join('')}`;
  }
  textarea.value = bl.baselineText || '';
  modal.classList.remove('hidden');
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
            <td class="p-2 text-center font-mono text-sm text-stone-600 dark:text-stone-300 w-12">${idx + 1}</td>
            <td class="p-1.5 w-32">
              <input type="text" data-review-field="pageRef" data-idx="${idx}" value="${escapeHtml(item.pageRef || '')}" placeholder="例：P.12 / 表3-1" class="w-full px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm font-mono" />
            </td>
            <td class="p-1.5">
              <textarea rows="2" data-review-field="comment" data-idx="${idx}" class="w-full px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm leading-relaxed resize-y">${escapeHtml(item.comment || '')}</textarea>
            </td>
            <td class="p-1.5 w-28">
              <input type="text" data-review-field="remark" data-idx="${idx}" value="${escapeHtml(item.remark || '')}" placeholder="重大/一般" class="w-full px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm" />
            </td>
            <td class="p-1 w-9 text-center">
              <button type="button" data-review-del="${idx}" aria-label="刪除此筆審查意見" class="inline-flex items-center justify-center min-w-[28px] min-h-[28px] rounded text-stone-600 dark:text-stone-300 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-sm transition" title="刪除此列">✕</button>
            </td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="5" class="p-6 text-center text-sm text-stone-600 dark:text-stone-300">尚無審查意見，可點擊下方「+ 新增一筆意見」手動補充</td></tr>`;

  box.innerHTML = `
    <div class="rounded-lg border border-stone-200 dark:border-stone-800 bg-stone-50/60 dark:bg-stone-950/40 p-3.5 space-y-3">
      <div class="flex items-center justify-between flex-wrap gap-2">
        <span class="text-sm font-bold text-stone-800 dark:text-stone-100">計畫審查意見表（可直接編輯各欄，匯出 Word／PDF 自動套用貴組制式範本）</span>
        <button type="button" id="btn-add-review-row" class="px-2.5 py-1 rounded-md bg-brand-600 hover:bg-brand-700 text-white text-[0.8125rem] font-semibold transition">+ 新增一筆意見</button>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 text-sm">
        <label class="flex flex-col gap-0.5">
          <span class="text-xs text-stone-600 dark:text-stone-300">工程名稱</span>
          <input type="text" data-sheet-meta="projectName" value="${escapeHtml(sheet.projectName)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm" />
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-xs text-stone-600 dark:text-stone-300">主辦機關</span>
          <input type="text" data-sheet-meta="agencyName" value="${escapeHtml(sheet.agencyName)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm" />
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-xs text-stone-600 dark:text-stone-300">監造單位</span>
          <input type="text" data-sheet-meta="supervisorUnit" value="${escapeHtml(sheet.supervisorUnit)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm" />
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-xs text-stone-600 dark:text-stone-300">承攬廠商</span>
          <input type="text" data-sheet-meta="contractorName" value="${escapeHtml(sheet.contractorName)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm" />
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-xs text-stone-600 dark:text-stone-300">審查項目</span>
          <input type="text" data-sheet-meta="reviewItem" value="${escapeHtml(sheet.reviewItem)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm" />
        </label>
        <div class="grid grid-cols-2 gap-1.5">
          <label class="flex flex-col gap-0.5">
            <span class="text-xs text-stone-600 dark:text-stone-300">送審日期</span>
            <input type="text" data-sheet-meta="submitDate" value="${escapeHtml(sheet.submitDate)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm" />
          </label>
          <label class="flex flex-col gap-0.5">
            <span class="text-xs text-stone-600 dark:text-stone-300">送審版次</span>
            <input type="text" data-sheet-meta="submitVersion" value="${escapeHtml(sheet.submitVersion)}" class="px-2 py-1 rounded border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm" />
          </label>
        </div>
      </div>

      <div class="overflow-x-auto rounded-lg border border-stone-200 dark:border-stone-800 bg-white dark:bg-stone-900">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="bg-stone-100/90 dark:bg-stone-800/80 border-b border-stone-200 dark:border-stone-700 text-[0.8125rem] text-stone-600 dark:text-stone-300">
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
    box.innerHTML = `<div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">此標案目前尚未上傳任何規範文件。</div>`;
    return;
  }
  box.innerHTML = `
    <div class="text-[0.8125rem] font-semibold text-stone-700 dark:text-stone-200 mb-1">「${escapeHtml(tag)}」目前已上傳文件（共 ${files.length} 份，重複或較舊版次將自動警示）：</div>
    <div class="space-y-1 max-h-28 overflow-y-auto custom-scrollbar">
      ${files
        .map(f => {
          const ts = formatShortTimestamp(f.updatedAt);
          const uploader = f.uploadedByName || f.uploadedBy || '未知';
          const docTag = [f.docVersionLabel, f.docDate].filter(Boolean).join(' / ');
          return `<div class="flex items-center justify-between gap-2 text-[0.8125rem] bg-white dark:bg-stone-900 px-2 py-1 rounded border border-stone-200/70 dark:border-stone-700">
            <span class="truncate text-stone-700 dark:text-stone-200" title="${escapeHtml(f.fileName || f.title)}">${escapeHtml(f.title)}</span>
            <span class="shrink-0 font-mono text-xs text-stone-600 dark:text-stone-300">
              <span class="px-1 py-0.2 rounded bg-brand-50 dark:bg-brand-900/40 text-brand-700 dark:text-brand-400 font-semibold mr-1">v${Math.max(1, Number(f.version || 1))}</span>${docTag ? `<span class="mr-1">${escapeHtml(docTag)}</span>` : ''}${escapeHtml(uploader)} ｜ ${escapeHtml(ts)}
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
  const ordered = getOrderedProjectsForDropdown();
  const optionsList = ordered.length > 0 ? ordered.map(p => p.projectTag) : cachedRecentProjects;
  const options = [
    '<option value="__new__">＋ 新增標案名稱...</option>',
    ...optionsList.slice(0, 10).map(
      tag => `<option value="${escapeHtml(tag)}">${escapeHtml(tag)}</option>`
    )
  ];
  sel.innerHTML = options.join('');
  if (prevVal && optionsList.includes(prevVal)) {
    sel.value = prevVal;
  } else if (activeSpecProjectTag && optionsList.includes(activeSpecProjectTag)) {
    sel.value = activeSpecProjectTag;
  } else if (optionsList.length > 0 && !prevVal) {
    sel.value = optionsList[0];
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

function hideSpecConflictBox() {
  pendingConflictPayload = null;
  const box = document.getElementById('spec-conflict-box');
  if (box) {
    box.classList.add('hidden');
    box.innerHTML = '';
  }
}

function renderSpecConflictBox(conflictData, basePayload) {
  pendingConflictPayload = {
    ...basePayload,
    force: true,
    targetSpecId: conflictData?.matchedSpec?.id || 0
  };
  const box = document.getElementById('spec-conflict-box');
  if (!box) return;
  const existing = conflictData.matchedSpec || {};
  const incoming = conflictData.incoming || {};
  const isDup = conflictData.conflictType === 'duplicate';
  const heading = isDup ? '偵測到內容完全重複，不建議重複上傳' : '警告：本次檔案疑似為較舊版次，請確認避免誤蓋新版！';
  const warningsHtml = (conflictData.warnings || [])
    .map(w => `<div>• ${escapeHtml(w)}</div>`)
    .join('');

  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="font-bold text-rose-800 dark:text-rose-200 flex items-center gap-1">
      <i class="ph-fill ph-warning-circle text-sm"></i>
      <span>${escapeHtml(heading)}</span>
    </div>
    <div class="space-y-0.5 text-rose-700 dark:text-rose-300">${warningsHtml}</div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
      <div class="p-2 rounded bg-white/80 dark:bg-stone-900 border border-rose-200 dark:border-rose-800/70 space-y-0.5">
        <div class="font-semibold text-stone-700 dark:text-stone-200">雲端現有版本（v${Math.max(1, Number(existing.version || 1))}）</div>
        <div>標題：${escapeHtml(existing.title || '-')}</div>
        <div>檔名：${escapeHtml(existing.fileName || '-')}</div>
        <div>文件版次／日期：${escapeHtml([existing.docVersionLabel, existing.docDate].filter(Boolean).join(' / ') || '未偵測')}</div>
        <div>上傳者：${escapeHtml(existing.uploadedByName || existing.uploadedBy || '-')}</div>
        <div>上傳時間：${escapeHtml(formatSpecTimestamp(existing.updatedAt))}</div>
        <div>字數：${Number(existing.charCount || 0).toLocaleString('zh-TW')} 字</div>
      </div>
      <div class="p-2 rounded bg-white/80 dark:bg-stone-900 border border-amber-300 dark:border-amber-700/70 space-y-0.5">
        <div class="font-semibold text-stone-700 dark:text-stone-200">本次上傳檔案</div>
        <div>標題：${escapeHtml(incoming.title || basePayload.title)}</div>
        <div>檔名：${escapeHtml(incoming.fileName || basePayload.fileName || '-')}</div>
        <div>文件版次／日期：${escapeHtml([incoming.docVersionLabel, incoming.docDate].filter(Boolean).join(' / ') || '未偵測')}</div>
        <div>字數：${Number(incoming.charCount || basePayload.contentText.length).toLocaleString('zh-TW')} 字</div>
      </div>
    </div>
    <div class="flex items-center justify-end gap-2 pt-1">
      <button type="button" id="btn-cancel-spec-conflict" class="px-3 py-1 rounded bg-white dark:bg-stone-900 border border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-200 font-semibold hover:bg-stone-50">取消（建議）</button>
      <button type="button" id="btn-force-spec-upload" class="px-3 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white font-semibold">仍要強制確認上傳</button>
    </div>
  `;
}

async function openSpecRevisionsModal(specId) {
  const modal = document.getElementById('modal-spec-revisions');
  const titleEl = document.getElementById('spec-revisions-title');
  const listEl = document.getElementById('spec-revisions-list');
  if (!modal || !listEl) return;
  const spec = cachedSpecs.find(s => s.id === specId);
  if (titleEl) {
    titleEl.textContent = spec ? `版本歷史：${spec.projectTag} — ${spec.title}` : '規範版本歷史紀錄';
  }
  listEl.innerHTML = '<div class="py-6 text-center text-stone-600 dark:text-stone-300">正在載入版本歷史...</div>';
  modal.classList.remove('hidden');

  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/specs/${specId}/revisions`, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    const data = await res.json();
    const revisions = Array.isArray(data.revisions) ? data.revisions : [];
    if (revisions.length === 0) {
      listEl.innerHTML = `<div class="py-6 text-center text-stone-600 dark:text-stone-300">此規範目前尚無多版次歷史紀錄${spec ? `（目前 v${spec.version}，由 ${escapeHtml(spec.uploadedByName || spec.uploadedBy || '未知')} 於 ${escapeHtml(formatSpecTimestamp(spec.updatedAt))} 上傳）` : ''}</div>`;
      return;
    }
    listEl.innerHTML = revisions
      .map(r => {
        const docTag = [r.docVersionLabel, r.docDate].filter(Boolean).join(' / ');
        return `
          <div class="p-2.5 rounded-lg bg-stone-50 dark:bg-stone-800/60 border border-stone-200/80 dark:border-stone-700 space-y-1">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-1.5">
                <span class="px-1.5 py-0.5 rounded bg-brand-100 dark:bg-brand-900/50 text-brand-800 dark:text-brand-200 font-mono text-xs font-bold">v${r.version}</span>
                <span class="font-semibold text-stone-800 dark:text-stone-100">${escapeHtml(r.uploadedByName || r.uploadedBy || '未知')}</span>
                ${r.note ? `<span class="text-xs text-amber-700 dark:text-amber-300">(${escapeHtml(r.note)})</span>` : ''}
              </div>
              <span class="font-mono text-xs text-stone-600 dark:text-stone-300">${escapeHtml(formatSpecTimestamp(r.createdAt))}</span>
            </div>
            <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 flex flex-wrap gap-x-3 gap-y-0.5">
              <span>檔名：${escapeHtml(r.fileName || '-')}</span>
              ${docTag ? `<span>文件標記：${escapeHtml(docTag)}</span>` : ''}
              <span>字數：${Number(r.charCount || 0).toLocaleString('zh-TW')} 字</span>
            </div>
          </div>
        `;
      })
      .join('');
  } catch {
    listEl.innerHTML = '<div class="py-6 text-center text-rose-500">無法載入版本歷史，請稍後再試</div>';
  }
}

export function bindTenderSpecsEvents() {
  // Searchable施工標案 dropdown in Review tab
  const filterInput = document.getElementById('spec-filter-project-input');
  const filterToggle = document.getElementById('spec-filter-project-toggle');
  const filterMenu = document.getElementById('spec-filter-project-menu');
  const filterWrap = document.getElementById('spec-filter-project-wrap');

  const openFilterMenu = (kw = '') => {
    renderProjectFilterMenu(kw);
    filterMenu?.classList.remove('hidden');
  };
  const closeFilterMenu = () => {
    filterMenu?.classList.add('hidden');
    syncProjectFilterInput();
  };

  filterInput?.addEventListener('focus', () => {
    openFilterMenu('');
    filterInput.select();
  });
  filterInput?.addEventListener('click', () => {
    if (filterMenu?.classList.contains('hidden')) {
      openFilterMenu('');
      filterInput.select();
    }
  });
  filterInput?.addEventListener('input', () => {
    openFilterMenu(filterInput.value);
  });
  filterInput?.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeFilterMenu();
      filterInput.blur();
    }
  });
  filterInput?.addEventListener('blur', () => {
    setTimeout(() => {
      if (!filterWrap?.contains(document.activeElement)) closeFilterMenu();
    }, 120);
  });
  filterToggle?.addEventListener('mousedown', e => {
    e.preventDefault();
    if (filterMenu?.classList.contains('hidden')) {
      filterInput?.focus();
      openFilterMenu('');
      filterInput?.select();
    } else {
      closeFilterMenu();
      filterInput?.blur();
    }
  });
  filterMenu?.addEventListener('mousedown', e => {
    const row = e.target.closest('[data-pick-spec-project]');
    if (!row) return;
    e.preventDefault();
    const nextTag = row.dataset.pickSpecProject || '';
    if (!nextTag) {
      activeSpecProjectTag = '';
      appState.selectedSpecIds = [];
      autoSelectedProjectTag = '';
      isSpecListExpanded = false;
      closeFilterMenu();
      renderTenderSpecsSelector();
      showToast('已切換為「通案法規審查」（不套用特定標案規範）');
      return;
    }
    if (autoSelectedProjectTag && autoSelectedProjectTag !== nextTag) {
      const staleIds = new Set(
        cachedSpecs.filter(sp => sp.projectTag === autoSelectedProjectTag).map(sp => sp.id)
      );
      appState.selectedSpecIds = appState.selectedSpecIds.filter(id => !staleIds.has(id));
    }
    activeSpecProjectTag = nextTag;
    saveLastSpecProject(activeSpecProjectTag);
    // 選取標案後自動套用該標案全部規範，並保持檔案清單預設收合
    const projIds = cachedSpecs.filter(sp => sp.projectTag === activeSpecProjectTag).map(sp => sp.id);
    for (const id of projIds) {
      if (!appState.selectedSpecIds.includes(id)) appState.selectedSpecIds.push(id);
    }
    autoSelectedProjectTag = nextTag;
    isSpecListExpanded = false;
    closeFilterMenu();
    renderTenderSpecsSelector();
    if (projIds.length > 0) {
      showToast(`已自動套用「${activeSpecProjectTag}」全部 ${projIds.length} 份規範（可點「展開調整」微調）`);
    }
  });

  // Stage 1 baseline panel actions (delegated)
  document.getElementById('tender-baseline-panel')?.addEventListener('click', async e => {
    if (e.target.closest('#btn-build-project-baseline')) {
      await buildOrRefreshProjectBaseline(activeSpecProjectTag);
      return;
    }
    if (e.target.closest('#btn-view-project-baseline')) {
      openProjectBaselineModal(activeSpecProjectTag);
    }
  });

  const baselineModal = document.getElementById('modal-project-baseline');
  const closeBaselineModal = () => baselineModal?.classList.add('hidden');
  document.getElementById('btn-close-baseline-modal')?.addEventListener('click', closeBaselineModal);
  document.getElementById('btn-cancel-baseline-modal')?.addEventListener('click', closeBaselineModal);
  baselineModal?.addEventListener('click', e => {
    if (e.target === baselineModal) closeBaselineModal();
  });
  document.getElementById('btn-save-baseline-edit')?.addEventListener('click', async () => {
    const projectTag = baselineModal?.dataset.projectTag || activeSpecProjectTag;
    const baselineText = (document.getElementById('baseline-edit-textarea')?.value || '').trim();
    if (!projectTag || !baselineText) {
      showToast('審查基準內容不可空白');
      return;
    }
    const saveBtn = document.getElementById('btn-save-baseline-edit');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/specs/baseline`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ projectTag, baselineText })
      });
      const data = await res.json();
      if (!res.ok || !data?.baseline) {
        throw new Error(data?.error || '儲存失敗');
      }
      cachedBaselines[projectTag] = data.baseline;
      renderTenderSpecsSelector();
      closeBaselineModal();
      showToast(`已儲存「${projectTag}」審查基準微調！`);
    } catch (err) {
      showToast(`儲存失敗：${err?.message || '請稍後再試'}`);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  document.getElementById('btn-toggle-spec-list-expand')?.addEventListener('click', () => {
    isSpecListExpanded = !isSpecListExpanded;
    renderTenderSpecsSelector();
  });

  // Unselect pill across projects
  document.getElementById('tender-specs-selected-pills')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-spec-unselect]');
    if (!btn) return;
    const id = Number(btn.dataset.specUnselect);
    appState.selectedSpecIds = appState.selectedSpecIds.filter(x => x !== id);
    renderTenderSpecsSelector();
  });

  // Toggle all specs in active project (全部取消 / 全部套用)
  const selectAllActiveProjectSpecs = () => {
    if (!activeSpecProjectTag) return;
    const ids = cachedSpecs.filter(sp => sp.projectTag === activeSpecProjectTag).map(sp => sp.id);
    if (ids.length === 0) return;
    for (const id of ids) {
      if (!appState.selectedSpecIds.includes(id)) appState.selectedSpecIds.push(id);
    }
    autoSelectedProjectTag = '';
    renderTenderSpecsSelector();
  };
  const clearAllActiveProjectSpecs = () => {
    if (!activeSpecProjectTag) return;
    const idSet = new Set(cachedSpecs.filter(sp => sp.projectTag === activeSpecProjectTag).map(sp => sp.id));
    if (idSet.size === 0) return;
    appState.selectedSpecIds = appState.selectedSpecIds.filter(x => !idSet.has(x));
    autoSelectedProjectTag = '';
    renderTenderSpecsSelector();
  };
  document.getElementById('btn-toggle-all-project-specs')?.addEventListener('click', () => {
    if (!activeSpecProjectTag) return;
    const ids = cachedSpecs.filter(sp => sp.projectTag === activeSpecProjectTag).map(sp => sp.id);
    if (ids.length === 0) return;
    const hasAnySelected = ids.some(id => appState.selectedSpecIds.includes(id));
    if (hasAnySelected) clearAllActiveProjectSpecs();
    else selectAllActiveProjectSpecs();
  });
  document.getElementById('btn-select-all-project-specs')?.addEventListener('click', selectAllActiveProjectSpecs);
  document.getElementById('btn-clear-all-project-specs')?.addEventListener('click', clearAllActiveProjectSpecs);

  document.getElementById('tender-specs-list')?.addEventListener('change', e => {
    const cb = e.target.closest('[data-spec-toggle]');
    if (!cb) return;
    const id = Number(cb.dataset.specToggle);
    if (cb.checked) {
      if (!appState.selectedSpecIds.includes(id)) appState.selectedSpecIds.push(id);
    } else {
      appState.selectedSpecIds = appState.selectedSpecIds.filter(x => x !== id);
    }
    autoSelectedProjectTag = '';
    renderTenderSpecsSelector();
  });

  document.getElementById('tender-specs-list')?.addEventListener('click', async e => {
    const histBtn = e.target.closest('[data-spec-history]');
    if (histBtn) {
      e.preventDefault();
      e.stopPropagation();
      await openSpecRevisionsModal(Number(histBtn.dataset.specHistory));
      return;
    }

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

  // Revisions modal close
  const revModal = document.getElementById('modal-spec-revisions');
  const closeRevModal = () => revModal?.classList.add('hidden');
  document.getElementById('btn-close-spec-revisions')?.addEventListener('click', closeRevModal);
  document.getElementById('btn-close-spec-revisions-footer')?.addEventListener('click', closeRevModal);
  revModal?.addEventListener('click', e => {
    if (e.target === revModal) closeRevModal();
  });

  const modal = document.getElementById('modal-add-spec');
  const specFileDropzone = document.getElementById('spec-file-dropzone');
  const specFileDropzoneLabel = document.getElementById('spec-file-dropzone-label');
  const specOcrBanner = document.getElementById('spec-ocr-banner');
  const specOcrBannerText = document.getElementById('spec-ocr-banner-text');
  const specSkippedList = document.getElementById('spec-skipped-images-list');
  const DEFAULT_DROPZONE_TEXT = '點擊或拖曳 PDF（含掃描 OCR）/ Word (.docx) / Excel (.xlsx) / ODF / 簡報 / 圖片 / 文字檔（單檔上限 50MB）';
  const DRAG_HIGHLIGHT_CLASSES = ['border-brand-600', 'bg-brand-100/60', 'dark:bg-brand-900/40', 'ring-2', 'ring-brand-500/40'];

  const renderSpecSkippedBanner = (ocrCount = 0) => {
    if (!specOcrBanner || !specOcrBannerText || !specSkippedList) return;
    const pending = pendingSkippedSpecImages.filter(x => !x.ocrDone);
    if (ocrCount === 0 && pending.length === 0 && pendingSpecTinyCount === 0) {
      specOcrBanner.classList.add('hidden');
      specSkippedList.innerHTML = '';
      return;
    }
    const parts = [];
    if (ocrCount > 0) parts.push(`已自動 OCR ${ocrCount} 張文字圖片`);
    if (pending.length > 0) parts.push(`略過 ${pending.length} 張圖片（已附註，可補做 OCR）`);
    if (pendingSpecTinyCount > 0) parts.push(`略過 ${pendingSpecTinyCount} 張裝飾小圖示`);
    specOcrBannerText.textContent = parts.join(' ｜ ');
    const batchRowHtml =
      pending.length > 0
        ? `<div class="flex justify-end pb-1"><button type="button" data-spec-manual-ocr-all="1" class="px-2.5 py-1 rounded bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold transition">一鍵全部補做 OCR（${pending.length} 張）</button></div>`
        : '';
    specSkippedList.innerHTML = batchRowHtml + pending
      .map(
        img => `
        <div class="flex items-center justify-between gap-2 px-2 py-1 rounded bg-white/90 dark:bg-stone-900 border border-sky-200 dark:border-sky-800/70 text-xs">
          <div class="flex items-center gap-2 min-w-0">
            ${
              img.dataUrl
                ? `<button type="button" data-lightbox-src="${escapeHtml(img.dataUrl)}" data-lightbox-title="${escapeHtml(img.name)}" class="w-9 h-9 rounded overflow-hidden border border-stone-200 dark:border-stone-700 shrink-0 cursor-zoom-in" title="點擊放大檢視">
                    <img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name)}" class="w-full h-full object-cover" />
                  </button>`
                : ''
            }
            <div class="min-w-0">
              <div class="font-medium text-stone-800 dark:text-stone-100 truncate">${escapeHtml(img.name)}</div>
              <div class="text-stone-600 dark:text-stone-300 truncate">${escapeHtml(img.reason || '未執行自動 OCR')}</div>
            </div>
          </div>
          <button type="button" data-spec-manual-ocr="${escapeHtml(img.id)}" class="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-700 text-white font-semibold shrink-0 transition">補做 OCR</button>
        </div>`
      )
      .join('');
    specOcrBanner.classList.remove('hidden');
  };

  const hideOcrBanner = () => {
    pendingSkippedSpecImages = [];
    pendingSpecTinyCount = 0;
    specOcrBanner?.classList.add('hidden');
    if (specSkippedList) specSkippedList.innerHTML = '';
  };

  const resetSpecFileState = () => {
    selectedSpecFileName = '';
    if (specFileDropzoneLabel) specFileDropzoneLabel.textContent = DEFAULT_DROPZONE_TEXT;
    specFileDropzone?.classList.remove(...DRAG_HIGHLIGHT_CLASSES);
    hideOcrBanner();
    hideSpecConflictBox();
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

  document.getElementById('spec-project-select')?.addEventListener('change', () => {
    hideSpecConflictBox();
    syncSpecProjectInputUI();
  });
  document.getElementById('spec-project-custom-input')?.addEventListener('input', e => {
    hideSpecConflictBox();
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
                `<button type="button" data-use-similar-tag="${escapeHtml(m)}" class="px-2 py-0.5 rounded bg-amber-200/80 dark:bg-amber-900/70 hover:bg-amber-300 text-amber-950 dark:text-amber-100 font-semibold text-[0.8125rem] transition">${escapeHtml(m)}</button>`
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
  let lastSpecOcrCount = 0;

  async function handleSpecFileSelection(file) {
    if (!file) return false;
    if (!SPEC_FILE_ACCEPT_REGEX.test(file.name)) {
      showToast('僅支援 .pdf、.docx、.xlsx、.pptx、.odt、.ods、.odp、.txt 與圖片檔');
      return false;
    }
    const check = validateDocFileSize(file);
    if (!check.ok) {
      showToast(check.message);
      return false;
    }
    hideOcrBanner();
    hideSpecConflictBox();
    lastSpecOcrCount = 0;
    selectedSpecFileName = file.name;
    if (specFileDropzoneLabel) {
      specFileDropzoneLabel.textContent = `已選取：${file.name}（解析中...）`;
    }
    showToast(`正在解析規範檔案「${file.name}」...`);
    try {
      const titleInput = document.getElementById('spec-title-input');
      const textInput = document.getElementById('spec-content-input');
      if (titleInput && !titleInput.value.trim()) {
        titleInput.value = file.name.replace(/\.[^.]+$/, '');
      }

      let finalText = '';
      const ext = file.name.split('.').pop().toLowerCase();

      if (isImageFile(file)) {
        if (specFileDropzoneLabel) specFileDropzoneLabel.textContent = `正在自動執行圖片 OCR：${file.name}...`;
        finalText = await ocrSingleImageFile(file, file.name);
        lastSpecOcrCount = finalText ? 1 : 0;
      } else if (isPdfFile(file)) {
        finalText = await extractTextFromFileObj(file);
        if (finalText.length < 200) {
          if (specFileDropzoneLabel) specFileDropzoneLabel.textContent = `偵測到掃描型 PDF，正在自動執行 OCR：${file.name}...`;
          finalText = await ocrScannedPdfViaGemini(file, uploadPdfToGeminiFilesApi, {
            onProgress: (pct, msg) => {
              if (specFileDropzoneLabel) specFileDropzoneLabel.textContent = `${msg} (${pct}%)`;
            }
          });
        }
      } else {
        finalText = await extractTextFromFileObj(file);
        if (OFFICE_IMAGE_OCR_EXTS.has(ext)) {
          try {
            const found = await extractEmbeddedImagesFromOfficeFile(file);
            pendingSkippedSpecImages = found.skippedImages;
            pendingSpecTinyCount = found.skippedTinyCount;
            if (found.ocrTargets.length > 0) {
              if (specFileDropzoneLabel) {
                specFileDropzoneLabel.textContent = `正在自動辨識內嵌文字圖片 (0/${found.ocrTargets.length})...`;
              }
              const ocrBlock = await ocrEmbeddedImages(found.ocrTargets, {
                onProgress: (done, total) => {
                  if (specFileDropzoneLabel) {
                    specFileDropzoneLabel.textContent = `正在自動辨識內嵌文字圖片 (${done}/${total})...`;
                  }
                }
              });
              if (ocrBlock) {
                finalText = `${finalText}${ocrBlock}`.trim();
                lastSpecOcrCount = found.ocrTargets.length;
              }
            }
            const skipNote = formatSkippedImagesNote(pendingSkippedSpecImages, pendingSpecTinyCount);
            if (skipNote) {
              finalText = `${finalText}${skipNote}`.trim();
            }
            renderSpecSkippedBanner(lastSpecOcrCount);
          } catch {
            // ignore embedded image scan failure
          }
        }
      }

      if (textInput) textInput.value = finalText;
      if (specFileDropzoneLabel) {
        specFileDropzoneLabel.textContent = `已擷取：${file.name}（${finalText.length.toLocaleString('zh-TW')} 字）`;
      }
      showToast(`已擷取 ${finalText.length.toLocaleString('zh-TW')} 字，可按下儲存加入標案規範庫！`);
      return true;
    } catch (err) {
      selectedSpecFileName = '';
      if (specFileDropzoneLabel) specFileDropzoneLabel.textContent = DEFAULT_DROPZONE_TEXT;
      showToast(`解析規範檔案失敗：${err?.message || '請確認檔案格式'}`);
      return false;
    }
  }

  specSkippedList?.addEventListener('click', async e => {
    const allBtn = e.target.closest('[data-spec-manual-ocr-all]');
    if (allBtn) {
      const pending = pendingSkippedSpecImages.filter(x => x && !x.ocrDone);
      if (pending.length === 0) return;
      const origLabel = allBtn.textContent;
      allBtn.disabled = true;
      allBtn.textContent = `辨識中 (0/${pending.length})...`;
      try {
        const ocrBlock = await ocrEmbeddedImages(pending, {
          onProgress: (done, total) => {
            allBtn.textContent = `辨識中 (${done}/${total})...`;
          }
        });
        pending.forEach(t => {
          t.ocrDone = true;
        });
        const textInput = document.getElementById('spec-content-input');
        if (textInput) {
          const merged = ocrBlock ? `${textInput.value}${ocrBlock}` : textInput.value;
          textInput.value = updateTextWithSkippedImagesNote(merged, pendingSkippedSpecImages, pendingSpecTinyCount);
        }
        lastSpecOcrCount += ocrBlock ? pending.length : 0;
        renderSpecSkippedBanner(lastSpecOcrCount);
        showToast(`已完成全部 ${pending.length} 張補做 OCR 並併入內容！`);
      } catch (err) {
        allBtn.disabled = false;
        allBtn.textContent = origLabel || '一鍵全部補做 OCR';
        showToast(`批次補做 OCR 失敗：${err?.message || '請稍後再試'}`);
      }
      return;
    }
    const btn = e.target.closest('[data-spec-manual-ocr]');
    if (!btn) return;
    const imgId = btn.dataset.specManualOcr;
    const target = pendingSkippedSpecImages.find(x => x.id === imgId);
    if (!target || target.ocrDone) return;
    btn.disabled = true;
    btn.textContent = '辨識中...';
    try {
      const ocrText = await ocrSingleImageFile(target.file, target.name);
      target.ocrDone = true;
      const textInput = document.getElementById('spec-content-input');
      if (textInput) {
        const merged = ocrText ? `${textInput.value}\n\n${ocrText}` : textInput.value;
        textInput.value = updateTextWithSkippedImagesNote(merged, pendingSkippedSpecImages, pendingSpecTinyCount);
      }
      renderSpecSkippedBanner(lastSpecOcrCount + (ocrText ? 1 : 0));
      if (ocrText) lastSpecOcrCount += 1;
      showToast(ocrText ? `已完成「${target.name}」補做 OCR 並併入內容！` : `「${target.name}」未辨識出有效文字`);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '補做 OCR';
      showToast(`補做 OCR 失敗：${err?.message || '請稍後再試'}`);
    }
  });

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

  async function submitSpecPayload(payload, formEl) {
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/specs`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (res.status === 409 && (data?.conflictType === 'duplicate' || data?.conflictType === 'older_version')) {
        renderSpecConflictBox(data, payload);
        showToast(data?.conflictType === 'duplicate' ? '偵測到重複規範，請確認警示訊息' : '警告：疑似較舊版次，請確認是否強制上傳');
        return;
      }
      if (!res.ok) {
        showToast(data?.error || '儲存規範失敗');
        return;
      }
      formEl?.reset();
      resetSpecFileState();
      closeModal();
      activeSpecProjectTag = payload.projectTag;
      saveLastSpecProject(activeSpecProjectTag);
      if (data?.spec?.id && !appState.selectedSpecIds.includes(data.spec.id)) {
        appState.selectedSpecIds.push(data.spec.id);
      }
      cachedSpecContents.delete(data?.spec?.id);
      showToast(
        data?.isVersionUpdate
          ? `已更新「${payload.projectTag} — ${payload.title}」至 v${data.spec.version} 並自動勾選套用！`
          : `已新增標案規範「${payload.projectTag} — ${payload.title} (v1)」並自動勾選套用！`
      );
      await loadTenderSpecsList();
    } catch {
      showToast('儲存規範失敗，請檢查網路');
    }
  }

  document.getElementById('spec-conflict-box')?.addEventListener('click', async e => {
    if (e.target.closest('#btn-cancel-spec-conflict')) {
      hideSpecConflictBox();
      showToast('已取消本次上傳');
      return;
    }
    if (e.target.closest('#btn-force-spec-upload') && pendingConflictPayload) {
      const forced = pendingConflictPayload;
      hideSpecConflictBox();
      await submitSpecPayload(forced, document.getElementById('form-add-spec'));
    }
  });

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
    await submitSpecPayload({ projectTag, title, fileName, contentText }, e.target);
  });
}
