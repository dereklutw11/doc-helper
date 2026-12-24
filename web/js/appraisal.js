/**
 * 批次 2：「考核」分頁 Phase 1 前端模組
 * 1. 季度考評（純排序法 1～N、PR%、AI 彙整工作雙欄、次月第 2 週週一開放 / 第 3 週週一截止自動鎖定 / 副理手動重新開放）
 * 2. 組務會議與實績庫（PDF 四欄拆解、姓名防呆、三層缺漏提醒、12 月涵蓋度矩陣、副理隨手記、預留外部 JSON 介接）
 * 3. 獎項與加分（提報與副理核定、主辦 100% / 協辦 50%）
 * 4. 參數與代理人設定（僅副理可見）
 * 5. RBAC 隔離「AI 考核小幫手」對話抽屜（保留右側 + 四重注音 IME Enter 防誤送）
 */

import { PROXY_BASE_URL } from './config.js';
import { buildAuthHeaders } from './auth-client.js';
import { loadAnnualPanel } from './appraisal-annual.js';
import { extractTextFromFileObj } from './file-parser.js';
import { resolveCurrentUserIdentity } from './history.js';
import {
  formatProjectShortName,
  formatRocDate,
  formatRocYm,
  getRocInputIso,
  initRocDatePicker,
  setRocInputIso,
  todayIsoTw
} from './roc-date.js';
import { escapeHtml, showToast } from './ui-renderer.js';

const APPRAISAL_START_YEAR_DEFAULT = 2026;
const APPRAISAL_START_QUARTER_DEFAULT = 4;

let activeSubTab = 'quarterly';
let bootstrapData = null;
let hasInitializedPeriod = false;
let selectedYear = APPRAISAL_START_YEAR_DEFAULT;
let selectedQuarter = APPRAISAL_START_QUARTER_DEFAULT;
let selectedProjectNo = '14124';
let quarterlyData = null;
let draftEntries = [];
let exemptEntries = [];
let evidenceData = null;
let evidencePreview = null;
let awardsData = null;
let appraisalChatMessages = [];
let isAppraisalChatSending = false;
let isAppraisalImeComposing = false;
let lastAppraisalImeEndAt = 0;

function getStartYear() {
  return Number(bootstrapData?.startYear || APPRAISAL_START_YEAR_DEFAULT);
}

function getStartQuarter() {
  return Number(bootstrapData?.startQuarter || APPRAISAL_START_QUARTER_DEFAULT);
}

function clampToStartPeriod(year, quarter) {
  const sy = getStartYear();
  const sq = getStartQuarter();
  const y = Math.max(sy, Number(year) || sy);
  const q = y === sy ? Math.max(sq, Math.min(4, Number(quarter) || sq)) : Math.max(1, Math.min(4, Number(quarter) || 1));
  return { year: y, quarter: q };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function buildRocYmSelectOptions(isoYm) {
  const sy = getStartYear();
  const maxY = Math.max(Number(bootstrapData?.defaultYear || sy), new Date().getFullYear(), sy) + 1;
  const match = String(isoYm || '').match(/^(\d{4})-(\d{2})$/);
  const targetY = match ? Number(match[1]) : Math.max(sy, new Date().getFullYear());
  const targetM = match ? Number(match[2]) : Number(todayIsoTw().slice(5, 7));
  const minY = Math.min(sy, targetY);
  const yearOpts = [];
  for (let y = minY; y <= Math.max(maxY, targetY); y++) {
    yearOpts.push(`<option value="${y}" ${y === targetY ? 'selected' : ''}>${formatRocYearLabel(y)}</option>`);
  }
  const monthOpts = [];
  for (let m = 1; m <= 12; m++) {
    monthOpts.push(`<option value="${pad2(m)}" ${m === targetM ? 'selected' : ''}>${m} 月</option>`);
  }
  return { yearOpts: yearOpts.join(''), monthOpts: monthOpts.join('') };
}

function formatRocYearLabel(y) {
  return `民國 ${Number(y) - 1911} 年`;
}

function getTierLabel(tier) {
  if (tier === 'national') return '國家／部會級';
  if (tier === 'department') return '部門／專案級';
  return '業主／公司級';
}

function getAwardStatusBadge(status) {
  if (status === 'approved') {
    return '<span class="px-2 py-0.5 rounded bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200 text-xs font-semibold">已核定</span>';
  }
  if (status === 'rejected') {
    return '<span class="px-2 py-0.5 rounded bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-200 text-xs font-semibold">已退回</span>';
  }
  return '<span class="px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-900/50 text-amber-900 dark:text-amber-200 text-xs font-semibold">待副理核定</span>';
}

function switchSubTab(tabKey) {
  activeSubTab = tabKey;
  ['quarterly', 'evidence', 'awards', 'annual', 'settings'].forEach(k => {
    const btn = document.getElementById(`appraisal-subtab-${k}`);
    const panel = document.getElementById(`appraisal-panel-${k}`);
    if (btn) {
      const isHidden = btn.classList.contains('hidden');
      btn.className =
        (isHidden ? 'hidden ' : '') +
        (k === tabKey
          ? 'px-3 py-1.5 rounded-md text-sm font-semibold whitespace-nowrap bg-white dark:bg-stone-700 text-brand-700 dark:text-brand-300 dark:ring-1 dark:ring-brand-400/50 shadow-2xs transition'
          : 'px-3 py-1.5 rounded-md text-sm font-medium whitespace-nowrap text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white transition');
    }
    if (panel) panel.classList.toggle('hidden', k !== tabKey);
  });

  if (tabKey === 'quarterly') loadQuarterlyPanel();
  else if (tabKey === 'evidence') loadEvidencePanel();
  else if (tabKey === 'awards') loadAwardsPanel();
  else if (tabKey === 'annual') {
    loadAnnualPanel({
      selectedYear,
      bootstrapData,
      onYearChange: nextY => {
        selectedYear = nextY;
      }
    });
  } else if (tabKey === 'settings') renderSettingsPanel();
}

export async function loadAppraisalDashboard() {
  await resolveCurrentUserIdentity();
  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/bootstrap`, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    const data = await res.json();
    if (!res.ok) {
      const panel = document.getElementById('appraisal-panel-quarterly');
      if (panel) {
        panel.innerHTML = `<div class="surface-card p-8 text-center text-sm text-rose-600">${escapeHtml(data?.error || '無存取權限')}</div>`;
      }
      return;
    }
    bootstrapData = data;
    if (!hasInitializedPeriod) {
      const clamped = clampToStartPeriod(data.defaultYear, data.defaultQuarter);
      selectedYear = clamped.year;
      selectedQuarter = clamped.quarter;
      hasInitializedPeriod = true;
    } else {
      const clamped = clampToStartPeriod(selectedYear, selectedQuarter);
      selectedYear = clamped.year;
      selectedQuarter = clamped.quarter;
    }
    if (Array.isArray(data.projects) && data.projects.length > 0) {
      if (!data.projects.some(p => p.projNo === selectedProjectNo)) {
        selectedProjectNo = data.projects[0].projNo;
      }
    }

    const rolePill = document.getElementById('appraisal-role-pill');
    if (rolePill) {
      const roleMap = {
        admin: '副理（全組檢視與核定）',
        pm: `計畫經理（${(data.access?.scopedProjects || []).map(p => formatProjectShortName(p)).join('、')}）`,
        pm_deputy: `計畫經理代理人（${(data.access?.scopedProjects || []).map(p => formatProjectShortName(p)).join('、')}）`
      };
      rolePill.textContent = roleMap[data.access?.role] || '考核';
    }

    const annualBtn = document.getElementById('appraisal-subtab-annual');
    if (annualBtn) {
      annualBtn.classList.toggle('hidden', !data.access?.isAdmin);
    }
    const settingsBtn = document.getElementById('appraisal-subtab-settings');
    if (settingsBtn) {
      settingsBtn.classList.toggle('hidden', !data.access?.isAdmin);
    }

    syncAppraisalChatFocusOptions();
    switchSubTab(activeSubTab);
  } catch {
    showToast('無法載入考核模組資料');
  }
}

function syncAppraisalChatFocusOptions() {
  const sel = document.getElementById('appraisal-chat-focus-select');
  if (!sel || !bootstrapData) return;
  const projects = bootstrapData.projects || [];
  const opts = [];
  if (bootstrapData.access?.isAdmin || projects.length > 1) {
    opts.push('<option value="">全部授權計畫</option>');
  }
  for (const p of projects) {
    opts.push(`<option value="${escapeHtml(p.projNo)}">${escapeHtml(p.shortName)}</option>`);
  }
  sel.innerHTML = opts.join('');
}

// ──────────────────── Sub-tab 1: 季度考評（純排序法 1～N） ────────────────────

async function loadQuarterlyPanel() {
  const container = document.getElementById('appraisal-panel-quarterly');
  if (!container || !bootstrapData) return;
  container.innerHTML = '<div class="surface-card p-8 text-center text-sm text-stone-600 dark:text-stone-300">正在載入季度考評清單...</div>';

  try {
    const res = await fetch(
      `${PROXY_BASE_URL}/api/appraisal/quarterly?year=${selectedYear}&quarter=${selectedQuarter}&projectNo=${encodeURIComponent(selectedProjectNo)}`,
      { method: 'GET', headers: buildAuthHeaders({ Accept: 'application/json' }) }
    );
    const data = await res.json();
    if (!res.ok) {
      container.innerHTML = `<div class="surface-card p-8 text-center text-sm text-rose-600">${escapeHtml(data?.error || '載入失敗')}</div>`;
      return;
    }
    quarterlyData = data;
    draftEntries = (data.entries || []).map((e, i) => ({ ...e, rankOrder: i + 1 }));
    exemptEntries = (data.exemptEntries || []).map(e => ({ ...e }));
    renderQuarterlyPanel();
  } catch {
    container.innerHTML = '<div class="surface-card p-8 text-center text-sm text-rose-600">連線異常，請重試</div>';
  }
}

function recalcDraftRanks() {
  const n = draftEntries.length;
  draftEntries.forEach((e, idx) => {
    e.rankOrder = idx + 1;
    e.topPct = n > 0 ? Math.ceil(((idx + 1) / n) * 100) : null;
  });
}

function renderQuarterlyPanel() {
  const container = document.getElementById('appraisal-panel-quarterly');
  if (!container || !quarterlyData) return;

  const isAdmin = Boolean(bootstrapData?.access?.isAdmin);
  const canEdit = Boolean(quarterlyData.canEdit);
  const es = quarterlyData.editState || {};
  const win = quarterlyData.window || {};
  const projList = bootstrapData?.projects || [];

  const startY = getStartYear();
  const startQ = getStartQuarter();
  const maxY = Math.max(Number(bootstrapData?.defaultYear || startY), new Date().getFullYear(), startY) + 1;
  const yearOpts = [];
  for (let y = startY; y <= maxY; y++) {
    yearOpts.push(`<option value="${y}" ${y === selectedYear ? 'selected' : ''}>${formatRocYearLabel(y)}</option>`);
  }
  const quarterOpts = [];
  const qStart = selectedYear === startY ? startQ : 1;
  for (let q = qStart; q <= 4; q++) {
    const label = selectedYear === startY && q === startQ ? `第 ${q} 季（Q${q}｜116 年 1 月起評）` : `第 ${q} 季（Q${q}）`;
    quarterOpts.push(`<option value="${q}" ${q === selectedQuarter ? 'selected' : ''}>${label}</option>`);
  }

  const statusTone =
    es.state === 'open'
      ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-700 text-emerald-900 dark:text-emerald-200'
      : es.state === 'submitted'
        ? 'bg-sky-50 dark:bg-sky-950/30 border-sky-300 dark:border-sky-700 text-sky-900 dark:text-sky-200'
        : 'bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200';

  const evalTag = quarterlyData.cycle?.evaluatorName
    ? ` ｜ 最後評核：${escapeHtml(quarterlyData.cycle.evaluatorName)}${quarterlyData.cycle.isDeputy ? '（代理人代評）' : ''}`
    : '';

  const rowsHtml =
    draftEntries.length === 0
      ? '<tr><td colspan="6" class="py-8 text-center text-stone-600 dark:text-stone-300">此計畫目前無須納入排序之在職同仁（請確認「權限」頁主要歸屬計畫設定）</td></tr>'
      : draftEntries
          .map((e, idx) => {
            const isFirst = idx === 0;
            const isLast = draftEntries.length > 1 && idx === draftEntries.length - 1;
            const isRequiredRank = isFirst || isLast;
            const reqBadge = isFirst
              ? '<div class="mb-1"><span class="inline-flex items-center px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/50 text-rose-700 dark:text-rose-200 text-[0.7rem] font-semibold">第 1 名・必填</span></div>'
              : isLast
                ? '<div class="mb-1"><span class="inline-flex items-center px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/50 text-rose-700 dark:text-rose-200 text-[0.7rem] font-semibold">最後一名・必填</span></div>'
                : '';
            const reqBorder = isRequiredRank
              ? 'border-rose-300 dark:border-rose-700 focus:border-rose-500'
              : 'border-stone-200 dark:border-stone-700';
            const m = e.aiWorkMetrics || { total: 0, closed: 0, overdue: 0, extensions: 0 };
            const partialLeaveTag =
              e.activeMonths < 3
                ? `<div class="mt-0.5 text-xs text-amber-700 dark:text-amber-300 font-medium">本季實際在職 ${e.activeMonths} 個月 <button type="button" data-q-exempt="${idx}" ${canEdit ? '' : 'disabled'} class="ml-1 underline hover:text-amber-900 disabled:opacity-50">設免評</button></div>`
                : '';
            const metricLine = `<div class="mt-1 flex flex-wrap gap-1 text-[0.75rem] font-mono text-stone-600 dark:text-stone-300">
              <span class="px-1.5 py-0.2 rounded bg-stone-100 dark:bg-stone-800">共 ${m.total} 件</span>
              <span class="px-1.5 py-0.2 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300">結案 ${m.closed}</span>
              ${m.overdue > 0 ? `<span class="px-1.5 py-0.2 rounded bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 font-bold">逾期 ${m.overdue}</span>` : ''}
              ${m.extensions > 0 ? `<span class="px-1.5 py-0.2 rounded bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300">展延 ${m.extensions}</span>` : ''}
            </div>`;
            return `
              <tr data-q-row="${idx}" draggable="${canEdit ? 'true' : 'false'}" class="border-b border-stone-100 dark:border-stone-800 hover:bg-stone-50/70 dark:hover:bg-stone-800/30 align-top">
                <td class="py-2.5 px-2.5 whitespace-nowrap">
                  <div class="flex items-center gap-1">
                    <span class="w-7 h-7 rounded-md bg-brand-50 dark:bg-brand-900/40 text-brand-800 dark:text-brand-200 font-mono font-bold text-sm flex items-center justify-center">${idx + 1}</span>
                    ${
                      canEdit
                        ? `<div class="flex flex-col">
                             <button type="button" data-q-up="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="上移名次" class="px-1 text-xs leading-none text-stone-500 hover:text-brand-700 disabled:opacity-25">▲</button>
                             <button type="button" data-q-down="${idx}" ${idx === draftEntries.length - 1 ? 'disabled' : ''} aria-label="下移名次" class="px-1 text-xs leading-none text-stone-500 hover:text-brand-700 disabled:opacity-25">▼</button>
                           </div>`
                        : ''
                    }
                  </div>
                  <div class="text-[0.7rem] font-mono text-stone-500 dark:text-stone-400 mt-0.5">前 ${e.topPct || '-'}%</div>
                </td>
                <td class="py-2.5 px-2.5 whitespace-nowrap">
                  <div class="font-semibold text-stone-900 dark:text-stone-100">${escapeHtml(e.employeeName)}</div>
                  <div class="text-xs font-mono text-stone-500 dark:text-stone-400">${escapeHtml(e.empNo || '')}</div>
                  ${partialLeaveTag}
                </td>
                <td class="py-2.5 px-2.5 text-sm text-stone-700 dark:text-stone-200 min-w-[200px] leading-relaxed">
                  ${escapeHtml(e.aiWorkDescription || '尚未執行 AI 彙整')}
                </td>
                <td class="py-2.5 px-2.5 text-sm text-stone-700 dark:text-stone-200 min-w-[230px] leading-relaxed">
                  <div>${escapeHtml(e.aiWorkExecution || '例行業務穩定達成，無逾期或異常紀錄')}</div>
                  ${metricLine}
                </td>
                <td class="py-2.5 px-2.5 min-w-[180px]">
                  ${reqBadge}
                  <textarea data-q-perf="${idx}" rows="2" ${canEdit ? '' : 'disabled'} ${isRequiredRank ? 'required aria-required="true"' : ''} placeholder="${isRequiredRank ? '必填：客觀工作表現' : '選填：客觀工作表現'}" class="w-full px-2 py-1 rounded border ${reqBorder} bg-white dark:bg-stone-950 text-xs resize-y disabled:opacity-60">${escapeHtml(e.commentPerformance || '')}</textarea>
                </td>
                <td class="py-2.5 px-2.5 min-w-[180px]">
                  ${reqBadge}
                  <textarea data-q-imp="${idx}" rows="2" ${canEdit ? '' : 'disabled'} ${isRequiredRank ? 'required aria-required="true"' : ''} placeholder="${isRequiredRank ? '必填：待改善事項' : '選填：待改善事項'}" class="w-full px-2 py-1 rounded border ${reqBorder} bg-white dark:bg-stone-950 text-xs resize-y disabled:opacity-60">${escapeHtml(e.commentImprovement || '')}</textarea>
                </td>
              </tr>`;
          })
          .join('');

  const exemptHtml =
    exemptEntries.length > 0
      ? `<div class="surface-card p-3.5 space-y-2">
           <div class="text-sm font-semibold text-stone-700 dark:text-stone-200">留停免排區（不佔本季 #1～#N 排序，${exemptEntries.length} 人）</div>
           <div class="flex flex-wrap gap-2">
             ${exemptEntries
               .map(
                 (ex, i) => `
                   <div class="px-2.5 py-1 rounded-md bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs flex items-center gap-2">
                     <span class="font-semibold text-stone-800 dark:text-stone-100">${escapeHtml(ex.employeeName)}</span>
                     <span class="text-amber-800 dark:text-amber-300">${escapeHtml(ex.exemptReason || '免評')}（在職 ${ex.activeMonths} 月）</span>
                     ${canEdit && !ex.fullQuarterLeave ? `<button type="button" data-q-restore="${i}" class="text-brand-700 dark:text-brand-300 underline font-semibold">恢復排序</button>` : ''}
                   </div>`
               )
               .join('')}
           </div>
         </div>`
      : '';

  container.innerHTML = `
    <div class="surface-card p-3.5 flex flex-wrap items-center justify-between gap-3 text-sm">
      <div class="flex flex-wrap items-center gap-2">
        <select id="q-sel-year" class="px-2.5 py-1.5 rounded-lg border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono">${yearOpts.join('')}</select>
        <select id="q-sel-quarter" class="px-2.5 py-1.5 rounded-lg border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950">
          ${quarterOpts.join('')}
        </select>
        <select id="q-sel-project" class="px-2.5 py-1.5 rounded-lg border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950">
          ${projList.map(p => `<option value="${escapeHtml(p.projNo)}" ${p.projNo === selectedProjectNo ? 'selected' : ''}>${escapeHtml(p.shortName)}</option>`).join('')}
        </select>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        ${
          canEdit
            ? `<button type="button" id="btn-q-ai-summarize" class="px-3 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-200 hover:bg-emerald-100 text-sm font-semibold transition">✨ AI 彙整本季工作實績</button>
               <button type="button" id="btn-q-save" class="px-3 py-1.5 rounded-lg bg-white dark:bg-stone-800 border border-stone-300 dark:border-stone-600 hover:bg-stone-100 text-sm font-medium transition">暫存草稿</button>
               <button type="button" id="btn-q-submit" class="px-3.5 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold transition">確認送出考評</button>`
            : ''
        }
      </div>
    </div>

    <div class="p-3 rounded-lg border ${statusTone} flex flex-wrap items-center justify-between gap-2 text-sm">
      <div>
        <strong>${escapeHtml(es.label || '')}</strong>
        <span class="block sm:inline sm:ml-2 mt-0.5 sm:mt-0 text-xs font-mono whitespace-nowrap">開放日：${escapeHtml(formatRocDate(win.openDate))} ｜ 截止日：${escapeHtml(formatRocDate(win.closeDate))}${evalTag}</span>
      </div>
      ${
        isAdmin
          ? `<div class="flex flex-wrap items-center gap-2 text-xs">
               ${
                 quarterlyData.cycle?.manualOpenOverride
                   ? `<button type="button" id="btn-q-lock" class="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white font-semibold">立即關閉鎖定</button>`
                   : `<button type="button" id="btn-q-reopen" class="px-2.5 py-1 rounded bg-brand-600 hover:bg-brand-700 text-white font-semibold">手動重新開放</button>`
               }
               <button type="button" id="btn-q-adjust-dates" class="px-2.5 py-1 rounded bg-white dark:bg-stone-900 border border-stone-300 dark:border-stone-600 text-stone-700 dark:text-stone-200 font-medium">連假調整日期</button>
             </div>`
          : ''
      }
    </div>

    <div class="surface-card overflow-hidden">
      <div class="px-3 py-1.5 bg-stone-50/50 dark:bg-stone-800/30 border-b border-stone-200/70 dark:border-stone-800 text-xs text-stone-600 dark:text-stone-300">
        💡 ${canEdit ? '最優者排第 1 名；可拖曳列或點擊 ▲／▼ 調整順序，並同步顯示人數百分位（前 X%）。' : '目前為唯讀檢視模式；如需重新開放編輯請聯繫副理。'}
      </div>
      <div class="overflow-x-auto max-h-[66vh] overflow-y-auto custom-scrollbar">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="sticky top-0 z-10 border-b border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300">
              <th class="py-2.5 px-2.5 whitespace-nowrap">名次</th>
              <th class="py-2.5 px-2.5 whitespace-nowrap">同仁</th>
              <th class="py-2.5 px-2.5">工作內容描述（AI 彙整）</th>
              <th class="py-2.5 px-2.5">工作執行說明（AI 彙整＋工單指標）</th>
              <th class="py-2.5 px-2.5">工作表現（首末名必填）</th>
              <th class="py-2.5 px-2.5">改善事項（首末名必填）</th>
            </tr>
          </thead>
          <tbody id="q-ranking-tbody">${rowsHtml}</tbody>
        </table>
      </div>
    </div>
    ${exemptHtml}
  `;

  document.getElementById('q-sel-year')?.addEventListener('change', e => {
    const clamped = clampToStartPeriod(Number(e.target.value), selectedQuarter);
    selectedYear = clamped.year;
    selectedQuarter = clamped.quarter;
    loadQuarterlyPanel();
  });
  document.getElementById('q-sel-quarter')?.addEventListener('change', e => {
    const clamped = clampToStartPeriod(selectedYear, Number(e.target.value));
    selectedYear = clamped.year;
    selectedQuarter = clamped.quarter;
    loadQuarterlyPanel();
  });
  document.getElementById('q-sel-project')?.addEventListener('change', e => {
    selectedProjectNo = e.target.value;
    loadQuarterlyPanel();
  });

  // Bind textareas
  container.querySelectorAll('[data-q-perf]').forEach(el => {
    el.addEventListener('input', () => {
      draftEntries[Number(el.dataset.qPerf)].commentPerformance = el.value;
    });
  });
  container.querySelectorAll('[data-q-imp]').forEach(el => {
    el.addEventListener('input', () => {
      draftEntries[Number(el.dataset.qImp)].commentImprovement = el.value;
    });
  });

  // Move up/down & exempt/restore
  container.querySelectorAll('[data-q-up]').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.qUp);
      if (i <= 0) return;
      const tmp = draftEntries[i - 1];
      draftEntries[i - 1] = draftEntries[i];
      draftEntries[i] = tmp;
      recalcDraftRanks();
      renderQuarterlyPanel();
    });
  });
  container.querySelectorAll('[data-q-down]').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.qDown);
      if (i >= draftEntries.length - 1) return;
      const tmp = draftEntries[i + 1];
      draftEntries[i + 1] = draftEntries[i];
      draftEntries[i] = tmp;
      recalcDraftRanks();
      renderQuarterlyPanel();
    });
  });
  container.querySelectorAll('[data-q-exempt]').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.qExempt);
      const removed = draftEntries.splice(i, 1)[0];
      removed.isExempt = true;
      removed.exemptReason = `本季僅在職 ${removed.activeMonths} 個月，經主管設免評`;
      exemptEntries.push(removed);
      recalcDraftRanks();
      renderQuarterlyPanel();
    });
  });
  container.querySelectorAll('[data-q-restore]').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.qRestore);
      const restored = exemptEntries.splice(i, 1)[0];
      restored.isExempt = false;
      restored.exemptReason = '';
      draftEntries.push(restored);
      recalcDraftRanks();
      renderQuarterlyPanel();
    });
  });

  // Drag & drop row reorder
  let dragIdx = null;
  container.querySelectorAll('#q-ranking-tbody tr[data-q-row]').forEach(tr => {
    tr.addEventListener('dragstart', () => {
      dragIdx = Number(tr.dataset.qRow);
    });
    tr.addEventListener('dragover', e => {
      if (canEdit && dragIdx !== null) e.preventDefault();
    });
    tr.addEventListener('drop', e => {
      e.preventDefault();
      const targetIdx = Number(tr.dataset.qRow);
      if (dragIdx === null || dragIdx === targetIdx) return;
      const [moved] = draftEntries.splice(dragIdx, 1);
      draftEntries.splice(targetIdx, 0, moved);
      dragIdx = null;
      recalcDraftRanks();
      renderQuarterlyPanel();
    });
  });

  // AI summarize
  document.getElementById('btn-q-ai-summarize')?.addEventListener('click', async () => {
    showToast('正在以 AI 彙整本季工作與組務會議實績...');
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/quarterly/summarize`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ year: selectedYear, quarter: selectedQuarter, projectNo: selectedProjectNo })
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || 'AI 彙整失敗');
      return;
    }
    showToast(`已完成 ${d.count} 位同仁之雙欄工作實績彙整！`);
    await loadQuarterlyPanel();
  });

  // Save draft / Submit
  const persistQuarterly = async isSubmit => {
    if (isSubmit) {
      const requiredIdxs = draftEntries.length === 1 ? [0] : draftEntries.length > 1 ? [0, draftEntries.length - 1] : [];
      const missingDetails = [];
      let firstMissingSelector = null;
      for (const idx of requiredIdxs) {
        const entry = draftEntries[idx];
        const missingFields = [];
        if (!String(entry.commentPerformance || '').trim()) {
          missingFields.push('工作表現');
          if (!firstMissingSelector) firstMissingSelector = `[data-q-perf="${idx}"]`;
        }
        if (!String(entry.commentImprovement || '').trim()) {
          missingFields.push('改善事項');
          if (!firstMissingSelector) firstMissingSelector = `[data-q-imp="${idx}"]`;
        }
        if (missingFields.length > 0) {
          const rankLabel = idx === 0 ? '第 1 名' : `最後一名（第 ${idx + 1} 名）`;
          missingDetails.push(`${rankLabel} ${entry.employeeName}（缺：${missingFields.join('、')}）`);
        }
      }
      if (missingDetails.length > 0) {
        showToast(`送出前請補齊第 1 名與最後一名必填評語：${missingDetails.join('；')}`);
        const targetEl = firstMissingSelector ? container.querySelector(firstMissingSelector) : null;
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          targetEl.focus();
        }
        return;
      }
      if (!window.confirm(`確定正式送出 ${formatRocYearLabel(selectedYear)} Q${selectedQuarter}「${quarterlyData.projectShortName}」排序考評嗎？送出後將通知副理並鎖定為唯讀。`)) {
        return;
      }
    }
    const endpoint = isSubmit ? '/api/appraisal/quarterly/submit' : '/api/appraisal/quarterly/save';
    const allPayloadEntries = [
      ...draftEntries.map((e, idx) => ({ ...e, rankOrder: idx + 1, isExempt: false })),
      ...exemptEntries.map(e => ({ ...e, rankOrder: 0, isExempt: true }))
    ];
    const res = await fetch(`${PROXY_BASE_URL}${endpoint}`, {
      method: isSubmit ? 'POST' : 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        year: selectedYear,
        quarter: selectedQuarter,
        projectNo: selectedProjectNo,
        entries: allPayloadEntries
      })
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '儲存失敗');
      return;
    }
    showToast(isSubmit ? '已正式送出本季考評並通知副理！' : '已暫存草稿');
    await loadQuarterlyPanel();
  };
  document.getElementById('btn-q-save')?.addEventListener('click', () => persistQuarterly(false));
  document.getElementById('btn-q-submit')?.addEventListener('click', () => persistQuarterly(true));

  // Admin reopen / lock / holiday dates
  document.getElementById('btn-q-reopen')?.addEventListener('click', async () => {
    const untilRoc = window.prompt('請輸入重新開放截止日（民國格式，如 115/04/20；留空代表不限日期直至手動關閉）：', '');
    if (untilRoc === null) return;
    let untilIso = '';
    if (untilRoc.trim()) {
      const m = untilRoc.trim().match(/^(\d{2,3})[-/.](\d{1,2})[-/.](\d{1,2})$/);
      if (m) untilIso = `${Number(m[1]) + 1911}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/quarterly/window`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ year: selectedYear, quarter: selectedQuarter, projectNo: selectedProjectNo, manualOpenOverride: true, manualOpenUntil: untilIso })
    });
    if (res.ok) {
      showToast('已手動重新開放本季考評編輯');
      await loadQuarterlyPanel();
    }
  });
  document.getElementById('btn-q-lock')?.addEventListener('click', async () => {
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/quarterly/window`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ year: selectedYear, quarter: selectedQuarter, projectNo: selectedProjectNo, manualOpenOverride: false })
    });
    if (res.ok) {
      showToast('已關閉手動開放並恢復自動鎖定檢核');
      await loadQuarterlyPanel();
    }
  });
  document.getElementById('btn-q-adjust-dates')?.addEventListener('click', async () => {
    const o = window.prompt(`調整開放日（民國，目前 ${formatRocDate(win.openDate)}，留空恢復預設）：`, formatRocDate(win.openDate));
    if (o === null) return;
    const c = window.prompt(`調整截止日（民國，目前 ${formatRocDate(win.closeDate)}，留空恢復預設）：`, formatRocDate(win.closeDate));
    if (c === null) return;
    const toIso = s => {
      const m = String(s || '').trim().match(/^(\d{2,3})[-/.](\d{1,2})[-/.](\d{1,2})$/);
      return m ? `${Number(m[1]) + 1911}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
    };
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/quarterly/window`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ year: selectedYear, quarter: selectedQuarter, projectNo: selectedProjectNo, customOpenDate: toIso(o), customCloseDate: toIso(c) })
    });
    if (res.ok) {
      showToast('已更新本季開放／截止日期');
      await loadQuarterlyPanel();
    }
  });
}

// ──────────────────── Sub-tab 2: 組務會議與實績庫 ────────────────────

async function loadEvidencePanel() {
  const container = document.getElementById('appraisal-panel-evidence');
  if (!container || !bootstrapData) return;
  container.innerHTML = '<div class="surface-card p-8 text-center text-sm text-stone-600 dark:text-stone-300">正在載入組務會議實績與涵蓋度矩陣...</div>';
  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/evidence?year=${selectedYear}`, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    const data = await res.json();
    if (!res.ok) {
      container.innerHTML = `<div class="surface-card p-8 text-center text-sm text-rose-600">${escapeHtml(data?.error || '載入失敗')}</div>`;
      return;
    }
    evidenceData = data;
    renderEvidencePanel();
  } catch {
    container.innerHTML = '<div class="surface-card p-8 text-center text-sm text-rose-600">連線異常</div>';
  }
}

function renderEvidencePanel() {
  const container = document.getElementById('appraisal-panel-evidence');
  if (!container || !evidenceData) return;
  const members = bootstrapData?.unitMembers || [];
  const defaultYm = todayIsoTw().slice(0, 7);
  const pdfYmOpts = buildRocYmSelectOptions(defaultYm);
  const noteYmOpts = buildRocYmSelectOptions(defaultYm);

  const matrixHtml = (evidenceData.matrix || [])
    .map(
      row => `
      <tr class="border-b border-stone-100 dark:border-stone-800 text-xs">
        <td class="py-1.5 px-2 whitespace-nowrap font-medium text-stone-800 dark:text-stone-100">${escapeHtml(row.employeeName)}</td>
        <td class="py-1.5 px-2 whitespace-nowrap font-mono text-stone-500">${escapeHtml(row.primaryProject || '組務')}</td>
        ${row.months
          .map((st, idx) => {
            const ym = evidenceData.months[idx];
            if (st === 'done') return '<td class="py-1.5 px-1 text-center text-emerald-700 dark:text-emerald-300 font-bold" title="已登錄">✓</td>';
            if (st === 'on_leave') return '<td class="py-1.5 px-1 text-center text-amber-600 dark:text-amber-400" title="全月留職停薪免記">⏸</td>';
            if (st === 'not_started') return '<td class="py-1.5 px-1 text-center text-stone-400 dark:text-stone-600" title="尚未開評（115 年 Q4 / 10 月起納入）">—</td>';
            return `<td class="py-1.5 px-1 text-center"><button type="button" data-ev-quick-fill="${escapeHtml(row.employeeEmail)}|${ym}" class="text-rose-500 hover:text-rose-700 font-bold" title="缺漏！點擊補登">⚠</button></td>`;
          })
          .join('')}
      </tr>`
    )
    .join('');

  const previewHtml = evidencePreview
    ? `<div class="surface-card p-4 space-y-3 border-2 border-brand-500/60">
         <div class="flex flex-wrap items-center justify-between gap-2">
           <h4 class="font-bold text-sm text-stone-900 dark:text-stone-100">AI 拆解預覽確認（${escapeHtml(formatRocYm(evidencePreview.yearMonth))}，共 ${evidencePreview.items.length} 筆）</h4>
           <div class="flex items-center gap-2">
             <label class="inline-flex items-center gap-1.5 text-xs text-stone-700 dark:text-stone-200 cursor-pointer"><input type="checkbox" id="ev-sync-baselines" checked class="accent-brand-600" /><span>同步更新職務基準線（主要工作）</span></label>
             <button type="button" id="btn-ev-commit-preview" class="px-3 py-1 rounded bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold">確認寫入實績庫</button>
             <button type="button" id="btn-ev-cancel-preview" class="px-2.5 py-1 rounded border border-stone-300 dark:border-stone-600 text-xs">取消</button>
           </div>
         </div>
         ${
           (evidencePreview.missingMembers || []).length > 0
             ? `<div class="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 text-xs text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
                  <span><strong>⚠️ 尚缺 ${evidencePreview.missingMembers.length} 位在職同仁：</strong>${escapeHtml(evidencePreview.missingMembers.map(m => m.displayName).join('、'))}</span>
                  <button type="button" id="btn-ev-fill-missing-routine" class="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white font-semibold shrink-0">一鍵補標「例行穩定達成」</button>
                </div>`
             : ''
         }
         <div class="overflow-x-auto max-h-96 overflow-y-auto custom-scrollbar">
           <table class="w-full text-left border-collapse text-xs">
             <thead>
               <tr class="border-b border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800">
                 <th class="py-1.5 px-2">對應同仁</th>
                 <th class="py-1.5 px-2">主要工作</th>
                 <th class="py-1.5 px-2">上月工作事項</th>
                 <th class="py-1.5 px-2">本月工作事項</th>
                 <th class="py-1.5 px-2">前次交辦情形</th>
               </tr>
             </thead>
             <tbody>
               ${evidencePreview.items
                 .map(
                   (it, idx) => `<tr class="border-b border-stone-100 dark:border-stone-800 ${it.needsManualMatch ? 'bg-amber-50/70 dark:bg-amber-950/30' : ''}">
                     <td class="py-1.5 px-2 whitespace-nowrap">
                       ${
                         it.needsManualMatch
                           ? `<select data-ev-match="${idx}" class="px-1 py-0.5 rounded border border-amber-400 bg-white dark:bg-stone-950 text-xs">
                                <option value="">請手動指定 (${escapeHtml(it.parsedName)})</option>
                                ${members.map(m => `<option value="${escapeHtml(m.email)}">${escapeHtml(m.displayName)}</option>`).join('')}
                              </select>`
                           : escapeHtml(it.employeeName)
                       }
                     </td>
                     <td class="py-1.5 px-2">${escapeHtml(it.mainDuties)}</td>
                     <td class="py-1.5 px-2">${escapeHtml(it.prevMonthWork)}</td>
                     <td class="py-1.5 px-2">${escapeHtml(it.currMonthWork)}</td>
                     <td class="py-1.5 px-2">${escapeHtml(it.supervisorAssignmentsStatus)}</td>
                   </tr>`
                 )
                 .join('')}
             </tbody>
           </table>
         </div>
       </div>`
    : '';

  const recordsHtml = (evidenceData.records || []).slice(0, 60)
    .map(
      r => `<tr class="border-b border-stone-100 dark:border-stone-800 text-xs">
        <td class="py-2 px-2 font-mono whitespace-nowrap">${escapeHtml(formatRocYm(r.yearMonth))}</td>
        <td class="py-2 px-2 font-medium whitespace-nowrap">${escapeHtml(r.employeeName)}</td>
        <td class="py-2 px-2">${escapeHtml(r.mainDuties || '-')}</td>
        <td class="py-2 px-2">${escapeHtml(r.prevMonthWork || r.highlights || r.routineDelivery || '-')}</td>
        <td class="py-2 px-2">${escapeHtml(r.currMonthWork || '-')}</td>
        <td class="py-2 px-2">${escapeHtml(r.supervisorAssignmentsStatus || r.issuesToImprove || '-')}</td>
        <td class="py-2 px-2 text-right"><button type="button" data-ev-del="${r.id}" class="text-rose-600 hover:underline">刪除</button></td>
      </tr>`
    )
    .join('');

  container.innerHTML = `
    <div class="surface-card p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="font-bold text-sm text-stone-900 dark:text-stone-100">上傳每月組務會議 PDF（AI 自動拆解固定四欄並點名缺漏）</h3>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <div class="inline-flex items-center gap-1" id="ev-pdf-ym-group">
            <span>年月：</span>
            <select id="ev-pdf-year" aria-label="組務會議年份（民國）" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono">${pdfYmOpts.yearOpts}</select>
            <select id="ev-pdf-month" aria-label="組務會議月份" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono">${pdfYmOpts.monthOpts}</select>
          </div>
          <label class="px-3 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white font-semibold cursor-pointer">
            <span>上傳 PDF 拆解</span>
            <input type="file" id="ev-pdf-input" accept=".pdf,.docx,.txt" class="hidden" />
          </label>
        </div>
      </div>
      <details class="text-xs text-stone-600 dark:text-stone-300">
        <summary class="cursor-pointer font-semibold text-brand-700 dark:text-brand-400">＋ 副理／計畫經理 10 秒客觀事實隨手記（或未來系統介接 JSON 匯入）</summary>
        <form id="form-ev-quick-note" class="mt-2 p-3 rounded-lg bg-stone-50 dark:bg-stone-800/40 border border-stone-200 dark:border-stone-700 grid grid-cols-1 sm:grid-cols-3 gap-2">
          <div class="flex items-center gap-1" id="ev-note-ym-group">
            <select id="ev-note-year" name="noteYear" aria-label="隨手記年份（民國）" class="flex-1 px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono">${noteYmOpts.yearOpts}</select>
            <select id="ev-note-month" name="noteMonth" aria-label="隨手記月份" class="w-20 px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono">${noteYmOpts.monthOpts}</select>
          </div>
          <select name="employeeEmail" required class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950">
            <option value="">選擇同仁...</option>
            ${members.map(m => `<option value="${escapeHtml(m.email)}">${escapeHtml(m.displayName)}</option>`).join('')}
          </select>
          <input type="text" name="highlights" placeholder="具體亮點／完成事實（勿寫情緒字眼）" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950" />
          <input type="text" name="issuesToImprove" placeholder="待改善事實（選填）" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 sm:col-span-2" />
          <button type="submit" class="px-3 py-1 rounded bg-brand-600 hover:bg-brand-700 text-white font-semibold">儲存隨手記</button>
        </form>
      </details>
    </div>

    ${previewHtml}

    <div class="surface-card p-4 space-y-2">
      <div class="flex items-center justify-between gap-2">
        <h3 class="font-bold text-sm text-stone-900 dark:text-stone-100">${formatRocYearLabel(selectedYear)} 12 個月組務會議涵蓋度檢核矩陣</h3>
        <span class="text-xs text-stone-500">✓ 已登錄 ｜ ⏸ 全月留停免記 ｜ — 尚未開評（115/10 起） ｜ ⚠ 缺漏（可點補登）</span>
      </div>
      <div class="overflow-x-auto max-h-64 overflow-y-auto custom-scrollbar">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="sticky top-0 bg-stone-50 dark:bg-stone-800 border-b border-stone-200 dark:border-stone-700 text-xs">
              <th class="py-1.5 px-2">同仁</th>
              <th class="py-1.5 px-2">計畫</th>
              ${Array.from({ length: 12 }, (_, i) => `<th class="py-1.5 px-1 text-center font-mono">${i + 1}月</th>`).join('')}
            </tr>
          </thead>
          <tbody>${matrixHtml}</tbody>
        </table>
      </div>
    </div>

    <div class="surface-card overflow-hidden">
      <div class="px-3 py-2 border-b border-stone-200 dark:border-stone-800 font-semibold text-sm">已保存實績紀錄（顯示最新 60 筆）</div>
      <div class="overflow-x-auto max-h-80 overflow-y-auto custom-scrollbar">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="sticky top-0 bg-stone-50 dark:bg-stone-800 border-b border-stone-200 dark:border-stone-700 text-xs">
              <th class="py-1.5 px-2">年月</th>
              <th class="py-1.5 px-2">同仁</th>
              <th class="py-1.5 px-2">主要工作</th>
              <th class="py-1.5 px-2">上月事項／亮點</th>
              <th class="py-1.5 px-2">本月事項</th>
              <th class="py-1.5 px-2">前次交辦／待改善</th>
              <th class="py-1.5 px-2 text-right">操作</th>
            </tr>
          </thead>
          <tbody>${recordsHtml || '<tr><td colspan="7" class="py-6 text-center text-xs text-stone-500">尚無組務會議實績紀錄</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('ev-pdf-input')?.addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    const yVal = document.getElementById('ev-pdf-year')?.value;
    const mVal = document.getElementById('ev-pdf-month')?.value;
    const ym = yVal && mVal ? `${yVal}-${pad2(mVal)}` : defaultYm;
    showToast(`正在解析 ${file.name} 並由 AI 拆解四欄結構...`);
    try {
      const parsed = await extractTextFromFileObj(file);
      const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/evidence/parse-pdf`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ yearMonth: ym, text: parsed.text || '' })
      });
      const d = await res.json();
      if (!res.ok) {
        showToast(d?.error || 'AI 拆解失敗');
        return;
      }
      evidencePreview = { ...d, sourceFileName: file.name };
      renderEvidencePanel();
    } catch (err) {
      showToast(`讀取檔案失敗：${err?.message || '未知錯誤'}`);
    }
  });

  container.querySelectorAll('[data-ev-match]').forEach(sel => {
    sel.addEventListener('change', () => {
      const idx = Number(sel.dataset.evMatch);
      const m = members.find(x => x.email === sel.value);
      if (m && evidencePreview?.items?.[idx]) {
        evidencePreview.items[idx].employeeEmail = m.email;
        evidencePreview.items[idx].employeeName = m.displayName;
        evidencePreview.items[idx].needsManualMatch = false;
      }
    });
  });

  document.getElementById('btn-ev-fill-missing-routine')?.addEventListener('click', () => {
    if (!evidencePreview) return;
    for (const m of evidencePreview.missingMembers || []) {
      evidencePreview.items.push({
        parsedName: m.displayName,
        employeeEmail: m.email,
        employeeName: m.displayName,
        projectNo: m.primaryProject,
        needsManualMatch: false,
        mainDuties: '',
        prevMonthWork: '例行業務穩定達成',
        currMonthWork: '依計畫持續執行',
        supervisorAssignmentsStatus: '無異常',
        routineDelivery: '例行業務穩定達成',
        highlights: '',
        issuesToImprove: '',
        crossTeamCollab: ''
      });
    }
    evidencePreview.missingMembers = [];
    renderEvidencePanel();
    showToast('已補齊缺漏同仁預設「例行穩定達成」');
  });

  document.getElementById('btn-ev-commit-preview')?.addEventListener('click', async () => {
    if (!evidencePreview) return;
    const syncBaselines = Boolean(document.getElementById('ev-sync-baselines')?.checked);
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/evidence/import`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        yearMonth: evidencePreview.yearMonth,
        sourceFileName: evidencePreview.sourceFileName,
        sourceType: 'pdf_upload',
        syncBaselines,
        items: evidencePreview.items
      })
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '寫入失敗');
      return;
    }
    evidencePreview = null;
    showToast(`已成功寫入 ${d.saved} 筆組務會議實績！`);
    await loadEvidencePanel();
  });

  document.getElementById('btn-ev-cancel-preview')?.addEventListener('click', () => {
    evidencePreview = null;
    renderEvidencePanel();
  });

  document.getElementById('form-ev-quick-note')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const noteYear = String(fd.get('noteYear') || '').trim();
    const noteMonth = String(fd.get('noteMonth') || '').trim();
    const noteYm = noteYear && noteMonth ? `${noteYear}-${pad2(noteMonth)}` : defaultYm;
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/evidence/import`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        sourceType: 'manual_supervisor',
        items: [
          {
            yearMonth: noteYm,
            employeeEmail: String(fd.get('employeeEmail') || ''),
            highlights: String(fd.get('highlights') || ''),
            issuesToImprove: String(fd.get('issuesToImprove') || ''),
            routineDelivery: '例行業務穩定達成'
          }
        ]
      })
    });
    if (res.ok) {
      showToast('已儲存客觀事實隨手記！');
      await loadEvidencePanel();
    }
  });

  container.querySelectorAll('[data-ev-quick-fill]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const [email, ym] = btn.dataset.evQuickFill.split('|');
      const note = window.prompt(`補登 ${formatRocYm(ym)} 客觀實績（留空或直接確定標註「例行業務穩定達成」）：`, '例行業務穩定達成');
      if (note === null) return;
      const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/evidence/import`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          sourceType: 'manual_supervisor',
          items: [{ yearMonth: ym, employeeEmail: email, routineDelivery: note.trim() || '例行業務穩定達成', prevMonthWork: note.trim() || '例行業務穩定達成' }]
        })
      });
      if (res.ok) {
        showToast('已補登實績！');
        await loadEvidencePanel();
      }
    });
  });

  container.querySelectorAll('[data-ev-del]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('確定刪除此筆實績紀錄嗎？')) return;
      const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/evidence/${btn.dataset.evDel}`, {
        method: 'DELETE',
        headers: buildAuthHeaders()
      });
      if (res.ok) {
        showToast('已刪除');
        await loadEvidencePanel();
      }
    });
  });
}

// ──────────────────── Sub-tab 3: 獎項與加分 ────────────────────

async function loadAwardsPanel() {
  const container = document.getElementById('appraisal-panel-awards');
  if (!container || !bootstrapData) return;
  const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/awards?year=${selectedYear}`, {
    method: 'GET',
    headers: buildAuthHeaders({ Accept: 'application/json' })
  });
  const data = await res.json();
  if (!res.ok) {
    container.innerHTML = `<div class="surface-card p-8 text-center text-sm text-rose-600">${escapeHtml(data?.error || '載入失敗')}</div>`;
    return;
  }
  awardsData = data;
  renderAwardsPanel();
}

function renderAwardsPanel() {
  const container = document.getElementById('appraisal-panel-awards');
  if (!container || !awardsData) return;
  const isAdmin = Boolean(bootstrapData?.access?.isAdmin);
  const members = (bootstrapData?.unitMembers || []).filter(m =>
    isAdmin ? true : (bootstrapData?.access?.scopedProjects || []).includes(m.primaryProject)
  );
  const rows = (awardsData.awards || [])
    .map(
      a => `<tr class="border-b border-stone-100 dark:border-stone-800 text-sm">
        <td class="py-2 px-2.5 font-mono text-xs whitespace-nowrap">${escapeHtml(formatRocDate(a.awardDate))}</td>
        <td class="py-2 px-2.5 font-semibold whitespace-nowrap">${escapeHtml(a.employeeName)}</td>
        <td class="py-2 px-2.5">${escapeHtml(a.awardTitle)}</td>
        <td class="py-2 px-2.5 text-xs whitespace-nowrap">${escapeHtml(getTierLabel(a.tier))}</td>
        <td class="py-2 px-2.5 text-xs whitespace-nowrap">${a.roleType === 'support' ? '協辦 (50%)' : '主辦 (100%)'}</td>
        <td class="py-2 px-2.5 font-mono font-bold text-emerald-700 dark:text-emerald-300 text-right">+${a.effectivePoints}</td>
        <td class="py-2 px-2.5 whitespace-nowrap">${getAwardStatusBadge(a.status)}</td>
        <td class="py-2 px-2.5 text-right whitespace-nowrap text-xs space-x-1">
          ${isAdmin && a.status === 'pending' ? `<button type="button" data-aw-approve="${a.id}" class="text-emerald-700 font-semibold hover:underline">核定</button><button type="button" data-aw-reject="${a.id}" class="text-amber-700 hover:underline">退回</button>` : ''}
          <button type="button" data-aw-del="${a.id}" class="text-rose-600 hover:underline">刪除</button>
        </td>
      </tr>`
    )
    .join('');

  container.innerHTML = `
    <form id="form-add-award" class="surface-card p-4 grid grid-cols-1 sm:grid-cols-6 gap-2.5 text-sm items-end">
      <label class="flex flex-col gap-1">
        <span class="text-xs text-stone-600 dark:text-stone-300">獲獎同仁 *</span>
        <select name="employeeEmail" required class="px-2 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950">
          <option value="">選擇同仁</option>
          ${members.map(m => `<option value="${escapeHtml(m.email)}">${escapeHtml(m.displayName)}</option>`).join('')}
        </select>
      </label>
      <label class="flex flex-col gap-1 sm:col-span-2">
        <span class="text-xs text-stone-600 dark:text-stone-300">獎項／榮譽名稱 *</span>
        <input type="text" name="awardTitle" required placeholder="例：金質獎優等、業主嘉獎" class="px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-stone-600 dark:text-stone-300">等級與角色</span>
        <select name="tier" class="px-2 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs">
          <option value="national">國家／部會級 (+6)</option>
          <option value="company" selected>業主／公司級 (+3)</option>
          <option value="department">部門／專案級 (+2)</option>
        </select>
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-stone-600 dark:text-stone-300">參與權重 / 日期</span>
        <select name="roleType" class="px-2 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs">
          <option value="lead">主辦／核心 (100%)</option>
          <option value="support">協辦支援 (50%)</option>
        </select>
      </label>
      <div class="flex items-end gap-1.5">
        <input type="number" name="basePoints" min="0.5" max="15" step="0.5" value="3" title="基準加分" class="w-16 px-2 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-sm" />
        <button type="submit" class="flex-1 px-3 py-1.5 rounded bg-brand-600 hover:bg-brand-700 text-white font-semibold whitespace-nowrap">${isAdmin ? '新增核定' : '提報'}</button>
      </div>
      <div class="sm:col-span-2">
        <input type="text" id="award-date-roc" data-roc-date="true" placeholder="獲獎日期（民國，例 115/06/15）" class="px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-xs" />
      </div>
      <div class="sm:col-span-4">
        <input type="text" name="description" placeholder="具體貢獻說明與佐證依據（選填）" class="w-full px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 text-xs" />
      </div>
    </form>

    <div class="surface-card overflow-hidden">
      <div class="overflow-x-auto">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="border-b border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800 text-xs text-stone-600 dark:text-stone-300">
              <th class="py-2 px-2.5">獲獎日期</th>
              <th class="py-2 px-2.5">同仁</th>
              <th class="py-2 px-2.5">獎項名稱</th>
              <th class="py-2 px-2.5">等級</th>
              <th class="py-2 px-2.5">權重</th>
              <th class="py-2 px-2.5 text-right">實得加分</th>
              <th class="py-2 px-2.5">狀態</th>
              <th class="py-2 px-2.5 text-right">操作</th>
            </tr>
          </thead>
          <tbody>${rows || '<tr><td colspan="8" class="py-8 text-center text-sm text-stone-500">本年度尚無獎項加分紀錄</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  `;

  initRocDatePicker(document.getElementById('award-date-roc'));
  setRocInputIso(document.getElementById('award-date-roc'), todayIsoTw());

  document.getElementById('form-add-award')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/awards`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        year: selectedYear,
        employeeEmail: String(fd.get('employeeEmail') || ''),
        awardTitle: String(fd.get('awardTitle') || ''),
        tier: String(fd.get('tier') || 'company'),
        roleType: String(fd.get('roleType') || 'lead'),
        basePoints: Number(fd.get('basePoints') || 3),
        awardDate: getRocInputIso(document.getElementById('award-date-roc')) || todayIsoTw(),
        description: String(fd.get('description') || '')
      })
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '新增失敗');
      return;
    }
    showToast(isAdmin ? '已新增並核定獎項加分！' : '已送出獎項提報，待副理核定！');
    await loadAwardsPanel();
  });

  container.querySelectorAll('[data-aw-approve]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await fetch(`${PROXY_BASE_URL}/api/appraisal/awards/${btn.dataset.awApprove}`, {
        method: 'PUT',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status: 'approved' })
      });
      await loadAwardsPanel();
    });
  });
  container.querySelectorAll('[data-aw-reject]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await fetch(`${PROXY_BASE_URL}/api/appraisal/awards/${btn.dataset.awReject}`, {
        method: 'PUT',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status: 'rejected' })
      });
      await loadAwardsPanel();
    });
  });
  container.querySelectorAll('[data-aw-del]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('確定刪除此筆獎項紀錄嗎？')) return;
      await fetch(`${PROXY_BASE_URL}/api/appraisal/awards/${btn.dataset.awDel}`, {
        method: 'DELETE',
        headers: buildAuthHeaders()
      });
      await loadAwardsPanel();
    });
  });
}

// ──────────────────── Sub-tab 4: 參數與代理人（Admin Only） ────────────────────

function renderSettingsPanel() {
  const container = document.getElementById('appraisal-panel-settings');
  if (!container || !bootstrapData?.access?.isAdmin) return;
  const s = bootstrapData.settings || {};
  const pairs = bootstrapData.allEvaluators || {};
  const members = (bootstrapData.unitMembers || []).filter(m => !m.isOnLeave);
  const w = s.calibrationWeights || { '14124': { complexity: 4, hardship: 0 }, '13120': { complexity: 0, hardship: 1 }, awardCap: 12 };

  container.innerHTML = `
    <form id="form-appraisal-settings" class="surface-card p-5 space-y-4 text-sm max-w-4xl">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label class="flex flex-col gap-1">
          <span class="text-stone-600 dark:text-stone-300 font-medium">截止前 Teams 提醒天數（預設 3 天）</span>
          <input type="number" name="remindDaysBefore" min="0" max="14" value="${s.remindDaysBefore ?? 3}" class="px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-stone-600 dark:text-stone-300 font-medium">AI 考核分析模型（預設高精度 Helium）</span>
          <select name="aiModel" class="px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950">
            <option value="gemini-helium" ${s.aiModel === 'gemini-helium' ? 'selected' : ''}>Gemini Helium（高精度推薦）</option>
            <option value="gemini-3.5-flash-lite" ${s.aiModel === 'gemini-3.5-flash-lite' ? 'selected' : ''}>Gemini 3.5 Flash Lite（快速）</option>
          </select>
        </label>
      </div>

      <div class="p-3 rounded-lg bg-stone-50 dark:bg-stone-800/40 border border-stone-200 dark:border-stone-700 space-y-2">
        <div class="font-semibold text-stone-800 dark:text-stone-100">計畫經理考核專屬代理人覆蓋（留空自動沿用「權限」頁預設代理人）</div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          ${(s.targetProjects || ['14124', '13120'])
            .map(no => {
              const info = pairs[no] || {};
              const inherited = info.inheritedDeputyEmail ? `（目前沿用：${info.inheritedDeputyEmail}）` : '（未設預設代理人）';
              return `<label class="flex flex-col gap-1">
                <span class="text-xs text-stone-600 dark:text-stone-300">${escapeHtml(formatProjectShortName(no))} 覆蓋代理人 ${escapeHtml(inherited)}</span>
                <select name="deputy_${escapeHtml(no)}" class="px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950">
                  <option value="">-- 沿用「權限」預設代理人 --</option>
                  ${members.map(m => `<option value="${escapeHtml(m.email)}" ${info.explicitDeputyEmail === m.email ? 'selected' : ''}>${escapeHtml(m.displayName)}</option>`).join('')}
                </select>
              </label>`;
            })
            .join('')}
        </div>
      </div>

      <div class="p-3 rounded-lg bg-stone-50 dark:bg-stone-800/40 border border-stone-200 dark:border-stone-700 space-y-2">
        <div class="font-semibold text-stone-800 dark:text-stone-100">跨案合併校正權重預設（供 Phase 2 年度共用考績總排序使用）</div>
        <div class="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
          <label class="flex flex-col gap-0.5"><span>蘇花 負荷校正</span><input type="number" step="0.5" name="w14124_c" value="${w['14124']?.complexity ?? 4}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
          <label class="flex flex-col gap-0.5"><span>蘇花 偏遠校正</span><input type="number" step="0.5" name="w14124_h" value="${w['14124']?.hardship ?? 0}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
          <label class="flex flex-col gap-0.5"><span>南迴 負荷校正</span><input type="number" step="0.5" name="w13120_c" value="${w['13120']?.complexity ?? 0}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
          <label class="flex flex-col gap-0.5"><span>南迴 偏遠校正</span><input type="number" step="0.5" name="w13120_h" value="${w['13120']?.hardship ?? 1}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
          <label class="flex flex-col gap-0.5"><span>年度獎項上限</span><input type="number" step="1" name="awardCap" value="${w.awardCap ?? 12}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
        </div>
      </div>

      <label class="flex flex-col gap-1">
        <span class="text-stone-600 dark:text-stone-300 font-medium">反偏見評分規準（Rubric，直接注入 AI 提示詞）</span>
        <textarea name="scoringRubric" rows="3" class="px-2.5 py-2 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 resize-y">${escapeHtml(s.scoringRubric || '')}</textarea>
      </label>

      <label class="inline-flex items-center gap-2 text-sm text-stone-700 dark:text-stone-200 cursor-pointer">
        <input type="checkbox" name="selfReviewPortalOpen" ${s.selfReviewPortalOpen ? 'checked' : ''} class="accent-brand-600 rounded" />
        <span>開放「同仁年度自評線上填報入口」預留開關（目前尚未對一般同仁啟用，供日後介接切換）</span>
      </label>

      <div class="flex flex-wrap items-center justify-between gap-2 pt-2">
        <button type="button" id="btn-appraisal-test-notify" class="px-3 py-1.5 rounded-lg bg-stone-100 dark:bg-stone-800 hover:bg-stone-200 text-stone-700 dark:text-stone-200 font-medium">測試發送考核提醒私訊</button>
        <button type="submit" class="px-4 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white font-semibold">儲存考核參數</button>
      </div>
    </form>
  `;

  document.getElementById('btn-appraisal-test-notify')?.addEventListener('click', async () => {
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/settings/test-notify`, {
      method: 'POST',
      headers: buildAuthHeaders()
    });
    const d = await res.json();
    showToast(res.ok ? `已發送考核測試私訊給 ${d.recipientEmail}` : (d?.error || '發送失敗'));
  });

  document.getElementById('form-appraisal-settings')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const pmDeputies = {};
    for (const no of s.targetProjects || ['14124', '13120']) {
      pmDeputies[no] = String(fd.get(`deputy_${no}`) || '');
    }
    const payload = {
      remindDaysBefore: Number(fd.get('remindDaysBefore') ?? 3),
      aiModel: String(fd.get('aiModel') || 'gemini-helium'),
      scoringRubric: String(fd.get('scoringRubric') || ''),
      selfReviewPortalOpen: Boolean(e.target.querySelector('[name="selfReviewPortalOpen"]')?.checked),
      pmDeputies,
      calibrationWeights: {
        '14124': { complexity: Number(fd.get('w14124_c') || 0), hardship: Number(fd.get('w14124_h') || 0) },
        '13120': { complexity: Number(fd.get('w13120_c') || 0), hardship: Number(fd.get('w13120_h') || 0) },
        awardCap: Number(fd.get('awardCap') || 12)
      }
    };
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/settings`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '儲存失敗');
      return;
    }
    bootstrapData.settings = d.settings;
    showToast('已儲存考核參數與代理人設定！');
    await loadAppraisalDashboard();
  });
}

// ──────────────────── AI 考核小幫手 ────────────────────

function renderAppraisalChatMessages() {
  const box = document.getElementById('appraisal-chat-messages');
  if (!box) return;
  if (appraisalChatMessages.length === 0) {
    const hint = bootstrapData?.access?.isAdmin
      ? '歡迎詢問全組年度總排序校準依據、4 欄評語溯源、跨案邊界對照、工單逾期／展延或組務會議實績，回覆皆會強制標註來源出處。'
      : '歡迎詢問權限範圍內的工單逾期／展延紀錄、組務會議實績或季度排名依據，回覆皆會強制標註來源出處。';
    box.innerHTML = `<div class="p-4 text-xs text-stone-500 dark:text-stone-400 text-center">${escapeHtml(hint)}</div>`;
    return;
  }
  box.innerHTML = appraisalChatMessages
    .map(m =>
      m.role === 'user'
        ? `<div class="flex justify-end"><div class="max-w-[85%] px-3 py-2 rounded-xl bg-brand-600 text-white whitespace-pre-wrap leading-relaxed">${escapeHtml(m.text)}</div></div>`
        : `<div class="flex justify-start"><div class="max-w-[92%] px-3 py-2 rounded-xl bg-stone-100 dark:bg-stone-800 text-stone-800 dark:text-stone-100 whitespace-pre-wrap leading-relaxed">${escapeHtml(m.text)}</div></div>`
    )
    .join('');
  box.scrollTop = box.scrollHeight;
}

async function sendAppraisalChat() {
  const input = document.getElementById('appraisal-chat-input');
  const sendBtn = document.getElementById('btn-send-appraisal-chat');
  const q = String(input?.value || '').trim();
  if (!q || isAppraisalChatSending) return;

  isAppraisalChatSending = true;
  if (sendBtn) sendBtn.disabled = true;
  appraisalChatMessages.push({ role: 'user', text: q });
  if (input) input.value = '';
  renderAppraisalChatMessages();

  try {
    const focusProject = document.getElementById('appraisal-chat-focus-select')?.value || '';
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/chat`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ question: q, focusProject, year: selectedYear })
    });
    const d = await res.json();
    appraisalChatMessages.push({ role: 'assistant', text: d?.reply || d?.error || '回覆失敗，請重試' });
  } catch {
    appraisalChatMessages.push({ role: 'assistant', text: '網路連線異常，請稍後再試。' });
  } finally {
    isAppraisalChatSending = false;
    if (sendBtn) sendBtn.disabled = false;
    renderAppraisalChatMessages();
  }
}

export function bindAppraisalEvents() {
  ['quarterly', 'evidence', 'awards', 'annual', 'settings'].forEach(k => {
    document.getElementById(`appraisal-subtab-${k}`)?.addEventListener('click', () => switchSubTab(k));
  });
  document.getElementById('btn-refresh-appraisal')?.addEventListener('click', () => loadAppraisalDashboard());

  const drawer = document.getElementById('appraisal-chat-drawer');
  const openDrawer = () => {
    drawer?.classList.remove('hidden');
    renderAppraisalChatMessages();
    document.getElementById('appraisal-chat-input')?.focus();
  };
  document.getElementById('btn-open-appraisal-chat')?.addEventListener('click', openDrawer);
  document.getElementById('fab-appraisal-chat')?.addEventListener('click', openDrawer);
  document.getElementById('btn-close-appraisal-chat')?.addEventListener('click', () => drawer?.classList.add('hidden'));
  document.getElementById('btn-clear-appraisal-chat')?.addEventListener('click', () => {
    appraisalChatMessages = [];
    renderAppraisalChatMessages();
  });

  document.getElementById('form-appraisal-chat')?.addEventListener('submit', e => {
    e.preventDefault();
    sendAppraisalChat();
  });

  const chatInput = document.getElementById('appraisal-chat-input');
  if (chatInput) {
    chatInput.addEventListener('compositionstart', () => {
      isAppraisalImeComposing = true;
    });
    chatInput.addEventListener('compositionend', () => {
      isAppraisalImeComposing = false;
      lastAppraisalImeEndAt = Date.now();
    });
    chatInput.addEventListener('keydown', e => {
      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.isComposing &&
        !isAppraisalImeComposing &&
        e.keyCode !== 229 &&
        Date.now() - lastAppraisalImeEndAt >= 120
      ) {
        e.preventDefault();
        sendAppraisalChat();
      }
    });
  }
}
