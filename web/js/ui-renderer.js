/**
 * UI 渲染與畫面更新模組
 * 所有動態文字皆經由 escapeHtml 轉義，防止 XSS 注入。
 */

import { MODE_SPECS } from './modes.js';
import { appState } from './state.js';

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
    // 1. 主要公文/會議紀錄表頭與大段落獨立換行
    text = text.replace(
      /([^\n])\s*((?:受文者|發文日期|發文字號|速別|密等及解密條件或保密期限|附件|主旨|說明|擬辦|正本|副本|會議名稱|時間|地點|主席|紀錄|出列席人員|出席人員|列席人員)[：:])/g,
      '$1\n\n$2'
    );

    // 2. 會議紀錄大項（壹、貳、參、肆、伍、陸、柒）獨立換行
    text = text.replace(/([^\n])\s*([壹貳參肆伍陸柒捌玖拾]、)/g, '$1\n\n$2');

    // 3. 說明／擬辦／決議後緊接「一、」時換行
    text = text.replace(/(說明|擬辦|決議|討論事項|報告事項|結論)[：:]\s*(一、)/g, '$1：\n$2');

    // 4. 條列項次「一、」「二、」... 前有句號、分號、冒號或括號時自動換行
    text = text.replace(/([。；：）」』])\s*([一二三四五六七八九十]+、)/g, '$1\n$2');

    // 5. 次項次「(一)」「（一）」前有句號、分號、冒號時自動換行縮排
    text = text.replace(/([。；：])\s*([（(][一二三四五六七八九十]+[）)])/g, '$1\n  $2');

    // 6. 會議紀錄「1.主辦單位」「2.協辦單位」「3.辦理期限」前有句號或冒號時換行縮排
    text = text.replace(/([。；：])\s*(\d+\.\s*(?:主辦單位|協辦單位|辦理期限)[：:])/g, '$1\n    $2');
  }

  // 清除多餘空白行（最多保留一個空行）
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
  }, 3800);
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

export function resetAuditDashboardUI() {
  appState.lastAuditResult = null;
  document.getElementById('ai-error-banner').classList.add('hidden');
  document.getElementById('audit-score').textContent = '--';

  const scoreBar = document.getElementById('audit-score-bar');
  scoreBar.style.width = '0%';
  scoreBar.className = 'bg-brand-500 h-full rounded-full transition-all duration-500';

  const statusBadge = document.getElementById('audit-status-badge');
  statusBadge.textContent = '待檢核';
  statusBadge.className = 'px-2 py-0.5 text-[11px] font-bold rounded-full bg-slate-100 text-slate-600 border border-slate-200';

  const spec = MODE_SPECS[appState.currentMode];
  document.getElementById('audit-greeting').textContent = `目前為【${spec.title}】模式，請輸入內容或上傳檔案/圖片後點擊「${spec.buttonText}」。`;
  document.getElementById('audit-summary').textContent =
    appState.currentMode === 'anomaly'
      ? '系統全面採用雲端 Gemini AI 模型進行通泛性檢核，支援圖片 OCR 文字提取，針對任何表單截圖、文章、報告與簡報進行語境同音錯字、簡體字、大陸用語與敏感特徵精準排查。'
      : '系統採用雲端 Gemini AI 模型進行深度檢核，精準辨析上下文錯字、公文語病與視覺軍事特徵。';
  document.getElementById('audit-timestamp').textContent = '尚未執行檢核';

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
  privEl.className = 'text-sm font-bold text-slate-800 mt-1';

  document.getElementById('typo-table-badge').textContent = 'AI 深度比對';
  document.getElementById('typo-tbody').innerHTML = `<tr><td colspan="4" class="py-4 text-center text-slate-400">尚無勘誤項目，請點擊左側「${escapeHtml(spec.buttonText)}」</td></tr>`;
  document.getElementById('issues-list').innerHTML = `<div class="p-3 rounded-xl bg-slate-50 text-slate-400 text-center">請點擊左側「${escapeHtml(spec.buttonText)}」產生 AI 分析細節</div>`;
  document.getElementById('improved-text-box').textContent = '尚未產出修訂內容。';
  document.getElementById('procurement-note-box').classList.add('hidden');
}

export function renderAuditDashboard(result, customTimestamp = null) {
  if (!result) return;
  appState.lastAuditResult = result;

  // 1. Score & Status Badge
  const scoreVal = typeof result.score === 'number' ? result.score : 85;
  document.getElementById('audit-score').textContent = scoreVal;
  const scoreBar = document.getElementById('audit-score-bar');
  scoreBar.style.width = `${Math.min(100, Math.max(0, scoreVal))}%`;

  const statusBadge = document.getElementById('audit-status-badge');
  const typoCountNum = Array.isArray(result.typos) ? result.typos.length : 0;
  const imgAnomalyCount = Array.isArray(result.imageAnomalies) ? result.imageAnomalies.length : 0;

  if (result.securityAlerts && result.securityAlerts.length > 0) {
    statusBadge.textContent = '敏感/國安告警';
    statusBadge.className = 'px-2 py-0.5 text-[11px] font-bold rounded-full bg-rose-100 text-rose-700 border border-rose-300';
    scoreBar.className = 'bg-rose-500 h-full rounded-full transition-all duration-500';
  } else if (typoCountNum > 0 || imgAnomalyCount > 0) {
    statusBadge.textContent = `發現 ${typoCountNum + imgAnomalyCount} 處異常/勘誤`;
    statusBadge.className = 'px-2 py-0.5 text-[11px] font-bold rounded-full bg-amber-100 text-amber-800 border border-amber-300';
    scoreBar.className = 'bg-amber-500 h-full rounded-full transition-all duration-500';
  } else {
    statusBadge.textContent = result.status || '優良';
    statusBadge.className = 'px-2 py-0.5 text-[11px] font-bold rounded-full bg-emerald-100 text-emerald-700 border border-emerald-300';
    scoreBar.className = 'bg-emerald-500 h-full rounded-full transition-all duration-500';
  }

  // 2. Greeting & Summary
  document.getElementById('audit-greeting').textContent =
    result.openingGreeting || MODE_SPECS[appState.currentMode].greeting;
  document.getElementById('audit-summary').textContent = result.summary || '';
  document.getElementById('audit-timestamp').textContent = customTimestamp
    ? `歷史紀錄時間：${customTimestamp}`
    : `檢核時間：${new Date().toLocaleTimeString('zh-TW', { hour12: false })}`;

  // 3. Attachment Missing Alert
  const attAlertSec = document.getElementById('attachment-alert-section');
  if (result._missingAttachment) {
    attAlertSec.classList.remove('hidden');
    attAlertSec.innerHTML = `
      <div class="p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-xs flex items-start gap-2.5 shadow-2xs">
        <i class="ph-fill ph-paperclip text-amber-600 text-lg mt-0.5 shrink-0"></i>
        <div>
          <span class="font-bold block">【公文附件漏傳提醒】</span>
          <span>內文提及「如附件／檢附／詳附件」，但尚未於左側上傳附件檔案，陳核前請確認附件是否齊全。</span>
        </div>
      </div>
    `;
  } else {
    attAlertSec.classList.add('hidden');
    attAlertSec.innerHTML = '';
  }

  // 4. Security Alerts
  const secAlertsEl = document.getElementById('security-alerts-section');
  if (Array.isArray(result.securityAlerts) && result.securityAlerts.length > 0) {
    secAlertsEl.classList.remove('hidden');
    secAlertsEl.innerHTML = result.securityAlerts
      .map(
        a => `
      <div class="p-4 rounded-xl bg-rose-50 border-2 border-rose-300 text-rose-900 text-xs sm:text-sm flex items-start gap-3 shadow-xs">
        <i class="ph-fill ph-shield-warning text-rose-600 text-xl mt-0.5 shrink-0"></i>
        <div>
          <span class="font-extrabold text-rose-700 block mb-0.5">${escapeHtml(a.alertType)}</span>
          <p class="leading-relaxed">${escapeHtml(a.message)}</p>
        </div>
      </div>
    `
      )
      .join('');
  } else {
    secAlertsEl.classList.add('hidden');
    secAlertsEl.innerHTML = '';
  }

  // 5. Metrics
  const m = result.metrics || {};
  document.getElementById('metric-structure').textContent = m.structure || '內容通順';
  document.getElementById('metric-tone').textContent = m.tone || '無簡體用語';
  document.getElementById('metric-typos').textContent = m.typosCount || `${typoCountNum} 處修正`;
  const privEl = document.getElementById('metric-privacy');
  privEl.textContent = m.privacy || '合規無風險';
  privEl.className =
    result.securityAlerts && result.securityAlerts.length > 0
      ? 'text-sm font-bold text-rose-600 mt-1'
      : 'text-sm font-bold text-emerald-700 mt-1';

  // 6. Image Anomalies Table
  const imgCard = document.getElementById('image-anomaly-card');
  const imgTbody = document.getElementById('image-anomaly-tbody');
  if (Array.isArray(result.imageAnomalies) && result.imageAnomalies.length > 0) {
    imgCard.classList.remove('hidden');
    imgTbody.innerHTML = result.imageAnomalies
      .map(
        item => `
      <tr class="hover:bg-rose-50/40">
        <td class="py-2.5 px-3 font-semibold text-slate-800">${escapeHtml(item.location)}</td>
        <td class="py-2.5 px-3 text-rose-700 font-medium">${escapeHtml(item.description)}</td>
        <td class="py-2.5 px-3"><span class="px-2 py-0.5 rounded bg-rose-100 text-rose-700 font-bold text-[11px]">${escapeHtml(item.severity)}</span></td>
        <td class="py-2.5 px-3 text-slate-700">${escapeHtml(item.suggestion)}</td>
      </tr>
    `
      )
      .join('');
  } else {
    imgCard.classList.add('hidden');
    imgTbody.innerHTML = '';
  }

  // 7. Typos Table
  const typoBadge = document.getElementById('typo-table-badge');
  const typoTbody = document.getElementById('typo-tbody');
  if (Array.isArray(result.typos) && result.typos.length > 0) {
    typoBadge.textContent = `共 ${result.typos.length} 項勘誤`;
    typoBadge.className = 'text-[11px] px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold';
    typoTbody.innerHTML = result.typos
      .map(
        t => `
      <tr class="hover:bg-slate-50">
        <td class="py-2 px-3 text-slate-500 font-medium">${escapeHtml(t.location)}</td>
        <td class="py-2 px-3 text-rose-600 font-bold line-through">${escapeHtml(t.original)}</td>
        <td class="py-2 px-3 text-emerald-700 font-bold">${escapeHtml(t.suggested)}</td>
        <td class="py-2 px-3"><span class="px-2 py-0.5 rounded bg-slate-100 text-slate-700 text-[11px] font-medium">${escapeHtml(t.errorCategory)}</span></td>
      </tr>
    `
      )
      .join('');
  } else {
    typoBadge.textContent = '無勘誤項目';
    typoBadge.className = 'text-[11px] px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 font-semibold';
    typoTbody.innerHTML = `<tr><td colspan="4" class="py-4 text-center text-emerald-600 font-medium">✓ 未發現錯別字、語境誤用、簡體字、大陸用語或違反統一用字項目</td></tr>`;
  }

  // 8. Issues List
  const issuesList = document.getElementById('issues-list');
  if (Array.isArray(result.issues) && result.issues.length > 0) {
    issuesList.innerHTML = result.issues
      .map(
        iss => `
      <div class="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80 flex flex-col gap-1.5">
        <div class="flex items-center justify-between">
          <span class="font-bold text-slate-800 flex items-center gap-1.5">
            <i class="ph-fill ph-warning-octagon text-amber-500"></i>
            ${escapeHtml(iss.category)}
          </span>
          <span class="text-[11px] px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-semibold">${escapeHtml(iss.severity)}</span>
        </div>
        ${iss.originalText ? `<div class="text-[11px] text-slate-500 bg-white px-2.5 py-1.5 rounded border border-slate-200/60">原文：「${escapeHtml(iss.originalText)}」</div>` : ''}
        <p class="text-slate-700 leading-relaxed">${escapeHtml(iss.comment)}</p>
        <div class="text-brand-700 font-semibold flex items-center gap-1 pt-0.5">
          <i class="ph-bold ph-arrow-elbow-down-right"></i>
          <span>建議：${escapeHtml(iss.recommendation)}</span>
        </div>
      </div>
    `
      )
      .join('');
  } else {
    issuesList.innerHTML = `<div class="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200 text-emerald-800 text-center font-medium">✓ 文字內容、用語規範與圖片特徵均符合標準</div>`;
  }

  // 9. Improved Text
  const formattedImproved = formatImprovedText(result.improvedText, appState.currentMode);
  document.getElementById('improved-text-box').textContent = formattedImproved || '（無修訂文字內容）';
  const procBox = document.getElementById('procurement-note-box');
  const procText = document.getElementById('procurement-note-text');
  if (result.procurementNote && result.procurementNote.trim()) {
    procBox.classList.remove('hidden');
    procText.textContent = result.procurementNote;
  } else {
    procBox.classList.add('hidden');
  }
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
    <div class="px-2.5 py-1.5 rounded-lg bg-indigo-50 border border-indigo-200 flex items-center justify-between text-xs text-indigo-900">
      <div class="flex items-center gap-1.5 truncate">
        <i class="ph-fill ph-scales text-indigo-600"></i>
        <span class="font-semibold truncate">${escapeHtml(doc.name)}</span>
        <span class="text-[10px] text-indigo-500">(${doc.text.length}字)</span>
      </div>
      <button type="button" data-remove-basis="${idx}" class="text-[11px] text-rose-600 hover:underline font-semibold ml-2 shrink-0">移除</button>
    </div>
  `
    )
    .join('');
}

export function renderAttachmentList() {
  const container = document.getElementById('attachment-list-container');
  if (!container) return;
  if (appState.uploadedAttachments.length === 0) {
    container.innerHTML = `<div class="text-[11px] text-slate-400 italic py-1">目前尚未上傳附件</div>`;
    return;
  }
  container.innerHTML = appState.uploadedAttachments
    .map(
      (att, idx) => `
    <div class="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 flex items-center justify-between text-xs">
      <div class="flex items-center gap-1.5 truncate">
        <i class="ph-bold ${att.isImage ? 'ph-image text-indigo-600' : 'ph-paperclip text-emerald-600'}"></i>
        <span class="font-semibold text-slate-700 truncate">${escapeHtml(att.name)}</span>
        <span class="text-[10px] text-slate-400">(${att.isImage ? '圖檔附件' : `${att.text.length}字`})</span>
      </div>
      <button type="button" data-remove-attachment="${idx}" class="text-rose-500 hover:text-rose-700 font-semibold text-[11px] ml-2">移除</button>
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
      badge.textContent = '雲端共享紀錄庫 (Cloudflare D1)';
      badge.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200';
    } else {
      badge.textContent = '本機暫存模式（綁定 D1 後自動升級共享）';
      badge.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200';
    }
  }

  if (!listEl) return;
  if (!items || items.length === 0) {
    listEl.innerHTML = `
      <div class="p-8 text-center text-xs text-slate-400">
        <i class="ph-bold ph-clock-counter-clockwise text-2xl block mb-2 text-slate-300"></i>
        目前尚無符合條件的歷史檢核紀錄
      </div>
    `;
    return;
  }

  listEl.innerHTML = items
    .map(item => {
      const modeTitle = MODE_SPECS[item.mode]?.title || item.mode;
      const modeBadgeClass = MODE_SPECS[item.mode]?.badgeClass || 'bg-slate-100 text-slate-700 border-slate-200';
      const formattedTime = item.createdAt
        ? new Date(item.createdAt).toLocaleString('zh-TW', { hour12: false })
        : '';
      const categoryPills = (item.categories || [])
        .map(
          cat =>
            `<span class="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600 border border-slate-200/70">${escapeHtml(cat)}</span>`
        )
        .join('');

      return `
        <div class="p-3 rounded-xl bg-white border border-slate-200/90 hover:border-brand-300 hover:shadow-xs transition flex flex-col gap-2">
          <div class="flex items-start justify-between gap-2">
            <button type="button" data-restore-history="${escapeHtml(item.id)}" class="text-left flex-1 group">
              <div class="flex items-center gap-1.5 mb-1">
                <span class="px-1.5 py-0.5 rounded text-[10px] font-bold border ${modeBadgeClass}">${escapeHtml(modeTitle)}</span>
                <span class="text-[11px] font-bold text-slate-700">${escapeHtml(item.score)} 分</span>
                <span class="text-[10px] text-slate-400 ml-auto">${escapeHtml(formattedTime)}</span>
              </div>
              <p class="text-xs font-bold text-slate-800 group-hover:text-brand-600 line-clamp-1">${escapeHtml(item.title)}</p>
              ${item.inputSummary ? `<p class="text-[11px] text-slate-500 mt-0.5 line-clamp-2">${escapeHtml(item.inputSummary)}</p>` : ''}
            </button>
            <button type="button" data-delete-history="${escapeHtml(item.id)}" title="刪除此紀錄" class="p-1 text-slate-400 hover:text-rose-600 transition shrink-0">
              <i class="ph-bold ph-trash text-sm"></i>
            </button>
          </div>
          <div class="flex flex-wrap items-center gap-1">
            ${categoryPills}
          </div>
        </div>
      `;
    })
    .join('');
}
