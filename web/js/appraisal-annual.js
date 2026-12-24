/**
 * 批次 3：「考核」分頁 Phase 2 前端模組（僅副理 admin 可見）
 * 1. 準備度檢核（季評送出狀態、待核定獎項、自評匯入筆數、職務基準線筆數）
 * 2. 職務基準線管理（職級／難度／職責／預期標準）
 * 3. 同仁年度自評獨立匯入（單筆／JSON 或 TSV 批次貼上，預留開放開關）
 * 4. 跨案共用考績合併校正總表（即時雙參數試算、拖曳與 ▲/▼ 定案排序）
 * 5. AI 橫向校準與邊界案例對照表（手動啟動，預設 gemini-helium）
 * 6. 年度 4 欄評語工作台（硬性 <= 200 字計數、單欄複製／AI 修潤／還原、保護手改、證據溯源、CSV 匯出）
 */

import { PROXY_BASE_URL } from './config.js';
import { buildAuthHeaders } from './auth-client.js';
import { escapeHtml, showToast } from './ui-renderer.js';

const COMMENT_MAX_CHARS = 200;
const FIELD_DEFS = [
  { key: 'majorContributions', group: '工作目標', label: '主要貢獻' },
  { key: 'improvementAreas', group: '工作目標', label: '待改善事項' },
  { key: 'personalStrengths', group: '工作／領導行為', label: '個人優勢' },
  { key: 'developmentBehaviors', group: '工作／領導行為', label: '待發展行為' }
];

let annualCtx = null;
let annualData = null;
let annualRows = [];
let workingWeights = { '14124': { complexity: 4, hardship: 0 }, '13120': { complexity: 0, hardship: 1 }, awardCap: 12 };
let showBaselinesDrawer = false;
let showSelfReviewDrawer = false;
let searchKeyword = '';
let filterProject = 'all';
let filterEditedOnly = false;
let isGenerating = false;
const undoRefineCache = new Map();

function countChars(str) {
  return Array.from(String(str || '')).length;
}

function formatRocYearLabel(y) {
  return `民國 ${Number(y) - 1911} 年`;
}

function round1(val) {
  return Math.round((Number(val) || 0) * 10) / 10;
}

function copyText(text, successMsg = '已複製到剪貼簿') {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast(successMsg),
      () => showToast('複製失敗，請手動選取複製')
    );
  } else {
    showToast('目前瀏覽器不支援自動複製');
  }
}

function recalcRowsLocally(reSort = false) {
  const cap = Number(workingWeights.awardCap ?? 12);
  for (const r of annualRows) {
    const pw = workingWeights[r.primaryProject] || { complexity: 0, hardship: 0 };
    r.complexityAdj = round1(pw.complexity || 0);
    r.hardshipAdj = round1(pw.hardship || 0);
    r.awardBonus = round1(Math.min(cap, Number(r.rawAwardPoints || 0)));
    r.calibratedScore = round1(Number(r.basePrScore || 0) + r.complexityAdj + r.hardshipAdj + r.awardBonus);
  }
  if (reSort) {
    annualRows.sort((a, b) => {
      if (b.calibratedScore !== a.calibratedScore) return b.calibratedScore - a.calibratedScore;
      if (a.primaryProject !== b.primaryProject) {
        if (a.primaryProject === '14124') return -1;
        if (b.primaryProject === '14124') return 1;
      }
      if (b.basePrScore !== a.basePrScore) return b.basePrScore - a.basePrScore;
      return String(a.empNo || a.employeeName).localeCompare(String(b.empNo || b.employeeName), 'zh-Hant', { numeric: true });
    });
    annualRows.forEach((r, idx) => {
      r.finalRank = idx + 1;
      r.isFinalRankManual = false;
    });
  }
}

function getCsvSafeCell(val) {
  const s = String(val ?? '');
  const guarded = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${guarded.replace(/"/g, '""')}"`;
}

function exportAnnualCsv() {
  if (!annualData || annualRows.length === 0) {
    showToast('尚無年度考核資料可匯出');
    return;
  }
  const headers = [
    '最終名次', '員工編號', '姓名', '歸屬計畫', '年度在職月數',
    'Q1名次', 'Q2名次', 'Q3名次', 'Q4名次',
    '基礎PR分', '負荷校正', '偏遠校正', '核定獎項加分', '校正總分',
    '主要貢獻', '待改善事項', '個人優勢', '待發展行為', '已手改保護', '證據溯源'
  ];
  const lines = [headers.map(getCsvSafeCell).join(',')];
  for (const r of annualRows) {
    const qFmt = q => (r[`q${q}Rank`] ? `${r[`q${q}Rank`]}/${r[`q${q}Total`] || '-'}` : '-');
    lines.push(
      [
        r.finalRank,
        r.empNo,
        r.employeeName,
        r.projectShortName,
        r.activeMonthsYear,
        qFmt(1), qFmt(2), qFmt(3), qFmt(4),
        r.basePrScore, r.complexityAdj, r.hardshipAdj, r.awardBonus, r.calibratedScore,
        r.majorContributions, r.improvementAreas, r.personalStrengths, r.developmentBehaviors,
        r.isManualEdited ? '是' : '否',
        (r.aiEvidenceCitations || []).join('；')
      ]
        .map(getCsvSafeCell)
        .join(',')
    );
  }
  const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `年度考核總表_民國${Number(annualData.year) - 1911}年.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast('已匯出年度考核總表 CSV');
}

export async function loadAnnualPanel(ctx) {
  annualCtx = ctx;
  const container = document.getElementById('appraisal-panel-annual');
  if (!container) return;
  if (!ctx?.bootstrapData?.access?.isAdmin) {
    container.innerHTML = '<div class="surface-card p-8 text-center text-sm text-rose-600">此功能僅限副理（管理員）檢視與操作</div>';
    return;
  }
  container.innerHTML = '<div class="surface-card p-8 text-center text-sm text-stone-600 dark:text-stone-300">正在載入年度共用考績總表...</div>';

  try {
    const year = Number(ctx.selectedYear) || 2026;
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual?year=${year}`, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    const data = await res.json();
    if (!res.ok) {
      container.innerHTML = `<div class="surface-card p-8 text-center text-sm text-rose-600">${escapeHtml(data?.error || '載入失敗')}</div>`;
      return;
    }
    annualData = data;
    annualRows = (data.rows || []).map((r, i) => ({
      ...r,
      finalRank: r.finalRank > 0 ? r.finalRank : i + 1
    }));
    workingWeights = JSON.parse(JSON.stringify(data.weights || { '14124': { complexity: 4, hardship: 0 }, '13120': { complexity: 0, hardship: 1 }, awardCap: 12 }));
    renderAnnualPanel();
  } catch {
    container.innerHTML = '<div class="surface-card p-8 text-center text-sm text-rose-600">連線異常，請重試</div>';
  }
}

function renderAnnualPanel() {
  const container = document.getElementById('appraisal-panel-annual');
  if (!container || !annualData) return;

  const year = Number(annualData.year);
  const startY = Number(annualCtx?.bootstrapData?.startYear || 2026);
  const maxY = Math.max(Number(annualCtx?.bootstrapData?.defaultYear || startY), new Date().getFullYear(), startY) + 1;
  const yearOpts = [];
  for (let y = startY; y <= maxY; y++) {
    yearOpts.push(`<option value="${y}" ${y === year ? 'selected' : ''}>${formatRocYearLabel(y)}</option>`);
  }

  const rd = annualData.readiness || {};
  const qBadgeOk = rd.submittedQuarterCount >= rd.expectedQuarterCount && rd.expectedQuarterCount > 0;
  const pendingCount = Number(rd.pendingAwardsCount || 0);

  const readinessHtml = `
    <div class="flex flex-wrap items-center gap-2 text-xs">
      <span class="px-2.5 py-1 rounded-md border ${qBadgeOk ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-200' : 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200'} font-medium">
        季評完成：${rd.submittedQuarterCount || 0} / ${rd.expectedQuarterCount || 0}
      </span>
      <span class="px-2.5 py-1 rounded-md border ${pendingCount > 0 ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200' : 'bg-stone-50 dark:bg-stone-800 border-stone-200 dark:border-stone-700 text-stone-700 dark:text-stone-300'} font-medium">
        待核定獎項：${pendingCount} 件
      </span>
      <span class="px-2.5 py-1 rounded-md border bg-stone-50 dark:bg-stone-800 border-stone-200 dark:border-stone-700 text-stone-700 dark:text-stone-300 font-medium">
        職務基準線：${rd.baselineCount || 0} / ${rd.totalEmployees || 0} 人
      </span>
      <span class="px-2.5 py-1 rounded-md border bg-stone-50 dark:bg-stone-800 border-stone-200 dark:border-stone-700 text-stone-700 dark:text-stone-300 font-medium">
        同仁自評：${rd.selfReviewCount || 0} / ${rd.totalEmployees || 0} 人
      </span>
      <span class="px-2.5 py-1 rounded-md border bg-sky-50 dark:bg-sky-950/40 border-sky-200 dark:border-sky-800 text-sky-800 dark:text-sky-200 font-medium">
        已產出 4 欄評語：${rd.generatedCount || 0} 人（手改保護 ${rd.manualEditedCount || 0} 人）
      </span>
    </div>
  `;

  // 職務基準線管理抽屜
  const baselinesDrawerHtml = showBaselinesDrawer
    ? `<div class="surface-card p-4 space-y-3 border border-brand-300 dark:border-brand-700">
         <div class="flex flex-wrap items-center justify-between gap-2">
           <div>
             <h3 class="font-bold text-sm text-stone-900 dark:text-stone-100">職務基準線與任務難度管理（反偏見基準）</h3>
             <p class="text-xs text-stone-500 dark:text-stone-400">供 AI 評估「是否超越該職級預期」，避免資深高風險任務與新人例行作業使用同一把尺。</p>
           </div>
           <div class="flex items-center gap-2">
             <button type="button" id="btn-annual-save-baselines" class="px-3 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold">批次儲存基準線</button>
             <button type="button" id="btn-annual-close-baselines" class="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-600 text-xs">收合</button>
           </div>
         </div>
         <div class="overflow-x-auto max-h-80 overflow-y-auto custom-scrollbar">
           <table class="w-full text-left border-collapse text-xs">
             <thead>
               <tr class="sticky top-0 bg-stone-50 dark:bg-stone-800 border-b border-stone-200 dark:border-stone-700">
                 <th class="py-1.5 px-2 whitespace-nowrap">同仁</th>
                 <th class="py-1.5 px-2 whitespace-nowrap">職級</th>
                 <th class="py-1.5 px-2 whitespace-nowrap">任務難度</th>
                 <th class="py-1.5 px-2 min-w-[220px]">核心職責範圍</th>
                 <th class="py-1.5 px-2 min-w-[220px]">預期達成標準（選填）</th>
               </tr>
             </thead>
             <tbody>
               ${annualRows
                 .map(
                   (r, idx) => `<tr class="border-b border-stone-100 dark:border-stone-800">
                     <td class="py-1.5 px-2 whitespace-nowrap font-medium">${escapeHtml(r.employeeName)}<div class="font-mono text-[0.7rem] text-stone-500">${escapeHtml(r.projectShortName)}</div></td>
                     <td class="py-1.5 px-2"><input type="text" data-bl-grade="${idx}" value="${escapeHtml(r.baseline?.jobGrade || '')}" placeholder="例：資深工程師" class="w-28 px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950" /></td>
                     <td class="py-1.5 px-2">
                       <select data-bl-diff="${idx}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950">
                         <option value="high" ${r.baseline?.difficultyLevel === 'high' ? 'selected' : ''}>高複雜／高風險</option>
                         <option value="standard" ${!r.baseline?.difficultyLevel || r.baseline?.difficultyLevel === 'standard' ? 'selected' : ''}>標準</option>
                         <option value="foundation" ${r.baseline?.difficultyLevel === 'foundation' ? 'selected' : ''}>基礎／新人</option>
                       </select>
                     </td>
                     <td class="py-1.5 px-2"><input type="text" data-bl-duties="${idx}" value="${escapeHtml(r.baseline?.roleDuties || '')}" placeholder="主要系統／契約界面／維運範疇" class="w-full px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950" /></td>
                     <td class="py-1.5 px-2"><input type="text" data-bl-std="${idx}" value="${escapeHtml(r.baseline?.expectedStandard || '')}" placeholder="做到本分之基準定義" class="w-full px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950" /></td>
                   </tr>`
                 )
                 .join('')}
             </tbody>
           </table>
         </div>
       </div>`
    : '';

  // 同仁自評獨立匯入抽屜
  const selfReviewDrawerHtml = showSelfReviewDrawer
    ? `<div class="surface-card p-4 space-y-3 border border-sky-300 dark:border-sky-700">
         <div class="flex flex-wrap items-center justify-between gap-2">
           <div>
             <h3 class="font-bold text-sm text-stone-900 dark:text-stone-100">同仁年度自評獨立匯入（雙軌隔離防文筆紅利）</h3>
             <p class="text-xs text-stone-500 dark:text-stone-400">
               線上自評入口目前狀態：<strong>${annualData.selfReviewPortalOpen ? '已預留開啟' : '暫未對同仁開放（於「參數與代理人」切換）'}</strong>；AI 僅以自評作為背景補充，評核主依據仍以主管客觀紀錄為準。
             </p>
           </div>
           <button type="button" id="btn-annual-close-selfreview" class="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-600 text-xs">收合</button>
         </div>
         <form id="form-annual-self-single" class="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs items-start p-3 rounded-lg bg-stone-50 dark:bg-stone-800/40">
           <select name="employeeEmail" required class="px-2 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950">
             <option value="">選擇同仁...</option>
             ${annualRows.map(r => `<option value="${escapeHtml(r.employeeEmail)}">${escapeHtml(r.employeeName)}（${escapeHtml(r.projectShortName)}）</option>`).join('')}
           </select>
           <textarea name="selfReviewText" rows="2" required placeholder="貼上同仁自評摘要（最多 2000 字）" class="sm:col-span-2 px-2 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 resize-y"></textarea>
           <button type="submit" class="px-3 py-1.5 rounded bg-brand-600 hover:bg-brand-700 text-white font-semibold">儲存單筆自評</button>
         </form>
         <div class="space-y-1.5 text-xs">
           <div class="font-medium text-stone-700 dark:text-stone-300">批次貼上匯入（每行格式：<code>員編或姓名	自評內容</code>，亦支援 JSON 陣列 <code>[{"empNo":"...","selfReviewText":"..."}]</code>）</div>
           <textarea id="annual-self-bulk-text" rows="3" placeholder="例：&#10;60001	本年度完成交控系統升級演練..." class="w-full px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono resize-y"></textarea>
           <div class="flex justify-end">
             <button type="button" id="btn-annual-bulk-selfreview" class="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-700 text-white font-semibold">批次匯入自評</button>
           </div>
         </div>
       </div>`
    : '';

  // 跨案共用考績校正總表
  const calRowsHtml =
    annualRows.length === 0
      ? '<tr><td colspan="10" class="py-8 text-center text-stone-500">目前無符合條件之受評同仁（14124／13120）</td></tr>'
      : annualRows
          .map((r, idx) => {
            const qCell = q => (r[`q${q}Rank`] ? `#${r[`q${q}Rank`]}/${r[`q${q}Total`] || '-'}` : '—');
            const leaveWarn =
              r.activeMonthsYear < 12
                ? `<span class="ml-1 px-1.5 py-0.2 rounded bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-[0.7rem]">在職 ${r.activeMonthsYear} 月</span>`
                : '';
            return `<tr data-ann-row="${idx}" draggable="true" class="border-b border-stone-100 dark:border-stone-800 hover:bg-stone-50/70 dark:hover:bg-stone-800/30 text-sm">
              <td class="py-2 px-2.5 whitespace-nowrap">
                <div class="flex items-center gap-1">
                  <span class="w-7 h-7 rounded-md ${r.isFinalRankManual ? 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-200' : 'bg-brand-50 dark:bg-brand-900/40 text-brand-800 dark:text-brand-200'} font-mono font-bold text-sm flex items-center justify-center">${idx + 1}</span>
                  <div class="flex flex-col">
                    <button type="button" data-ann-up="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="上移最終名次" class="px-1 text-xs leading-none text-stone-500 hover:text-brand-700 disabled:opacity-25">▲</button>
                    <button type="button" data-ann-down="${idx}" ${idx === annualRows.length - 1 ? 'disabled' : ''} aria-label="下移最終名次" class="px-1 text-xs leading-none text-stone-500 hover:text-brand-700 disabled:opacity-25">▼</button>
                  </div>
                </div>
              </td>
              <td class="py-2 px-2.5 whitespace-nowrap">
                <div class="font-semibold text-stone-900 dark:text-stone-100">${escapeHtml(r.employeeName)}${leaveWarn}</div>
                <div class="text-xs font-mono text-stone-500 dark:text-stone-400">${escapeHtml(r.empNo || '')}</div>
              </td>
              <td class="py-2 px-2.5 whitespace-nowrap">
                <span class="px-2 py-0.5 rounded text-xs font-semibold ${r.primaryProject === '14124' ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200' : 'bg-sky-50 dark:bg-sky-950/50 text-sky-800 dark:text-sky-200'}">${escapeHtml(r.projectShortName)}</span>
              </td>
              <td class="py-2 px-2.5 text-xs font-mono whitespace-nowrap text-stone-600 dark:text-stone-300">${qCell(1)} / ${qCell(2)} / ${qCell(3)} / ${qCell(4)}</td>
              <td class="py-2 px-2.5 text-right font-mono">${r.basePrScore.toFixed(1)}</td>
              <td class="py-2 px-2.5 text-right font-mono text-xs text-stone-600 dark:text-stone-300">${r.complexityAdj >= 0 ? '+' : ''}${r.complexityAdj.toFixed(1)}</td>
              <td class="py-2 px-2.5 text-right font-mono text-xs text-stone-600 dark:text-stone-300">${r.hardshipAdj >= 0 ? '+' : ''}${r.hardshipAdj.toFixed(1)}</td>
              <td class="py-2 px-2.5 text-right font-mono ${r.awardBonus > 0 ? 'text-emerald-700 dark:text-emerald-300 font-semibold' : 'text-stone-400'}">${r.awardBonus > 0 ? `+${r.awardBonus.toFixed(1)}` : '0.0'}</td>
              <td class="py-2 px-2.5 text-right font-mono font-bold text-stone-900 dark:text-stone-100">${r.calibratedScore.toFixed(1)}</td>
              <td class="py-2 px-2.5 text-right whitespace-nowrap">
                <button type="button" data-ann-jump="${escapeHtml(r.employeeEmail)}" class="text-xs font-semibold text-brand-700 dark:text-brand-400 hover:underline">評語${r.isManualEdited ? '（已修）' : ''}</button>
              </td>
            </tr>`;
          })
          .join('');

  // AI 橫向校準與邊界對照表
  const rep = annualData.calibrationReport || {};
  const boundaryCases = Array.isArray(rep.boundaryCases) ? rep.boundaryCases : [];
  const reportHtml =
    rep.horizontalComparisonMd || boundaryCases.length > 0
      ? `<details open class="surface-card p-4 space-y-3">
           <summary class="cursor-pointer font-bold text-sm text-stone-900 dark:text-stone-100 flex items-center justify-between gap-2">
             <span>AI 同組橫向校準報告與邊界案例對照表</span>
             <span class="text-xs font-normal text-stone-500 whitespace-nowrap shrink-0">點擊折疊／展開</span>
           </summary>
           ${
             rep.horizontalComparisonMd
               ? `<div class="p-3 rounded-lg bg-stone-50 dark:bg-stone-800/50 border border-stone-200 dark:border-stone-700 text-sm text-stone-800 dark:text-stone-100 whitespace-pre-wrap leading-relaxed">${escapeHtml(rep.horizontalComparisonMd)}</div>`
               : ''
           }
           ${
             boundaryCases.length > 0
               ? `<div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    ${boundaryCases
                      .map(
                        bc => `<div class="p-3 rounded-lg bg-amber-50/60 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 space-y-1.5 text-xs">
                          <div class="font-bold text-amber-900 dark:text-amber-200">${escapeHtml(bc.title || '邊界案例')}</div>
                          <div class="font-semibold text-stone-700 dark:text-stone-200">${escapeHtml((bc.employees || []).join(' vs '))}</div>
                          <p class="text-stone-700 dark:text-stone-300 leading-relaxed">${escapeHtml(bc.comparison || '')}</p>
                          <div class="text-brand-800 dark:text-brand-300 font-medium">建議：${escapeHtml(bc.recommendation || '')}</div>
                        </div>`
                      )
                      .join('')}
                  </div>`
               : ''
           }
         </details>`
      : '';

  // 年度 4 欄評語工作台（篩選）
  const kw = searchKeyword.trim().toLowerCase();
  const filteredReviews = annualRows.filter(r => {
    if (filterProject !== 'all' && r.primaryProject !== filterProject) return false;
    if (filterEditedOnly && !r.isManualEdited) return false;
    if (kw && !`${r.employeeName} ${r.empNo} ${r.majorContributions} ${r.improvementAreas}`.toLowerCase().includes(kw)) return false;
    return true;
  });

  const reviewCardsHtml =
    filteredReviews.length === 0
      ? '<div class="surface-card p-8 text-center text-sm text-stone-500">無符合篩選條件之同仁評語卡片</div>'
      : filteredReviews
          .map(r => {
            const safeId = r.employeeEmail.replace(/[^a-zA-Z0-9_-]/g, '_');
            const citations = Array.isArray(r.aiEvidenceCitations) ? r.aiEvidenceCitations : [];
            const fieldsHtml = FIELD_DEFS.map(fd => {
              const val = String(r[fd.key] || '');
              const len = countChars(val);
              const undoKey = `${r.employeeEmail}|${fd.key}`;
              const hasUndo = undoRefineCache.has(undoKey);
              return `<div class="p-2.5 rounded-lg bg-stone-50/70 dark:bg-stone-800/35 border border-stone-200/80 dark:border-stone-700/80 space-y-1.5">
                <div class="flex flex-wrap items-center justify-between gap-1 text-xs">
                  <span class="font-semibold text-stone-800 dark:text-stone-100"><span class="text-stone-500 dark:text-stone-400 font-normal">${escapeHtml(fd.group)}｜</span>${escapeHtml(fd.label)}</span>
                  <div class="flex items-center gap-1.5">
                    <span data-ann-count="${escapeHtml(undoKey)}" class="font-mono ${len >= COMMENT_MAX_CHARS ? 'text-rose-600 font-bold' : 'text-stone-500 dark:text-stone-400'}">${len} / ${COMMENT_MAX_CHARS} 字</span>
                    <button type="button" data-ann-copy-field="${escapeHtml(undoKey)}" class="px-1.5 py-0.5 rounded bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700 hover:border-brand-500 text-stone-700 dark:text-stone-200 font-medium">複製</button>
                    <button type="button" data-ann-refine-field="${escapeHtml(undoKey)}" class="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 font-medium">AI 修潤</button>
                    ${hasUndo ? `<button type="button" data-ann-undo-field="${escapeHtml(undoKey)}" class="px-1.5 py-0.5 rounded text-amber-700 dark:text-amber-300 underline font-medium">還原</button>` : ''}
                  </div>
                </div>
                <textarea data-ann-field="${escapeHtml(undoKey)}" rows="3" maxlength="${COMMENT_MAX_CHARS}" placeholder="最多 ${COMMENT_MAX_CHARS} 字；點擊上方「手動啟動 AI 橫向校準與四欄評語」或直接撰寫" class="w-full px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm text-stone-900 dark:text-stone-100 leading-relaxed resize-y">${escapeHtml(val)}</textarea>
              </div>`;
            }).join('');

            return `<div id="ann-card-${safeId}" class="surface-card p-4 space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200/70 dark:border-stone-800 pb-2.5">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="px-2 py-0.5 rounded-md bg-brand-50 dark:bg-brand-900/40 text-brand-800 dark:text-brand-200 font-mono font-bold text-sm">#${r.finalRank}</span>
                  <span class="font-bold text-base text-stone-900 dark:text-stone-100">${escapeHtml(r.employeeName)}</span>
                  <span class="text-xs font-mono text-stone-500">${escapeHtml(r.projectShortName)} ｜ 校正總分 ${r.calibratedScore.toFixed(1)} ｜ 在職 ${r.activeMonthsYear} 月</span>
                  ${r.isManualEdited ? '<span class="px-2 py-0.5 rounded bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-200 text-xs font-semibold">已手改受保護</span>' : ''}
                </div>
                <div class="flex flex-wrap items-center gap-1.5 text-xs">
                  <button type="button" data-ann-regen-one="${escapeHtml(r.employeeEmail)}" class="px-2.5 py-1 rounded border border-stone-300 dark:border-stone-600 bg-white dark:bg-stone-900 hover:bg-stone-100 dark:hover:bg-stone-800 font-medium">單人重生成</button>
                  <button type="button" data-ann-copy-all="${escapeHtml(r.employeeEmail)}" class="px-2.5 py-1 rounded border border-stone-300 dark:border-stone-600 bg-white dark:bg-stone-900 hover:bg-stone-100 dark:hover:bg-stone-800 font-medium">複製此人 4 欄</button>
                  <button type="button" data-ann-save-one="${escapeHtml(r.employeeEmail)}" class="px-3 py-1 rounded bg-brand-600 hover:bg-brand-700 text-white font-semibold">儲存修改</button>
                </div>
              </div>
              <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">${fieldsHtml}</div>
              <details class="text-xs text-stone-600 dark:text-stone-300">
                <summary class="cursor-pointer font-semibold text-stone-700 dark:text-stone-200">證據溯源依據（${citations.length} 筆）</summary>
                <ul class="mt-1.5 list-disc list-inside space-y-0.5 pl-1">
                  ${citations.length > 0 ? citations.map(c => `<li>${escapeHtml(c)}</li>`).join('') : '<li class="text-stone-400">尚無 AI 溯源依據</li>'}
                </ul>
              </details>
            </div>`;
          })
          .join('');

  container.innerHTML = `
    <div class="surface-card p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <select id="ann-sel-year" aria-label="年度選擇（民國）" class="px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-sm">${yearOpts.join('')}</select>
          <span class="text-xs font-semibold text-indigo-700 dark:text-indigo-300 px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800">僅副理可見</span>
        </div>
        <div class="flex flex-wrap items-center gap-2 text-sm">
          <button type="button" id="btn-annual-toggle-baselines" class="px-3 py-1.5 rounded-lg bg-white dark:bg-stone-800 border border-stone-300 dark:border-stone-600 hover:bg-stone-100 dark:hover:bg-stone-700 font-medium">職務基準線管理</button>
          <button type="button" id="btn-annual-toggle-selfreview" class="px-3 py-1.5 rounded-lg bg-white dark:bg-stone-800 border border-stone-300 dark:border-stone-600 hover:bg-stone-100 dark:hover:bg-stone-700 font-medium">同仁自評匯入</button>
          <button type="button" id="btn-annual-export-csv" class="px-3 py-1.5 rounded-lg bg-white dark:bg-stone-800 border border-stone-300 dark:border-stone-600 hover:bg-stone-100 dark:hover:bg-stone-700 font-medium">匯出年度 CSV</button>
          <button type="button" id="btn-annual-generate-ai" ${isGenerating ? 'disabled' : ''} class="px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-brand-600 to-teal-600 hover:from-brand-700 hover:to-teal-700 disabled:opacity-60 text-white font-semibold shadow-sm transition">
            ${isGenerating ? 'AI 運算中...' : '✨ 手動啟動 AI 橫向校準與四欄評語'}
          </button>
        </div>
      </div>
      ${readinessHtml}
    </div>

    ${baselinesDrawerHtml}
    ${selfReviewDrawerHtml}

    <div class="surface-card overflow-hidden">
      <div class="p-3.5 border-b border-stone-200 dark:border-stone-800 space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="font-bold text-sm text-stone-900 dark:text-stone-100">全組共用考績合併校正總表（14124 蘇花 ＋ 13120 南迴）</h3>
            <p class="text-xs text-stone-500 dark:text-stone-400">中點百分位基礎分 + 負荷／偏遠雙參數 + 獎項加分（上限控管）；調整數值即時試算，同分時蘇花優先。</p>
          </div>
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <button type="button" id="btn-annual-reset-rank" class="px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-600 bg-white dark:bg-stone-900 hover:bg-stone-100 font-medium">依校正總分重排</button>
            <button type="button" id="btn-annual-save-calibration" class="px-3 py-1.5 rounded bg-brand-600 hover:bg-brand-700 text-white font-semibold">儲存權重與定案排序</button>
          </div>
        </div>
        <div class="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
          <label class="flex flex-col gap-0.5"><span class="text-stone-600 dark:text-stone-300">蘇花 負荷校正</span><input type="number" step="0.5" id="ann-w-14124-c" value="${workingWeights['14124']?.complexity ?? 4}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
          <label class="flex flex-col gap-0.5"><span class="text-stone-600 dark:text-stone-300">蘇花 偏遠校正</span><input type="number" step="0.5" id="ann-w-14124-h" value="${workingWeights['14124']?.hardship ?? 0}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
          <label class="flex flex-col gap-0.5"><span class="text-stone-600 dark:text-stone-300">南迴 負荷校正</span><input type="number" step="0.5" id="ann-w-13120-c" value="${workingWeights['13120']?.complexity ?? 0}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
          <label class="flex flex-col gap-0.5"><span class="text-stone-600 dark:text-stone-300">南迴 偏遠校正</span><input type="number" step="0.5" id="ann-w-13120-h" value="${workingWeights['13120']?.hardship ?? 1}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
          <label class="flex flex-col gap-0.5"><span class="text-stone-600 dark:text-stone-300">獎項加分上限</span><input type="number" step="1" min="0" max="30" id="ann-w-cap" value="${workingWeights.awardCap ?? 12}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono" /></label>
        </div>
      </div>
      <div class="overflow-x-auto max-h-[52vh] overflow-y-auto custom-scrollbar">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="sticky top-0 z-10 border-b border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800 text-xs text-stone-600 dark:text-stone-300">
              <th class="py-2 px-2.5 whitespace-nowrap">定案名次</th>
              <th class="py-2 px-2.5 whitespace-nowrap">同仁</th>
              <th class="py-2 px-2.5 whitespace-nowrap">歸屬計畫</th>
              <th class="py-2 px-2.5 whitespace-nowrap">Q1 / Q2 / Q3 / Q4</th>
              <th class="py-2 px-2.5 text-right whitespace-nowrap">基礎 PR</th>
              <th class="py-2 px-2.5 text-right whitespace-nowrap">負荷</th>
              <th class="py-2 px-2.5 text-right whitespace-nowrap">偏遠</th>
              <th class="py-2 px-2.5 text-right whitespace-nowrap">獎項</th>
              <th class="py-2 px-2.5 text-right whitespace-nowrap">校正總分</th>
              <th class="py-2 px-2.5 text-right whitespace-nowrap">評語</th>
            </tr>
          </thead>
          <tbody id="ann-ranking-tbody">${calRowsHtml}</tbody>
        </table>
      </div>
    </div>

    ${reportHtml}

    <div class="space-y-3">
      <div class="surface-card p-3 flex flex-wrap items-center justify-between gap-2 text-sm">
        <h3 class="font-bold text-stone-900 dark:text-stone-100">年度 4 欄評語工作台（每欄硬性 ≤ 200 字，絕不覆蓋手改）</h3>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <input type="text" id="ann-search-input" value="${escapeHtml(searchKeyword)}" placeholder="搜尋姓名、員編或評語關鍵字..." class="px-2.5 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 w-52" />
          <select id="ann-filter-project" class="px-2 py-1.5 rounded border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950">
            <option value="all" ${filterProject === 'all' ? 'selected' : ''}>全部計畫</option>
            <option value="14124" ${filterProject === '14124' ? 'selected' : ''}>14124 蘇花</option>
            <option value="13120" ${filterProject === '13120' ? 'selected' : ''}>13120 南迴</option>
          </select>
          <label class="inline-flex items-center gap-1 cursor-pointer"><input type="checkbox" id="ann-filter-edited" ${filterEditedOnly ? 'checked' : ''} class="accent-brand-600" /><span>僅顯示已手改</span></label>
        </div>
      </div>
      <div class="space-y-3" id="ann-reviews-list">${reviewCardsHtml}</div>
    </div>
  `;

  bindAnnualPanelEvents(container);
}

function bindAnnualPanelEvents(container) {
  document.getElementById('ann-sel-year')?.addEventListener('change', e => {
    const nextY = Number(e.target.value);
    if (annualCtx?.onYearChange) annualCtx.onYearChange(nextY);
    loadAnnualPanel({ ...annualCtx, selectedYear: nextY });
  });

  document.getElementById('btn-annual-toggle-baselines')?.addEventListener('click', () => {
    showBaselinesDrawer = !showBaselinesDrawer;
    renderAnnualPanel();
  });
  document.getElementById('btn-annual-close-baselines')?.addEventListener('click', () => {
    showBaselinesDrawer = false;
    renderAnnualPanel();
  });
  document.getElementById('btn-annual-toggle-selfreview')?.addEventListener('click', () => {
    showSelfReviewDrawer = !showSelfReviewDrawer;
    renderAnnualPanel();
  });
  document.getElementById('btn-annual-close-selfreview')?.addEventListener('click', () => {
    showSelfReviewDrawer = false;
    renderAnnualPanel();
  });
  document.getElementById('btn-annual-export-csv')?.addEventListener('click', exportAnnualCsv);

  // 即時雙參數試算
  const onWeightInput = () => {
    workingWeights = {
      '14124': {
        complexity: Number(document.getElementById('ann-w-14124-c')?.value || 0),
        hardship: Number(document.getElementById('ann-w-14124-h')?.value || 0)
      },
      '13120': {
        complexity: Number(document.getElementById('ann-w-13120-c')?.value || 0),
        hardship: Number(document.getElementById('ann-w-13120-h')?.value || 0)
      },
      awardCap: Number(document.getElementById('ann-w-cap')?.value ?? 12)
    };
    recalcRowsLocally(false);
    renderAnnualPanel();
  };
  ['ann-w-14124-c', 'ann-w-14124-h', 'ann-w-13120-c', 'ann-w-13120-h', 'ann-w-cap'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', onWeightInput);
  });

  document.getElementById('btn-annual-reset-rank')?.addEventListener('click', () => {
    recalcRowsLocally(true);
    renderAnnualPanel();
    showToast('已依校正總分自動重排（記得按「儲存權重與定案排序」）');
  });

  document.getElementById('btn-annual-save-calibration')?.addEventListener('click', async () => {
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual/calibration`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        year: annualData.year,
        weights: workingWeights,
        finalRanks: annualRows.map((r, i) => ({
          employeeEmail: r.employeeEmail,
          finalRank: i + 1,
          isFinalRankManual: true
        }))
      })
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '儲存失敗');
      return;
    }
    showToast('已儲存校正權重與最終定案排序！');
    await loadAnnualPanel(annualCtx);
  });

  // ▲/▼ 與拖曳重排
  container.querySelectorAll('[data-ann-up]').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.annUp);
      if (i <= 0) return;
      [annualRows[i - 1], annualRows[i]] = [annualRows[i], annualRows[i - 1]];
      annualRows.forEach((r, idx) => {
        r.finalRank = idx + 1;
        r.isFinalRankManual = true;
      });
      renderAnnualPanel();
    });
  });
  container.querySelectorAll('[data-ann-down]').forEach(btn => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.annDown);
      if (i >= annualRows.length - 1) return;
      [annualRows[i], annualRows[i + 1]] = [annualRows[i + 1], annualRows[i]];
      annualRows.forEach((r, idx) => {
        r.finalRank = idx + 1;
        r.isFinalRankManual = true;
      });
      renderAnnualPanel();
    });
  });
  let dragIdx = null;
  container.querySelectorAll('#ann-ranking-tbody tr[data-ann-row]').forEach(tr => {
    tr.addEventListener('dragstart', () => {
      dragIdx = Number(tr.dataset.annRow);
    });
    tr.addEventListener('dragover', e => {
      if (dragIdx !== null) e.preventDefault();
    });
    tr.addEventListener('drop', e => {
      e.preventDefault();
      const targetIdx = Number(tr.dataset.annRow);
      if (dragIdx === null || dragIdx === targetIdx) return;
      const [moved] = annualRows.splice(dragIdx, 1);
      annualRows.splice(targetIdx, 0, moved);
      dragIdx = null;
      annualRows.forEach((r, idx) => {
        r.finalRank = idx + 1;
        r.isFinalRankManual = true;
      });
      renderAnnualPanel();
    });
  });

  // 跳轉到評語卡片
  container.querySelectorAll('[data-ann-jump]').forEach(btn => {
    btn.addEventListener('click', () => {
      const safeId = btn.dataset.annJump.replace(/[^a-zA-Z0-9_-]/g, '_');
      document.getElementById(`ann-card-${safeId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  // 儲存職務基準線
  document.getElementById('btn-annual-save-baselines')?.addEventListener('click', async () => {
    const items = annualRows.map((r, idx) => ({
      employeeEmail: r.employeeEmail,
      jobGrade: container.querySelector(`[data-bl-grade="${idx}"]`)?.value || '',
      difficultyLevel: container.querySelector(`[data-bl-diff="${idx}"]`)?.value || 'standard',
      roleDuties: container.querySelector(`[data-bl-duties="${idx}"]`)?.value || '',
      expectedStandard: container.querySelector(`[data-bl-std="${idx}"]`)?.value || ''
    }));
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual/baselines`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ items })
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '儲存基準線失敗');
      return;
    }
    showToast(`已儲存 ${d.saved} 筆職務基準線`);
    showBaselinesDrawer = false;
    await loadAnnualPanel(annualCtx);
  });

  // 單筆與批次自評匯入
  document.getElementById('form-annual-self-single')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual/self-reviews`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        year: annualData.year,
        items: [{ employeeEmail: String(fd.get('employeeEmail') || ''), selfReviewText: String(fd.get('selfReviewText') || ''), source: 'manual_single' }]
      })
    });
    const d = await res.json();
    if (res.ok) {
      showToast(`已儲存 ${d.saved} 筆同仁自評`);
      await loadAnnualPanel(annualCtx);
    } else {
      showToast(d?.error || '匯入失敗');
    }
  });
  document.getElementById('btn-annual-bulk-selfreview')?.addEventListener('click', async () => {
    const raw = String(document.getElementById('annual-self-bulk-text')?.value || '').trim();
    if (!raw) return;
    let items = [];
    if (raw.startsWith('[')) {
      try {
        items = JSON.parse(raw);
      } catch {
        showToast('JSON 格式錯誤，請檢查括號與引號');
        return;
      }
    } else {
      items = raw
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
          const [key, ...rest] = line.split('\t');
          return { empNo: key.trim(), employeeName: key.trim(), selfReviewText: rest.join('\t').trim(), source: 'manual_bulk' };
        })
        .filter(it => it.selfReviewText);
    }
    const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual/self-reviews`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ year: annualData.year, items })
    });
    const d = await res.json();
    if (res.ok) {
      showToast(`已匯入 ${d.saved} 筆自評${d.unmatched?.length ? `（未比對：${d.unmatched.join('、')}）` : ''}`);
      await loadAnnualPanel(annualCtx);
    } else {
      showToast(d?.error || '批次匯入失敗');
    }
  });

  // 手動啟動 AI 橫向校準與四欄評語
  document.getElementById('btn-annual-generate-ai')?.addEventListener('click', async () => {
    if (isGenerating) return;
    if (!window.confirm(`確定手動啟動民國 ${Number(annualData.year) - 1911} 年 AI 橫向校準與年度 4 欄評語產出嗎？（已手改同仁將自動跳過不受影響）`)) {
      return;
    }
    isGenerating = true;
    renderAnnualPanel();
    showToast('正在以反偏見 AI 引擎產出橫向校準與年度 4 欄評語...');
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual/generate`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ year: annualData.year, weights: workingWeights, overwriteManual: false })
      });
      const d = await res.json();
      if (!res.ok) {
        showToast(d?.error || 'AI 產出失敗');
      } else {
        showToast(`已完成 ${d.generatedCount} 位同仁 4 欄評語（跳過已手改 ${d.skippedManualCount} 人）！`);
      }
    } catch {
      showToast('連線異常，請重試');
    } finally {
      isGenerating = false;
      await loadAnnualPanel(annualCtx);
    }
  });

  // 篩選器
  document.getElementById('ann-search-input')?.addEventListener('input', e => {
    searchKeyword = e.target.value;
    renderAnnualPanel();
  });
  document.getElementById('ann-filter-project')?.addEventListener('change', e => {
    filterProject = e.target.value;
    renderAnnualPanel();
  });
  document.getElementById('ann-filter-edited')?.addEventListener('change', e => {
    filterEditedOnly = e.target.checked;
    renderAnnualPanel();
  });

  // 4 欄評語即時字數與資料同步
  container.querySelectorAll('[data-ann-field]').forEach(el => {
    el.addEventListener('input', () => {
      const key = el.dataset.annField;
      const [em, fieldKey] = key.split('|');
      const row = annualRows.find(r => r.employeeEmail === em);
      if (row) row[fieldKey] = el.value;
      const cntEl = container.querySelector(`[data-ann-count="${key}"]`);
      if (cntEl) {
        const len = countChars(el.value);
        cntEl.textContent = `${len} / ${COMMENT_MAX_CHARS} 字`;
        cntEl.className = `font-mono ${len >= COMMENT_MAX_CHARS ? 'text-rose-600 font-bold' : 'text-stone-500 dark:text-stone-400'}`;
      }
    });
  });

  // 單欄複製 / AI 修潤 / 還原
  container.querySelectorAll('[data-ann-copy-field]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.annCopyField;
      const [em, fieldKey] = key.split('|');
      const row = annualRows.find(r => r.employeeEmail === em);
      copyText(row?.[fieldKey] || '', '已複製此欄評語');
    });
  });
  container.querySelectorAll('[data-ann-refine-field]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.annRefineField;
      const [em, fieldKey] = key.split('|');
      const row = annualRows.find(r => r.employeeEmail === em);
      if (!row) return;
      const instruction = window.prompt('請輸入 AI 精簡修潤指示（留空採預設客觀去情緒字眼且 ≤ 200 字）：', '精簡為客觀事實與可觀察行為，控制在 180 字內');
      if (instruction === null) return;
      const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual/refine-field`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ year: annualData.year, employeeEmail: em, fieldKey, currentText: row[fieldKey] || '', instruction })
      });
      const d = await res.json();
      if (!res.ok) {
        showToast(d?.error || 'AI 修潤失敗');
        return;
      }
      undoRefineCache.set(key, d.previousText || '');
      row[fieldKey] = d.refinedText;
      row.isManualEdited = true;
      showToast(`已完成 AI 修潤（${d.charCount} / ${COMMENT_MAX_CHARS} 字）`);
      renderAnnualPanel();
    });
  });
  container.querySelectorAll('[data-ann-undo-field]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.annUndoField;
      const [em, fieldKey] = key.split('|');
      const row = annualRows.find(r => r.employeeEmail === em);
      if (!row || !undoRefineCache.has(key)) return;
      row[fieldKey] = undoRefineCache.get(key);
      undoRefineCache.delete(key);
      showToast('已還原修潤前文字（記得按「儲存修改」）');
      renderAnnualPanel();
    });
  });

  // 複製此人 4 欄 / 儲存單人 / 單人重生成
  container.querySelectorAll('[data-ann-copy-all]').forEach(btn => {
    btn.addEventListener('click', () => {
      const row = annualRows.find(r => r.employeeEmail === btn.dataset.annCopyAll);
      if (!row) return;
      const txt = FIELD_DEFS.map(fd => `【${fd.group}－${fd.label}】\n${row[fd.key] || ''}`).join('\n\n');
      copyText(txt, `已複製 ${row.employeeName} 的 4 欄評語`);
    });
  });
  container.querySelectorAll('[data-ann-save-one]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const em = btn.dataset.annSaveOne;
      const row = annualRows.find(r => r.employeeEmail === em);
      if (!row) return;
      const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual/review/${encodeURIComponent(em)}`, {
        method: 'PUT',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          year: annualData.year,
          majorContributions: row.majorContributions || '',
          improvementAreas: row.improvementAreas || '',
          personalStrengths: row.personalStrengths || '',
          developmentBehaviors: row.developmentBehaviors || ''
        })
      });
      const d = await res.json();
      if (!res.ok) {
        showToast(d?.error || '儲存失敗');
        return;
      }
      row.majorContributions = d.majorContributions;
      row.improvementAreas = d.improvementAreas;
      row.personalStrengths = d.personalStrengths;
      row.developmentBehaviors = d.developmentBehaviors;
      row.isManualEdited = true;
      showToast(`已儲存 ${row.employeeName} 的年度評語並啟用手改保護`);
      renderAnnualPanel();
    });
  });
  container.querySelectorAll('[data-ann-regen-one]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const em = btn.dataset.annRegenOne;
      const row = annualRows.find(r => r.employeeEmail === em);
      if (!row) return;
      if (row.isManualEdited && !window.confirm(`${row.employeeName} 已有手改紀錄，確定覆寫並重新產生 AI 4 欄評語嗎？`)) {
        return;
      }
      showToast(`正在重新產生 ${row.employeeName} 的 4 欄評語...`);
      const res = await fetch(`${PROXY_BASE_URL}/api/appraisal/annual/generate`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ year: annualData.year, weights: workingWeights, targetEmails: [em], overwriteManual: true })
      });
      const d = await res.json();
      if (!res.ok) {
        showToast(d?.error || '重新產生失敗');
        return;
      }
      showToast(`已重新產生 ${row.employeeName} 的評語！`);
      await loadAnnualPanel(annualCtx);
    });
  });
}
