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
import { MODE_SPECS, normalizeModeKey } from './modes.js';
import { appState } from './state.js';
import {
  OFFICE_IMAGE_OCR_EXTS,
  extractEmbeddedImagesFromOfficeFile,
  extractPdfTextWithPages,
  extractTextFromFileObj,
  formatSkippedImagesNote,
  isImageFile,
  isPdfFile,
  ocrEmbeddedImages,
  ocrScannedPdfViaGemini,
  ocrSingleImageFile,
  optimizeImageFile,
  updateTextWithSkippedImagesNote,
  validateDocFileSize
} from './file-parser.js';
import {
  buildInspectionPayload,
  buildRefinementPayload,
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
  composeTextFromCompanyForm,
  formatImprovedText,
  openImageLightbox,
  renderAttachmentList,
  renderAuditDashboard,
  renderBasisFilesList,
  renderHistoryDrawer,
  renderTranscriptView,
  renderUploadedFilesList,
  resetAuditDashboardUI,
  setAuditLoading,
  setManualEditMode,
  showToast,
  switchResultTab,
  syncTranscriptTabVisibility
} from './ui-renderer.js';
import { copyImprovedVersion, copySelectedPortion, copySingleFormField, exportAuditToPdf, exportAuditToWord } from './exporter.js';
import { cycleThemePreference, initFontSizePreference, initThemeWatcher, toggleFontSizePreference } from './theme.js';
import {
  buildTranscriptPlainText,
  transcribeAudioSmart,
  validateAudioFile
} from './audio-transcriber.js';
import {
  bindProjectsEvents,
  fetchUserProjectAccess,
  handleIncomingProjectSyncHash,
  loadProjectsDashboard
} from './projects.js';
import {
  bindAppraisalEvents,
  loadAppraisalDashboard
} from './appraisal.js';
import {
  bindPermissionsEvents,
  handleIncomingDirectorySyncHash,
  loadPermissionsDashboard
} from './permissions.js';
import {
  bindTenderSpecsEvents,
  getSelectedTenderSpecsContext,
  loadTenderSpecsList,
  uploadPdfToGeminiFilesApi
} from './review-specs.js';
import {
  bindWorkEvents,
  handleIncomingDocSyncHash,
  loadWorkDashboard,
  openNewWorkTaskModalWithPrefill
} from './work.js';

import { formatRocDateTime } from './roc-date.js';

let audioTranscribeAbortController = null;
const MAX_UPLOADED_FILES = 10;
let uploadItemSeq = 0;

function nextUploadItemId() {
  uploadItemSeq += 1;
  return `upl_${Date.now()}_${uploadItemSeq}`;
}

function formatSkipMetaSuffix(skippedImages = [], skippedTinyCount = 0) {
  const parts = [];
  const pending = (skippedImages || []).filter(x => !x.ocrDone).length;
  if (pending > 0) parts.push(`略過 ${pending} 張圖已附註`);
  if (skippedTinyCount > 0) parts.push(`略過 ${skippedTinyCount} 小圖示`);
  return parts.length > 0 ? ` ｜ ${parts.join('、')}` : '';
}

function updateHeaderModelIndicator() {
  const model = getActiveModelName();
  const statusText = document.getElementById('ai-status-text');
  if (statusText) {
    statusText.textContent = getModelDisplayName(model);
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

function clearAllUploadedFiles(notify = false) {
  appState.uploadedItems = [];
  appState.uploadedImageBase64 = null;
  appState.uploadedImageMime = null;
  appState.uploadedImageName = '';
  appState.loadedDocumentText = '';
  appState.loadedDocumentName = '';
  appState.uploadedPdfFile = null;
  appState.uploadedPdfName = '';
  appState.uploadedFileRole = 'source';
  const fileInput = document.getElementById('file-upload-input');
  if (fileInput) fileInput.value = '';
  document.getElementById('pdf-upload-progress')?.classList.add('hidden');
  renderUploadedFilesList();
  if (notify) showToast('已移除全部上傳檔案');
}

function clearSourceInput(notify = true) {
  const textEl = document.getElementById('document-text');
  if (textEl) textEl.value = '';
  const refLinkEl = document.getElementById('reference-link-input');
  if (refLinkEl) refLinkEl.value = '';
  clearAllUploadedFiles(false);
  appState.basisDocuments = [];
  renderBasisFilesList();
  appState.uploadedAttachments = [];
  renderAttachmentList();
  resetAuditDashboardUI();
  updateCharCounter();
  if (notify) showToast('已清空所有輸入來源、依據與附件');
}

function saveCurrentModeWorkspace() {
  const ws = appState.modeWorkspaces[appState.currentMode];
  if (!ws) return;
  ws.lastAuditResult = appState.lastAuditResult;
  ws.revisionHistory = [...appState.revisionHistory];
  ws.refinementMessages = [...appState.refinementMessages];
  ws.isManuallyEdited = appState.isManuallyEdited;
  ws.uploadedItems = [...(appState.uploadedItems || [])];
  ws.basisDocuments = [...(appState.basisDocuments || [])];
  ws.uploadedAttachments = [...(appState.uploadedAttachments || [])];
  const refLinkEl = document.getElementById('reference-link-input');
  ws.referenceLinks = refLinkEl ? refLinkEl.value : '';
  const textEl = document.getElementById('document-text');
  if (textEl) ws.textInput = textEl.value;
}

function updateMinutesSourceUI() {
  const isMinutes = appState.currentMode === 'minutes';
  const isAudioSource = isMinutes && appState.minutesInputMode === 'audio';

  document.getElementById('minutes-source-tabs')?.classList.toggle('hidden', !isMinutes);
  document.getElementById('minutes-format-tabs')?.classList.toggle('hidden', !isMinutes);
  document.getElementById('audio-upload-section')?.classList.toggle('hidden', !isAudioSource);
  document.getElementById('text-input-group')?.classList.toggle('hidden', isAudioSource);
  document.getElementById('main-audit-action-row')?.classList.toggle('hidden', isAudioSource);

  const audioTab = document.getElementById('btn-minutes-source-audio');
  const textTab = document.getElementById('btn-minutes-source-text');
  if (audioTab && textTab) {
    const activeCls =
      'py-1.5 px-2.5 rounded-md text-sm font-semibold bg-white dark:bg-stone-700 text-brand-700 dark:text-brand-300 dark:ring-1 dark:ring-brand-400/50 shadow-2xs flex items-center justify-center gap-1.5 transition';
    const inactiveCls =
      'py-1.5 px-2.5 rounded-md text-sm font-medium text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white flex items-center justify-center gap-1.5 transition';
    audioTab.className = isAudioSource ? activeCls : inactiveCls;
    textTab.className = isAudioSource ? inactiveCls : activeCls;
  }
}

function setMinutesFormat(fmt) {
  appState.minutesFormat = fmt === 'company_memo' ? 'company_memo' : 'formal';
  document.querySelectorAll('[data-minutes-format]').forEach(btn => {
    const active = btn.dataset.minutesFormat === appState.minutesFormat;
    btn.className = active
      ? 'flex-1 py-1 px-2 rounded-md text-[0.8125rem] font-semibold bg-white dark:bg-stone-700 text-brand-700 dark:text-brand-300 dark:ring-1 dark:ring-brand-400/50 shadow-2xs transition'
      : 'flex-1 py-1 px-2 rounded-md text-[0.8125rem] font-medium text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white transition';
  });
}

function setMinutesInputMode(sourceMode) {
  appState.minutesInputMode = sourceMode === 'text' ? 'text' : 'audio';
  updateMinutesSourceUI();
}

function setOfficialSubType(subType) {
  const valid = ['letter', 'memo', 'memorandum', 'meeting_notice'];
  appState.officialSubType = valid.includes(subType) ? subType : 'letter';
  document.querySelectorAll('[data-official-subtype]').forEach(btn => {
    const active = btn.dataset.officialSubtype === appState.officialSubType;
    btn.className = active
      ? 'flex-1 min-w-[4rem] py-1.5 px-2 rounded-md text-sm font-semibold whitespace-nowrap bg-white dark:bg-stone-700 text-brand-700 dark:text-brand-300 dark:ring-1 dark:ring-brand-400/50 shadow-2xs transition'
      : 'flex-1 min-w-[4rem] py-1.5 px-2 rounded-md text-sm font-medium whitespace-nowrap text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white transition';
  });
}

function setActiveTopNavVisual(activeKey) {
  const allKeys = ['work', 'official', 'minutes', 'review', 'projects', 'appraisal', 'permissions'];
  allKeys.forEach(k => {
    const btn = document.getElementById(`mode-btn-${k}`);
    if (!btn) return;
    const isHidden = btn.classList.contains('hidden');
    btn.className =
      (isHidden ? 'hidden ' : '') +
      (k === activeKey
        ? 'mode-btn px-3.5 py-1 rounded-md text-sm font-semibold whitespace-nowrap shrink-0 bg-white dark:bg-stone-700 text-brand-700 dark:text-brand-300 dark:ring-1 dark:ring-brand-400/50 shadow-2xs transition'
        : 'mode-btn px-3.5 py-1 rounded-md text-sm font-medium whitespace-nowrap shrink-0 text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white transition');
  });

  document.querySelectorAll('[data-mobile-mode]').forEach(btn => {
    const isHidden = btn.classList.contains('hidden');
    const isActive = btn.dataset.mobileMode === activeKey;
    btn.className =
      (isHidden ? 'hidden ' : '') +
      (isActive
        ? 'mobile-mode-btn flex-1 py-1.5 px-2 rounded-md text-sm font-semibold whitespace-nowrap shrink-0 bg-brand-600 text-white'
        : 'mobile-mode-btn flex-1 py-1.5 px-2 rounded-md text-sm font-medium whitespace-nowrap shrink-0 bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300');
  });
}

function showWorkspaceView(viewKey) {
  const isDocMode = ['official', 'review', 'minutes'].includes(viewKey);
  document.getElementById('doc-checker-workspace')?.classList.toggle('hidden', !isDocMode);
  document.getElementById('work-workspace')?.classList.toggle('hidden', viewKey !== 'work');
  document.getElementById('projects-workspace')?.classList.toggle('hidden', viewKey !== 'projects');
  document.getElementById('appraisal-workspace')?.classList.toggle('hidden', viewKey !== 'appraisal');
  document.getElementById('permissions-workspace')?.classList.toggle('hidden', viewKey !== 'permissions');
  setActiveTopNavVisual(viewKey);
}

function openStandaloneSection(sectionKey) {
  if (sectionKey === 'work') {
    if (!appState.projectAccess?.canViewWork) {
      showToast('「工作」分頁目前尚未開放或您尚未獲得權限');
      return;
    }
    showWorkspaceView('work');
    loadWorkDashboard();
  } else if (sectionKey === 'projects') {
    if (!appState.projectAccess?.canViewProjects) {
      showToast('您尚未獲得「計畫」頁面存取權限');
      return;
    }
    showWorkspaceView('projects');
    loadProjectsDashboard();
  } else if (sectionKey === 'appraisal') {
    if (!appState.projectAccess?.canViewAppraisal) {
      showToast('僅副理、14124／13120 計畫經理或其代理人可進入「考核」分頁');
      return;
    }
    showWorkspaceView('appraisal');
    loadAppraisalDashboard();
  } else if (sectionKey === 'permissions') {
    if (!appState.projectAccess?.canManagePermissions) {
      showToast('僅系統管理員可進入「權限」管理分頁');
      return;
    }
    showWorkspaceView('permissions');
    loadPermissionsDashboard();
  }
}

function switchMode(rawModeKey, { skipToast = false, preserveInput = false } = {}) {
  if (rawModeKey === 'work' || rawModeKey === 'projects' || rawModeKey === 'appraisal' || rawModeKey === 'permissions') {
    openStandaloneSection(rawModeKey);
    return;
  }
  const modeKey = normalizeModeKey(rawModeKey);
  if (!MODE_SPECS[modeKey]) return;
  if (rawModeKey === 'letter') setOfficialSubType('letter');
  if (rawModeKey === 'memo') setOfficialSubType('memo');

  // 先保存原模式的工作台內容，切換回來不遺失
  saveCurrentModeWorkspace();
  appState.currentMode = modeKey;
  const spec = MODE_SPECS[modeKey];
  showWorkspaceView(modeKey);

  const btnTextEl = document.getElementById('run-audit-btn-text');
  if (btnTextEl) btnTextEl.textContent = spec.buttonText || '執行檢核';

  document.getElementById('official-subtype-tabs')?.classList.toggle('hidden', modeKey !== 'official');
  document.getElementById('review-controls-group')?.classList.toggle('hidden', modeKey !== 'review');
  const strictWrap = document.getElementById('strict-proofread-wrap');
  const strictChk = document.getElementById('strict-proofread-checkbox');
  if (strictWrap) strictWrap.classList.toggle('hidden', modeKey === 'review');
  if (strictChk) strictChk.checked = false;
  if (modeKey === 'review') {
    loadTenderSpecsList();
  }

  const m1Label = document.getElementById('label-metric-1');
  const m2Label = document.getElementById('label-metric-2');
  const m3Label = document.getElementById('label-metric-3');
  const m4Label = document.getElementById('label-metric-4');
  const tabImp = document.getElementById('tab-label-improved');
  const tabTyp = document.getElementById('tab-label-typos');
  const tabIss = document.getElementById('tab-label-issues');
  const loadTitle = document.getElementById('audit-loading-title');
  const loadDesc = document.getElementById('audit-loading-desc');
  if (modeKey === 'review') {
    if (m1Label) m1Label.textContent = '章節完整度';
    if (m2Label) m2Label.textContent = '契約規範符合度';
    if (m3Label) m3Label.textContent = '重大／技術缺失';
    if (m4Label) m4Label.textContent = '工程與資安風險';
    if (tabImp) tabImp.textContent = '計畫審查意見表';
    if (tabTyp) tabTyp.textContent = '文字與圖說勘誤';
    if (tabIss) tabIss.textContent = '審查總評與風險';
    if (loadTitle) loadTitle.textContent = '正在進行專業工程實質審查...';
    if (loadDesc) loadDesc.textContent = '比對契約規範、工程標準、量化指標與施工／職安風險中';
  } else {
    if (m1Label) m1Label.textContent = '結構與附件';
    if (m2Label) m2Label.textContent = '稱謂與法規';
    if (m3Label) m3Label.textContent = '勘誤與用字';
    if (m4Label) m4Label.textContent = '機敏與國安';
    if (tabImp) tabImp.textContent = modeKey === 'official' ? '修正全文' : '會議紀錄';
    if (tabTyp) tabTyp.textContent = '勘誤對照';
    if (tabIss) tabIss.textContent = '診斷重點';
    if (loadTitle) loadTitle.textContent = '正在檢核內容...';
    if (loadDesc) loadDesc.textContent = '比對語意錯字、用語規範與敏感特徵中';
  }

  const revTplBtn = document.getElementById('btn-load-revision-template');
  if (revTplBtn) {
    revTplBtn.classList.toggle('hidden', modeKey !== 'official');
  }

  // 審查分頁已具備「標案招標規範庫」與多檔「待檢核／參考依據」切換，隱藏下方重複折疊區
  const showOfficialSections = modeKey === 'official' || modeKey === 'minutes';
  document.getElementById('official-extras-group')?.classList.toggle('hidden', !showOfficialSections);
  updateMinutesSourceUI();

  const improvedTitleEl = document.getElementById('improved-text-title');
  if (improvedTitleEl) {
    improvedTitleEl.textContent =
      modeKey === 'review'
        ? '計畫審查意見表'
        : modeKey === 'official'
          ? '修正後正式公文'
          : '修正後正式會議紀錄';
  }

  // 還原目標模式各自獨立保存的工作台狀態（含上傳檔案、依據、附件與法規連結）
  const targetWs = appState.modeWorkspaces[modeKey];
  if (!preserveInput && targetWs) {
    const textEl = document.getElementById('document-text');
    if (textEl) {
      textEl.value = targetWs.textInput || '';
      updateCharCounter();
    }
    const refLinkEl = document.getElementById('reference-link-input');
    if (refLinkEl) refLinkEl.value = targetWs.referenceLinks || '';
    appState.uploadedItems = [...(targetWs.uploadedItems || [])];
    appState.basisDocuments = [...(targetWs.basisDocuments || [])];
    appState.uploadedAttachments = [...(targetWs.uploadedAttachments || [])];
    renderUploadedFilesList();
    renderBasisFilesList();
    renderAttachmentList();
    appState.revisionHistory = [...targetWs.revisionHistory];
    appState.refinementMessages = [...targetWs.refinementMessages];
    appState.isManuallyEdited = Boolean(targetWs.isManuallyEdited);

    if (targetWs.lastAuditResult) {
      renderAuditDashboard(targetWs.lastAuditResult);
    } else {
      resetAuditDashboardUI();
      if (modeKey === 'minutes' && appState.transcriptSegments.length > 0) {
        syncTranscriptTabVisibility();
        switchResultTab('transcript');
      }
    }
  } else {
    syncTranscriptTabVisibility();
  }

  if (!skipToast) {
    showToast(`已切換至【${spec.title}】模式`);
  }
}

function setPdfProgress(visible, pct = 0, stage = '') {
  const progBox = document.getElementById('pdf-upload-progress');
  const progStage = document.getElementById('pdf-upload-stage');
  const progPct = document.getElementById('pdf-upload-pct');
  const progBar = document.getElementById('pdf-upload-bar');
  if (!progBox) return;
  progBox.classList.toggle('hidden', !visible);
  if (visible) {
    if (progStage) progStage.textContent = stage;
    if (progPct) progPct.textContent = `${pct}%`;
    if (progBar) progBar.style.width = `${pct}%`;
  }
}

async function parseFileToTextWithAutoOcr(file, { labelPrefix = '' } = {}) {
  const ext = (file.name || '').split('.').pop().toLowerCase();
  if (isImageFile(file)) {
    const opt = await optimizeImageFile(file, file.name);
    showToast(`${labelPrefix}正在執行圖片 OCR：「${file.name}」...`);
    const ocrText = await ocrSingleImageFile(file, file.name);
    return {
      text: ocrText,
      isImage: true,
      dataUrl: opt.dataUrl,
      skippedImages: [],
      skippedTinyCount: 0,
      ocrCount: ocrText ? 1 : 0
    };
  }
  if (isPdfFile(file)) {
    let text = '';
    try {
      const parsed = await extractPdfTextWithPages(file);
      text = parsed.text || '';
    } catch {
      text = '';
    }
    if (text.length < 200) {
      showToast(`${labelPrefix}偵測到掃描型 PDF，正在自動執行 OCR：「${file.name}」...`);
      setPdfProgress(true, 10, `掃描型 PDF OCR：${file.name}`);
      try {
        text = await ocrScannedPdfViaGemini(file, uploadPdfToGeminiFilesApi, {
          onProgress: (pct, msg) => setPdfProgress(true, pct, `${file.name}：${msg}`)
        });
      } finally {
        setPdfProgress(false);
      }
    }
    return {
      text,
      isImage: false,
      dataUrl: '',
      skippedImages: [],
      skippedTinyCount: 0,
      ocrCount: 0
    };
  }

  let text = await extractTextFromFileObj(file);
  let skippedImages = [];
  let skippedTinyCount = 0;
  let ocrCount = 0;
  if (OFFICE_IMAGE_OCR_EXTS.has(ext)) {
    try {
      const found = await extractEmbeddedImagesFromOfficeFile(file);
      skippedImages = found.skippedImages;
      skippedTinyCount = found.skippedTinyCount;
      if (found.ocrTargets.length > 0) {
        showToast(`${labelPrefix}正在自動 OCR「${file.name}」內嵌圖片（0/${found.ocrTargets.length}）...`);
        const ocrBlock = await ocrEmbeddedImages(found.ocrTargets, {
          onProgress: (done, total) => {
            showToast(`${labelPrefix}正在自動 OCR「${file.name}」內嵌圖片（${done}/${total}）...`);
          }
        });
        if (ocrBlock) {
          text = `${text}${ocrBlock}`.trim();
          ocrCount = found.ocrTargets.length;
        }
      }
      const skipNote = formatSkippedImagesNote(skippedImages, skippedTinyCount);
      if (skipNote) text = `${text}${skipNote}`.trim();
    } catch (ocrErr) {
      console.warn('內嵌圖片 OCR 略過：', ocrErr);
    }
  }
  return {
    text,
    isImage: false,
    dataUrl: '',
    skippedImages,
    skippedTinyCount,
    ocrCount
  };
}

async function loadAndDisplayImage(file, defaultName) {
  if (appState.uploadedItems.length >= MAX_UPLOADED_FILES) {
    showToast(`最多可同時上傳 ${MAX_UPLOADED_FILES} 份檔案，請先移除部分檔案再新增`);
    return;
  }
  try {
    const optimized = await optimizeImageFile(file, defaultName);
    appState.uploadedItems.push({
      id: nextUploadItemId(),
      kind: 'image',
      name: optimized.name,
      role: 'source',
      meta: '圖片截圖（支援 AI OCR 校對與國安審查，點擊縮圖可放大）',
      base64: optimized.base64,
      mimeType: optimized.mimeType,
      dataUrl: optimized.dataUrl,
      skippedImages: [],
      skippedTinyCount: 0
    });
    renderUploadedFilesList();
    showToast(`已載入圖片「${optimized.name}」（目前共 ${appState.uploadedItems.length} 份）！`);
  } catch (err) {
    console.error('圖片處理失敗:', err);
    showToast('圖片載入失敗，請確認圖檔格式是否正確');
  }
}

async function handleFileUpload(event) {
  const incoming = Array.from(event.target.files || []);
  if (incoming.length === 0) return;

  const remaining = MAX_UPLOADED_FILES - appState.uploadedItems.length;
  if (remaining <= 0) {
    showToast(`最多可同時上傳 ${MAX_UPLOADED_FILES} 份檔案，請先移除部分檔案再新增`);
    event.target.value = '';
    return;
  }
  const files = incoming.slice(0, remaining);
  if (incoming.length > remaining) {
    showToast(`已達上限 ${MAX_UPLOADED_FILES} 份，本次僅先載入前 ${remaining} 份檔案`);
  }

  let addedCount = 0;
  let failedCount = 0;
  let lastErrMsg = '';
  try {
    for (const file of files) {
      const sizeCheck = validateDocFileSize(file);
      if (!sizeCheck.ok) {
        lastErrMsg = sizeCheck.message;
        failedCount += 1;
        continue;
      }
      try {
        if (isImageFile(file)) {
          await loadAndDisplayImage(file, file.name);
          addedCount += 1;
        } else if (isPdfFile(file)) {
          const mb = (file.size / (1024 * 1024)).toFixed(1);
          let extracted = { numPages: 0, text: '' };
          if (file.size <= 4 * 1024 * 1024) {
            try {
              extracted = await extractPdfTextWithPages(file);
            } catch {
              extracted = { numPages: 0, text: '' };
            }
          }
          if (file.size <= 4 * 1024 * 1024 && extracted.text.length >= 200) {
            appState.uploadedItems.push({
              id: nextUploadItemId(),
              kind: 'text',
              name: file.name,
              role: 'source',
              meta: `文字型 PDF（${extracted.numPages} 頁、${extracted.text.length.toLocaleString('zh-TW')} 字）`,
              text: extracted.text,
              skippedImages: [],
              skippedTinyCount: 0
            });
          } else {
            appState.uploadedItems.push({
              id: nextUploadItemId(),
              kind: 'pdf_api',
              name: file.name,
              role: 'source',
              meta: `大檔／掃描型 PDF（${mb} MB）— 執行檢核時直傳 AI 完整閱讀各頁`,
              file,
              skippedImages: [],
              skippedTinyCount: 0
            });
          }
          addedCount += 1;
          renderUploadedFilesList();
        } else {
          const parsed = await parseFileToTextWithAutoOcr(file);
          const ocrMeta = parsed.ocrCount > 0 ? ` ｜ 已自動 OCR ${parsed.ocrCount} 張圖` : '';
          const skipMeta = formatSkipMetaSuffix(parsed.skippedImages, parsed.skippedTinyCount);
          appState.uploadedItems.push({
            id: nextUploadItemId(),
            kind: 'text',
            name: file.name,
            role: 'source',
            meta: `${parsed.text.length.toLocaleString('zh-TW')} 字${ocrMeta}${skipMeta}`,
            text: parsed.text,
            skippedImages: parsed.skippedImages,
            skippedTinyCount: parsed.skippedTinyCount
          });
          addedCount += 1;
          renderUploadedFilesList();
        }
      } catch (err) {
        console.error('檔案解析失敗:', file.name, err);
        lastErrMsg = err?.message
          ? `「${file.name}」：${err.message}`
          : `「${file.name}」解析發生異常，請確認檔案格式是否正確`;
        failedCount += 1;
      }
    }
    if (addedCount > 0 && failedCount === 0) {
      showToast(`已新增 ${addedCount} 份檔案（目前共 ${appState.uploadedItems.length} 份）`);
    } else if (addedCount > 0 && failedCount > 0) {
      showToast(`已新增 ${addedCount} 份檔案，另有 ${failedCount} 份失敗（${lastErrMsg}）`);
    } else if (failedCount > 0) {
      showToast(lastErrMsg);
    }
  } finally {
    event.target.value = '';
  }
}

async function handleBasisFilesUpload(event) {
  const files = Array.from(event.target.files || []);
  if (files.length === 0) return;

  let added = 0;
  let failed = 0;
  let lastErrMsg = '';
  for (const file of files) {
    const sizeCheck = validateDocFileSize(file);
    if (!sizeCheck.ok) {
      lastErrMsg = sizeCheck.message;
      failed += 1;
      continue;
    }
    try {
      const parsed = await parseFileToTextWithAutoOcr(file, { labelPrefix: '【依據】' });
      appState.basisDocuments.push({
        name: file.name,
        text: parsed.text,
        dataUrl: parsed.dataUrl,
        skippedImages: parsed.skippedImages,
        skippedTinyCount: parsed.skippedTinyCount
      });
      added += 1;
    } catch (e) {
      console.error('依據檔案讀取失敗', file.name, e);
      lastErrMsg = e?.message
        ? `依據檔案「${file.name}」：${e.message}`
        : `依據檔案「${file.name}」解析失敗，請確認格式`;
      failed += 1;
    }
  }
  renderBasisFilesList();
  if (added > 0 && failed === 0) {
    showToast(`已新增 ${added} 件檢核依據檔案`);
  } else if (added > 0 && failed > 0) {
    showToast(`已新增 ${added} 件依據檔案，另有 ${failed} 件失敗（${lastErrMsg}）`);
  } else if (failed > 0) {
    showToast(lastErrMsg);
  }
  event.target.value = '';
}

async function handleAttachmentUpload(event) {
  const files = Array.from(event.target.files || []);
  if (files.length === 0) return;

  let added = 0;
  let warnMsg = '';
  for (const file of files) {
    const sizeCheck = validateDocFileSize(file);
    if (!sizeCheck.ok) {
      showToast(sizeCheck.message);
      continue;
    }
    try {
      const parsed = await parseFileToTextWithAutoOcr(file, { labelPrefix: '【附件】' });
      appState.uploadedAttachments.push({
        name: file.name,
        text: parsed.text || `（附件檔案：${file.name}）`,
        isImage: parsed.isImage,
        dataUrl: parsed.dataUrl,
        skippedImages: parsed.skippedImages,
        skippedTinyCount: parsed.skippedTinyCount
      });
      added += 1;
    } catch (e) {
      appState.uploadedAttachments.push({
        name: file.name,
        text: `（附件檔案：${file.name}）`,
        isImage: isImageFile(file),
        dataUrl: '',
        skippedImages: [],
        skippedTinyCount: 0
      });
      if (e?.message) {
        warnMsg = `附件「${file.name}」僅記錄檔名（${e.message}）`;
      }
      added += 1;
    }
  }
  renderAttachmentList();
  if (warnMsg) {
    showToast(warnMsg);
  } else if (added > 0) {
    showToast(`已新增 ${added} 件隨文附件`);
  }
  event.target.value = '';
}

async function runManualOcrOnSkippedEntry(entry, imgId, btnEl, onAfterUpdate) {
  const target = (entry?.skippedImages || []).find(x => x.id === imgId);
  if (!target || target.ocrDone) return;
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = '辨識中...';
  }
  try {
    const ocrText = await ocrSingleImageFile(target.file, target.name);
    target.ocrDone = true;
    const merged = ocrText ? `${entry.text || ''}\n\n${ocrText}` : (entry.text || '');
    entry.text = updateTextWithSkippedImagesNote(merged, entry.skippedImages, entry.skippedTinyCount);
    if (typeof onAfterUpdate === 'function') onAfterUpdate(entry);
    showToast(ocrText ? `已完成「${target.name}」補做 OCR 並併入內容！` : `「${target.name}」未辨識出有效文字`);
  } catch (err) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = '補做 OCR';
    }
    showToast(`補做 OCR 失敗：${err?.message || '請稍後再試'}`);
  }
}

async function runManualOcrAllOnSkippedEntry(entry, btnEl, onAfterUpdate) {
  const pending = (entry?.skippedImages || []).filter(x => x && !x.ocrDone);
  if (pending.length === 0) return;
  const origLabel = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = `辨識中 (0/${pending.length})...`;
  }
  try {
    const ocrBlock = await ocrEmbeddedImages(pending, {
      onProgress: (done, total) => {
        if (btnEl) btnEl.textContent = `辨識中 (${done}/${total})...`;
      }
    });
    pending.forEach(t => {
      t.ocrDone = true;
    });
    const merged = ocrBlock ? `${entry.text || ''}${ocrBlock}` : (entry.text || '');
    entry.text = updateTextWithSkippedImagesNote(merged, entry.skippedImages, entry.skippedTinyCount);
    if (typeof onAfterUpdate === 'function') onAfterUpdate(entry);
    showToast(`已完成全部 ${pending.length} 張補做 OCR 並併入內容！`);
  } catch (err) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = origLabel || '一鍵全部補做 OCR';
    }
    showToast(`批次補做 OCR 失敗：${err?.message || '請稍後再試'}`);
  }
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
    ? formatRocDateTime(detail.createdAt, { includeSeconds: true })
    : '';
  renderAuditDashboard(detail.result, timeStr);
  toggleHistoryDrawer(false);
  if (window.innerWidth < 1024) {
    document.getElementById('audit-result-container')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  showToast(`已還原歷史紀錄：「${detail.title}」`);
}

async function runDocumentInspection({ overrideText = null } = {}) {
  const textVal =
    overrideText !== null ? String(overrideText).trim() : document.getElementById('document-text').value.trim();
  const isReviewMode = appState.currentMode === 'review';
  const rawRefLinks = isReviewMode ? '' : (document.getElementById('reference-link-input')?.value || '').trim();
  const refLinks = parseMultipleUrls(rawRefLinks);
  const uploadedItems = appState.uploadedItems || [];
  const hasBasisFiles = !isReviewMode && appState.basisDocuments.length > 0;
  const hasAttachments = !isReviewMode && appState.uploadedAttachments.length > 0;

  if (!textVal && uploadedItems.length === 0 && !hasAttachments) {
    showToast('請先輸入文字、Ctrl+V 貼圖，或上傳檔案');
    return;
  }

  appState.revisionHistory = [];
  appState.refinementMessages = [];
  resetAuditDashboardUI();
  setAuditLoading(true);
  const currentSpec = MODE_SPECS[appState.currentMode];

  const mainBodyParts = [];
  if (textVal) mainBodyParts.push(`【使用者輸入文字/內容】：\n${textVal}`);
  const sourceTextItems = uploadedItems.filter(it => it.kind === 'text' && it.role !== 'basis');
  sourceTextItems.forEach((it, idx) => {
    const label = sourceTextItems.length > 1 ? `送審／待檢核檔案 ${idx + 1}（${it.name}）` : `上傳檔案（${it.name}）內容`;
    mainBodyParts.push(`【${label}】：\n${it.text}`);
  });
  const combinedMainText = mainBodyParts.join('\n\n');

  const basisParts = [];
  if (refLinks.length > 0) {
    basisParts.push(
      `【法規/參考連結清單（共 ${refLinks.length} 筆）】：\n` +
        refLinks.map((l, idx) => `${idx + 1}. ${l}`).join('\n')
    );
  }
  uploadedItems
    .filter(it => it.kind === 'text' && it.role === 'basis')
    .forEach(it => {
      basisParts.push(`【上傳參考依據檔案（${it.name}）】：\n${it.text}`);
    });
  if (hasBasisFiles) {
    appState.basisDocuments.forEach((doc, idx) => {
      basisParts.push(`【依據檔案 ${idx + 1}（${doc.name}）】：\n${doc.text}`);
    });
  }
  let specCtx = { isProjectMode: false, activeProjectTag: '', combinedSpecText: '' };
  if (appState.currentMode === 'review') {
    specCtx = await getSelectedTenderSpecsContext();
    if (specCtx.combinedSpecText) basisParts.unshift(specCtx.combinedSpecText);
  }
  const combinedBasisText = basisParts.join('\n\n');

  const combinedAttachmentText = isReviewMode
    ? ''
    : appState.uploadedAttachments
        .map((a, i) => `【附件 ${i + 1}：${a.name}】\n${a.text}`)
        .join('\n\n');

  const mentionsAttachment = checkAttachmentMentions(combinedMainText);
  const isMissingAttachment = appState.currentMode !== 'review' && mentionsAttachment && !hasAttachments;

  try {
    const pdfItems = uploadedItems.filter(it => it.kind === 'pdf_api' && it.file);
    const pdfFileDatas = [];
    for (let i = 0; i < pdfItems.length; i++) {
      const it = pdfItems[i];
      setPdfProgress(true, 0, `(${i + 1}/${pdfItems.length}) 準備上傳 ${it.name}...`);
      const uploadedMeta = await uploadPdfToGeminiFilesApi(it.file, (pct, stage) => {
        setPdfProgress(true, pct, `(${i + 1}/${pdfItems.length}) ${it.name}：${stage}`);
      });
      pdfFileDatas.push({ ...uploadedMeta, role: it.role || 'source' });
    }

    const uploadedImages = uploadedItems
      .filter(it => it.kind === 'image' && it.base64)
      .map(it => ({
        mimeType: it.mimeType || 'image/jpeg',
        base64: it.base64,
        name: it.name,
        role: it.role || 'source'
      }));

    const apiKey = (localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '').trim();
    const selectedModel = getActiveModelName();
    const strictProofread =
      (appState.currentMode === 'official' || appState.currentMode === 'minutes') &&
      Boolean(document.getElementById('strict-proofread-checkbox')?.checked);
    const payload = buildInspectionPayload({
      currentMode: appState.currentMode,
      officialSubType: appState.officialSubType,
      minutesFormat: appState.minutesFormat,
      reviewDocType: appState.reviewDocType,
      currentSpec,
      combinedMainText,
      combinedBasisText,
      combinedAttachmentText,
      isMissingAttachment,
      pdfFileDatas,
      uploadedImages,
      hasProjectSpecs: specCtx.isProjectMode,
      activeProjectTag: specCtx.activeProjectTag,
      strictProofread
    });

    const { parsed: result, usedModel, fallbackUsed } = await requestCloudAiProxy(
      selectedModel,
      payload,
      apiKey
    );
    result._missingAttachment = isMissingAttachment;
    result._attachmentCount = appState.uploadedAttachments.length;

    appState.revisionHistory = [];
    appState.refinementMessages = [];
    appState.isManuallyEdited = false;
    renderAuditDashboard(result);
    saveCurrentModeWorkspace();

    // 自動歸檔至共享/本機歷史紀錄庫
    const autoSaveToggle = document.getElementById('auto-save-history-checkbox');
    if (!autoSaveToggle || autoSaveToggle.checked) {
      const firstUploadName = uploadedItems[0]?.name || '';
      const firstTextBody = sourceTextItems[0]?.text || '';
      const summaryFallback = uploadedItems.map(it => it.name).join('、');
      await saveHistoryRecord({
        mode: appState.currentMode,
        title: buildRecordTitle(textVal || firstTextBody, firstUploadName),
        inputSummary: textVal || firstTextBody || `上傳多檔（共 ${uploadedItems.length} 份）：${summaryFallback}`,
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
    setPdfProgress(false);
  }
}

function updateManualEditCharCount() {
  const textarea = document.getElementById('manual-edit-textarea');
  const counter = document.getElementById('manual-edit-char-count');
  if (textarea && counter) {
    counter.textContent = `${textarea.value.length} 字`;
  }
}

function ensureManualEditCommitted(actionLabel) {
  if (!appState.isManualEditing) return true;
  showToast(`您正在手動編輯中，請先點擊「確認儲存」或「取消」再${actionLabel}`);
  document.getElementById('manual-edit-textarea')?.focus();
  return false;
}

function enterManualEditMode() {
  if (!appState.lastAuditResult?.improvedText) {
    showToast('尚無可編輯的修訂內容');
    return;
  }
  const textarea = document.getElementById('manual-edit-textarea');
  if (textarea) {
    textarea.value = formatImprovedText(appState.lastAuditResult.improvedText, appState.currentMode);
    updateManualEditCharCount();
  }
  setManualEditMode(true);
  textarea?.focus();
}

function saveManualEdit() {
  if (!appState.lastAuditResult) return;
  const textarea = document.getElementById('manual-edit-textarea');
  const editedText = (textarea?.value || '').trim();
  if (!editedText) {
    showToast('內容不可為空白，若要放棄修改請點擊「取消」');
    return;
  }

  const prevFormatted = formatImprovedText(appState.lastAuditResult.improvedText, appState.currentMode);
  if (editedText !== prevFormatted) {
    appState.revisionHistory.push(appState.lastAuditResult.improvedText);
    appState.lastAuditResult.improvedText = editedText;
    appState.isManuallyEdited = true;
    renderAuditDashboard(appState.lastAuditResult);
    saveCurrentModeWorkspace();
    showToast('已確認儲存手動編輯內容！匯出 Word / PDF 將採用此版本');
  } else {
    setManualEditMode(false);
    showToast('內容未變更，已退出編輯模式');
  }
}

function cancelManualEdit() {
  setManualEditMode(false);
  showToast('已取消本次手動編輯');
}

async function runChatRefinement() {
  if (!ensureManualEditCommitted('執行對話修訂')) return;
  const inputEl = document.getElementById('chat-refinement-input');
  const sendBtn = document.getElementById('btn-send-refinement');
  const instruction = (inputEl?.value || '').trim();
  if (!instruction) {
    showToast('請先輸入修訂指示');
    return;
  }
  if (!appState.lastAuditResult?.improvedText) {
    showToast('請先執行檢核或生成文稿後再進行對話修訂');
    return;
  }

  const currentSpec = MODE_SPECS[appState.currentMode];
  const prevText = appState.lastAuditResult.improvedText;
  if (sendBtn) {
    sendBtn.disabled = true;
    sendBtn.textContent = '修訂中...';
  }

  try {
    const apiKey = (localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '').trim();
    const selectedModel = getActiveModelName();
    const payload = buildRefinementPayload({
      currentMode: appState.currentMode,
      currentSpec,
      currentText: prevText,
      instruction,
      historyMessages: appState.refinementMessages,
      companyForm: appState.lastAuditResult.companyForm || null
    });

    const { parsed } = await requestCloudAiProxy(selectedModel, payload, apiKey);
    appState.revisionHistory.push(prevText);
    appState.refinementMessages.push(
      { role: 'user', text: instruction },
      { role: 'assistant', text: parsed.summaryNote || '已完成修訂' }
    );
    appState.lastAuditResult.improvedText = parsed.improvedText;
    if (parsed.companyForm?.fields?.length) {
      appState.lastAuditResult.companyForm = parsed.companyForm;
    }
    renderAuditDashboard(appState.lastAuditResult);
    saveCurrentModeWorkspace();
    if (inputEl) inputEl.value = '';
    showToast(`修訂完成：${parsed.summaryNote || '已更新文稿'}`);
  } catch (err) {
    console.error('Refinement Error:', err);
    showToast(`對話修訂失敗：${err.message || '請稍後重試'}`);
  } finally {
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.textContent = '套用修訂';
    }
  }
}

function undoLastRevision() {
  if (!appState.lastAuditResult || appState.revisionHistory.length === 0) return;
  const previousText = appState.revisionHistory.pop();
  appState.lastAuditResult.improvedText = previousText;
  renderAuditDashboard(appState.lastAuditResult);
  saveCurrentModeWorkspace();
  showToast(`已還原至第 ${appState.revisionHistory.length + 1} 版`);
}

async function convertMinutesToLetter() {
  if (!ensureManualEditCommitted('產出發文稿')) return;
  const formText = appState.lastAuditResult?.companyForm?.fields?.length
    ? composeTextFromCompanyForm(appState.lastAuditResult.companyForm, { includeInternal: true })
    : '';
  const minutesText =
    formText ||
    String(appState.lastAuditResult?.improvedText || '').trim() ||
    document.getElementById('improved-text-box')?.textContent?.trim();
  if (!minutesText || minutesText === '尚未產出修訂內容。') {
    showToast('請先產出會議紀錄後再轉換發文稿');
    return;
  }

  // 先完整保存目前的會議紀錄工作台，再切換到「公文（對外函稿）」模式生成
  saveCurrentModeWorkspace();
  appState.modeWorkspaces.official.fromMinutesLink = true;
  setOfficialSubType('letter');
  switchMode('official', { skipToast: true, preserveInput: true });

  const textEl = document.getElementById('document-text');
  if (textEl) {
    textEl.value = `請依據以下確認後之會議紀錄，撰擬一份正式「檢送會議紀錄」對外函稿（含受文者、主旨、說明、附件、正本、副本）：\n\n${minutesText}`;
    updateCharCounter();
  }
  showToast('已保留原會議紀錄，並帶入「公文（對外函稿）」自動生成發文稿...');
  await runDocumentInspection();
}

function clearAudioFile(notify = false) {
  if (appState.audioObjectUrl) {
    URL.revokeObjectURL(appState.audioObjectUrl);
  }
  appState.audioFile = null;
  appState.audioObjectUrl = '';
  appState.transcriptSegments = [];
  appState.speakerMap = {};

  const label = document.getElementById('audio-file-label');
  if (label) label.textContent = '點擊或拖拉上傳 .mp3 / .m4a / .wav（至多 200MB）';
  const input = document.getElementById('audio-file-input');
  if (input) input.value = '';
  document.getElementById('audio-action-row')?.classList.add('hidden');
  document.getElementById('audio-progress-container')?.classList.add('hidden');
  const player = document.getElementById('meeting-audio-player');
  if (player) player.removeAttribute('src');
  renderTranscriptView([], {});
  if (notify) showToast('已移除會議錄音檔');
}

function handleAudioFileSelect(file) {
  const check = validateAudioFile(file);
  if (!check.ok) {
    showToast(check.message);
    return;
  }
  if (appState.audioObjectUrl) {
    URL.revokeObjectURL(appState.audioObjectUrl);
  }
  appState.audioFile = file;
  appState.audioObjectUrl = URL.createObjectURL(file);

  const mb = (file.size / (1024 * 1024)).toFixed(1);
  const label = document.getElementById('audio-file-label');
  if (label) label.textContent = `已載入：${file.name} (${mb} MB)`;
  document.getElementById('audio-action-row')?.classList.remove('hidden');

  const player = document.getElementById('meeting-audio-player');
  if (player) player.src = appState.audioObjectUrl;
  showToast(`已載入錄音檔「${file.name}」`);
}

function syncTranscriptToUI(segments, speakers, { switchTab = false } = {}) {
  appState.transcriptSegments = segments;
  const nextSpeakerMap = {};
  speakers.forEach(sp => {
    nextSpeakerMap[sp] = appState.speakerMap[sp] || '';
  });
  appState.speakerMap = nextSpeakerMap;
  renderTranscriptView(segments, appState.speakerMap);
  if (switchTab && appState.currentMode === 'minutes') {
    switchResultTab('transcript');
  }
}

async function runAudioTranscription() {
  if (!appState.audioFile) {
    showToast('請先選擇或拖拉會議錄音檔');
    return;
  }

  const btn = document.getElementById('btn-run-audio-transcribe');
  const stopBtn = document.getElementById('btn-stop-audio-transcribe');
  const clearBtn = document.getElementById('btn-clear-audio');
  const progressBox = document.getElementById('audio-progress-container');
  const progressStage = document.getElementById('audio-progress-stage');
  const progressPct = document.getElementById('audio-progress-percent');
  const progressBar = document.getElementById('audio-progress-bar');
  const modelSel = document.getElementById('audio-transcribe-model');
  const transcribeModel = modelSel?.value || DEFAULT_MODEL;

  audioTranscribeAbortController = new AbortController();
  if (btn) btn.disabled = true;
  if (clearBtn) clearBtn.disabled = true;
  stopBtn?.classList.remove('hidden');
  progressBox?.classList.remove('hidden');

  // 清空先前逐字稿準備逐段寫入
  appState.transcriptSegments = [];
  appState.speakerMap = {};

  try {
    const result = await transcribeAudioSmart(appState.audioFile, {
      modelId: transcribeModel,
      signal: audioTranscribeAbortController.signal,
      onProgress: ({ percent, stage }) => {
        if (progressStage) progressStage.textContent = stage;
        if (progressPct) progressPct.textContent = `${percent}%`;
        if (progressBar) progressBar.style.width = `${percent}%`;
      },
      onChunkComplete: ({ segments, speakers, sliceIndex }) => {
        syncTranscriptToUI(segments, speakers, { switchTab: sliceIndex === 0 });
      }
    });

    if (result.aborted) {
      if (progressStage) {
        progressStage.textContent = `已停止轉錄（已保留前 ${result.completedSlices}/${result.totalSlices} 段，共 ${result.segments.length} 段發言）`;
      }
      showToast(`已停止轉錄，已保留 ${result.segments.length} 段逐字稿`);
    } else {
      syncTranscriptToUI(result.segments, result.speakers, { switchTab: true });
      const sliceInfo = result.totalSlices > 1 ? `（自動分 ${result.totalSlices} 段完成）` : '';
      showToast(`語音辨識完成${sliceInfo}！共 ${result.segments.length} 段發言（核心：${getModelDisplayName(result.usedModel)}）`);
    }
  } catch (err) {
    console.error('Audio Transcription Error:', err);
    if (Array.isArray(err.partialSegments) && err.partialSegments.length > 0) {
      syncTranscriptToUI(err.partialSegments, err.partialSpeakers || [], { switchTab: true });
      if (progressStage) progressStage.textContent = err.message;
    } else {
      if (progressStage) progressStage.textContent = '上傳或辨識失敗，請重試';
      if (progressPct) progressPct.textContent = '0%';
      if (progressBar) progressBar.style.width = '0%';
    }
    showToast(`錄音轉錄中斷：${err.message || '請稍後重試'}`);
  } finally {
    audioTranscribeAbortController = null;
    if (btn) btn.disabled = false;
    if (clearBtn) clearBtn.disabled = false;
    stopBtn?.classList.add('hidden');
  }
}

function stopAudioTranscription() {
  if (audioTranscribeAbortController) {
    audioTranscribeAbortController.abort();
    showToast('正在停止語音轉錄，將保留已完成的段落...');
  }
}

function applySpeakerNamesFromInputs(silent = false) {
  document.querySelectorAll('[data-speaker-input]').forEach(input => {
    const spId = input.dataset.speakerInput;
    if (spId) appState.speakerMap[spId] = input.value.trim();
  });
  renderTranscriptView(appState.transcriptSegments, appState.speakerMap);
  if (!silent) showToast('已批次更新逐字稿中的發言人名稱！');
}

async function generateMinutesFromTranscript() {
  applySpeakerNamesFromInputs(true);
  if (!appState.transcriptSegments || appState.transcriptSegments.length === 0) {
    showToast('尚無逐字稿可供生成會議紀錄');
    return;
  }
  const plainText = buildTranscriptPlainText(appState.transcriptSegments, appState.speakerMap);
  showToast('正在依確認後逐字稿生成正式會議紀錄...');
  await runDocumentInspection({ overrideText: plainText });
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
    if (!textarea || !spec) return;
    let chosen = spec.sampleText;
    let label = spec.title;
    if (appState.currentMode === 'official' && spec.samples) {
      const key = appState.officialSubType || 'letter';
      chosen = spec.samples[key] || spec.sampleText;
      const nameMap = { letter: '函(書函)稿', memo: '簽辦單', memorandum: '備忘錄稿', meeting_notice: '開會通知單稿' };
      label = nameMap[key] || spec.title;
    } else if (appState.currentMode === 'minutes' && spec.samples) {
      const key = appState.minutesFormat || 'formal';
      chosen = spec.samples[key] || spec.sampleText;
      label = key === 'company_memo' ? '公司洽公／會議／電話紀要' : '正式會議紀錄';
    } else if (appState.currentMode === 'review' && spec.samples) {
      const key = appState.reviewDocType || 'auto';
      chosen = spec.samples[key] || spec.sampleText;
      const nameMap = {
        auto: '技術文件審查',
        construction: '施工計畫書',
        quality: '品質計畫書',
        catalog: '送審型錄',
        safety: '職安衛／交維計畫',
        general: '一般工程報告'
      };
      label = nameMap[key] || spec.title;
    }
    textarea.value = chosen;
    updateCharCounter();
    showToast(`已帶入【${label}】測試範例！`);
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

  document.getElementById('btn-toggle-theme')?.addEventListener('click', () => {
    const { desc } = cycleThemePreference();
    showToast(`已切換為：${desc}`);
  });

  document.getElementById('btn-toggle-font-size')?.addEventListener('click', () => {
    const { desc } = toggleFontSizePreference();
    showToast(`已切換為：${desc}`);
  });

  document.getElementById('btn-open-settings')?.addEventListener('click', toggleApiKeyModal);
  document.getElementById('btn-close-settings')?.addEventListener('click', toggleApiKeyModal);
  document.getElementById('btn-cancel-settings')?.addEventListener('click', toggleApiKeyModal);
  document.getElementById('btn-save-settings')?.addEventListener('click', saveApiKeyConfig);
  document.getElementById('selected-model-dropdown')?.addEventListener('change', handleModelDropdownChange);

  // Mode buttons (desktop + mobile)
  ['work', 'official', 'minutes', 'review', 'projects', 'appraisal', 'permissions'].forEach(modeKey => {
    document.getElementById(`mode-btn-${modeKey}`)?.addEventListener('click', () => switchMode(modeKey));
  });
  document.querySelectorAll('[data-mobile-mode]').forEach(btn => {
    btn.addEventListener('click', () => switchMode(btn.dataset.mobileMode));
  });
  document.querySelectorAll('[data-official-subtype]').forEach(btn => {
    btn.addEventListener('click', () => setOfficialSubType(btn.dataset.officialSubtype));
  });
  document.querySelectorAll('[data-minutes-format]').forEach(btn => {
    btn.addEventListener('click', () => setMinutesFormat(btn.dataset.minutesFormat));
  });
  document.getElementById('btn-load-revision-template')?.addEventListener('click', () => {
    const textarea = document.getElementById('document-text');
    if (!textarea) return;
    textarea.value = [
      '【以舊檔變更生稿】請依據上方已上傳之「原核定公文／表單（圖片或 PDF）」沿用原核定文號、計畫名稱與未異動內容，並依下列異動項目產出新版公司表單與差異對照表：',
      '1. 原核定文號／日期：（自動從舊檔讀取，或在此補充）',
      '2. 本次異動項目：（例：將原承辦人員○○○調整為○○○，預計完成日延至116年3月31日）',
      '3. 其他說明：（例：請保留原附件清單並代擬簽稿說明）'
    ].join('\n');
    updateCharCounter();
    textarea.focus();
    showToast('已載入「以舊檔變更生稿」引導範本！請搭配上傳原核定截圖或檔案');
  });
  document.getElementById('company-form-editor-container')?.addEventListener('click', async e => {
    const copyBtn = e.target.closest('[data-copy-form-field]');
    if (!copyBtn) return;
    await copySingleFormField(Number(copyBtn.dataset.copyFormField));
  });
  document.getElementById('company-form-editor-container')?.addEventListener('change', e => {
    if (e.target.id === 'chk-export-include-internal') {
      appState.exportIncludeInternalNote = Boolean(e.target.checked);
      showToast(
        appState.exportIncludeInternalNote
          ? '匯出 Word／PDF 將一併附印內部「簽稿說明」'
          : '匯出 Word／PDF 將不附印內部「簽稿說明」'
      );
    }
  });
  document.getElementById('review-doc-type-select')?.addEventListener('change', e => {
    appState.reviewDocType = e.target.value || 'auto';
  });

  // Result tabs
  document.querySelectorAll('[data-result-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchResultTab(btn.dataset.resultTab));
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

  // 全站圖片縮圖點擊放大預覽（Lightbox）
  document.addEventListener('click', e => {
    const trigger = e.target.closest('[data-lightbox-src]');
    if (!trigger) return;
    e.preventDefault();
    e.stopPropagation();
    openImageLightbox(trigger.dataset.lightboxSrc, trigger.dataset.lightboxTitle || '預覽原圖');
  });
  document.getElementById('btn-close-lightbox')?.addEventListener('click', () => {
    document.getElementById('modal-image-lightbox')?.classList.add('hidden');
  });
  document.getElementById('modal-image-lightbox')?.addEventListener('click', e => {
    if (e.target === e.currentTarget) {
      e.currentTarget.classList.add('hidden');
    }
  });

  // 多檔上傳清單事件（單筆移除、全部移除、角色下拉切換、補做 OCR）
  document.getElementById('uploaded-files-list-container')?.addEventListener('change', e => {
    const sel = e.target.closest('[data-upload-role-select]');
    if (!sel) return;
    const id = sel.dataset.uploadRoleSelect;
    const item = appState.uploadedItems.find(it => it.id === id);
    if (!item) return;
    item.role = sel.value === 'basis' ? 'basis' : 'source';
    renderUploadedFilesList();
    showToast(item.role === 'basis' ? `已將「${item.name}」設為參考依據` : `已將「${item.name}」設為待檢核本文`);
  });

  document.getElementById('uploaded-files-list-container')?.addEventListener('click', async e => {
    if (e.target.closest('#btn-clear-all-uploaded')) {
      clearAllUploadedFiles(true);
      return;
    }
    const rmBtn = e.target.closest('[data-remove-upload]');
    if (rmBtn) {
      const id = rmBtn.dataset.removeUpload;
      appState.uploadedItems = appState.uploadedItems.filter(it => it.id !== id);
      renderUploadedFilesList();
      showToast('已移除該檔案');
      return;
    }
    const ocrAllBtn = e.target.closest('[data-manual-ocr-upload-all]');
    if (ocrAllBtn) {
      const item = appState.uploadedItems.find(it => it.id === ocrAllBtn.dataset.manualOcrUploadAll);
      await runManualOcrAllOnSkippedEntry(item, ocrAllBtn, entry => {
        const skipMeta = formatSkipMetaSuffix(entry.skippedImages, entry.skippedTinyCount);
        entry.meta = `${(entry.text || '').length.toLocaleString('zh-TW')} 字${skipMeta}`;
        renderUploadedFilesList();
      });
      return;
    }
    const ocrBtn = e.target.closest('[data-manual-ocr-upload]');
    if (ocrBtn) {
      const item = appState.uploadedItems.find(it => it.id === ocrBtn.dataset.manualOcrUpload);
      await runManualOcrOnSkippedEntry(item, ocrBtn.dataset.manualOcrImg, ocrBtn, entry => {
        const skipMeta = formatSkipMetaSuffix(entry.skippedImages, entry.skippedTinyCount);
        entry.meta = `${(entry.text || '').length.toLocaleString('zh-TW')} 字${skipMeta}`;
        renderUploadedFilesList();
      });
    }
  });

  document.getElementById('file-upload-input')?.addEventListener('change', handleFileUpload);
  document.getElementById('basis-files-input')?.addEventListener('change', handleBasisFilesUpload);
  document.getElementById('attachment-file-input')?.addEventListener('change', handleAttachmentUpload);
  document.getElementById('audio-file-input')?.addEventListener('change', e => {
    const f = e.target.files?.[0];
    if (f) handleAudioFileSelect(f);
  });
  document.getElementById('btn-run-audio-transcribe')?.addEventListener('click', runAudioTranscription);
  document.getElementById('btn-stop-audio-transcribe')?.addEventListener('click', stopAudioTranscription);
  document.getElementById('btn-clear-audio')?.addEventListener('click', () => clearAudioFile(true));
  document.getElementById('btn-apply-speakers')?.addEventListener('click', () => applySpeakerNamesFromInputs(false));
  document.getElementById('btn-generate-minutes-from-transcript')?.addEventListener('click', generateMinutesFromTranscript);
  document.getElementById('btn-minutes-source-audio')?.addEventListener('click', () => setMinutesInputMode('audio'));
  document.getElementById('btn-minutes-source-text')?.addEventListener('click', () => setMinutesInputMode('text'));
  document.getElementById('btn-back-to-minutes')?.addEventListener('click', () => switchMode('minutes'));

  // Quick -5s / +5s audio seek controls
  document.getElementById('btn-audio-back-5')?.addEventListener('click', () => {
    const player = document.getElementById('meeting-audio-player');
    if (player && appState.audioObjectUrl) {
      player.currentTime = Math.max(0, (player.currentTime || 0) - 5);
    }
  });
  document.getElementById('btn-audio-fwd-5')?.addEventListener('click', () => {
    const player = document.getElementById('meeting-audio-player');
    if (player && appState.audioObjectUrl) {
      const maxDur = Number.isFinite(player.duration) ? player.duration : Infinity;
      player.currentTime = Math.min(maxDur, (player.currentTime || 0) + 5);
    }
  });

  // Click timestamp in transcript to seek & play local audio immediately (1s pre-roll so first word isn't clipped)
  const transcriptContainer = document.getElementById('transcript-list-container');
  transcriptContainer?.addEventListener('click', e => {
    const seekBtn = e.target.closest('[data-seek-sec]');
    if (!seekBtn) return;
    const player = document.getElementById('meeting-audio-player');
    if (!player || !appState.audioObjectUrl) {
      showToast('找不到本機錄音檔，無法播放');
      return;
    }
    const targetSec = Math.max(0, (Number(seekBtn.dataset.seekSec) || 0) - 1);
    player.currentTime = targetSec;
    player.play().catch(() => {});
  });

  // Per-segment speaker reassignment (including adding a new speaker)
  transcriptContainer?.addEventListener('change', e => {
    const sel = e.target.closest('[data-segment-speaker-idx]');
    if (!sel) return;
    const segIdx = Number(sel.dataset.segmentSpeakerIdx);
    const seg = appState.transcriptSegments[segIdx];
    if (!seg) return;

    if (sel.value === '__ADD_NEW__') {
      const newName = window.prompt('請輸入新發言人名稱或代號（例如：陳科長、發言人 D）：', '');
      const trimmed = (newName || '').trim();
      if (!trimmed) {
        sel.value = seg.speakerId;
        return;
      }
      seg.speakerId = trimmed;
      if (!(trimmed in appState.speakerMap)) {
        appState.speakerMap[trimmed] = '';
      }
      renderTranscriptView(appState.transcriptSegments, appState.speakerMap);
      showToast(`已將此句發言人變更為「${trimmed}」`);
    } else {
      seg.speakerId = sel.value;
      showToast('已更新此句發言人');
    }
  });

  // Per-segment inline text editing
  transcriptContainer?.addEventListener('input', e => {
    const ta = e.target.closest('[data-segment-text-idx]');
    if (!ta) return;
    const segIdx = Number(ta.dataset.segmentTextIdx);
    if (appState.transcriptSegments[segIdx]) {
      appState.transcriptSegments[segIdx].text = ta.value;
    }
  });

  // Dynamic list remove & manual OCR delegation
  document.getElementById('basis-files-list-container')?.addEventListener('click', async e => {
    const btn = e.target.closest('[data-remove-basis]');
    if (btn) {
      appState.basisDocuments.splice(Number(btn.dataset.removeBasis), 1);
      renderBasisFilesList();
      return;
    }
    const ocrAllBtn = e.target.closest('[data-manual-ocr-basis-all]');
    if (ocrAllBtn) {
      const idx = Number(ocrAllBtn.dataset.manualOcrBasisAll);
      await runManualOcrAllOnSkippedEntry(appState.basisDocuments[idx], ocrAllBtn, () => {
        renderBasisFilesList();
      });
      return;
    }
    const ocrBtn = e.target.closest('[data-manual-ocr-basis]');
    if (ocrBtn) {
      const idx = Number(ocrBtn.dataset.manualOcrBasis);
      await runManualOcrOnSkippedEntry(appState.basisDocuments[idx], ocrBtn.dataset.manualOcrImg, ocrBtn, () => {
        renderBasisFilesList();
      });
    }
  });

  document.getElementById('attachment-list-container')?.addEventListener('click', async e => {
    const btn = e.target.closest('[data-remove-attachment]');
    if (btn) {
      appState.uploadedAttachments.splice(Number(btn.dataset.removeAttachment), 1);
      renderAttachmentList();
      return;
    }
    const ocrAllBtn = e.target.closest('[data-manual-ocr-att-all]');
    if (ocrAllBtn) {
      const idx = Number(ocrAllBtn.dataset.manualOcrAttAll);
      await runManualOcrAllOnSkippedEntry(appState.uploadedAttachments[idx], ocrAllBtn, () => {
        renderAttachmentList();
      });
      return;
    }
    const ocrBtn = e.target.closest('[data-manual-ocr-att]');
    if (ocrBtn) {
      const idx = Number(ocrBtn.dataset.manualOcrAtt);
      await runManualOcrOnSkippedEntry(appState.uploadedAttachments[idx], ocrBtn.dataset.manualOcrImg, ocrBtn, () => {
        renderAttachmentList();
      });
    }
  });

  // Inspection & Export buttons
  document.getElementById('run-audit-btn')?.addEventListener('click', () => runDocumentInspection());
  document.getElementById('btn-retry-audit')?.addEventListener('click', () => runDocumentInspection());
  document.getElementById('btn-copy-full-top')?.addEventListener('click', () => {
    if (ensureManualEditCommitted('複製全文')) copyImprovedVersion();
  });
  document.getElementById('btn-copy-full-bottom')?.addEventListener('click', () => {
    if (ensureManualEditCommitted('複製全文')) copyImprovedVersion();
  });
  document.getElementById('btn-copy-selected')?.addEventListener('click', copySelectedPortion);
  document.getElementById('btn-export-word')?.addEventListener('click', () => {
    if (ensureManualEditCommitted('匯出 Word')) exportAuditToWord();
  });
  document.getElementById('btn-export-pdf')?.addEventListener('click', () => {
    if (ensureManualEditCommitted('匯出 PDF')) exportAuditToPdf();
  });
  document.getElementById('btn-edit-improved')?.addEventListener('click', enterManualEditMode);
  document.getElementById('btn-save-improved-edit')?.addEventListener('click', saveManualEdit);
  document.getElementById('btn-cancel-improved-edit')?.addEventListener('click', cancelManualEdit);
  document.getElementById('btn-undo-improved-top')?.addEventListener('click', undoLastRevision);
  document.getElementById('manual-edit-textarea')?.addEventListener('input', updateManualEditCharCount);
  document.getElementById('btn-minutes-to-letter')?.addEventListener('click', convertMinutesToLetter);
  document.getElementById('minutes-action-items-card')?.addEventListener('click', async e => {
    const btn = e.target.closest('[data-minutes-action-to-work]');
    if (!btn) return;
    const idx = Number(btn.dataset.minutesActionToWork);
    const item = appState.lastAuditResult?.actionItems?.[idx];
    if (!item) return;
    await openNewWorkTaskModalWithPrefill({
      title: item.task || '',
      owner: item.owner || '',
      dueDate: item.dueDate || '',
      note: '來源：會議紀錄決議'
    });
  });
  document.getElementById('btn-send-refinement')?.addEventListener('click', runChatRefinement);
  document.getElementById('btn-undo-revision')?.addEventListener('click', undoLastRevision);
  const refInput = document.getElementById('chat-refinement-input');
  if (refInput) {
    let isRefImeComposing = false;
    let lastRefImeEndAt = 0;
    refInput.addEventListener('compositionstart', () => {
      isRefImeComposing = true;
    });
    refInput.addEventListener('compositionend', () => {
      isRefImeComposing = false;
      lastRefImeEndAt = Date.now();
    });
    refInput.addEventListener('keydown', e => {
      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.isComposing &&
        !isRefImeComposing &&
        e.keyCode !== 229 &&
        Date.now() - lastRefImeEndAt >= 120
      ) {
        e.preventDefault();
        runChatRefinement();
      }
    });
  }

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

  // Escape key closes drawer/modal/lightbox
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      toggleHistoryDrawer(false);
      document.getElementById('modal-api-settings')?.classList.add('hidden');
      document.getElementById('modal-image-lightbox')?.classList.add('hidden');
      document.getElementById('modal-add-project')?.classList.add('hidden');
      document.getElementById('modal-mis-sync')?.classList.add('hidden');
      document.getElementById('modal-dir-sync')?.classList.add('hidden');
      document.getElementById('modal-add-spec')?.classList.add('hidden');
      document.getElementById('modal-work-task')?.classList.add('hidden');
      document.getElementById('modal-work-settings')?.classList.add('hidden');
      document.getElementById('modal-work-subsystems')?.classList.add('hidden');
      document.getElementById('modal-work-recurring')?.classList.add('hidden');
      document.getElementById('appraisal-chat-drawer')?.classList.add('hidden');
    }
  });

  // Drag & Drop support for main file, reference basis, and attachments (stopPropagation prevents double-add bubbling)
  function attachDropZone(elementId, onFilesDropped) {
    const el = document.getElementById(elementId);
    if (!el) return;
    const highlightClasses = ['border-brand-600', 'bg-brand-50/40', 'dark:bg-brand-900/25'];
    el.addEventListener('dragover', e => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.add(...highlightClasses);
    });
    el.addEventListener('dragleave', e => {
      e.stopPropagation();
      if (!el.contains(e.relatedTarget)) {
        el.classList.remove(...highlightClasses);
      }
    });
    el.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove(...highlightClasses);
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length > 0) onFilesDropped(files);
    });
  }

  attachDropZone('file-dropzone', files => {
    handleFileUpload({ target: { files, value: '' } });
  });
  attachDropZone('basis-dropzone', files => {
    handleBasisFilesUpload({ target: { files, value: '' } });
  });
  attachDropZone('reference-basis-section', files => {
    handleBasisFilesUpload({ target: { files, value: '' } });
  });
  attachDropZone('attachment-dropzone', files => {
    handleAttachmentUpload({ target: { files, value: '' } });
  });
  attachDropZone('attachment-upload-section', files => {
    handleAttachmentUpload({ target: { files, value: '' } });
  });
  attachDropZone('audio-dropzone', files => {
    if (files[0]) handleAudioFileSelect(files[0]);
  });
}

window.addEventListener('DOMContentLoaded', async () => {
  initThemeWatcher();
  initFontSizePreference();
  const current = getActiveModelName();
  syncModelSelectors(current);
  setOfficialSubType(appState.officialSubType);
  bindEvents();
  bindProjectsEvents();
  bindPermissionsEvents();
  bindAppraisalEvents();
  bindTenderSpecsEvents();
  bindWorkEvents();
  switchMode('official', { skipToast: true });
  refreshHistoryDrawer();

  // 依 Cloudflare Zero Trust 登入身分動態揭露「工作」、「計畫」與「權限」分頁
  const access = await fetchUserProjectAccess();
  if (access?.canViewWork) {
    document.getElementById('mode-btn-work')?.classList.remove('hidden');
    document.getElementById('mobile-mode-btn-work')?.classList.remove('hidden');
  }
  if (access?.canViewProjects) {
    document.getElementById('mode-btn-projects')?.classList.remove('hidden');
    document.getElementById('mobile-mode-btn-projects')?.classList.remove('hidden');
  }
  if (access?.canViewAppraisal) {
    document.getElementById('mode-btn-appraisal')?.classList.remove('hidden');
    document.getElementById('mobile-mode-btn-appraisal')?.classList.remove('hidden');
  }
  if (access?.canManagePermissions) {
    document.getElementById('mode-btn-permissions')?.classList.remove('hidden');
    document.getElementById('mobile-mode-btn-permissions')?.classList.remove('hidden');
  }

  // 若是由公司內網書籤透過 CSP 免疫橋接（#sync_dir / #sync_proj / #sync_doc）導回，自動完成雲端寫入並切換至對應分頁
  const rawHash = window.location.hash || '';
  if (rawHash.startsWith('#sync_dir=')) {
    const b64 = rawHash.slice('#sync_dir='.length);
    window.history.replaceState(null, '', window.location.pathname);
    if (access?.canManagePermissions) {
      await handleIncomingDirectorySyncHash(b64);
      openStandaloneSection('permissions');
    } else {
      showToast('身分驗證尚未就緒或無權限執行通訊錄同步，請確認已登入並重新整理頁面後再試');
    }
  } else if (rawHash.startsWith('#sync_proj=')) {
    const b64 = rawHash.slice('#sync_proj='.length);
    window.history.replaceState(null, '', window.location.pathname);
    if (access?.canViewProjects) {
      await handleIncomingProjectSyncHash(b64);
      openStandaloneSection('projects');
    } else {
      showToast('身分驗證尚未就緒或無權限執行計畫同步，請確認已登入並重新整理頁面後再試');
    }
  } else if (rawHash.startsWith('#sync_doc=')) {
    const b64 = rawHash.slice('#sync_doc='.length);
    window.history.replaceState(null, '', window.location.pathname);
    if (access?.canViewWork) {
      openStandaloneSection('work');
      await handleIncomingDocSyncHash(b64);
    } else {
      showToast('身分驗證尚未就緒或無權限匯入內網表單，請確認已登入並重新整理頁面後再試');
    }
  } else if (access?.canViewWork) {
    // 具備「工作」分頁權限者，登入後預設第一個看到的就是最左邊的「工作」分頁
    openStandaloneSection('work');
  }
});
