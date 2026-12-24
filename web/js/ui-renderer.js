/**
 * UI 渲染與畫面更新模組（極簡分頁工作台 + 日夜雙主題高對比版）
 * 所有動態文字皆經由 escapeHtml 轉義，防止 XSS 注入。
 */

import { MODE_SPECS } from './modes.js';
import { appState } from './state.js';
import { formatRocDateTime } from './roc-date.js';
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
  const duration = String(msg || '').length > 35 ? 5500 : 3200;
  toastTimer = setTimeout(() => {
    toast.classList.add('hidden');
    toast.classList.remove('flex');
  }, duration);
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

export function composeTextFromCompanyForm(companyForm, { includeInternal = true } = {}) {
  if (!companyForm || !Array.isArray(companyForm.fields)) return '';
  const blocks = [];
  for (const field of companyForm.fields) {
    if (!field) continue;
    if (!includeInternal && field.isInternal) continue;
    const val = String(field.value || '').trim();
    if (!val) continue;
    const tag = field.isInternal ? `${field.label}（內部簽核用，不發送受文者）` : field.label;
    if (val.includes('\n') || val.length > 36) {
      blocks.push(`${tag}：\n${val}`);
    } else {
      blocks.push(`${tag}：${val}`);
    }
  }
  return blocks.join('\n\n').trim();
}

export function renderCompanyFormEditor(companyForm) {
  const box = document.getElementById('company-form-editor-container');
  const improvedBox = document.getElementById('improved-text-box');
  if (!box) return false;

  const isEligibleMode =
    appState.currentMode === 'official' ||
    (appState.currentMode === 'minutes' && appState.minutesFormat === 'company_memo');

  if (!isEligibleMode || !companyForm || !Array.isArray(companyForm.fields) || companyForm.fields.length === 0) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return false;
  }

  improvedBox?.classList.add('hidden');
  document.getElementById('btn-edit-improved')?.classList.add('hidden');
  document.getElementById('btn-copy-selected')?.classList.add('hidden');
  box.classList.remove('hidden');

  const hasInternal = companyForm.fields.some(f => Boolean(f?.isInternal));
  // 對外函稿預設不附印內部簽稿說明，其餘內部導向表單可自由切換
  const includeChecked = appState.exportIncludeInternalNote ? 'checked' : '';
  const internalToggleHtml = hasInternal
    ? `<label class="inline-flex items-center gap-1.5 text-xs text-amber-900 dark:text-amber-200 cursor-pointer select-none">
         <input type="checkbox" id="chk-export-include-internal" ${includeChecked} class="accent-amber-600 rounded" />
         <span>匯出 Word／PDF 時附印內部「簽稿說明」</span>
       </label>`
    : '';

  const cardsHtml = companyForm.fields
    .map((f, idx) => {
      const val = String(f.value || '');
      const lineCount = val.split('\n').length;
      const rows = Math.max(f.key === 'body' || f.key === 'summary' ? 4 : 1, Math.min(10, Math.max(lineCount, Math.ceil(val.length / 42))));
      const cardCls = f.isInternal
        ? 'border-amber-300 dark:border-amber-700/80 bg-amber-50/45 dark:bg-amber-950/20'
        : 'border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900';
      const internalBadge = f.isInternal
        ? '<span class="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/60 text-amber-900 dark:text-amber-200 text-xs font-semibold">內部簽核用（不發送受文者）</span>'
        : '';
      return `
        <div class="p-2.5 rounded-lg border ${cardCls} space-y-1.5">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-sm font-semibold text-stone-800 dark:text-stone-100">${escapeHtml(f.label)}</span>
              ${internalBadge}
            </div>
            <button type="button" data-copy-form-field="${idx}" class="px-2 py-0.5 rounded border border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800 hover:bg-brand-50 dark:hover:bg-brand-900/40 hover:border-brand-400 text-xs font-medium text-stone-700 dark:text-stone-200 flex items-center gap-1 transition">
              <i class="ph ph-copy text-xs"></i><span>複製</span>
            </button>
          </div>
          <textarea data-company-field-idx="${idx}" rows="${rows}" aria-label="${escapeHtml(f.label)}" class="w-full px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-[0.9375rem] text-stone-800 dark:text-stone-100 leading-relaxed focus:outline-none focus:ring-1 focus:ring-brand-500 focus:border-brand-500 resize-y custom-scrollbar">${escapeHtml(val)}</textarea>
        </div>
      `;
    })
    .join('');

  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-stone-100/80 dark:bg-stone-800/60 border border-stone-200/80 dark:border-stone-700">
      <div class="flex items-center gap-2">
        <span class="px-2 py-0.5 rounded bg-brand-600 text-white text-xs font-semibold">${escapeHtml(companyForm.formTitle || '公司創稿表單')}</span>
        <span class="text-xs text-stone-600 dark:text-stone-300">各欄可直接編輯並一鍵複製貼回公司系統</span>
      </div>
      ${internalToggleHtml}
    </div>
    <div class="space-y-2">${cardsHtml}</div>
  `;

  box.querySelectorAll('[data-company-field-idx]').forEach(ta => {
    ta.addEventListener('input', () => {
      const i = Number(ta.dataset.companyFieldIdx);
      if (companyForm.fields[i]) {
        companyForm.fields[i].value = ta.value;
        if (appState.lastAuditResult) {
          appState.lastAuditResult.improvedText = composeTextFromCompanyForm(companyForm, { includeInternal: true });
          appState.isManuallyEdited = true;
          document.getElementById('manual-edited-badge')?.classList.remove('hidden');
        }
      }
    });
  });

  return true;
}

function renderRevisionDiffCard(revisionDiff) {
  const card = document.getElementById('revision-diff-card');
  if (!card) return;
  if (!Array.isArray(revisionDiff) || revisionDiff.length === 0) {
    card.classList.add('hidden');
    card.innerHTML = '';
    return;
  }
  const badgeMap = {
    沿用: 'bg-stone-200/80 dark:bg-stone-700 text-stone-700 dark:text-stone-200',
    異動: 'bg-amber-100 dark:bg-amber-900/60 text-amber-900 dark:text-amber-200',
    新增: 'bg-emerald-100 dark:bg-emerald-900/60 text-emerald-900 dark:text-emerald-200',
    刪除: 'bg-rose-100 dark:bg-rose-900/60 text-rose-900 dark:text-rose-200'
  };
  const rows = revisionDiff
    .map(r => {
      const cls = badgeMap[r.changeType] || badgeMap['異動'];
      return `
        <tr class="border-t border-sky-200/70 dark:border-sky-800/60 align-top">
          <td class="py-1.5 px-2 font-medium text-stone-800 dark:text-stone-100 whitespace-nowrap">${escapeHtml(r.field || '')}</td>
          <td class="py-1.5 px-2 text-stone-600 dark:text-stone-300">${escapeHtml(r.previousVal || '—')}</td>
          <td class="py-1.5 px-2 text-stone-800 dark:text-stone-100">${escapeHtml(r.updatedVal || '—')}</td>
          <td class="py-1.5 px-2 text-center whitespace-nowrap"><span class="px-1.5 py-0.5 rounded text-xs font-semibold ${cls}">${escapeHtml(r.changeType || '異動')}</span></td>
        </tr>
      `;
    })
    .join('');

  card.classList.remove('hidden');
  card.innerHTML = `
    <div class="text-sm font-semibold text-sky-900 dark:text-sky-200 flex items-center gap-1.5">
      <i class="ph-bold ph-git-diff"></i>
      <span>原案沿用欄位 vs 本次異動對照表</span>
    </div>
    <div class="overflow-x-auto rounded-md border border-sky-200/80 dark:border-sky-800/70 bg-white dark:bg-stone-900">
      <table class="w-full text-left border-collapse text-[0.8125rem]">
        <thead>
          <tr class="bg-sky-50 dark:bg-sky-950/60 text-sky-900 dark:text-sky-200">
            <th class="py-1.5 px-2">欄位</th>
            <th class="py-1.5 px-2">原案內容</th>
            <th class="py-1.5 px-2">新版內容</th>
            <th class="py-1.5 px-2 text-center">狀態</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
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
  const topFindingsEl = document.getElementById('review-top-findings-box');
  if (topFindingsEl) {
    topFindingsEl.classList.add('hidden');
    topFindingsEl.innerHTML = '';
  }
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
  document.getElementById('improved-header-row')?.classList.remove('hidden');
  renderReviewSheetEditor(null);
  renderCompanyFormEditor(null);
  renderRevisionDiffCard(null);
  document.getElementById('procurement-note-box').classList.add('hidden');
  document.getElementById('chat-refinement-panel')?.classList.add('hidden');
  const actionItemsCard = document.getElementById('minutes-action-items-card');
  if (actionItemsCard) {
    actionItemsCard.classList.add('hidden');
    actionItemsCard.innerHTML = '';
  }
  document.getElementById('minutes-next-step-card')?.classList.add('hidden');
  document.getElementById('letter-from-minutes-banner')?.classList.add('hidden');
  syncTranscriptTabVisibility();
  switchResultTab('improved');
}

function normalizeReviewSheetFallback(result) {
  if (!result) return;
  const d = new Date();
  const todayRoc = `${d.getFullYear() - 1911}年${d.getMonth() + 1}月${d.getDate()}日`;
  const existing = result.reviewSheet && typeof result.reviewSheet === 'object' ? result.reviewSheet : {};
  const hasValidItems = Array.isArray(existing.items) && existing.items.length > 0;

  let fallbackItems = [];
  if (!hasValidItems) {
    if (Array.isArray(result.issues) && result.issues.length > 0) {
      fallbackItems = result.issues.map((iss, idx) => {
        const sev = String(iss?.severity || '');
        const cat = String(iss?.category || '');
        const remark = /重大|嚴重|高|退回/.test(sev)
          ? '重大缺失'
          : /契約|不符|規範/.test(cat + sev)
            ? '契約不符'
            : '一般修正';
        const comment = [iss?.comment, iss?.recommendation ? `建議：${iss.recommendation}` : '']
          .filter(Boolean)
          .join(' ');
        return {
          seq: idx + 1,
          pageRef: cat || '全文',
          comment,
          remark
        };
      });
    } else if (Array.isArray(result.typos) && result.typos.length > 0) {
      fallbackItems = result.typos.map((t, idx) => ({
        seq: idx + 1,
        pageRef: t?.location || '全文',
        comment: `「${t?.original || ''}」建議修正為「${t?.suggested || ''}」（${t?.errorCategory || '文字勘誤'}）`,
        remark: '文字勘誤'
      }));
    } else if (result.improvedText && String(result.improvedText).trim()) {
      fallbackItems = String(result.improvedText)
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 10)
        .map((line, idx) => ({
          seq: idx + 1,
          pageRef: '全文',
          comment: line,
          remark: '一般修正'
        }));
    }
  }

  result.reviewSheet = {
    submitDate: existing.submitDate || todayRoc,
    submitVersion: existing.submitVersion || '第1版',
    projectName: existing.projectName || '',
    agencyName: existing.agencyName || '',
    supervisorUnit: existing.supervisorUnit || '台灣世曦工程顧問股份有限公司',
    contractorName: existing.contractorName || '',
    reviewItem: existing.reviewItem || '技術文件審查',
    items: hasValidItems ? existing.items : fallbackItems
  };
}

export function renderAuditDashboard(result, customTimestamp = null) {
  if (!result) return;
  appState.lastAuditResult = result;
  setExportButtonsEnabled(true);

  const isReviewMode = appState.currentMode === 'review';
  if (isReviewMode) {
    normalizeReviewSheetFallback(result);
  }

  // 1. Score & Status
  const scoreVal = typeof result.score === 'number' ? result.score : 85;
  document.getElementById('audit-score').textContent = scoreVal;

  const statusBadge = document.getElementById('audit-status-badge');
  const typoCount = Array.isArray(result.typos) ? result.typos.length : 0;
  const imgAnomalyCount = Array.isArray(result.imageAnomalies) ? result.imageAnomalies.length : 0;
  const issueCount = Array.isArray(result.issues) ? result.issues.length : 0;
  const hasSecAlerts = Array.isArray(result.securityAlerts) && result.securityAlerts.length > 0;
  const rawRec = String(result.reviewRecommendation || '').trim();
  const hasHighIssue =
    Array.isArray(result.issues) &&
    result.issues.some(it => /重大|嚴重|高|退回|失當/.test(String(it?.severity || '')));
  const totalFixCount = typoCount + imgAnomalyCount + issueCount;

  let badgeTier = 'ok';
  let badgeText = '';

  if (isReviewMode) {
    const revItems = Array.isArray(result.reviewSheet?.items) ? result.reviewSheet.items : [];
    const majorCnt = revItems.filter(it => /重大缺失|契約不符/.test(String(it?.remark || ''))).length;
    const recLabel = /退回重送|退回修正/.test(rawRec)
      ? '退回重送'
      : /修正後再審/.test(rawRec)
        ? '修正後再審'
        : /同意備查/.test(rawRec)
          ? '同意備查'
          : majorCnt > 0
            ? '退回重送'
            : revItems.length > 0
              ? '修正後再審'
              : '同意備查';
    if (recLabel === '退回重送') {
      badgeTier = 'danger';
      badgeText = `總體結論：退回重送（${revItems.length} 項意見｜重大／不符 ${majorCnt} 項）`;
    } else if (recLabel === '修正後再審') {
      badgeTier = 'warn';
      badgeText = `總體結論：修正後再審（共 ${revItems.length} 項意見）`;
    } else {
      badgeTier = 'ok';
      badgeText = '總體結論：同意備查';
    }
  } else if (appState.currentMode === 'minutes') {
    const recLabel = /建議補齊要項|補齊/.test(rawRec)
      ? '建議補齊要項'
      : /微調後陳核|微調/.test(rawRec)
        ? '微調後陳核'
        : /可直接陳核|可直接發送/.test(rawRec)
          ? '可直接陳核／發送'
          : hasHighIssue || scoreVal < 70
            ? '建議補齊要項'
            : totalFixCount > 0 || result._missingAttachment
              ? '微調後陳核'
              : '可直接陳核／發送';
    if (recLabel === '建議補齊要項') {
      badgeTier = 'danger';
      badgeText = totalFixCount > 0 ? `總體結論：建議補齊要項（共 ${totalFixCount} 項）` : '總體結論：建議補齊要項';
    } else if (recLabel === '微調後陳核') {
      badgeTier = 'warn';
      badgeText = totalFixCount > 0 ? `總體結論：微調後陳核（共 ${totalFixCount} 項）` : '總體結論：微調後陳核';
    } else {
      badgeTier = 'ok';
      badgeText = '總體結論：可直接陳核／發送';
    }
  } else {
    const recLabel = /建議大幅修訂|大幅修訂/.test(rawRec)
      ? '建議大幅修訂'
      : /修正後發文/.test(rawRec)
        ? '修正後發文'
        : /可直接發文|可直接呈核/.test(rawRec)
          ? '可直接發文／呈核'
          : hasHighIssue || scoreVal < 70
            ? '建議大幅修訂'
            : totalFixCount > 0 || result._missingAttachment
              ? '修正後發文'
              : '可直接發文／呈核';
    if (recLabel === '建議大幅修訂') {
      badgeTier = 'danger';
      badgeText = totalFixCount > 0 ? `總體結論：建議大幅修訂（共 ${totalFixCount} 項修訂）` : '總體結論：建議大幅修訂';
    } else if (recLabel === '修正後發文') {
      badgeTier = 'warn';
      badgeText = totalFixCount > 0 ? `總體結論：修正後發文（共 ${totalFixCount} 項修訂）` : '總體結論：修正後發文';
    } else {
      badgeTier = 'ok';
      badgeText = '總體結論：可直接發文／呈核';
    }
  }

  if (hasSecAlerts) {
    badgeTier = 'danger';
    badgeText = `${badgeText}｜含機敏警示`;
  }

  statusBadge.textContent = badgeText;
  statusBadge.className =
    badgeTier === 'danger'
      ? 'px-2 py-0.5 text-[0.8125rem] font-semibold rounded-md bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300'
      : badgeTier === 'warn'
        ? 'px-2 py-0.5 text-[0.8125rem] font-semibold rounded-md bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300'
        : 'px-2 py-0.5 text-[0.8125rem] font-semibold rounded-md bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300';

  // 2. Summary, Top 3 Key Findings (Unified across Review / Official / Minutes, web-only) & Timestamp
  document.getElementById('audit-summary').textContent = result.summary || result.openingGreeting || '';
  const topFindingsBox = document.getElementById('review-top-findings-box');
  if (topFindingsBox) {
    let findings = Array.isArray(result.topCriticalFindings)
      ? result.topCriticalFindings.map(s => String(s || '').trim()).filter(Boolean).slice(0, 3)
      : [];
    if (findings.length === 0) {
      if (isReviewMode && Array.isArray(result.reviewSheet?.items) && result.reviewSheet.items.length > 0) {
        const prioritized = [...result.reviewSheet.items].sort((a, b) => {
          const rank = r => (/重大缺失/.test(r) ? 0 : /契約不符/.test(r) ? 1 : /技術疑義/.test(r) ? 2 : 3);
          return rank(String(a?.remark || '')) - rank(String(b?.remark || ''));
        });
        findings = prioritized
          .slice(0, 3)
          .map(it => `${it.pageRef ? `[${it.pageRef}] ` : ''}${String(it.comment || '').trim()}`)
          .filter(Boolean);
      } else {
        const issueCandidates = Array.isArray(result.issues)
          ? [...result.issues]
              .sort((a, b) => {
                const rank = s => (/重大|嚴重|高/.test(s) ? 0 : /中/.test(s) ? 1 : 2);
                return rank(String(a?.severity || '')) - rank(String(b?.severity || ''));
              })
              .map(it => {
                const msg = [it?.comment, it?.recommendation ? `建議：${it.recommendation}` : ''].filter(Boolean).join(' ');
                return it?.category ? `[${it.category}] ${msg}` : msg;
              })
              .filter(Boolean)
          : [];
        const typoCandidates = Array.isArray(result.typos)
          ? result.typos
              .map(t => (t?.original && t?.suggested ? `「${t.original}」→「${t.suggested}」（${t.errorCategory || '勘誤'}）` : ''))
              .filter(Boolean)
          : [];
        findings = [...issueCandidates, ...typoCandidates].slice(0, 3);
      }
    }

    if (findings.length > 0) {
      const headingLabel = isReviewMode
        ? `最關鍵重大缺失（前 ${findings.length} 項｜僅供網頁檢視，匯出維持純淨原範本）`
        : appState.currentMode === 'minutes'
          ? `關鍵補強重點（前 ${findings.length} 項｜僅供網頁檢視，不影響複製與匯出）`
          : `關鍵修訂重點（前 ${findings.length} 項｜僅供網頁審稿，不影響複製與匯出）`;
      const isDangerBox = isReviewMode || badgeTier === 'danger';
      topFindingsBox.className = isDangerBox
        ? 'mt-2.5 p-2.5 rounded-lg bg-rose-50/60 dark:bg-rose-950/35 border border-rose-200/80 dark:border-rose-800/60 space-y-1'
        : 'mt-2.5 p-2.5 rounded-lg bg-amber-50/65 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/60 space-y-1';
      const titleCls = isDangerBox
        ? 'text-xs font-bold text-rose-800 dark:text-rose-200 flex items-center gap-1'
        : 'text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1';
      const listCls = isDangerBox
        ? 'list-decimal list-inside space-y-0.5 text-[0.8125rem] text-rose-900 dark:text-rose-100 leading-relaxed'
        : 'list-decimal list-inside space-y-0.5 text-[0.8125rem] text-amber-950 dark:text-amber-100 leading-relaxed';
      topFindingsBox.innerHTML = `
        <div class="${titleCls}">
          <i class="ph-fill ph-warning-circle text-sm"></i>
          <span>${escapeHtml(headingLabel)}</span>
        </div>
        <ol class="${listCls}">
          ${findings.map(item => `<li>${escapeHtml(item)}</li>`).join('')}
        </ol>
      `;
    } else {
      topFindingsBox.classList.add('hidden');
      topFindingsBox.innerHTML = '';
    }
  }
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

  // 5. Tab 1: Improved Text / Review Sheet / Company Form Field Cards
  const formattedImproved = formatImprovedText(result.improvedText, appState.currentMode);
  const isReviewSheetMode = appState.currentMode === 'review' && Boolean(result.reviewSheet);
  let isCompanyFormMode = false;
  if (isReviewSheetMode) {
    renderReviewSheetEditor(result.reviewSheet);
    renderCompanyFormEditor(null);
  } else {
    renderReviewSheetEditor(null);
    if (result.companyForm?.fields?.length) {
      // 對外函稿預設不附印內部簽稿說明，其餘含簽稿說明之表單可自由切換
      if (result.companyForm.formType === 'letter' && appState.exportIncludeInternalNote !== true) {
        appState.exportIncludeInternalNote = false;
      }
      isCompanyFormMode = renderCompanyFormEditor(result.companyForm);
    } else {
      renderCompanyFormEditor(null);
    }
    if (!isCompanyFormMode) {
      document.getElementById('improved-text-box')?.classList.remove('hidden');
      document.getElementById('improved-text-box').textContent = formattedImproved || '（無修訂文字內容）';
    }
  }
  setManualEditMode(false);
  // 審查意見表與公司分欄表單皆取代純文字框，避免 setManualEditMode(false) 把空白框重新顯示出來
  if (isCompanyFormMode || isReviewSheetMode) {
    document.getElementById('improved-text-box')?.classList.add('hidden');
  }
  document.getElementById('improved-header-row')?.classList.toggle('hidden', isReviewSheetMode);

  const hasImprovedText = !isReviewSheetMode && !isCompanyFormMode && Boolean(formattedImproved && formattedImproved.trim());
  document.getElementById('btn-edit-improved')?.classList.toggle('hidden', !hasImprovedText);
  document.getElementById('btn-copy-selected')?.classList.toggle('hidden', isCompanyFormMode || isReviewSheetMode);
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

  // Show chat refinement panel in official & minutes modes, action items + next-step card in minutes mode, and return banner in official mode
  const showRefinement = appState.currentMode === 'official' || appState.currentMode === 'minutes';
  document.getElementById('chat-refinement-panel')?.classList.toggle('hidden', !showRefinement);

  const actionItemsCard = document.getElementById('minutes-action-items-card');
  if (actionItemsCard) {
    const actionItems =
      appState.currentMode === 'minutes' && Array.isArray(result.actionItems) ? result.actionItems : [];
    if (actionItems.length > 0) {
      const canAddWork = Boolean(appState.projectAccess?.canViewWork);
      actionItemsCard.classList.remove('hidden');
      const rows = actionItems
        .map(
          (item, idx) => `
          <div class="p-2 rounded-md bg-white dark:bg-stone-900 border border-sky-200/70 dark:border-sky-800/60 flex flex-wrap items-center justify-between gap-2 text-sm">
            <div class="min-w-0 flex-1">
              <p class="font-medium text-stone-800 dark:text-stone-100 leading-snug">${idx + 1}. ${escapeHtml(item.task || '')}</p>
              <p class="text-xs text-stone-600 dark:text-stone-300 mt-0.5">
                權責：${escapeHtml(item.owner || '（待確認）')} ｜ 期限：${escapeHtml(item.dueDate || '（待確認）')}
              </p>
            </div>
            ${
              canAddWork
                ? `<button type="button" data-minutes-action-to-work="${idx}" class="px-2.5 py-1 min-h-[28px] rounded-md bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold shrink-0 transition">＋ 轉登錄工作</button>`
                : ''
            }
          </div>`
        )
        .join('');
      actionItemsCard.innerHTML = `
        <div class="text-sm font-semibold text-sky-900 dark:text-sky-200 flex items-center gap-1.5">
          <i class="ph-bold ph-list-checks"></i>
          <span>本次會議決議／待辦追蹤清冊（共 ${actionItems.length} 項）</span>
        </div>
        <div class="space-y-1.5">${rows}</div>
      `;
    } else {
      actionItemsCard.classList.add('hidden');
      actionItemsCard.innerHTML = '';
    }
  }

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

  renderRevisionDiffCard(result.revisionDiff);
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

  const batchBtnHtml =
    pending.length > 0
      ? `<div class="flex justify-end pb-1"><button type="button" ${btnAttr}-all="${escapeHtml(ownerId)}" class="px-2 py-0.5 rounded bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold transition">一鍵全部補做 OCR（${pending.length} 張）</button></div>`
      : '';

  return `
    <details class="pt-1.5 border-t border-stone-200/60 dark:border-stone-700/70">
      <summary class="cursor-pointer text-xs text-amber-800 dark:text-amber-300 font-medium select-none">${escapeHtml(summaryParts.join(' ｜ '))}</summary>
      <div class="mt-1.5 space-y-1 max-h-40 overflow-y-auto custom-scrollbar">${batchBtnHtml}${rows}</div>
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
              <select data-upload-role-select="${escapeHtml(item.id)}" aria-label="切換檔案角色" class="px-2 py-0.5 rounded border text-xs font-semibold cursor-pointer outline-none transition ${roleCls}">
                <option value="source" ${!isBasis ? 'selected' : ''}>待檢核本文</option>
                <option value="basis" ${isBasis ? 'selected' : ''}>參考依據</option>
              </select>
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
      <span class="font-medium">已加入 ${items.length} / 10 份檔案（可切換各檔為「待檢核本文」或「參考依據」）</span>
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
        ? formatRocDateTime(item.createdAt)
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
