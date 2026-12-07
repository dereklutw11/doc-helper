/**
 * 應用程式主入口與事件控制器
 */

import {
  DEFAULT_MODEL,
  PRESET_MODELS,
  STORAGE_KEYS,
  getActiveModelName,
  getModelDisplayName
} from './config.js';
import { MODE_SPECS } from './modes.js';
import { appState } from './state.js';
import { extractTextFromFileObj, isImageFile, optimizeImageFile } from './file-parser.js';
import {
  buildInspectionPayload,
  checkAttachmentMentions,
  parseMultipleUrls,
  requestCloudAiProxy
} from './api-client.js';
import {
  buildRecordTitle,
  fetchHistoryDetail,
  loadHistoryList,
  removeHistoryRecord,
  saveHistoryRecord
} from './history.js';
import {
  renderAttachmentList,
  renderAuditDashboard,
  renderBasisFilesList,
  renderHistoryDrawer,
  resetAuditDashboardUI,
  setAuditLoading,
  showToast
} from './ui-renderer.js';
import { copyImprovedVersion, copySelectedPortion, exportAuditToWord } from './exporter.js';

function updateHeaderModelIndicator() {
  const model = getActiveModelName();
  const statusText = document.getElementById('ai-status-text');
  if (statusText) {
    statusText.textContent = `AI 雲端連線 (${getModelDisplayName(model)})`;
  }
}

function syncModelSelectors(modelName) {
  const quickSel = document.getElementById('ai-quick-model');
  if (quickSel && PRESET_MODELS.includes(modelName)) {
    quickSel.value = modelName;
  }
  const modalSel = document.getElementById('selected-model-dropdown');
  if (modalSel) {
    modalSel.value = PRESET_MODELS.includes(modelName) ? modelName : 'custom';
  }
  updateHeaderModelIndicator();
}

function updateCharCounter() {
  const textarea = document.getElementById('document-text');
  const counter = document.getElementById('char-count');
  if (textarea && counter) {
    counter.textContent = `${textarea.value.length} 字`;
  }
}

function removeUploadedImage(notify = true) {
  appState.uploadedImageBase64 = null;
  appState.uploadedImageMime = null;
  appState.uploadedImageName = '';
  const container = document.getElementById('image-preview-container');
  const img = document.getElementById('image-preview-element');
  if (container) container.classList.add('hidden');
  if (img) img.src = '';
  const fileInput = document.getElementById('file-upload-input');
  if (fileInput) fileInput.value = '';
  resetAuditDashboardUI();
  if (notify) showToast('已移除圖片並重置檢核結果');
}

function clearDocBadge() {
  appState.loadedDocumentText = '';
  appState.loadedDocumentName = '';
  appState.uploadedFileRole = 'source';
  const badge = document.getElementById('doc-badge-container');
  if (badge) badge.classList.add('hidden');
  const radios = document.getElementsByName('uploaded-file-role');
  if (radios && radios.length > 0) radios[0].checked = true;
}

function updateUploadedFileRole(role) {
  appState.uploadedFileRole = role;
  const meta = document.getElementById('uploaded-doc-meta');
  if (meta) {
    meta.textContent =
      role === 'basis'
        ? '已設定作為「檢核依據（法規/要點/契約規範）」，將與上方文字並存比對'
        : '已設定作為「待檢核本文」，將與上方輸入框文字一併檢核';
  }
}

function clearSourceInput(notify = true) {
  const textEl = document.getElementById('document-text');
  if (textEl) textEl.value = '';
  const refLinkEl = document.getElementById('reference-link-input');
  if (refLinkEl) refLinkEl.value = '';
  removeUploadedImage(false);
  clearDocBadge();
  appState.basisDocuments = [];
  renderBasisFilesList();
  appState.uploadedAttachments = [];
  renderAttachmentList();
  updateCharCounter();
  if (notify) showToast('已清空所有輸入來源、依據與附件');
}

function switchMode(modeKey, { skipToast = false, preserveInput = false } = {}) {
  if (!MODE_SPECS[modeKey]) return;
  appState.currentMode = modeKey;
  const spec = MODE_SPECS[modeKey];

  ['anomaly', 'letter', 'memo', 'minutes'].forEach(k => {
    const btn = document.getElementById(`mode-btn-${k}`);
    if (!btn) return;
    btn.className =
      k === modeKey
        ? 'mode-btn group flex flex-col items-center justify-center p-2.5 rounded-xl border-2 border-brand-600 bg-brand-50/70 text-brand-700 transition-all'
        : 'mode-btn group flex flex-col items-center justify-center p-2.5 rounded-xl border border-slate-200/90 hover:border-slate-300 bg-white text-slate-700 transition-all';
  });

  const badge = document.getElementById('current-mode-badge');
  if (badge) {
    badge.className = `text-[11px] font-semibold px-2 py-0.5 rounded-md border ${spec.badgeClass}`;
    badge.textContent = spec.tag;
  }

  const descEl = document.getElementById('mode-description');
  if (descEl) descEl.innerHTML = spec.desc;

  const btnTextEl = document.getElementById('run-audit-btn-text');
  if (btnTextEl) btnTextEl.textContent = spec.buttonText || '執行智慧檢核';

  const scoreLabel = document.getElementById('score-card-label');
  const roleIcon = document.getElementById('audit-role-icon');
  const criteriaDesc = document.getElementById('audit-criteria-desc');
  const m1Label = document.getElementById('label-metric-1');
  const m2Label = document.getElementById('label-metric-2');

  if (modeKey === 'anomaly') {
    if (scoreLabel) scoreLabel.textContent = '內容品質健全度';
    if (roleIcon) roleIcon.textContent = '校';
    if (criteriaDesc) criteriaDesc.textContent = '審查基準：正體字與語境邏輯・法律統一用字表・大陸用語對照・機敏防護';
    if (m1Label) m1Label.textContent = '文字通順與結構';
    if (m2Label) m2Label.textContent = '簡體字與大陸用語';
  } else {
    if (scoreLabel) scoreLabel.textContent = '公文合規健康度';
    if (roleIcon) roleIcon.textContent = '師';
    if (criteriaDesc) criteriaDesc.textContent = '審查基準：行政院《文書處理手冊》・法律統一用字表・公路局規範';
    if (m1Label) m1Label.textContent = '結構與附件勾稽';
    if (m2Label) m2Label.textContent = '稱謂與法規依據';
  }

  const briefHelper = document.getElementById('brief-draft-helper');
  if (briefHelper) {
    briefHelper.classList.toggle('hidden', !(modeKey === 'letter' || modeKey === 'memo'));
  }

  const showOfficialSections = modeKey === 'letter' || modeKey === 'memo' || modeKey === 'minutes';
  ['reference-basis-section', 'attachment-upload-section', 'doc-basis-option-row'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('hidden', !showOfficialSections);
  });

  const issuesTitleEl = document.getElementById('issues-card-title');
  if (issuesTitleEl) {
    issuesTitleEl.innerHTML = `<i class="ph-bold ph-list-checks text-brand-600 text-base"></i> ${spec.issuesTitle}`;
  }

  const improvedTitleEl = document.getElementById('improved-text-title');
  if (improvedTitleEl) {
    improvedTitleEl.innerHTML = `<i class="ph-bold ph-file-check text-emerald-600 text-base"></i> ${spec.improvedTitle}`;
  }

  const improvedSubEl = document.getElementById('improved-text-subtitle');
  if (improvedSubEl && spec.improvedSubtitle) {
    improvedSubEl.textContent = spec.improvedSubtitle;
  }

  if (!preserveInput) {
    clearSourceInput(false);
    resetAuditDashboardUI();
  }

  if (!skipToast) {
    showToast(`已切換至【${spec.title}】模式`);
  }
}

async function loadAndDisplayImage(file, defaultName) {
  try {
    resetAuditDashboardUI();
    const optimized = await optimizeImageFile(file, defaultName);
    appState.uploadedImageBase64 = optimized.base64;
    appState.uploadedImageMime = optimized.mimeType;
    appState.uploadedImageName = optimized.name;

    document.getElementById('uploaded-image-name').textContent = optimized.name;
    document.getElementById('image-preview-element').src = optimized.dataUrl;
    document.getElementById('image-preview-container').classList.remove('hidden');
    showToast(`已載入圖片「${optimized.name}」（支援圖片內文 OCR 校對）！`);
  } catch (err) {
    console.error('圖片處理失敗:', err);
    showToast('圖片載入失敗，請確認圖檔格式是否正確');
  }
}

async function handleFileUpload(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    if (isImageFile(file)) {
      await loadAndDisplayImage(file, file.name);
    } else {
      appState.loadedDocumentText = await extractTextFromFileObj(file);
      appState.loadedDocumentName = file.name;
      document.getElementById('uploaded-doc-name').textContent = file.name;
      document.getElementById('doc-badge-container').classList.remove('hidden');
      updateUploadedFileRole(appState.uploadedFileRole);
      showToast(`已載入「${file.name}」`);
    }
  } catch (err) {
    console.error('檔案解析失敗:', err);
    showToast('檔案解析發生異常，請確認檔案格式是否正確');
  } finally {
    event.target.value = '';
  }
}

async function handleBasisFilesUpload(event) {
  const files = Array.from(event.target.files || []);
  if (files.length === 0) return;

  for (const file of files) {
    try {
      const txt = await extractTextFromFileObj(file);
      appState.basisDocuments.push({ name: file.name, text: txt });
    } catch (e) {
      console.error('依據檔案讀取失敗', e);
    }
  }
  renderBasisFilesList();
  showToast(`已新增 ${files.length} 件檢核依據檔案`);
  event.target.value = '';
}

async function handleAttachmentUpload(event) {
  const files = Array.from(event.target.files || []);
  if (files.length === 0) return;

  for (const file of files) {
    const isImg = isImageFile(file);
    let extracted = '';
    if (!isImg) {
      try {
        extracted = await extractTextFromFileObj(file);
      } catch {
        extracted = `（附件檔案：${file.name}）`;
      }
    } else {
      extracted = `（圖片附件：${file.name}）`;
    }
    appState.uploadedAttachments.push({ name: file.name, text: extracted, isImage: isImg });
  }
  renderAttachmentList();
  showToast(`已新增 ${files.length} 件公文附件`);
  event.target.value = '';
}

async function refreshHistoryDrawer() {
  const { items, storage } = await loadHistoryList(appState.historyFilter);
  renderHistoryDrawer(items, storage);
}

function toggleHistoryDrawer(forceOpen = null) {
  const drawer = document.getElementById('history-drawer');
  if (!drawer) return;
  const shouldOpen = forceOpen === null ? drawer.classList.contains('hidden') : forceOpen;
  drawer.classList.toggle('hidden', !shouldOpen);
  if (shouldOpen) {
    refreshHistoryDrawer();
  }
}

async function restoreHistoryById(id) {
  const detail = await fetchHistoryDetail(id);
  if (!detail || !detail.result) {
    showToast('找不到該筆歷史檢核內容');
    return;
  }

  switchMode(detail.mode || 'anomaly', { skipToast: true, preserveInput: true });
  const textEl = document.getElementById('document-text');
  if (textEl && detail.inputSummary) {
    textEl.value = detail.inputSummary;
    updateCharCounter();
  }

  const timeStr = detail.createdAt
    ? new Date(detail.createdAt).toLocaleString('zh-TW', { hour12: false })
    : '';
  renderAuditDashboard(detail.result, timeStr);
  toggleHistoryDrawer(false);
  showToast(`已還原歷史紀錄：「${detail.title}」`);
}

async function runDocumentInspection() {
  const textVal = document.getElementById('document-text').value.trim();
  const rawRefLinks = (document.getElementById('reference-link-input')?.value || '').trim();
  const refLinks = parseMultipleUrls(rawRefLinks);
  const hasImage = Boolean(appState.uploadedImageBase64);
  const hasLoadedDoc = Boolean(appState.loadedDocumentText);
  const hasBasisFiles = appState.basisDocuments.length > 0;
  const hasAttachments = appState.uploadedAttachments.length > 0;

  if (!hasImage && !textVal && !hasLoadedDoc && !hasAttachments) {
    showToast('請先輸入文字、Ctrl+V 貼圖，或上傳檔案');
    return;
  }

  resetAuditDashboardUI();
  setAuditLoading(true);
  const currentSpec = MODE_SPECS[appState.currentMode];

  const mainBodyParts = [];
  if (textVal) mainBodyParts.push(`【使用者輸入文字/內容】：\n${textVal}`);
  if (hasLoadedDoc && appState.uploadedFileRole === 'source') {
    mainBodyParts.push(`【上傳檔案（${appState.loadedDocumentName}）內容】：\n${appState.loadedDocumentText}`);
  }
  const combinedMainText = mainBodyParts.join('\n\n');

  const basisParts = [];
  if (refLinks.length > 0) {
    basisParts.push(
      `【法規/參考連結清單（共 ${refLinks.length} 筆）】：\n` +
        refLinks.map((l, idx) => `${idx + 1}. ${l}`).join('\n')
    );
  }
  if (hasLoadedDoc && appState.uploadedFileRole === 'basis') {
    basisParts.push(`【上傳檢核依據檔案（${appState.loadedDocumentName}）】：\n${appState.loadedDocumentText}`);
  }
  if (hasBasisFiles) {
    appState.basisDocuments.forEach((doc, idx) => {
      basisParts.push(`【依據檔案 ${idx + 1}（${doc.name}）】：\n${doc.text}`);
    });
  }
  const combinedBasisText = basisParts.join('\n\n');

  const combinedAttachmentText = appState.uploadedAttachments
    .map((a, i) => `【附件 ${i + 1}：${a.name}】\n${a.text}`)
    .join('\n\n');

  const mentionsAttachment = checkAttachmentMentions(combinedMainText);
  const isMissingAttachment = appState.currentMode !== 'anomaly' && mentionsAttachment && !hasAttachments;

  try {
    const apiKey = (localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '').trim();
    const selectedModel = getActiveModelName();
    const payload = buildInspectionPayload({
      currentMode: appState.currentMode,
      currentSpec,
      combinedMainText,
      combinedBasisText,
      combinedAttachmentText,
      isMissingAttachment,
      hasImage,
      uploadedImageMime: appState.uploadedImageMime,
      uploadedImageBase64: appState.uploadedImageBase64
    });

    const { parsed: result, usedModel, fallbackUsed } = await requestCloudAiProxy(
      selectedModel,
      payload,
      apiKey
    );
    result._missingAttachment = isMissingAttachment;
    result._attachmentCount = appState.uploadedAttachments.length;

    renderAuditDashboard(result);

    // 自動歸檔至共享/本機歷史紀錄庫
    const autoSaveToggle = document.getElementById('auto-save-history-checkbox');
    if (!autoSaveToggle || autoSaveToggle.checked) {
      await saveHistoryRecord({
        mode: appState.currentMode,
        title: buildRecordTitle(textVal || appState.loadedDocumentText, appState.uploadedImageName || appState.loadedDocumentName),
        inputSummary: textVal || appState.loadedDocumentText || `圖片 OCR：${appState.uploadedImageName}`,
        modelUsed: usedModel,
        result
      });
      refreshHistoryDrawer();
    }

    if (fallbackUsed) {
      showToast(`進階模型通道忙碌逾時，已自動無縫切換至 ${getModelDisplayName(usedModel)} 完成檢核！`);
    } else {
      showToast(`【${currentSpec.title}】檢核完成（核心：${getModelDisplayName(usedModel)}）`);
    }
  } catch (err) {
    console.error('Cloud AI Audit Error:', err);
    const errBanner = document.getElementById('ai-error-banner');
    const errDetail = document.getElementById('ai-error-detail');
    if (errBanner && errDetail) {
      errBanner.classList.remove('hidden');
      errDetail.textContent = `連線失敗原因：${err.message || '無法連通雲端 AI'}。請確認 Cloudflare Worker 狀態或稍後重試。`;
    }
    showToast('雲端 AI 連線異常，請查看錯誤說明並點擊重試');
  } finally {
    setAuditLoading(false);
  }
}

function handleModelDropdownChange() {
  const dropdown = document.getElementById('selected-model-dropdown');
  const customContainer = document.getElementById('custom-model-container');
  if (dropdown && customContainer) {
    customContainer.classList.toggle('hidden', dropdown.value !== 'custom');
  }
}

function toggleApiKeyModal() {
  const modal = document.getElementById('modal-api-settings');
  modal.classList.toggle('hidden');

  const keyInput = document.getElementById('custom-api-key-input');
  if (keyInput) keyInput.value = localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '';

  const currentModel = getActiveModelName();
  const dropdown = document.getElementById('selected-model-dropdown');
  if (PRESET_MODELS.includes(currentModel)) {
    dropdown.value = currentModel;
  } else {
    dropdown.value = 'custom';
    const customInput = document.getElementById('custom-model-input');
    if (customInput) customInput.value = currentModel;
  }
  handleModelDropdownChange();
}

function saveApiKeyConfig() {
  const keyVal = document.getElementById('custom-api-key-input').value.trim();
  if (keyVal) {
    localStorage.setItem(STORAGE_KEYS.CUSTOM_API_KEY, keyVal);
  } else {
    localStorage.removeItem(STORAGE_KEYS.CUSTOM_API_KEY);
  }

  const dropdownVal = document.getElementById('selected-model-dropdown').value;
  if (dropdownVal === 'custom') {
    const customName = document.getElementById('custom-model-input').value.trim();
    localStorage.setItem(STORAGE_KEYS.SELECTED_MODEL, 'custom');
    localStorage.setItem(STORAGE_KEYS.CUSTOM_MODEL_NAME, customName || DEFAULT_MODEL);
  } else {
    localStorage.setItem(STORAGE_KEYS.SELECTED_MODEL, dropdownVal);
  }

  const active = getActiveModelName();
  syncModelSelectors(active);
  showToast(`設定已儲存！目前運算核心：${getModelDisplayName(active)}`);
  toggleApiKeyModal();
}

function bindEvents() {
  // Header controls
  document.getElementById('btn-load-sample')?.addEventListener('click', () => {
    const spec = MODE_SPECS[appState.currentMode];
    const textarea = document.getElementById('document-text');
    if (textarea && spec) {
      textarea.value = spec.sampleText;
      updateCharCounter();
      showToast(`已帶入【${spec.title}】測試範例！`);
    }
  });

  document.getElementById('ai-quick-model')?.addEventListener('change', e => {
    const val = e.target.value;
    localStorage.setItem(STORAGE_KEYS.SELECTED_MODEL, val);
    syncModelSelectors(val);
    showToast(`已切換為：${getModelDisplayName(val)}`);
  });

  document.getElementById('btn-open-history')?.addEventListener('click', () => toggleHistoryDrawer(true));
  document.getElementById('btn-close-history')?.addEventListener('click', () => toggleHistoryDrawer(false));
  document.getElementById('history-drawer-backdrop')?.addEventListener('click', () => toggleHistoryDrawer(false));

  document.getElementById('btn-open-settings')?.addEventListener('click', toggleApiKeyModal);
  document.getElementById('btn-close-settings')?.addEventListener('click', toggleApiKeyModal);
  document.getElementById('btn-cancel-settings')?.addEventListener('click', toggleApiKeyModal);
  document.getElementById('btn-save-settings')?.addEventListener('click', saveApiKeyConfig);
  document.getElementById('selected-model-dropdown')?.addEventListener('change', handleModelDropdownChange);

  // Mode buttons
  ['anomaly', 'letter', 'memo', 'minutes'].forEach(modeKey => {
    document.getElementById(`mode-btn-${modeKey}`)?.addEventListener('click', () => switchMode(modeKey));
  });

  // Input controls
  document.getElementById('document-text')?.addEventListener('input', updateCharCounter);
  document.getElementById('btn-clear-source')?.addEventListener('click', () => clearSourceInput(true));
  document.getElementById('btn-load-brief-example')?.addEventListener('click', () => {
    const spec = MODE_SPECS[appState.currentMode];
    const textarea = document.getElementById('document-text');
    if (textarea && spec?.briefExample) {
      textarea.value = spec.briefExample;
      updateCharCounter();
      showToast(`已帶入【${spec.title}】簡述需求範例！`);
    }
  });

  document.getElementById('btn-remove-image')?.addEventListener('click', () => removeUploadedImage(true));
  document.getElementById('btn-clear-doc')?.addEventListener('click', clearDocBadge);
  document.getElementsByName('uploaded-file-role').forEach(radio => {
    radio.addEventListener('change', e => updateUploadedFileRole(e.target.value));
  });

  document.getElementById('file-upload-input')?.addEventListener('change', handleFileUpload);
  document.getElementById('basis-files-input')?.addEventListener('change', handleBasisFilesUpload);
  document.getElementById('attachment-file-input')?.addEventListener('change', handleAttachmentUpload);

  // Dynamic list remove delegation
  document.getElementById('basis-files-list-container')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-remove-basis]');
    if (!btn) return;
    appState.basisDocuments.splice(Number(btn.dataset.removeBasis), 1);
    renderBasisFilesList();
  });

  document.getElementById('attachment-list-container')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-remove-attachment]');
    if (!btn) return;
    appState.uploadedAttachments.splice(Number(btn.dataset.removeAttachment), 1);
    renderAttachmentList();
  });

  // Inspection & Export buttons
  document.getElementById('run-audit-btn')?.addEventListener('click', runDocumentInspection);
  document.getElementById('btn-retry-audit')?.addEventListener('click', runDocumentInspection);
  document.getElementById('btn-copy-full-top')?.addEventListener('click', copyImprovedVersion);
  document.getElementById('btn-copy-full-bottom')?.addEventListener('click', copyImprovedVersion);
  document.getElementById('btn-copy-selected')?.addEventListener('click', copySelectedPortion);
  document.getElementById('btn-export-word')?.addEventListener('click', exportAuditToWord);

  // History filter & item actions
  document.getElementById('history-filter-mode')?.addEventListener('change', e => {
    appState.historyFilter.mode = e.target.value;
    refreshHistoryDrawer();
  });

  document.getElementById('history-filter-category')?.addEventListener('change', e => {
    appState.historyFilter.category = e.target.value;
    refreshHistoryDrawer();
  });

  let searchDebounce = null;
  document.getElementById('history-search-input')?.addEventListener('input', e => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      appState.historyFilter.keyword = e.target.value;
      refreshHistoryDrawer();
    }, 250);
  });

  document.getElementById('history-list-container')?.addEventListener('click', async e => {
    const restoreBtn = e.target.closest('[data-restore-history]');
    if (restoreBtn) {
      await restoreHistoryById(restoreBtn.dataset.restoreHistory);
      return;
    }
    const delBtn = e.target.closest('[data-delete-history]');
    if (delBtn) {
      await removeHistoryRecord(delBtn.dataset.deleteHistory);
      showToast('已刪除該筆歷史紀錄');
      refreshHistoryDrawer();
    }
  });

  // Clipboard image paste
  window.addEventListener('paste', e => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.indexOf('image') !== -1) {
        const file = items[i].getAsFile();
        if (file) {
          loadAndDisplayImage(file, '剪貼簿截圖.png');
          e.preventDefault();
          break;
        }
      }
    }
  });
}

window.addEventListener('DOMContentLoaded', () => {
  const current = getActiveModelName();
  syncModelSelectors(current);
  bindEvents();
  switchMode('anomaly', { skipToast: true });
  refreshHistoryDrawer();
});
