/**
 * UI 渲染與畫面更新模組（極簡分頁工作台 + 日夜雙主題高對比版）
 * 所有動態文字皆經由 escapeHtml 轉義，防止 XSS 注入。
 */

import { MODE_SPECS } from './modes.js';
import { appState } from './state.js';
import { renderReviewSheetEditor } from './review-specs.js';

let toastTimer = null;

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 智慧排版整理：避免模型在 JSON 輸出中漏掉換行，導致主旨/說明/擬辦/條列擠在同一行。
 */
export function formatImprovedText(rawText, mode = appState.currentMode) {
  if (!rawText) return '';
  let text = String(rawText)
    .replace(/\r\n/g, '\n')
    .replace(/\\n/g, '\n')
    .trim();

  if (mode === 'letter' || mode === 'memo' || mode === 'minutes') {
    text = text.replace(
      /([^\n])\s*((?:受文者|發文日期|發文字號|速別|密等及解密條件或保密期限|附件|主旨|說明|擬辦|正本|副本|會議名稱|時間|地點|主席|紀錄|出列席人員|出席人員|列席人員)[：:])/g,
      '$1\n\n$2'
    );
    text = text.replace(/([^\n])\s*([壹貳參肆伍陸柒捌玖拾]、)/g, '$1\n\n$2');
    text = text.replace(/(說明|擬辦|決議|討論事項|報告事項|結論)[：:]\s*(一、)/g, '$1：\n$2');
    text = text.replace(/([。；：）」』])\s*([一二三四五六七八九十]+、)/g, '$1\n$2');
    text = text.replace(/([。；：])\s*([（(][一二三四五六七八九十]+[）)])/g, '$1\n  $2');
    text = text.replace(/([。；：])\s*(\d+\.\s*(?:主辦單位|協辦單位|辦理期限)[：:])/g, '$1\n    $2');
  }

  return text.replace(/\n{3,}/g, '\n\n').trim();
}

export function showToast(msg) {
  const toast = document.getElementById('toast');
  const toastMsg = document.getElementById('toast-msg');
  if (!toast || !toastMsg) return;
  toastMsg.textContent = msg;
  toast.classList.remove('hidden');
  toast.classList.add('flex');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add('hidden');
    toast.classList.remove('flex');
  }, 3200);
}

export function setManualEditMode(isEditing) {
  appState.isManualEditing = Boolean(isEditing);
  const viewBox = document.getElementById('improved-text-box');
  const editContainer = document.getElementById('manual-edit-container');
  const editBtn = document.getElementById('btn-edit-improved');
  const copySelBtn = document.getElementById('btn-copy-selected');

  if (viewBox) viewBox.classList.toggle('hidden', isEditing);
  if (editContainer) editContainer.classList.toggle('hidden', !isEditing);
  if (editBtn) editBtn.classList.toggle('hidden', isEditing || !appState.lastAuditResult?.improvedText);
  if (copySelBtn) copySelBtn.classList.toggle('hidden', isEditing);
}

export function switchResultTab(tabKey) {
  appState.activeResultTab = tabKey;
  const tabs = ['improved', 'typos', 'issues', 'transcript'];
  tabs.forEach(key => {
    const btn = document.getElementById(`tab-btn-${key}`);
    const panel = document.getElementById(`tab-panel-${key}`);
    const isActive = key === tabKey;
    if (btn) btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    if (panel) panel.classList.toggle('hidden', !isActive);
  });
}

export function syncTranscriptTabVisibility() {
  const tabBtn = document.getElementById('tab-btn-transcript');
  const hasSegments = Array.isArray(appState.transcriptSegments) && appState.transcriptSegments.length > 0;
  const shouldShow = appState.currentMode === 'minutes' && hasSegments;
  if (tabBtn) tabBtn.classList.toggle('hidden', !shouldShow);
  if (!shouldShow && tabBtn?.getAttribute('aria-selected') === 'true') {
    switchResultTab('improved');
  }
}

export function renderTranscriptView(segments, speakerMap = {}) {
  const badge = document.getElementById('tab-badge-transcript');
  const mapEl = document.getElementById('speaker-mapping-container');
  const listEl = document.getElementById('transcript-list-container');

  const hasSegments = Array.isArray(segments) && segments.length > 0;
  syncTranscriptTabVisibility();
  if (badge) badge.textContent = String(hasSegments ? segments.length : 0);

  if (!hasSegments) {
    if (mapEl) mapEl.innerHTML = '';
    if (listEl) listEl.innerHTML = `<div class="p-6 rounded-lg bg-stone-50 dark:bg-stone-800/40 text-stone-600 dark:text-stone-300 text-center">尚無語音逐字稿</div>`;
    return;
  }

  const uniqueSpeakers = Array.from(
    new Set([...Object.keys(speakerMap || {}), ...segments.map(s => s.speakerId)].filter(Boolean))
  );

  if (mapEl) {
    mapEl.innerHTML = uniqueSpeakers
      .map(sp => {
        const currentName = speakerMap[sp] || '';
        return `
          <label class="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700 text-[0.8125rem]">
            <span class="font-semibold text-brand-700 dark:text-brand-400 shrink-0">${escapeHtml(sp)}</span>
            <span class="text-stone-600 dark:text-stone-300">→</span>
            <input type="text" data-speaker-input="${escapeHtml(sp)}" value="${escapeHtml(currentName)}" placeholder="輸入姓名/職稱" class="w-24 bg-transparent text-stone-800 dark:text-stone-100 outline-none placeholder:text-stone-500 dark:placeholder:text-stone-500 dark:placeholder:text-stone-400" />
          </label>
        `;
      })
      .join('');
  }

  if (listEl) {
    listEl.innerHTML = segments
      .map((seg, idx) => {
        const optionsHtml = uniqueSpeakers
          .map(sp => {
            const mapped = (speakerMap[sp] || '').trim();
            const label = mapped ? `${mapped} (${sp})` : sp;
            const selected = sp === seg.speakerId ? 'selected' : '';
            return `<option value="${escapeHtml(sp)}" ${selected}>${escapeHtml(label)}</option>`;
          })
          .join('');
        const approxRows = Math.max(2, Math.min(6, Math.ceil((seg.text || '').length / 40)));

        return `
          <div class="p-2.5 rounded-lg bg-stone-50/80 dark:bg-stone-800/50 border border-stone-200/80 dark:border-stone-700/70 flex items-start gap-2.5">
            <button type="button" data-seek-sec="${escapeHtml(seg.startSec)}" title="點擊從 ${escapeHtml(seg.timestamp)} 開始播放" class="shrink-0 px-2 py-1 rounded-md bg-brand-50 dark:bg-brand-900/50 hover:bg-brand-100 dark:hover:bg-brand-900/70 text-brand-700 dark:text-brand-400 font-mono text-[0.8125rem] font-semibold flex items-center gap-1 transition mt-0.5">
              <i class="ph-fill ph-play text-xs"></i>
              <span>${escapeHtml(seg.timestamp)}</span>
            </button>
            <div class="min-w-0 flex-1 flex flex-col gap-1.5">
              <div class="flex items-center justify-between gap-2">
                <select data-segment-speaker-idx="${idx}" aria-label="切換此句發言人" class="px-2 py-0.5 rounded-md bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700 text-stone-800 dark:text-stone-100 font-semibold text-[0.8125rem] outline-none focus:border-brand-600 dark:focus:border-brand-400 cursor-pointer">
                  ${optionsHtml}
                  <option value="__ADD_NEW__">+ 新增發言人...</option>
                </select>
                <span class="text-xs text-stone-600 dark:text-stone-300">可直接點字修正</span>
              </div>
              <textarea
                data-segment-text-idx="${idx}"
                rows="${approxRows}"
                aria-label="編輯此句逐字稿"
                class="w-full px-2 py-1 rounded-md bg-transparent hover:bg-white/70 dark:hover:bg-stone-900/50 focus:bg-white dark:focus:bg-stone-900 border border-transparent focus:border-brand-600 dark:focus:border-brand-400 text-sm text-stone-800 dark:text-stone-100 leading-relaxed outline-none resize-y transition"
              >${escapeHtml(seg.text)}</textarea>
            </div>
          </div>
        `;
      })
      .join('');
  }
}

export function setAuditLoading(isLoading) {
  const loader = document.getElementById('audit-loading');
  const resultContainer = document.getElementById('audit-result-container');
  const btn = document.getElementById('run-audit-btn');
  if (isLoading) {
    loader.classList.remove('hidden');
    resultContainer.classList.add('opacity-40', 'pointer-events-none');
    btn.disabled = true;
  } else {
    loader.classList.add('hidden');
    resultContainer.classList.remove('opacity-40', 'pointer-events-none');
    btn.disabled = false;
  }
}

function updateTabBadge(elId, count, highlightClass) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.textContent = String(count);
  el.className =
    count > 0
      ? `px-1.5 py-0.2 rounded-full text-xs font-semibold ${highlightClass}`
      : 'px-1.5 py-0.2 rounded-full bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 text-xs font-semibold';
}

function setExportButtonsEnabled(enabled) {
  ['btn-copy-full-top', 'btn-export-word', 'btn-export-pdf'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = !enabled;
  });
}

export function resetAuditDashboardUI() {
  appState.lastAuditResult = null;
  appState.isManualEditing = false;
  appState.isManuallyEdited = false;
  setManualEditMode(false);
  setExportButtonsEnabled(false);
  document.getElementById('btn-edit-improved')?.classList.add('hidden');
  document.getElementById('manual-edited-badge')?.classList.add('hidden');
  document.getElementById('improved-version-badge')?.classList.add('hidden');
  document.getElementById('btn-undo-improved-top')?.classList.add('hidden');
  document.getElementById('ai-error-banner')?.classList.add('hidden');
  document.getElementById('audit-score').textContent = '--';

  const statusBadge = document.getElementById('audit-status-badge');
  statusBadge.textContent = '待檢核';
  statusBadge.className = 'px-2 py-0.5 text-[0.8125rem] font-semibold rounded-md bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300';

  const spec = MODE_SPECS[appState.currentMode];
  document.getElementById('audit-summary').textContent = `於左側輸入內容或上傳檔案，點擊「${spec.buttonText}」即可查看結果。`;
  document.getElementById('audit-timestamp').textContent = '尚未執行';

  document.getElementById('attachment-alert-section').classList.add('hidden');
  document.getElementById('attachment-alert-section').innerHTML = '';
  document.getElementById('security-alerts-section').classList.add('hidden');
  document.getElementById('security-alerts-section').innerHTML = '';
  document.getElementById('image-anomaly-card').classList.add('hidden');
  document.getElementById('image-anomaly-tbody').innerHTML = '';

  document.getElementById('metric-structure').textContent = '待檢核';
  document.getElementById('metric-tone').textContent = '待檢核';
  document.getElementById('metric-typos').textContent = '待檢核';
  const privEl = document.getElementById('metric-privacy');
  privEl.textContent = '待檢核';
  privEl.className = 'text-sm font-semibold text-stone-800 dark:text-stone-100 mt-0.5';

  updateTabBadge('tab-badge-typos', 0, 'bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200');
  updateTabBadge('tab-badge-issues', 0, 'bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-200');

  document.getElementById('typo-tbody').innerHTML = `<tr><td colspan="4" class="py-8 text-center text-stone-600 dark:text-stone-300">尚無勘誤項目</td></tr>`;
  document.getElementById('issues-list').innerHTML = `<div class="p-6 rounded-lg bg-stone-50 dark:bg-stone-800/40 text-stone-600 dark:text-stone-300 text-center">尚無診斷項目</div>`;
  document.getElementById('improved-text-box').textContent = '尚未產出修訂內容。';
  renderReviewSheetEditor(null);
  document.getElementById('procurement-note-box').classList.add('hidden');
  document.getElementById('chat-refinement-panel')?.classList.add('hidden');
  document.getElementById('minutes-next-step-card')?.classList.add('hidden');
  document.getElementById('letter-from-minutes-banner')?.classList.add('hidden');
  syncTranscriptTabVisibility();
  switchResultTab('improved');
}

export function renderAuditDashboard(result, customTimestamp = null) {
  if (!result) return;
  appState.lastAuditResult = result;
  setExportButtonsEnabled(true);

  // 1. Score & Status
  const scoreVal = typeof result.score === 'number' ? result.score : 85;
  document.getElementById('audit-score').textContent = scoreVal;

  const statusBadge = document.getElementById('audit-status-badge');
  const typoCount = Array.isArray(result.typos) ? result.typos.length : 0;
  const imgAnomalyCount = Array.isArray(result.imageAnomalies) ? result.imageAnomalies.length : 0;
  const issueCount = Array.isArray(result.issues) ? result.issues.length : 0;

  if (result.securityAlerts && result.securityAlerts.length > 0) {
    statusBadge.textContent = '國安／機敏告警';
    statusBadge.className = 'px-2 py-0.5 text-[0.8125rem] font-semibold rounded-md bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300';
  } else if (typoCount + imgAnomalyCount > 0) {
    statusBadge.textContent = `發現 ${typoCount + imgAnomalyCount} 處異常`;
    statusBadge.className = 'px-2 py-0.5 text-[0.8125rem] font-semibold rounded-md bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300';
  } else {
    statusBadge.textContent = result.status || '合規通過';
    statusBadge.className = 'px-2 py-0.5 text-[0.8125rem] font-semibold rounded-md bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300';
  }

  // 2. Summary & Timestamp
  document.getElementById('audit-summary').textContent = result.summary || result.openingGreeting || '';
  document.getElementById('audit-timestamp').textContent = customTimestamp
    ? `紀錄時間 ${customTimestamp}`
    : new Date().toLocaleTimeString('zh-TW', { hour12: false });

  // 3. Priority Alerts
  const attAlertSec = document.getElementById('attachment-alert-section');
  if (result._missingAttachment) {
    attAlertSec.classList.remove('hidden');
    attAlertSec.innerHTML = `
      <div class="px-3.5 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800/80 text-amber-900 dark:text-amber-200 text-sm flex items-center gap-2">
        <i class="ph-fill ph-paperclip text-amber-600 dark:text-amber-400 text-base shrink-0"></i>
        <span><strong>附件漏傳提醒：</strong>內文提及附件，但左側尚未上傳附件檔案。</span>
      </div>
    `;
  } else {
    attAlertSec.classList.add('hidden');
    attAlertSec.innerHTML = '';
  }

  const secAlertsEl = document.getElementById('security-alerts-section');
  if (Array.isArray(result.securityAlerts) && result.securityAlerts.length > 0) {
    secAlertsEl.classList.remove('hidden');
    secAlertsEl.innerHTML = result.securityAlerts
      .map(
        a => `
      <div class="px-3.5 py-3 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800/80 text-rose-900 dark:text-rose-200 text-sm flex items-start gap-2.5">
        <i class="ph-fill ph-shield-warning text-rose-600 dark:text-rose-400 text-lg shrink-0"></i>
        <div>
          <span class="font-semibold text-rose-700 dark:text-rose-300 block">${escapeHtml(a.alertType)}</span>
          <p class="leading-relaxed mt-0.5">${escapeHtml(a.message)}</p>
        </div>
      </div>
    `
      )
      .join('');
  } else {
    secAlertsEl.classList.add('hidden');
    secAlertsEl.innerHTML = '';
  }

  // 4. Tab Count Badges
  updateTabBadge('tab-badge-typos', typoCount + imgAnomalyCount, 'bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200');
  updateTabBadge('tab-badge-issues', issueCount, 'bg-brand-100 dark:bg-brand-900/60 text-brand-700 dark:text-brand-400');

  // 5. Tab 1: Improved Text
  const formattedImproved = formatImprovedText(result.improvedText, appState.currentMode);
  const isReviewSheetMode = appState.currentMode === 'review' && Boolean(result.reviewSheet);
  if (isReviewSheetMode) {
    renderReviewSheetEditor(result.reviewSheet);
  } else {
    renderReviewSheetEditor(null);
    document.getElementById('improved-text-box').textContent = formattedImproved || '（無修訂文字內容）';
  }
  setManualEditMode(false);

  const hasImprovedText = !isReviewSheetMode && Boolean(formattedImproved && formattedImproved.trim());
  document.getElementById('btn-edit-improved')?.classList.toggle('hidden', !hasImprovedText);
  document.getElementById('manual-edited-badge')?.classList.toggle('hidden', !appState.isManuallyEdited);

  const versionText = `第 ${appState.revisionHistory.length + 1} 版`;
  const topVerBadge = document.getElementById('improved-version-badge');
  if (topVerBadge) {
    topVerBadge.textContent = versionText;
    topVerBadge.classList.toggle('hidden', appState.revisionHistory.length === 0);
  }
  document.getElementById('btn-undo-improved-top')?.classList.toggle('hidden', appState.revisionHistory.length === 0);

  const procBox = document.getElementById('procurement-note-box');
  const procText = document.getElementById('procurement-note-text');
  if (result.procurementNote && result.procurementNote.trim()) {
    procBox.classList.remove('hidden');
    procText.textContent = result.procurementNote;
  } else {
    procBox.classList.add('hidden');
  }

  // Show chat refinement panel in official mode, next-step card in minutes mode, and return banner in official mode
  const showRefinement = appState.currentMode === 'official';
  document.getElementById('chat-refinement-panel')?.classList.toggle('hidden', !showRefinement);
  document.getElementById('minutes-next-step-card')?.classList.toggle('hidden', appState.currentMode !== 'minutes');
  const showReturnToMinutes =
    appState.currentMode === 'official' && Boolean(appState.modeWorkspaces?.official?.fromMinutesLink);
  document.getElementById('letter-from-minutes-banner')?.classList.toggle('hidden', !showReturnToMinutes);
  syncTranscriptTabVisibility();
  const verBadge = document.getElementById('revision-version-badge');
  if (verBadge) verBadge.textContent = `第 ${appState.revisionHistory.length + 1} 版`;
  document.getElementById('btn-undo-revision')?.classList.toggle('hidden', appState.revisionHistory.length === 0);

  // 6. Tab 2: Image Anomalies & Typos Table
  const imgCard = document.getElementById('image-anomaly-card');
  const imgTbody = document.getElementById('image-anomaly-tbody');
  if (imgAnomalyCount > 0) {
    imgCard.classList.remove('hidden');
    imgTbody.innerHTML = result.imageAnomalies
      .map(
        item => `
      <tr class="hover:bg-rose-50/30 dark:hover:bg-rose-950/30">
        <td class="py-2 px-3 font-medium text-stone-800 dark:text-stone-200">${escapeHtml(item.location)}</td>
        <td class="py-2 px-3 text-rose-700 dark:text-rose-300">${escapeHtml(item.description)}</td>
        <td class="py-2 px-3"><span class="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/70 text-rose-700 dark:text-rose-200 font-semibold text-[0.8125rem]">${escapeHtml(item.severity)}</span></td>
        <td class="py-2 px-3 text-stone-700 dark:text-stone-300">${escapeHtml(item.suggestion)}</td>
      </tr>
    `
      )
      .join('');
  } else {
    imgCard.classList.add('hidden');
    imgTbody.innerHTML = '';
  }

  const typoTbody = document.getElementById('typo-tbody');
  if (typoCount > 0) {
    typoTbody.innerHTML = result.typos
      .map(
        t => `
      <tr class="hover:bg-stone-50/80 dark:hover:bg-stone-800/50">
        <td class="py-2 px-3 text-stone-600 dark:text-stone-300">${escapeHtml(t.location)}</td>
        <td class="py-2 px-3 text-rose-600 dark:text-rose-400 font-semibold line-through">${escapeHtml(t.original)}</td>
        <td class="py-2 px-3 text-emerald-700 dark:text-emerald-400 font-semibold">${escapeHtml(t.suggested)}</td>
        <td class="py-2 px-3 text-stone-600 dark:text-stone-300">${escapeHtml(t.errorCategory)}</td>
      </tr>
    `
      )
      .join('');
  } else {
    typoTbody.innerHTML = `<tr><td colspan="4" class="py-8 text-center text-emerald-600 dark:text-emerald-400 font-medium">✓ 未發現錯別字、語境誤用、簡體字或大陸用語</td></tr>`;
  }

  // 7. Tab 3: Metrics & Issues List
  const m = result.metrics || {};
  document.getElementById('metric-structure').textContent = m.structure || '內容通順';
  document.getElementById('metric-tone').textContent = m.tone || '無簡體用語';
  document.getElementById('metric-typos').textContent = m.typosCount || `${typoCount} 處修正`;
  const privEl = document.getElementById('metric-privacy');
  privEl.textContent = m.privacy || '合規無風險';
  privEl.className =
    result.securityAlerts && result.securityAlerts.length > 0
      ? 'text-sm font-semibold text-rose-600 dark:text-rose-400 mt-0.5'
      : 'text-sm font-semibold text-emerald-700 dark:text-emerald-400 mt-0.5';

  const issuesList = document.getElementById('issues-list');
  if (issueCount > 0) {
    issuesList.innerHTML = result.issues
      .map(
        iss => `
      <div class="p-3 rounded-lg bg-stone-50/70 dark:bg-stone-800/50 border border-stone-200/80 dark:border-stone-700/80 flex flex-col gap-1.5">
        <div class="flex items-center justify-between">
          <span class="font-semibold text-stone-800 dark:text-stone-100">${escapeHtml(iss.category)}</span>
          <span class="text-[0.8125rem] px-1.5 py-0.5 rounded bg-stone-200/70 dark:bg-stone-700 text-stone-700 dark:text-stone-200 font-medium">${escapeHtml(iss.severity)}</span>
        </div>
        ${iss.originalText ? `<div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 bg-white dark:bg-stone-900 px-2.5 py-1 rounded border border-stone-200/60 dark:border-stone-700">原文：「${escapeHtml(iss.originalText)}」</div>` : ''}
        <p class="text-stone-700 dark:text-stone-200 leading-relaxed">${escapeHtml(iss.comment)}</p>
        <div class="text-brand-700 dark:text-brand-400 font-medium">建議：${escapeHtml(iss.recommendation)}</div>
      </div>
    `
      )
      .join('');
  } else {
    issuesList.innerHTML = `<div class="p-6 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-200/70 dark:border-emerald-900/70 text-emerald-800 dark:text-emerald-300 text-center font-medium">✓ 內容與用語規範均符合標準</div>`;
  }

  switchResultTab('improved');
}

export function openImageLightbox(src, title = '預覽原圖') {
  if (!src) return;
  const modal = document.getElementById('modal-image-lightbox');
  const lightboxImg = document.getElementById('lightbox-image-el');
  const titleEl = document.getElementById('lightbox-image-title');
  if (lightboxImg) lightboxImg.src = src;
  if (titleEl) titleEl.textContent = title || '預覽原圖';
  modal?.classList.remove('hidden');
}

function renderSkippedImagesDetailsHtml(skippedImages = [], skippedTinyCount = 0, { btnAttr, ownerId } = {}) {
  const pending = (skippedImages || []).filter(img => img && !img.ocrDone);
  if (pending.length === 0 && !skippedTinyCount) return '';
  const summaryParts = [];
  if (pending.length > 0) summaryParts.push(`未自動 OCR 圖片 ${pending.length} 張（可檢視縮圖／補做）`);
  if (skippedTinyCount > 0) summaryParts.push(`略過小圖示 ${skippedTinyCount} 張`);

  if (pending.length === 0) {
    return `<div class="text-xs text-stone-600 dark:text-stone-300 pt-1">已${summaryParts.join('、')}</div>`;
  }

  const rows = pending
    .map(
      img => `
      <div class="flex items-center justify-between gap-2 px-2 py-1 rounded bg-white/90 dark:bg-stone-900 border border-stone-200/70 dark:border-stone-700 text-xs">
        <div class="flex items-center gap-2 min-w-0">
          ${
            img.dataUrl
              ? `<button type="button" data-lightbox-src="${escapeHtml(img.dataUrl)}" data-lightbox-title="${escapeHtml(img.name)}" class="w-9 h-9 rounded overflow-hidden border border-stone-200 dark:border-stone-700 shrink-0 cursor-zoom-in" title="點擊放大檢視">
                  <img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name)}" class="w-full h-full object-cover" />
                </button>`
              : ''
          }
          <div class="min-w-0">
            <div class="font-medium text-stone-700 dark:text-stone-200 truncate">${escapeHtml(img.name)}</div>
            <div class="text-stone-600 dark:text-stone-300 truncate">${escapeHtml(img.reason || '未執行自動 OCR')}</div>
          </div>
        </div>
        <button type="button" ${btnAttr}="${escapeHtml(ownerId)}" data-manual-ocr-img="${escapeHtml(img.id)}" class="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-700 text-white font-semibold shrink-0 transition">補做 OCR</button>
      </div>`
    )
    .join('');

  return `
    <details class="pt-1.5 border-t border-stone-200/60 dark:border-stone-700/70">
      <summary class="cursor-pointer text-xs text-amber-800 dark:text-amber-300 font-medium select-none">${escapeHtml(summaryParts.join(' ｜ '))}</summary>
      <div class="mt-1.5 space-y-1 max-h-36 overflow-y-auto custom-scrollbar">${rows}</div>
    </details>
  `;
}

export function renderUploadedFilesList() {
  const container = document.getElementById('uploaded-files-list-container');
  if (!container) return;
  const items = appState.uploadedItems || [];
  if (items.length === 0) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  container.classList.remove('hidden');
  const cardsHtml = items
    .map(item => {
      const isBasis = item.role === 'basis';
      const roleCls = isBasis
        ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700'
        : 'bg-brand-50 dark:bg-brand-900/40 text-brand-800 dark:text-brand-200 border-brand-200 dark:border-brand-700';
      const roleLabel = isBasis ? '參考依據' : '待檢核本文';
      const iconCls = item.kind === 'pdf_api' ? 'ph-file-pdf text-rose-600 dark:text-rose-400' : 'ph-file-text text-stone-600 dark:text-stone-300';
      const thumbHtml = item.dataUrl
        ? `<button type="button" data-lightbox-src="${escapeHtml(item.dataUrl)}" data-lightbox-title="${escapeHtml(item.name)}" class="w-11 h-11 rounded-md overflow-hidden border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 shrink-0 relative group cursor-zoom-in" title="點擊放大檢視原圖">
            <img src="${escapeHtml(item.dataUrl)}" alt="${escapeHtml(item.name)}" class="w-full h-full object-cover" />
            <span class="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 flex items-center justify-center text-white transition"><i class="ph ph-magnifying-glass-plus text-sm"></i></span>
          </button>`
        : `<div class="w-9 h-9 rounded-md bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700 flex items-center justify-center shrink-0"><i class="ph ${iconCls} text-lg"></i></div>`;
      const skippedHtml = renderSkippedImagesDetailsHtml(item.skippedImages, item.skippedTinyCount, {
        btnAttr: 'data-manual-ocr-upload',
        ownerId: item.id
      });

      return `
        <div class="p-2.5 rounded-lg bg-stone-50 dark:bg-stone-800/70 border border-stone-200 dark:border-stone-700 space-y-1.5">
          <div class="flex items-start justify-between gap-2 text-sm">
            <div class="flex items-start gap-2.5 min-w-0 flex-1">
              ${thumbHtml}
              <div class="min-w-0 flex-1">
                <p class="font-medium text-stone-800 dark:text-stone-100 truncate" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</p>
                <p class="text-[0.8125rem] text-stone-600 dark:text-stone-300 leading-snug">${escapeHtml(item.meta || '')}</p>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" data-toggle-upload-role="${escapeHtml(item.id)}" class="px-2 py-0.5 rounded border text-xs font-semibold transition ${roleCls}" title="點擊切換角色（待檢核本文／參考依據）">${roleLabel}</button>
              <button type="button" data-remove-upload="${escapeHtml(item.id)}" class="text-stone-600 dark:text-stone-300 hover:text-rose-600 dark:hover:text-rose-400 px-1 font-medium" title="移除此檔案">移除</button>
            </div>
          </div>
          ${skippedHtml}
        </div>
      `;
    })
    .join('');

  container.innerHTML = `
    <div class="flex items-center justify-between text-xs text-stone-600 dark:text-stone-300 px-0.5">
      <span class="font-medium">已加入 ${items.length} / 10 份檔案（點擊角色標籤可切換為「參考依據」）</span>
      <button type="button" id="btn-clear-all-uploaded" class="text-rose-600 dark:text-rose-400 hover:underline font-medium">全部移除</button>
    </div>
    <div class="space-y-2">${cardsHtml}</div>
  `;
}

export function renderBasisFilesList() {
  const container = document.getElementById('basis-files-list-container');
  if (!container) return;
  if (appState.basisDocuments.length === 0) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = appState.basisDocuments
    .map(
      (doc, idx) => `
    <div class="px-2.5 py-1.5 rounded-md bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700 space-y-1 text-sm text-stone-700 dark:text-stone-200">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          ${
            doc.dataUrl
              ? `<button type="button" data-lightbox-src="${escapeHtml(doc.dataUrl)}" data-lightbox-title="${escapeHtml(doc.name)}" class="w-8 h-8 rounded overflow-hidden border border-stone-200 dark:border-stone-700 shrink-0 cursor-zoom-in" title="點擊放大檢視">
                  <img src="${escapeHtml(doc.dataUrl)}" alt="${escapeHtml(doc.name)}" class="w-full h-full object-cover" />
                </button>`
              : ''
          }
          <span class="truncate">${escapeHtml(doc.name)} <span class="text-xs text-stone-600 dark:text-stone-300">(${(doc.text || '').length.toLocaleString('zh-TW')}字)</span></span>
        </div>
        <button type="button" data-remove-basis="${idx}" class="text-[0.8125rem] text-rose-600 dark:text-rose-400 hover:underline ml-2 shrink-0">移除</button>
      </div>
      ${renderSkippedImagesDetailsHtml(doc.skippedImages, doc.skippedTinyCount, { btnAttr: 'data-manual-ocr-basis', ownerId: String(idx) })}
    </div>
  `
    )
    .join('');
}

export function renderAttachmentList() {
  const container = document.getElementById('attachment-list-container');
  if (!container) return;
  if (appState.uploadedAttachments.length === 0) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = appState.uploadedAttachments
    .map(
      (att, idx) => `
    <div class="px-2.5 py-1.5 rounded-md bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700 space-y-1 text-sm text-stone-700 dark:text-stone-200">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          ${
            att.dataUrl
              ? `<button type="button" data-lightbox-src="${escapeHtml(att.dataUrl)}" data-lightbox-title="${escapeHtml(att.name)}" class="w-8 h-8 rounded overflow-hidden border border-stone-200 dark:border-stone-700 shrink-0 cursor-zoom-in" title="點擊放大檢視">
                  <img src="${escapeHtml(att.dataUrl)}" alt="${escapeHtml(att.name)}" class="w-full h-full object-cover" />
                </button>`
              : ''
          }
          <span class="truncate">${escapeHtml(att.name)} <span class="text-xs text-stone-600 dark:text-stone-300">(${att.isImage ? `圖檔 OCR ${(att.text || '').length.toLocaleString('zh-TW')}字` : `${(att.text || '').length.toLocaleString('zh-TW')}字`})</span></span>
        </div>
        <button type="button" data-remove-attachment="${idx}" class="text-[0.8125rem] text-rose-600 dark:text-rose-400 hover:underline ml-2 shrink-0">移除</button>
      </div>
      ${renderSkippedImagesDetailsHtml(att.skippedImages, att.skippedTinyCount, { btnAttr: 'data-manual-ocr-att', ownerId: String(idx) })}
    </div>
  `
    )
    .join('');
}

export function renderHistoryDrawer(items, storage) {
  const badge = document.getElementById('history-storage-badge');
  const countBadge = document.getElementById('history-count-badge');
  const listEl = document.getElementById('history-list-container');

  if (countBadge) {
    countBadge.textContent = String(items.length);
  }

  if (badge) {
    if (storage === 'd1') {
      badge.textContent = appState.currentUserEmail
        ? `個人雲端紀錄庫（${appState.currentUserEmail}）`
        : '個人雲端紀錄庫 (Cloudflare D1)';
    } else {
      badge.textContent = '本機暫存模式';
    }
  }

  if (!listEl) return;
  if (!items || items.length === 0) {
    listEl.innerHTML = `<div class="p-8 text-center text-sm text-stone-600 dark:text-stone-300">目前尚無歷史紀錄</div>`;
    return;
  }

  listEl.innerHTML = items
    .map(item => {
      const modeTitle = MODE_SPECS[item.mode]?.title || item.mode;
      const formattedTime = item.createdAt
        ? new Date(item.createdAt).toLocaleString('zh-TW', { hour12: false })
        : '';
      const categoryPills = (item.categories || [])
        .map(
          cat =>
            `<span class="px-1.5 py-0.5 rounded text-xs bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300">${escapeHtml(cat)}</span>`
        )
        .join('');

      return `
        <div class="p-3 rounded-lg bg-white dark:bg-stone-900 border border-stone-200/90 dark:border-stone-800 hover:border-stone-300 dark:hover:border-stone-700 transition flex flex-col gap-1.5">
          <div class="flex items-start justify-between gap-2">
            <button type="button" data-restore-history="${escapeHtml(item.id)}" class="text-left flex-1 group">
              <div class="flex items-center gap-1.5 mb-1">
                <span class="px-1.5 py-0.5 rounded text-xs font-semibold bg-stone-100 dark:bg-stone-800 text-stone-700 dark:text-stone-200">${escapeHtml(modeTitle)}</span>
                <span class="text-[0.8125rem] font-semibold text-stone-700 dark:text-stone-200">${escapeHtml(item.score)} 分</span>
                <span class="text-xs text-stone-600 dark:text-stone-300 ml-auto">${escapeHtml(formattedTime)}</span>
              </div>
              <p class="text-sm font-semibold text-stone-800 dark:text-stone-100 group-hover:text-brand-600 dark:group-hover:text-brand-400 line-clamp-1">${escapeHtml(item.title)}</p>
              ${item.inputSummary ? `<p class="text-[0.8125rem] text-stone-600 dark:text-stone-300 mt-0.5 line-clamp-2">${escapeHtml(item.inputSummary)}</p>` : ''}
            </button>
            <button type="button" data-delete-history="${escapeHtml(item.id)}" title="刪除" class="p-1 text-stone-600 dark:text-stone-300 hover:text-rose-600 dark:hover:text-rose-400 transition shrink-0">
              <i class="ph ph-trash text-sm"></i>
            </button>
          </div>
          <div class="flex flex-wrap items-center gap-1">${categoryPills}</div>
        </div>
      `;
    })
    .join('');
}
