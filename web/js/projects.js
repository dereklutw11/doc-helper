/**
 * Phase 2：「計畫」履約成本與利潤控管儀表板模組
 * - 內建台灣世曦 BR208「計畫服務費認定及收入認列準則」＋備忘錄 B300010813 計算引擎（已請款進度 < 85% 時盈餘認列上限 35%）
 * - 依權限自動切換：管理員看全組 6 計畫加總＋明細；計畫主辦僅看指派計畫並可更新人數（受本組人數上限檢核）
 * - 內建 What-if 情境模擬器、CSV 總表匯出、與 Chrome 一鍵同步 MIS 書籤小工具產生器
 */

import { PROXY_BASE_URL } from './config.js';
import { appState } from './state.js';
import { resolveCurrentUserIdentity } from './history.js';
import { buildAuthHeaders } from './auth-client.js';
import { formatRocDateTime, todayIsoTw, formatRocDate, formatProjectShortName } from './roc-date.js';
import { escapeHtml, showToast } from './ui-renderer.js';

let cachedProjects = [];
let cachedUnitMembers = [];
let cachedRosterHeadcounts = {};
let cachedRosterEmploymentBreakdown = null;
let cachedSettings = {
  unitName: '營運管理組',
  unitHeadcountLimit: 52,
  unitMemberCount: 0,
  br208ProfitCapRate: 0.35,
  br208BaseProfitRate: 0.2
};
let cachedUsedHeadcount = 0;
let selectedProjNo = null;
let showArchivedProjects = false;
let projSortCol = 'projNo';
let projSortDir = 'asc';
// 僅存於瀏覽器記憶體的整組 What-if 暫時套用狀態（不更動雲端資料庫，重整即還原）
const whatIfOverrides = new Map();
// AI 問計畫抽屜對話狀態
let projectChatHistory = [];
let projectChatBusy = false;
let projectChatFocusProjNo = '';

export function formatMoney(val) {
  const n = Math.round(Number(val) || 0);
  return n.toLocaleString('zh-TW');
}

function parseMoneyInput(val) {
  const cleaned = String(val ?? '').replace(/,/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

export function formatWan(val) {
  const n = Number(val) || 0;
  if (Math.abs(n) >= 100000000) {
    return `${(n / 100000000).toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 億`;
  }
  if (Math.abs(n) >= 10000) {
    return `${(n / 10000).toLocaleString('zh-TW', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} 萬`;
  }
  return `${Math.round(n).toLocaleString('zh-TW')} 元`;
}

export function formatPct(ratio) {
  const n = (Number(ratio) || 0) * 100;
  return `${n.toFixed(2)}%`;
}

/**
 * BR208 ＋ 備忘錄 B100011634 完整計算引擎
 */
export function calculateBR208(proj, settings = cachedSettings, whatIf = {}) {
  const A = Number(proj.deptServiceFee) || 0;
  const N = Math.max(0, Math.min(1, Number(whatIf.actualProgress ?? proj.actualProgress) || 0));
  const C = Number(proj.prevYearCumRecognized) || 0;
  const G = Math.max(0, (Number(proj.cumActualCost) || 0) + (Number(whatIf.extraCost) || 0));
  const prevCost = Number(proj.prevYearCumCost) || 0;
  const yearSpent = Math.max(0, G - prevCost);
  const basePayable =
    whatIf.overridePayable !== undefined && whatIf.overridePayable !== null
      ? Number(whatIf.overridePayable) || 0
      : Number(proj.outsourcingPayable) || 0;
  const I_out = Math.max(0, basePayable + (Number(whatIf.extraPayable) || 0));
  const yearTotalCost = yearSpent + I_out;
  const cumTotalCost = G + I_out;
  const J = Math.max(0, (Number(proj.cumBilledAmount) || 0) + (Number(whatIf.extraBilled) || 0));
  const headcount = Math.max(0, Number(whatIf.headcount ?? proj.headcount) || 0);

  const profitCap = Number(settings?.br208ProfitCapRate) || 0.35;
  const baseProfit = Number(settings?.br208BaseProfitRate) || 0.2;

  const Q = A > 0 ? J / A : 0; // 已請款進度
  const O = A > 0 ? (A <= 250000000 ? 0.2 : 50000000 / A) : 0; // 可容許差異
  const P = Q + O; // 已請款進度 + 可容許差異

  const S = A > 0 ? cumTotalCost / A / (1 - baseProfit) : 0; // 原值「成本指定進度」(20%)
  const R = A > 0 ? cumTotalCost / A / (1 - profitCap) : 0; // 上限「成本指定進度」(35%)
  const T = Q < 0.85 ? Math.min(R, Math.max(Q, S)) : Math.max(Q, S); // 成本指定進度

  const M_cap = A > 0 ? Math.max(0, Math.min(1, Math.min(N, P, T))) : 0; // BR208 認列上限
  const isWhatIfMode = whatIf.isWhatIf === true;
  const rawCustom =
    whatIf.customRecognizedProgress !== undefined
      ? whatIf.customRecognizedProgress
      : proj.customRecognizedProgress;
  const hasCustom = rawCustom !== null && rawCustom !== undefined && rawCustom !== '' && Number.isFinite(Number(rawCustom));
  const customClamped = isWhatIfMode && hasCustom && Number(rawCustom) > M_cap;
  // 非 What-if 模式：若有 MIS 最新實際認列進度，照實反映帳面認列進度；What-if 模式：受試算後 BR208 上限管控
  const M = hasCustom
    ? isWhatIfMode
      ? Math.max(0, Math.min(M_cap, Number(rawCustom)))
      : Math.max(0, Math.min(1, Number(rawCustom)))
    : M_cap;

  const cumRecognized = M > 0 ? A * M : 0; // 累計認列金額
  const F = M > 0 ? Math.max(0, cumRecognized - C) : 0; // 年度認列金額
  const K = F - yearTotalCost; // 年度達成值（獲利）
  const cumK = cumRecognized - cumTotalCost; // 累積達成值（累計認列 - 累計實耗成本含委外應付）
  const L = headcount > 0 ? K / headcount : 0; // 年度人均獲利（年度達成值 ÷ 人數）
  const costProgress = A > 0 ? cumTotalCost / A : 0;

  let bottleneck = { code: 'none', label: '尚無數據', cls: 'bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300' };
  if (A > 0) {
    if (M_cap === P && P < N && P <= T) {
      bottleneck = {
        code: 'billing',
        label: '卡在請款進度',
        cls: 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
      };
    } else if (M_cap === T && T < N && T < P) {
      bottleneck = {
        code: 'cost',
        label: '卡在成本指定',
        cls: 'bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-300'
      };
    } else {
      bottleneck = {
        code: 'progress',
        label: '依計畫進度正常',
        cls: 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
      };
    }
  }

  return {
    A,
    N,
    C,
    G,
    yearSpent,
    I_out,
    yearTotalCost,
    cumTotalCost,
    J,
    Q,
    O,
    P,
    S,
    R,
    T,
    M_cap,
    M,
    hasCustom,
    customClamped,
    cumRecognized,
    F,
    K,
    cumK,
    L,
    costProgress,
    headcount,
    profitCap,
    bottleneck
  };
}

/**
 * 查詢目前登入者的「計畫」與「權限」授權狀態，決定是否顯示頂部分頁
 */
export async function fetchUserProjectAccess() {
  await resolveCurrentUserIdentity();
  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/projects/me`, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    if (!res.ok) return null;
    const data = await res.json();
    appState.projectAccess = data;
    if (data.settings) cachedSettings = data.settings;
    return data;
  } catch {
    return null;
  }
}

export async function loadProjectsDashboard() {
  await resolveCurrentUserIdentity();
  const container = document.getElementById('projects-dashboard-body');
  if (container) {
    container.innerHTML = `<div class="p-10 text-center text-sm text-stone-600 dark:text-stone-300">正在載入控管計畫資料...</div>`;
  }

  try {
    const url = `${PROXY_BASE_URL}/api/projects?includeArchived=${showArchivedProjects ? 'true' : 'false'}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    const data = await res.json();
    if (!res.ok) {
      if (container) {
        container.innerHTML = `<div class="p-8 text-center text-sm text-rose-600 dark:text-rose-400">${escapeHtml(data?.error || '無法載入計畫資料')}</div>`;
      }
      return;
    }

    cachedProjects = Array.isArray(data.projects) ? data.projects : [];
    cachedUnitMembers = Array.isArray(data.unitMembers) ? data.unitMembers : [];
    cachedRosterHeadcounts = data.rosterHeadcounts && typeof data.rosterHeadcounts === 'object' ? data.rosterHeadcounts : {};
    cachedRosterEmploymentBreakdown = data.rosterEmploymentBreakdown && typeof data.rosterEmploymentBreakdown === 'object' ? data.rosterEmploymentBreakdown : null;
    if (data.settings) cachedSettings = data.settings;
    cachedUsedHeadcount = Number(data.usedHeadcount || 0);
    renderProjectsDashboard();
  } catch (err) {
    console.error('Load projects error:', err);
    if (container) {
      container.innerHTML = `<div class="p-8 text-center text-sm text-rose-600">連線異常，無法讀取雲端計畫資料庫</div>`;
    }
  }
}

function computeSnapCumRec(snap, fallbackFee) {
  const direct = Number(snap?.cumRecognizedAmount) || 0;
  if (direct > 0) return direct;
  const fee = Number(snap?.deptServiceFee) || fallbackFee || 0;
  return fee * (Number(snap?.recognizedProgress) || 0);
}

export function computeMomProfit(proj, calc, baseCalc = calc) {
  const currentYm = String(proj?.dataYm || '').trim();
  const snaps = Array.isArray(proj?.monthlySnapshots)
    ? [...proj.monthlySnapshots]
        .filter(s => {
          if (!s?.dataYm) return false;
          const ym = String(s.dataYm).trim();
          if (currentYm && ym > currentYm) return false;
          if (
            s.source === 'progress_view' &&
            (Number(s.recognizedProgress) || 0) === 0 &&
            (Number(s.actualProgress) || 0) === 0 &&
            (Number(s.costProgress) || 0) === 0
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => String(b.dataYm).localeCompare(String(a.dataYm)))
    : [];

  let refYm = currentYm;
  const directCur = refYm ? snaps.find(s => String(s.dataYm) === refYm) : null;
  if (directCur && (Number(directCur.recognizedProgress) || 0) === 0) {
    const latestRec = snaps.find(s => (Number(s.recognizedProgress) || 0) > 0);
    if (latestRec) refYm = String(latestRec.dataYm);
  }
  const curSnap = refYm ? snaps.find(s => String(s.dataYm) === refYm) : snaps[0] || null;
  const prevIdx = refYm
    ? snaps.findIndex(s => String(s.dataYm) < refYm)
    : snaps.length >= 2
      ? 1
      : -1;
  const prevSnap = prevIdx >= 0 ? snaps[prevIdx] : null;
  if (!prevSnap) {
    return {
      hasPrev: false,
      prevYm: '',
      diff: 0,
      tooltip: '尚未有前月快照，請點「一鍵同步」重拉 MIS 書籤以載入歷月進度'
    };
  }

  let diff = 0;
  let prevCumK = 0;
  if (prevSnap.source === 'sync' || prevSnap.source === 'manual') {
    const prevCumRec = computeSnapCumRec(prevSnap, calc.A);
    const prevCumCost = (Number(prevSnap.cumActualCost) || 0) + (Number(prevSnap.outsourcingPayable) || 0);
    prevCumK = Math.round(prevCumRec - prevCumCost);
    diff = Math.round(calc.cumK - prevCumK);
  } else {
    const fee = calc.A || Number(prevSnap.deptServiceFee) || 0;
    const costBase = Number(proj.budgetAmount) || Number(prevSnap.budgetAmount) || fee;
    const curRecPct = calc.M;
    const baseCostPct =
      curSnap && (Number(curSnap.costProgress) || 0) > 0
        ? Number(curSnap.costProgress)
        : costBase > 0
          ? baseCalc.cumTotalCost / costBase
          : 0;
    const simExtraCostPct = costBase > 0 ? (calc.cumTotalCost - baseCalc.cumTotalCost) / costBase : 0;
    const curCostPct = baseCostPct + simExtraCostPct;
    const deltaRec = Math.round(fee * (curRecPct - (Number(prevSnap.recognizedProgress) || 0)));
    const deltaCost = Math.round(costBase * (curCostPct - (Number(prevSnap.costProgress) || 0)));
    diff = deltaRec - deltaCost;
    prevCumK = Math.round(calc.cumK - diff);
  }
  const fmtSignedWan = v => `${v > 0 ? '+' : ''}${formatWan(v)}`;
  const tooltip = `前月達成值 ${fmtSignedWan(prevCumK)} → 本月 ${fmtSignedWan(calc.cumK)}`;

  return {
    hasPrev: true,
    prevYm: prevSnap.dataYm,
    diff,
    tooltip
  };
}

function renderProjectsDashboard() {
  const isAdmin = appState.projectAccess?.role === 'admin';
  const kpiRow = document.getElementById('projects-admin-kpi-row');
  const adminToolbar = document.getElementById('projects-admin-toolbar');
  const headcountPill = document.getElementById('projects-headcount-pill');
  const bodyEl = document.getElementById('projects-dashboard-body');

  if (adminToolbar) adminToolbar.classList.toggle('hidden', !isAdmin);
  const syncBtn = document.getElementById('btn-open-mis-sync');
  if (syncBtn) {
    syncBtn.classList.toggle('hidden', !appState.projectAccess?.canViewProjects);
  }
  const syncTimeEl = document.getElementById('projects-sync-time');
  if (syncTimeEl) {
    syncTimeEl.textContent = cachedSettings.projectsLastSyncedAt
      ? `最後同步：${formatRocDateTime(cachedSettings.projectsLastSyncedAt, { includeSeconds: true })}`
      : '尚未執行 MIS 同步';
  }
  if (headcountPill) {
    const limit = cachedSettings.unitHeadcountLimit || 52;
    const over = cachedUsedHeadcount > limit;
    headcountPill.textContent = `${cachedSettings.unitName || '營運管理組'} 已填報人數：${cachedUsedHeadcount} / ${limit} 人`;
    headcountPill.className = over
      ? 'px-2.5 py-1 rounded-md text-[0.8125rem] font-semibold bg-rose-100 dark:bg-rose-900/50 text-rose-700 dark:text-rose-300 font-mono cursor-help'
      : 'px-2.5 py-1 rounded-md text-[0.8125rem] font-semibold bg-brand-50 dark:bg-brand-900/40 text-brand-700 dark:text-brand-400 font-mono cursor-help';

    const tooltipEl = document.getElementById('projects-headcount-tooltip');
    const bd = cachedRosterEmploymentBreakdown;
    if (bd && bd.byProject && bd.total) {
      const fmtBucket = b => {
        const parts = [`正職 ${Number(b?.fullTime || 0)} 人`, `臨時 ${Number(b?.temp || 0)} 人`];
        if (Number(b?.other || 0) > 0) parts.push(`未分類 ${Number(b.other)} 人`);
        return parts.join('、');
      };
      const priorityNos = ['14124', '13120'];
      const otherNos = Object.keys(bd.byProject)
        .filter(no => !priorityNos.includes(no) && Number(bd.byProject[no]?.total || 0) > 0)
        .sort();
      const lines = [];
      for (const no of [...priorityNos, ...otherNos]) {
        const bucket = bd.byProject[no];
        if (!bucket && !priorityNos.includes(no)) continue;
        const label = formatProjectShortName(no, cachedProjects.find(p => p.projNo === no)?.projName || '');
        lines.push({ label, detail: fmtBucket(bucket || { fullTime: 0, temp: 0, other: 0 }) });
      }
      if (Number(bd.unassigned?.total || 0) > 0) {
        lines.push({ label: '組務／跨案', detail: fmtBucket(bd.unassigned) });
      }
      const totalLine = `在職合計：${fmtBucket(bd.total)}（共 ${Number(bd.total.total || 0)} 人）`;
      headcountPill.title = `${lines.map(l => `${l.label}：${l.detail}`).join('\n')}\n${totalLine}`;
      if (tooltipEl) {
        tooltipEl.classList.remove('hidden');
        tooltipEl.innerHTML = `
          <div class="font-semibold text-emerald-300 mb-1">營運管理組在職人力分布</div>
          <div class="space-y-0.5 font-mono">
            ${lines.map(l => `<div class="flex items-center justify-between gap-4"><span class="text-stone-300">${escapeHtml(l.label)}</span><span class="text-white">${escapeHtml(l.detail)}</span></div>`).join('')}
          </div>
          <div class="mt-1.5 pt-1.5 border-t border-stone-700 font-mono text-emerald-200">${escapeHtml(totalLine)}</div>
        `;
      }
    } else {
      headcountPill.removeAttribute('title');
      if (tooltipEl) {
        tooltipEl.classList.add('hidden');
        tooltipEl.innerHTML = '';
      }
    }
  }

  // What-if 整組暫時套用橫幅（僅檢視確認，不寫入資料庫）
  const whatIfBanner = document.getElementById('projects-whatif-banner');
  const activeSimNos = Array.from(whatIfOverrides.keys()).filter(no => cachedProjects.some(p => p.projNo === no));
  if (whatIfBanner) {
    if (activeSimNos.length > 0) {
      whatIfBanner.classList.remove('hidden');
      whatIfBanner.innerHTML = `
        <div class="px-3.5 py-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700/70 flex flex-wrap items-center justify-between gap-2 text-sm">
          <div class="flex items-center gap-2 text-amber-900 dark:text-amber-200 font-medium">
            <i class="ph-fill ph-flask text-amber-600 dark:text-amber-400 text-base"></i>
            <span>整組模擬檢視中（未寫入資料庫）— 已暫時套用 ${activeSimNos.length} 案試算：<span class="font-mono font-bold">${escapeHtml(activeSimNos.join('、'))}</span></span>
          </div>
          <button type="button" id="btn-clear-all-whatif" class="px-2.5 py-1 rounded-md bg-white dark:bg-stone-900 border border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 text-[0.8125rem] font-semibold transition">
            還原所有真實數據
          </button>
        </div>
      `;
      document.getElementById('btn-clear-all-whatif')?.addEventListener('click', () => {
        whatIfOverrides.clear();
        renderProjectsDashboard();
        showToast('已還原全部真實數據');
      });
    } else {
      whatIfBanner.classList.add('hidden');
      whatIfBanner.innerHTML = '';
    }
  }

  const enriched = cachedProjects.map(p => {
    const baseCalc = calculateBR208(p, cachedSettings);
    const ov = whatIfOverrides.get(p.projNo);
    const calc = ov ? calculateBR208(p, cachedSettings, { isWhatIf: true, ...ov }) : baseCalc;
    const mom = computeMomProfit(p, calc, baseCalc);
    return { proj: p, calc, baseCalc, mom, isSimulated: Boolean(ov) };
  });

  // 僅管理員顯示全組加總 KPI
  if (kpiRow) {
    if (!isAdmin) {
      kpiRow.classList.add('hidden');
      kpiRow.innerHTML = '';
    } else {
      kpiRow.classList.remove('hidden');
      const activeOnly = enriched.filter(x => x.proj.status === 'active');
      const totalServiceFee = activeOnly.reduce((s, x) => s + x.calc.A, 0);
      const totalYearRecognized = activeOnly.reduce((s, x) => s + x.calc.F, 0);
      const totalYearCost = activeOnly.reduce((s, x) => s + x.calc.yearTotalCost, 0);
      const totalProfit = activeOnly.reduce((s, x) => s + x.calc.K, 0);
      const totalCumProfit = activeOnly.reduce((s, x) => s + x.calc.cumK, 0);
      const unitPeople = Number(cachedSettings.unitHeadcountLimit || cachedSettings.unitMemberCount || 0);
      const avgPerCapita = unitPeople > 0 ? totalProfit / unitPeople : 0;

      const hasSim = activeSimNos.length > 0;
      const baseYearRec = activeOnly.reduce((s, x) => s + x.baseCalc.F, 0);
      const baseProfit = activeOnly.reduce((s, x) => s + x.baseCalc.K, 0);
      const baseCumProfit = activeOnly.reduce((s, x) => s + x.baseCalc.cumK, 0);
      const basePerCapita = unitPeople > 0 ? baseProfit / unitPeople : 0;
      const fmtDelta = diff => {
        if (!hasSim || Math.abs(diff) < 1) return '';
        const cls = diff >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400';
        return `<span class="ml-1 text-xs font-semibold ${cls}">(${diff >= 0 ? '+' : ''}${formatWan(diff)})</span>`;
      };

      const annualTarget = Number(cachedSettings.annualProfitTarget) || 0;
      const targetPct = annualTarget > 0 ? (totalProfit / annualTarget) * 100 : 0;
      const targetBarW = Math.max(0, Math.min(100, targetPct));
      const targetGap = annualTarget - totalProfit;

      const prevSameTotal = activeOnly.reduce((s, x) => s + (Number(x.proj.prevYearSameMonthProfit) || 0), 0);
      const prevSameYm = activeOnly.map(x => x.proj.prevYearSameMonthYm).filter(Boolean).sort().pop() || '';
      const hasPrevYoY = Boolean(prevSameYm);
      const yoyDiff = totalProfit - prevSameTotal;
      const yoyPctText =
        prevSameTotal > 0 ? ` (${yoyDiff >= 0 ? '+' : ''}${((yoyDiff / prevSameTotal) * 100).toFixed(1)}%)` : '';

      kpiRow.innerHTML = `
        <div class="surface-card p-3.5">
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">計畫總服務費（${activeOnly.length} 案）</div>
          <div class="text-lg font-bold text-stone-900 dark:text-stone-100 font-mono mt-1">${formatWan(totalServiceFee)}</div>
          <div class="text-xs text-stone-600 dark:text-stone-300 font-mono mt-0.5">NT$ ${formatMoney(totalServiceFee)}</div>
        </div>
        <div class="surface-card p-3.5 ${hasSim ? 'ring-1 ring-amber-300/80 dark:ring-amber-700/60' : ''}">
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">年度累計認列 / 實耗成本${fmtDelta(totalYearRecognized - baseYearRec)}</div>
          <div class="text-lg font-bold text-stone-900 dark:text-stone-100 font-mono mt-1">${formatWan(totalYearRecognized)}</div>
          <div class="text-xs text-stone-600 dark:text-stone-300 font-mono mt-0.5">成本 NT$ ${formatMoney(totalYearCost)}</div>
        </div>
        <div class="surface-card p-3.5 ${hasSim ? 'ring-1 ring-amber-300/80 dark:ring-amber-700/60' : ''}">
          <div class="flex items-center justify-between gap-1">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">年度總達成值（淨利）${fmtDelta(totalProfit - baseProfit)}</span>
            <button type="button" id="btn-edit-annual-target" class="text-xs text-brand-700 dark:text-brand-400 hover:underline font-medium shrink-0" title="僅管理員可設定全組年度達成值目標">
              ${annualTarget > 0 ? '改目標' : '+設目標'}
            </button>
          </div>
          <div class="text-lg font-bold font-mono mt-1 ${totalProfit >= 0 ? 'text-brand-700 dark:text-brand-400' : 'text-rose-600 dark:text-rose-400'}">${formatWan(totalProfit)}</div>
          <div class="text-xs text-stone-600 dark:text-stone-300 font-mono mt-0.5">NT$ ${formatMoney(totalProfit)}</div>
          ${
            annualTarget > 0
              ? `
            <div class="mt-2 space-y-1">
              <div class="flex items-center justify-between text-xs font-mono">
                <span class="text-stone-600 dark:text-stone-300">目標 ${formatWan(annualTarget)}</span>
                <span class="font-semibold ${targetPct >= 100 ? 'text-emerald-700 dark:text-emerald-400' : 'text-brand-700 dark:text-brand-400'}">${targetPct.toFixed(1)}%</span>
              </div>
              <div class="w-full h-1.5 rounded-full bg-stone-100 dark:bg-stone-800 overflow-hidden">
                <div class="h-full rounded-full ${targetPct >= 100 ? 'bg-emerald-500' : 'bg-brand-600'}" style="width:${targetBarW}%"></div>
              </div>
              <div class="text-xs text-stone-600 dark:text-stone-300 font-mono">${targetGap > 0 ? `尚差 ${formatWan(targetGap)}` : `已超標 +${formatWan(-targetGap)}`}</div>
            </div>
          `
              : ''
          }
          ${
            hasPrevYoY
              ? `
            <div class="mt-1.5 pt-1.5 border-t border-stone-200/70 dark:border-stone-800 text-xs font-mono flex items-center justify-between gap-1">
              <span class="text-stone-600 dark:text-stone-300">去年同期 (${escapeHtml(prevSameYm)})</span>
              <span class="${yoyDiff >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'} font-semibold" title="去年同期：NT$ ${formatMoney(prevSameTotal)}">${yoyDiff >= 0 ? '+' : ''}${formatWan(yoyDiff)}${yoyPctText}</span>
            </div>
          `
              : ''
          }
        </div>
        <div class="surface-card p-3.5 ${hasSim ? 'ring-1 ring-amber-300/80 dark:ring-amber-700/60' : ''}">
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">累積總達成值（全期累計）${fmtDelta(totalCumProfit - baseCumProfit)}</div>
          <div class="text-lg font-bold font-mono mt-1 ${totalCumProfit >= 0 ? 'text-brand-700 dark:text-brand-400' : 'text-rose-600 dark:text-rose-400'}">${formatWan(totalCumProfit)}</div>
          <div class="text-xs text-stone-600 dark:text-stone-300 font-mono mt-0.5">NT$ ${formatMoney(totalCumProfit)}</div>
        </div>
        <div class="surface-card p-3.5 ${hasSim ? 'ring-1 ring-amber-300/80 dark:ring-amber-700/60' : ''}">
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">全組人均獲利（${unitPeople} 人）${fmtDelta(avgPerCapita - basePerCapita)}</div>
          <div class="text-lg font-bold font-mono mt-1 ${avgPerCapita >= 0 ? 'text-brand-700 dark:text-brand-400' : 'text-rose-600 dark:text-rose-400'}">${formatWan(avgPerCapita)}</div>
          <div class="text-xs text-stone-600 dark:text-stone-300 font-mono mt-0.5">NT$ ${formatMoney(avgPerCapita)} / 人</div>
        </div>
      `;

      document.getElementById('btn-edit-annual-target')?.addEventListener('click', async () => {
        const currentWan = annualTarget > 0 ? String(Math.round((annualTarget / 10000) * 100) / 100) : '';
        const input = window.prompt('請輸入「營運管理組」本年度總達成值目標（單位：萬元，例：12000 代表 1.2 億）：', currentWan);
        if (input === null) return;
        const wanVal = Math.max(0, parseMoneyInput(input));
        const nextVal = Math.round(wanVal * 10000);
        try {
          const res = await fetch(`${PROXY_BASE_URL}/api/projects/target`, {
            method: 'PUT',
            headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ annualProfitTarget: nextVal })
          });
          const data = await res.json();
          if (!res.ok) {
            showToast(data?.error || '設定目標失敗');
            return;
          }
          if (data.settings) cachedSettings = data.settings;
          renderProjectsDashboard();
          showToast(nextVal > 0 ? `已設定本年度達成值目標：${formatWan(nextVal)}（NT$ ${formatMoney(nextVal)}）` : '已清除年度達成值目標');
        } catch {
          showToast('設定目標失敗，請檢查網路連線');
        }
      });
    }
  }

  if (!bodyEl) return;
  if (enriched.length === 0) {
    bodyEl.innerHTML = `<div class="p-10 text-center text-sm text-stone-600 dark:text-stone-300">目前尚無可檢視的控管計畫</div>`;
    return;
  }

  const sortDirNum = projSortDir === 'asc' ? 1 : -1;
  enriched.sort((a, b) => {
    const mapVal = x => {
      switch (projSortCol) {
        case 'projNo': return x.proj.projNo || '';
        case 'pmName': return x.proj.pmName || '';
        case 'headcount': return x.proj.headcount;
        case 'A': return x.calc.A;
        case 'M': return x.calc.M;
        case 'F': return x.calc.F;
        case 'cumK': return x.calc.cumK;
        case 'momProfitDiff': return x.mom.hasPrev ? x.mom.diff : -Infinity;
        case 'L': return x.calc.L;
        case 'bottleneck': return x.calc.bottleneck.label;
        default: return x.proj.projNo || '';
      }
    };
    const va = mapVal(a);
    const vb = mapVal(b);
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * sortDirNum;
    return String(va).localeCompare(String(vb), 'zh-Hant', { numeric: true }) * sortDirNum;
  });

  const projSortHeader = (colKey, label, alignRight = false) => {
    const isActive = projSortCol === colKey;
    const arrow = isActive ? (projSortDir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
    return `<button type="button" data-sort-proj="${colKey}" class="inline-flex items-center gap-0.5 ${alignRight ? 'justify-end w-full' : ''} hover:text-brand-700 dark:hover:text-brand-400 transition font-semibold">${escapeHtml(label)}<span class="text-xs opacity-70">${arrow}</span></button>`;
  };

  const rowsHtml = enriched
    .map(({ proj, calc, mom, isSimulated }) => {
      const archivedBadge =
        proj.status === 'archived'
          ? '<span class="ml-1 px-1.5 py-0.5 rounded bg-stone-200 dark:bg-stone-700 text-stone-600 dark:text-stone-300 text-xs">已結案</span>'
          : '';
      const simBadge = isSimulated
        ? '<span class="ml-1 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200 text-xs font-semibold">模擬中</span>'
        : '';
      const momCellHtml = !mom.hasPrev
        ? '<span class="text-stone-400 dark:text-stone-500">-</span>'
        : mom.diff > 0
          ? `<span class="text-emerald-700 dark:text-emerald-400 font-semibold">+${formatWan(mom.diff)}</span>`
          : mom.diff < 0
            ? `<span class="text-rose-600 dark:text-rose-400 font-semibold">${formatWan(mom.diff)}</span>`
            : '<span class="text-stone-600 dark:text-stone-300">0 元</span>';
      const isSelected = selectedProjNo === proj.projNo;
      const rowCls = isSelected
        ? 'bg-brand-50/60 dark:bg-brand-900/25 border-l-4 border-l-brand-600 cursor-pointer transition'
        : isSimulated
          ? 'bg-amber-50/40 dark:bg-amber-950/20 hover:bg-amber-50/70 dark:hover:bg-amber-950/35 cursor-pointer transition'
          : 'hover:bg-stone-50/90 dark:hover:bg-stone-800/50 cursor-pointer transition';
      return `
        <tr data-open-project="${escapeHtml(proj.projNo)}" title="點擊展開明細與 What-if 試算" class="${rowCls}">
          <td class="py-2.5 px-2.5">
            <div class="font-semibold text-stone-900 dark:text-stone-100 font-mono text-sm">${escapeHtml(proj.projNo)}${archivedBadge}${simBadge}</div>
            <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 line-clamp-1 max-w-[160px] xl:max-w-[260px] 2xl:max-w-[360px]" title="${escapeHtml(proj.projName)}">${escapeHtml(proj.projName || '待 MIS 同步')}</div>
          </td>
          <td class="py-2.5 px-2 text-sm text-stone-700 dark:text-stone-200 whitespace-nowrap">${escapeHtml(proj.pmName || '-')}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm text-stone-700 dark:text-stone-200">${proj.headcount}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm text-stone-700 dark:text-stone-200 whitespace-nowrap" title="NT$ ${formatMoney(calc.A)}">${formatWan(calc.A)}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm text-stone-700 dark:text-stone-200 whitespace-nowrap" title="${calc.hasCustom ? `MIS 最新實際認列 ${formatPct(calc.M)}（BR208 上限 ${formatPct(calc.M_cap)}）` : `尚未同步各類進度，暫採 BR208 上限 ${formatPct(calc.M_cap)}`}">${formatPct(calc.M)}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm text-stone-800 dark:text-stone-100 whitespace-nowrap" title="NT$ ${formatMoney(calc.F)}">${formatWan(calc.F)}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm text-stone-700 dark:text-stone-200 whitespace-nowrap" title="NT$ ${formatMoney(calc.yearTotalCost)}">${formatWan(calc.yearTotalCost)}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm font-semibold whitespace-nowrap ${calc.K >= 0 ? 'text-brand-700 dark:text-brand-400' : 'text-rose-600 dark:text-rose-400'}" title="NT$ ${formatMoney(calc.K)}">${formatWan(calc.K)}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm font-semibold whitespace-nowrap ${calc.cumK >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}" title="NT$ ${formatMoney(calc.cumK)}">${formatWan(calc.cumK)}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm whitespace-nowrap tabular-nums" title="${escapeHtml(mom.tooltip)}">${momCellHtml}</td>
          <td class="py-2.5 px-2 text-right font-mono text-sm whitespace-nowrap ${calc.L >= 0 ? 'text-stone-800 dark:text-stone-100' : 'text-rose-600 dark:text-rose-400'}" title="NT$ ${formatMoney(calc.L)}">${formatWan(calc.L)}</td>
          <td class="py-2.5 px-3 whitespace-nowrap">
            <span class="px-2 py-0.5 rounded-md text-xs font-semibold ${calc.bottleneck.cls}">${escapeHtml(calc.bottleneck.label)}</span>
          </td>
        </tr>
      `;
    })
    .join('');

  bodyEl.innerHTML = `
    <div class="px-3 py-1.5 bg-stone-50/40 dark:bg-stone-800/20 border-b border-stone-200/70 dark:border-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300">
      💡 直接點擊任一計畫列，即可於下方展開「BR208 拆解明細、What-if 試算與數據更新」；點擊欄位名稱可排序
    </div>
    <div class="overflow-x-auto max-h-[68vh] overflow-y-auto custom-scrollbar">
      <table class="w-full text-left border-collapse">
        <thead>
          <tr class="sticky top-0 z-10 border-b border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300">
            <th class="py-2.5 px-2.5">${projSortHeader('projNo', '計畫編號／名稱')}</th>
            <th class="py-2.5 px-2">${projSortHeader('pmName', '主辦')}</th>
            <th class="py-2.5 px-2 text-right">${projSortHeader('headcount', '人數', true)}</th>
            <th class="py-2.5 px-2 text-right">${projSortHeader('A', '部門服務費', true)}</th>
            <th class="py-2.5 px-2 text-right">${projSortHeader('M', '認列進度', true)}</th>
            <th class="py-2.5 px-2 text-right">${projSortHeader('F', '年度認列', true)}</th>
            <th class="py-2.5 px-2 text-right">${projSortHeader('yearTotalCost', '年度成本', true)}</th>
            <th class="py-2.5 px-2 text-right">${projSortHeader('K', '年度達成值', true)}</th>
            <th class="py-2.5 px-2 text-right">${projSortHeader('cumK', '累積達成值', true)}</th>
            <th class="py-2.5 px-2 text-right whitespace-nowrap">${projSortHeader('momProfitDiff', '前月達成差', true)}</th>
            <th class="py-2.5 px-2 text-right">${projSortHeader('L', '人均獲利', true)}</th>
            <th class="py-2.5 px-3">${projSortHeader('bottleneck', '認列瓶頸')}</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-stone-100 dark:divide-stone-800">
          ${rowsHtml}
        </tbody>
      </table>
    </div>
  `;

  syncProjectChatContext();
  if (selectedProjNo) {
    const found = cachedProjects.find(p => p.projNo === selectedProjNo);
    if (found) renderProjectDetailPanel(found);
  }
}

function renderProgressBar(label, pctRatio, colorClass) {
  const pct = Math.max(0, Math.min(100, (Number(pctRatio) || 0) * 100));
  return `
    <div class="space-y-1">
      <div class="flex items-center justify-between text-[0.8125rem]">
        <span class="text-stone-600 dark:text-stone-300">${escapeHtml(label)}</span>
        <span class="font-mono font-semibold text-stone-800 dark:text-stone-100">${pct.toFixed(2)}%</span>
      </div>
      <div class="w-full h-2 rounded-full bg-stone-100 dark:bg-stone-800 overflow-hidden">
        <div class="h-full ${colorClass} rounded-full transition-all" style="width:${pct}%"></div>
      </div>
    </div>
  `;
}

function renderProjectDetailPanel(proj) {
  selectedProjNo = proj.projNo;
  const panel = document.getElementById('project-detail-panel');
  if (!panel) return;
  panel.classList.remove('hidden');

  const isAdmin = appState.projectAccess?.role === 'admin';
  const calc = calculateBR208(proj, cachedSettings);
  const uncollected = Math.max(0, calc.J - (Number(proj.cumCollectedAmount) || 0));

  const est03 = Number(proj.outsourcingEst03) || 0;
  const paid03 = Number(proj.outsourcingPaid03) || 0;
  const est08 = Number(proj.outsourcingEst08) || 0;
  const paid08 = Number(proj.outsourcingPaid08) || 0;
  const paidPct03 = est03 > 0 ? ((paid03 / est03) * 100).toFixed(2) : null;
  const paidPct08 = est08 > 0 ? ((paid08 / est08) * 100).toFixed(2) : null;

  const isMinN = calc.A > 0 && Math.abs(calc.M_cap - calc.N) < 1e-6;
  const isMinP = calc.A > 0 && !isMinN && Math.abs(calc.M_cap - calc.P) < 1e-6;
  const isMinT = calc.A > 0 && !isMinN && !isMinP && Math.abs(calc.M_cap - calc.T) < 1e-6;

  // 模擬「計畫累計認列收入計算說明」的成本指定進度採計說明
  let costSpecNote = '';
  if (calc.A > 0) {
    if (calc.Q >= 0.85) {
      costSpecNote = `已請款進度 (${formatPct(calc.Q)}) ≧ 85%（依 B300010813 解除 35% 上限），取已請款與原值 20% (${formatPct(calc.S)}) 較大值 → ${formatPct(calc.T)}。`;
    } else if (calc.Q > calc.R) {
      costSpecNote = `已請款 (${formatPct(calc.Q)}) 高於上限 35% (${formatPct(calc.R)})，受 35% 盈餘上限管控 → 取 ${formatPct(calc.T)}。`;
    } else if (calc.Q > calc.S) {
      costSpecNote = `已請款 (${formatPct(calc.Q)}) 介於原值 20% (${formatPct(calc.S)}) 與上限 35% (${formatPct(calc.R)}) 之間 → 取已請款進度 ${formatPct(calc.T)}。`;
    } else {
      costSpecNote = `原值 20% (${formatPct(calc.S)}) 高於已請款 (${formatPct(calc.Q)}) → 取原值「成本指定進度」${formatPct(calc.T)}。`;
    }
  }

  const savedSim = whatIfOverrides.get(proj.projNo);
  const initSimActualPct =
    savedSim?.actualProgress !== undefined
      ? (savedSim.actualProgress * 100).toFixed(2)
      : (proj.actualProgress * 100).toFixed(2);
  const initSimExtraBilled = savedSim?.extraBilled ? String(savedSim.extraBilled / 10000) : '0';
  const initSimExtraPayable = savedSim?.extraPayable ? String(savedSim.extraPayable / 10000) : '0';
  const initSimOut03 = savedSim?.out03Raw ?? '';
  const initSimOut08 = savedSim?.out08Raw ?? '';
  const initSimCustomProg =
    savedSim?.customRecognizedProgress !== undefined && savedSim?.customRecognizedProgress !== null
      ? (savedSim.customRecognizedProgress * 100).toFixed(2)
      : '';

  // 主辦下拉選單（營運管理組本組同仁）
  const matchedMember = cachedUnitMembers.find(
    m =>
      (proj.pmEmail && m.email && m.email.toLowerCase() === proj.pmEmail.toLowerCase()) ||
      (proj.pmName && m.displayName === proj.pmName)
  );
  const pmOptionsHtml = [
    '<option value="">-- 請選擇本組主辦 --</option>',
    ...cachedUnitMembers.map(m => {
      const val = `${m.displayName}||${m.email}`;
      const selected = matchedMember && matchedMember.email === m.email ? 'selected' : '';
      return `<option value="${escapeHtml(val)}" ${selected}>${escapeHtml(m.displayName)}${m.empNo ? ` (${escapeHtml(m.empNo)})` : ''}</option>`;
    }),
    !matchedMember && proj.pmName
      ? `<option value="${escapeHtml(`${proj.pmName}||${proj.pmEmail || ''}`)}" selected>${escapeHtml(proj.pmName)}（原資料）</option>`
      : ''
  ].join('');

  const revenueExpUrl = `https://nts1191.ceci.com.tw/Application/PJM/ComprehensiveData/PrjPortal/NET/PrjPortal/Pages/ProjRevenueExp.aspx?ProjNo=${encodeURIComponent(proj.projNo)}&DeptCode=IS`;

  panel.innerHTML = `
    <div class="surface-card p-4 sm:p-5 flex flex-col gap-4">
      <div class="flex flex-wrap items-start justify-between gap-3 border-b border-stone-200 dark:border-stone-800 pb-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2 py-0.5 rounded-md bg-brand-50 dark:bg-brand-900/50 text-brand-700 dark:text-brand-400 font-mono text-sm font-bold">${escapeHtml(proj.projNo)}</span>
            <h3 class="font-semibold text-sm text-stone-900 dark:text-stone-100">${escapeHtml(proj.projName || '未命名計畫')}</h3>
            <span class="px-2 py-0.5 rounded-md text-xs font-semibold ${calc.bottleneck.cls}">${escapeHtml(calc.bottleneck.label)}</span>
          </div>
          <p class="text-[0.8125rem] text-stone-600 dark:text-stone-300 mt-1">
            主辦：${escapeHtml(proj.pmName || '未設定')} ｜ 資料年月：${escapeHtml(proj.dataYm || '尚未同步')} ｜ 最後更新：${proj.updatedAt ? formatRocDateTime(proj.updatedAt, { includeSeconds: true }) : '尚未更新'}
          </p>
        </div>
        <div class="flex items-center gap-2">
          <a href="${revenueExpUrl}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 text-[0.8125rem] text-brand-700 dark:text-brand-400 hover:bg-brand-50 dark:hover:bg-brand-900/30 transition inline-flex items-center gap-1" title="開啟公司內網「計畫累計認列收入計算說明」核對">
            <span>官方計算說明</span>
            <i class="ph ph-arrow-square-out"></i>
          </a>
          <button type="button" id="btn-close-project-detail" class="px-2.5 py-1 rounded-md border border-stone-200 dark:border-stone-700 text-sm text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800 transition">關閉明細</button>
        </div>
      </div>

      <!-- Progress & BR208 Formula Breakdown -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="p-3.5 rounded-lg bg-stone-50/80 dark:bg-stone-800/40 border border-stone-200/80 dark:border-stone-800 space-y-2.5">
          <div class="text-sm font-semibold text-stone-800 dark:text-stone-100">核心進度與收款概況</div>
          ${renderProgressBar('實際計畫進度 (N)', calc.N, 'bg-brand-600')}
          ${renderProgressBar(calc.hasCustom ? '目前實際認列進度（MIS 各類進度最新月）' : '目前認列進度（暫採上限）', calc.M, 'bg-emerald-600')}
          ${renderProgressBar(`BR208 可認列上限 (M_cap${calc.M_cap > calc.M ? `，尚有 +${formatPct(calc.M_cap - calc.M)} 空間` : ''})`, calc.M_cap, 'bg-emerald-400')}
          ${renderProgressBar('累計成本進度（含委外應付）', calc.costProgress, 'bg-sky-500')}
          ${renderProgressBar('累計已請款進度 (Q)', calc.Q, 'bg-amber-500')}
          <div class="grid grid-cols-3 gap-2 pt-2 border-t border-stone-200/70 dark:border-stone-700 text-[0.8125rem]">
            <div>
              <div class="text-stone-600 dark:text-stone-300">累計已請款</div>
              <div class="font-mono font-semibold text-stone-800 dark:text-stone-100">${formatWan(calc.J)}</div>
            </div>
            <div>
              <div class="text-stone-600 dark:text-stone-300">累計已收款</div>
              <div class="font-mono font-semibold text-emerald-700 dark:text-emerald-400">${formatWan(proj.cumCollectedAmount)}</div>
            </div>
            <div>
              <div class="text-stone-600 dark:text-stone-300">應收未收款</div>
              <div class="font-mono font-semibold text-amber-700 dark:text-amber-400">${formatWan(uncollected)}</div>
            </div>
          </div>
        </div>

        <div class="p-3.5 rounded-lg bg-stone-50/80 dark:bg-stone-800/40 border border-stone-200/80 dark:border-stone-800 space-y-2.5">
          <div class="text-sm font-semibold text-stone-800 dark:text-stone-100">BR208 認列上限三關比對（取最小值）</div>
          <div class="grid grid-cols-3 gap-2 text-center">
            <div class="p-2.5 rounded-lg transition ${isMinN ? 'bg-emerald-100/90 dark:bg-emerald-900/50 border-2 border-emerald-500 shadow-sm' : 'bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700'}">
              <div class="text-xs ${isMinN ? 'text-emerald-800 dark:text-emerald-200 font-semibold' : 'text-stone-600'}">1. 實際計畫進度 N</div>
              <div class="font-mono font-bold text-sm mt-0.5 ${isMinN ? 'text-emerald-900 dark:text-emerald-100' : 'text-stone-900 dark:text-stone-100'}">${formatPct(calc.N)}</div>
              ${isMinN ? '<span class="inline-block mt-1 px-1.5 py-0.5 rounded bg-emerald-600 text-white text-xs font-semibold">★ 最小值（上限）</span>' : '<span class="inline-block mt-1 text-xs text-transparent select-none">-</span>'}
            </div>
            <div class="p-2.5 rounded-lg transition ${isMinP ? 'bg-amber-100/90 dark:bg-amber-900/50 border-2 border-amber-500 shadow-sm' : 'bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700'}">
              <div class="text-xs ${isMinP ? 'text-amber-900 dark:text-amber-200 font-semibold' : 'text-stone-600'}">2. 請款+容許差異 P</div>
              <div class="font-mono font-bold text-sm mt-0.5 ${isMinP ? 'text-amber-950 dark:text-amber-100' : 'text-stone-900 dark:text-stone-100'}">${formatPct(calc.P)}</div>
              ${isMinP ? '<span class="inline-block mt-1 px-1.5 py-0.5 rounded bg-amber-600 text-white text-xs font-semibold">★ 最小值（瓶頸）</span>' : '<span class="inline-block mt-1 text-xs text-transparent select-none">-</span>'}
            </div>
            <div class="p-2.5 rounded-lg transition ${isMinT ? 'bg-sky-100/90 dark:bg-sky-900/50 border-2 border-sky-500 shadow-sm' : 'bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700'}">
              <div class="text-xs ${isMinT ? 'text-sky-900 dark:text-sky-200 font-semibold' : 'text-stone-600'}">3. 成本指定進度 T</div>
              <div class="font-mono font-bold text-sm mt-0.5 ${isMinT ? 'text-sky-950 dark:text-sky-100' : 'text-stone-900 dark:text-stone-100'}">${formatPct(calc.T)}</div>
              ${isMinT ? '<span class="inline-block mt-1 px-1.5 py-0.5 rounded bg-sky-600 text-white text-xs font-semibold">★ 最小值（瓶頸）</span>' : '<span class="inline-block mt-1 text-xs text-transparent select-none">-</span>'}
            </div>
          </div>
          ${costSpecNote ? `<div class="text-[0.8125rem] text-sky-800 dark:text-sky-300 bg-sky-50/70 dark:bg-sky-950/30 px-2.5 py-1.5 rounded border border-sky-200/70 dark:border-sky-800/50">※ 成本指定進度採計：${escapeHtml(costSpecNote)}</div>` : ''}
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 space-y-1 pt-0.5">
            <div>・可容許差異 (O)：<span class="font-mono">${formatPct(calc.O)}</span>（≤2.5 億為 20%，超過 2.5 億固定 5,000 萬）</div>
            <div>・成本指定原值 (20%)：<span class="font-mono">${formatPct(calc.S)}</span> ｜ 上限 (${Math.round(calc.profitCap * 100)}%)：<span class="font-mono">${formatPct(calc.R)}</span></div>
            <div>・委外預估結算：<span class="font-mono">${formatWan(proj.outsourcingEstSettlement)}</span> ｜ 委外已付：<span class="font-mono">${formatWan(proj.outsourcingPaid)}</span> ｜ 帳上委外應付：<span class="font-mono">${formatWan(proj.outsourcingPayable)}</span></div>
            ${
              est03 > 0 || est08 > 0
                ? `<div class="pl-3 text-xs text-stone-600 dark:text-stone-300">└ 03 委辦：預估結算 <span class="font-mono">${formatMoney(est03)}</span> / 已付 <span class="font-mono">${formatMoney(paid03)}</span> ｜ 08 勞務：預估結算 <span class="font-mono">${formatMoney(est08)}</span> / 已付 <span class="font-mono">${formatMoney(paid08)}</span></div>`
                : ''
            }
          </div>
        </div>
      </div>

      <!-- What-If Simulator -->
      <div class="p-3.5 rounded-lg bg-brand-50/40 dark:bg-brand-900/15 border border-brand-200/80 dark:border-brand-800/60 space-y-3">
        <div class="flex items-center justify-between flex-wrap gap-2">
          <span class="text-sm font-semibold text-brand-900 dark:text-brand-200 flex items-center gap-1.5">
            <i class="ph-bold ph-sliders text-brand-600 dark:text-brand-400"></i>
            What-if 情境模擬試算（不更動資料庫，即時看結果）
          </span>
          <div class="flex items-center gap-2">
            ${
              savedSim
                ? `<button type="button" id="btn-clear-whatif-proj" class="px-2.5 py-1 rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 hover:bg-amber-100 text-[0.8125rem] font-medium transition">取消本案試算</button>`
                : ''
            }
            <button type="button" id="btn-apply-whatif-team" class="px-2.5 py-1 rounded-md bg-brand-600 hover:bg-brand-700 text-white text-[0.8125rem] font-semibold transition flex items-center gap-1" title="暫時套用到上方全組總表與 KPI 試算（不寫入資料庫）">
              <i class="ph-bold ph-flask"></i>
              <span>${savedSim ? '更新整組試算' : '套用至整組試算（僅檢視）'}</span>
            </button>
            <button type="button" id="btn-reset-whatif" class="text-[0.8125rem] text-brand-700 dark:text-brand-400 hover:underline">重設試算</button>
          </div>
        </div>
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-sm">
          <label class="flex flex-col gap-1">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">假設實際計畫進度（%）</span>
            <input type="number" step="0.01" min="0" max="100" id="whatif-actual-progress" value="${initSimActualPct}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono text-sm" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">假設新增請款金額（萬元）</span>
            <input type="number" step="10" id="whatif-extra-billed" value="${initSimExtraBilled}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono text-sm" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">模擬認列進度（<span id="whatif-cap-label" class="font-mono font-semibold text-brand-700 dark:text-brand-400">上限 ${formatPct(calc.M_cap)}</span>）</span>
            <input type="number" step="0.01" min="0" max="100" id="whatif-custom-progress" value="${initSimCustomProg}" placeholder="留空採試算新上限" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono text-sm" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">03 委辦進度（%${paidPct03 ? `，已付 ${paidPct03}%` : ''}）</span>
            <input type="number" step="0.01" min="0" max="100" id="whatif-out03-pct" value="${escapeHtml(initSimOut03)}" ${est03 <= 0 ? 'disabled' : ''} placeholder="${est03 > 0 ? '填月報03累計進度' : '無 03 委外（請先同步）'}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 disabled:bg-stone-100 dark:disabled:bg-stone-800/60 disabled:text-stone-400 font-mono text-sm" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">08 勞務進度（%${paidPct08 ? `，已付 ${paidPct08}%` : ''}）</span>
            <input type="number" step="0.01" min="0" max="100" id="whatif-out08-pct" value="${escapeHtml(initSimOut08)}" ${est08 <= 0 ? 'disabled' : ''} placeholder="${est08 > 0 ? '填月報08累計進度' : '無 08 勞務（請先同步）'}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 disabled:bg-stone-100 dark:disabled:bg-stone-800/60 disabled:text-stone-400 font-mono text-sm" />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">額外委外應付（萬元，年底暫估）</span>
            <input type="number" step="10" min="0" id="whatif-extra-payable" value="${initSimExtraPayable}" placeholder="0" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 font-mono text-sm" />
          </label>
        </div>
        <div id="whatif-gates-summary" class="text-[0.8125rem] text-stone-600 dark:text-stone-300 bg-white/75 dark:bg-stone-900/60 px-2.5 py-1.5 rounded border border-stone-200/80 dark:border-stone-700/70 font-mono"></div>
        <div id="whatif-outsourcing-summary" class="hidden text-[0.8125rem] text-brand-800 dark:text-brand-300 bg-white/70 dark:bg-stone-900/60 px-2.5 py-1.5 rounded border border-brand-200/70 dark:border-brand-800/50 font-mono"></div>
        <div id="whatif-cap-warning" class="hidden text-[0.8125rem] text-amber-700 dark:text-amber-300 font-medium"></div>
        <div id="whatif-result-strip" class="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-1 text-sm"></div>
      </div>

      <!-- Collapsible Edit Form (Admin-only; Closed by default) -->
      ${
        isAdmin
          ? `
      <details class="rounded-lg bg-white dark:bg-stone-900/70 border border-stone-200 dark:border-stone-800 overflow-hidden">
        <summary class="flex items-center justify-between px-3.5 py-2.5 cursor-pointer select-none hover:bg-stone-50/80 dark:hover:bg-stone-800/40 transition">
          <span class="text-sm font-semibold text-stone-800 dark:text-stone-100 flex items-center gap-1.5">
            <i class="ph-bold ph-caret-down chevron-rotate text-stone-600 dark:text-stone-300 transition-transform"></i>
            更新計畫數據（管理員完整權限）
            <span class="text-xs font-normal text-stone-600 dark:text-stone-300 ml-1">點擊展開編輯</span>
          </span>
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">全組人數上限：${cachedSettings.unitHeadcountLimit} 人</span>
        </summary>
        <form id="project-edit-form" class="p-3.5 pt-3 border-t border-stone-200/80 dark:border-stone-800 space-y-3">
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-sm">
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300 font-medium flex items-center justify-between gap-1">
                <span>本年度計畫人數</span>
                <button type="button" id="btn-fill-single-roster-hc" data-roster-hc="${Number(cachedRosterHeadcounts[String(proj.projNo || '').toUpperCase()] || 0)}" class="text-xs text-brand-700 dark:text-brand-400 hover:underline font-semibold" title="依「權限」名單主要歸屬計畫自動填入人數（仍可手動微調 0.5 人）">名單 ${Number(cachedRosterHeadcounts[String(proj.projNo || '').toUpperCase()] || 0)} 人 · 帶入</button>
              </span>
              <input type="number" step="0.5" min="0" name="headcount" value="${proj.headcount}" class="px-2.5 py-1.5 rounded-md border border-stone-300 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">部門服務費（元）</span>
              <input type="text" inputmode="numeric" data-money-input name="deptServiceFee" value="${formatMoney(proj.deptServiceFee)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">實際計畫進度（%）</span>
              <input type="number" step="0.01" name="actualProgressPct" value="${(proj.actualProgress * 100).toFixed(2)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">最新實際認列進度（%）</span>
              <input type="number" step="0.01" min="0" max="100" name="customRecognizedProgressPct" value="${proj.customRecognizedProgress !== null && proj.customRecognizedProgress !== undefined ? (proj.customRecognizedProgress * 100).toFixed(2) : ''}" placeholder="留空採 BR208 上限" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">至去年累計認列（元）</span>
              <input type="text" inputmode="numeric" data-money-input name="prevYearCumRecognized" value="${formatMoney(proj.prevYearCumRecognized)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">累計實支成本（元）</span>
              <input type="text" inputmode="numeric" data-money-input name="cumActualCost" value="${formatMoney(proj.cumActualCost)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">至去年累計成本（元）</span>
              <input type="text" inputmode="numeric" data-money-input name="prevYearCumCost" value="${formatMoney(proj.prevYearCumCost)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">委外應付暫估（元）</span>
              <input type="text" inputmode="numeric" data-money-input name="outsourcingPayable" value="${formatMoney(proj.outsourcingPayable)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">累計已請款金額（元）</span>
              <input type="text" inputmode="numeric" data-money-input name="cumBilledAmount" value="${formatMoney(proj.cumBilledAmount)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">累計已收款金額（元）</span>
              <input type="text" inputmode="numeric" data-money-input name="cumCollectedAmount" value="${formatMoney(proj.cumCollectedAmount)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">委外預估結算（元）</span>
              <input type="text" inputmode="numeric" data-money-input name="outsourcingEstSettlement" value="${formatMoney(proj.outsourcingEstSettlement)}" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono text-right" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">主辦（連動指派檢視權限）</span>
              <select name="pmSelect" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950">
                ${pmOptionsHtml}
              </select>
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">計畫狀態</span>
              <select name="status" class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950">
                <option value="active" ${proj.status === 'active' ? 'selected' : ''}>進行中</option>
                <option value="archived" ${proj.status === 'archived' ? 'selected' : ''}>已結案</option>
              </select>
            </label>
          </div>

          <label class="flex flex-col gap-1 text-sm">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">執行備註</span>
            <input type="text" name="notes" value="${escapeHtml(proj.notes)}" placeholder="例：9、10月估驗款預計下週請款..." class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950" />
          </label>

          <div class="flex items-center justify-between pt-1">
            <button type="button" id="btn-delete-project" class="px-2.5 py-1.5 rounded-md text-sm text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 transition">刪除此計畫</button>
            <button type="submit" class="px-4 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold transition">儲存更新</button>
          </div>
        </form>
      </details>
          `
          : ''
      }
    </div>
  `;

  const readWhatIfParams = () => {
    const actualProgRaw = (document.getElementById('whatif-actual-progress')?.value || '').trim();
    const actualProgress =
      actualProgRaw !== '' ? Math.max(0, Math.min(100, Number(actualProgRaw) || 0)) / 100 : proj.actualProgress;
    const customProgRaw = (document.getElementById('whatif-custom-progress')?.value || '').trim();
    const customRecognizedProgress = customProgRaw !== '' ? Number(customProgRaw) / 100 : null;
    const extraBilled = (Number(document.getElementById('whatif-extra-billed')?.value) || 0) * 10000;
    const extraPayable = Math.max(0, (Number(document.getElementById('whatif-extra-payable')?.value) || 0) * 10000);
    const out03Raw = (document.getElementById('whatif-out03-pct')?.value || '').trim();
    const out08Raw = (document.getElementById('whatif-out08-pct')?.value || '').trim();
    const hasOutSim = out03Raw !== '' || out08Raw !== '' || extraPayable > 0;
    let overridePayable = null;
    let pay03 = 0;
    let pay08 = 0;
    if (out03Raw !== '' || out08Raw !== '') {
      const p03 = out03Raw !== '' ? Math.max(0, Math.min(100, Number(out03Raw) || 0)) / 100 : 0;
      const p08 = out08Raw !== '' ? Math.max(0, Math.min(100, Number(out08Raw) || 0)) / 100 : 0;
      pay03 = out03Raw !== '' && est03 > 0 ? Math.max(0, Math.round(est03 * p03 - paid03)) : 0;
      pay08 = out08Raw !== '' && est08 > 0 ? Math.max(0, Math.round(est08 * p08 - paid08)) : 0;
      overridePayable = pay03 + pay08;
    }
    return {
      actualProgress,
      extraBilled,
      extraPayable,
      out03Raw,
      out08Raw,
      hasOutSim,
      pay03,
      pay08,
      overridePayable,
      customRecognizedProgress
    };
  };

  const updateWhatIf = () => {
    const p = readWhatIfParams();
    const outSummaryEl = document.getElementById('whatif-outsourcing-summary');
    if (p.hasOutSim) {
      const basePay = p.overridePayable !== null ? p.overridePayable : Number(proj.outsourcingPayable) || 0;
      const totalSimPay = basePay + p.extraPayable;
      const diffPay = totalSimPay - (Number(proj.outsourcingPayable) || 0);
      if (outSummaryEl) {
        const parts = [];
        if (p.out03Raw !== '' && est03 > 0) parts.push(`03 委辦應付 ${formatMoney(p.pay03)} 元`);
        if (p.out08Raw !== '' && est08 > 0) parts.push(`08 勞務應付 ${formatMoney(p.pay08)} 元`);
        if (p.overridePayable === null) parts.push(`原帳上應付 ${formatMoney(proj.outsourcingPayable)} 元`);
        if (p.extraPayable > 0) parts.push(`額外暫估 ${formatMoney(p.extraPayable)} 元`);
        outSummaryEl.textContent = `📌 委外應付換算：${parts.join(' ＋ ') || '0 元'} ＝ 試算總委外應付 ${formatMoney(totalSimPay)} 元（較目前帳上 ${diffPay >= 0 ? '+' : ''}${formatMoney(diffPay)} 元）`;
        outSummaryEl.classList.remove('hidden');
      }
    } else if (outSummaryEl) {
      outSummaryEl.classList.add('hidden');
    }

    const sim = calculateBR208(proj, cachedSettings, {
      isWhatIf: true,
      actualProgress: p.actualProgress,
      customRecognizedProgress: p.customRecognizedProgress,
      extraBilled: p.extraBilled,
      overridePayable: p.overridePayable,
      extraPayable: p.extraPayable
    });

    // 即時更新「模擬認列進度」標題上的動態上限
    const capLabelEl = document.getElementById('whatif-cap-label');
    if (capLabelEl) {
      capLabelEl.textContent = `上限 ${formatPct(sim.M_cap)}`;
    }
    // 即時顯示試算後三關變動與新上限
    const gatesEl = document.getElementById('whatif-gates-summary');
    if (gatesEl) {
      const capDiff = sim.M_cap - calc.M_cap;
      const diffText =
        Math.abs(capDiff) >= 0.00005
          ? `（較原上限 ${capDiff >= 0 ? '+' : ''}${(capDiff * 100).toFixed(2)}%）`
          : '（與原上限相同）';
      const simMinN = sim.A > 0 && Math.abs(sim.M_cap - sim.N) < 1e-6;
      const simMinP = sim.A > 0 && !simMinN && Math.abs(sim.M_cap - sim.P) < 1e-6;
      const simMinT = sim.A > 0 && !simMinN && !simMinP && Math.abs(sim.M_cap - sim.T) < 1e-6;
      gatesEl.innerHTML = `試算三關：<span class="${simMinN ? 'font-bold text-emerald-700 dark:text-emerald-400 underline' : ''}">計畫進度 ${formatPct(sim.N)}</span> ｜ <span class="${simMinP ? 'font-bold text-amber-700 dark:text-amber-400 underline' : ''}">請款+容許 ${formatPct(sim.P)}</span> ｜ <span class="${simMinT ? 'font-bold text-sky-700 dark:text-sky-400 underline' : ''}">成本指定 ${formatPct(sim.T)}</span> → <span class="font-bold text-brand-700 dark:text-brand-400">試算認列上限 ${formatPct(sim.M_cap)}</span> ${diffText}`;
    }

    const warnEl = document.getElementById('whatif-cap-warning');
    if (warnEl) {
      if (sim.customClamped) {
        warnEl.textContent = `⚠ 輸入的認列進度已超過試算後的 BR208 認列上限（${formatPct(sim.M_cap)}），已自動依規定鎖定於上限值計算。`;
        warnEl.classList.remove('hidden');
      } else {
        warnEl.classList.add('hidden');
      }
    }
    const diffK = sim.K - calc.K;
    const strip = document.getElementById('whatif-result-strip');
    if (strip) {
      strip.innerHTML = `
        <div class="p-2 rounded bg-white dark:bg-stone-900 border border-stone-200/80 dark:border-stone-700">
          <div class="text-xs text-stone-600 dark:text-stone-300">採用認列進度 (上限 ${formatPct(sim.M_cap)})</div>
          <div class="font-mono font-bold text-stone-900 dark:text-stone-100">${formatPct(sim.M)}</div>
        </div>
        <div class="p-2 rounded bg-white dark:bg-stone-900 border border-stone-200/80 dark:border-stone-700">
          <div class="text-xs text-stone-600 dark:text-stone-300">試算年度認列</div>
          <div class="font-mono font-bold text-stone-900 dark:text-stone-100" title="NT$ ${formatMoney(sim.F)}">${formatWan(sim.F)}</div>
        </div>
        <div class="p-2 rounded bg-white dark:bg-stone-900 border border-stone-200/80 dark:border-stone-700">
          <div class="text-xs text-stone-600 dark:text-stone-300">試算年度達成值 (${diffK >= 0 ? '+' : ''}${formatWan(diffK)})</div>
          <div class="font-mono font-bold ${sim.K >= 0 ? 'text-brand-700 dark:text-brand-400' : 'text-rose-600'}" title="NT$ ${formatMoney(sim.K)}">${formatWan(sim.K)}</div>
        </div>
        <div class="p-2 rounded bg-white dark:bg-stone-900 border border-stone-200/80 dark:border-stone-700">
          <div class="text-xs text-stone-600 dark:text-stone-300">試算累積達成值</div>
          <div class="font-mono font-bold ${sim.cumK >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600'}" title="NT$ ${formatMoney(sim.cumK)}">${formatWan(sim.cumK)}</div>
        </div>
        <div class="p-2 rounded bg-white dark:bg-stone-900 border border-stone-200/80 dark:border-stone-700">
          <div class="text-xs text-stone-600 dark:text-stone-300">試算人均獲利</div>
          <div class="font-mono font-bold text-stone-900 dark:text-stone-100" title="NT$ ${formatMoney(sim.L)}">${formatWan(sim.L)}</div>
        </div>
      `;
    }
  };
  updateWhatIf();

  ['whatif-actual-progress', 'whatif-extra-billed', 'whatif-extra-payable', 'whatif-out03-pct', 'whatif-out08-pct', 'whatif-custom-progress'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', updateWhatIf);
  });
  document.getElementById('btn-apply-whatif-team')?.addEventListener('click', () => {
    const p = readWhatIfParams();
    whatIfOverrides.set(proj.projNo, {
      actualProgress: p.actualProgress,
      extraBilled: p.extraBilled,
      extraPayable: p.extraPayable,
      out03Raw: p.out03Raw,
      out08Raw: p.out08Raw,
      overridePayable: p.overridePayable,
      customRecognizedProgress: p.customRecognizedProgress
    });
    renderProjectsDashboard();
    showToast(`已將計畫 ${proj.projNo} 試算結果暫時套用至整組總表（僅檢視，未寫入資料庫）`);
  });
  document.getElementById('btn-clear-whatif-proj')?.addEventListener('click', () => {
    whatIfOverrides.delete(proj.projNo);
    renderProjectsDashboard();
    showToast(`已取消計畫 ${proj.projNo} 的整組試算套用`);
  });
  document.getElementById('btn-reset-whatif')?.addEventListener('click', () => {
    const ap = document.getElementById('whatif-actual-progress');
    const cp = document.getElementById('whatif-custom-progress');
    const b = document.getElementById('whatif-extra-billed');
    const ep = document.getElementById('whatif-extra-payable');
    const o3 = document.getElementById('whatif-out03-pct');
    const o8 = document.getElementById('whatif-out08-pct');
    if (ap) ap.value = (proj.actualProgress * 100).toFixed(2);
    if (cp) cp.value = '';
    if (b) b.value = '0';
    if (ep) ep.value = '0';
    if (o3) o3.value = '';
    if (o8) o8.value = '';
    updateWhatIf();
  });

  document.getElementById('btn-close-project-detail')?.addEventListener('click', () => {
    selectedProjNo = null;
    panel.classList.add('hidden');
  });

  panel.querySelectorAll('[data-money-input]').forEach(input => {
    input.addEventListener('focus', () => {
      input.value = String(parseMoneyInput(input.value));
    });
    input.addEventListener('blur', () => {
      input.value = formatMoney(parseMoneyInput(input.value));
    });
  });

  document.getElementById('btn-fill-single-roster-hc')?.addEventListener('click', e => {
    const cnt = Number(e.currentTarget.dataset.rosterHc || 0);
    const form = document.getElementById('project-edit-form');
    if (form?.elements?.headcount) {
      form.elements.headcount.value = String(cnt);
      showToast(`已帶入名單歸屬人數 ${cnt} 人（可微調 0.5 人後按儲存更新）`);
    }
  });

  document.getElementById('project-edit-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const rawCustomPct = String(fd.get('customRecognizedProgressPct') || '').trim();
    const pmSelectVal = String(fd.get('pmSelect') || '');
    const [selectedPmName = '', selectedPmEmail = ''] = pmSelectVal.split('||');
    const payload = {
      headcount: Number(fd.get('headcount') || 0),
      notes: String(fd.get('notes') || ''),
      deptServiceFee: parseMoneyInput(fd.get('deptServiceFee')),
      actualProgress: Number(fd.get('actualProgressPct') || 0) / 100,
      customRecognizedProgress: rawCustomPct === '' ? null : Number(rawCustomPct) / 100,
      prevYearCumRecognized: parseMoneyInput(fd.get('prevYearCumRecognized')),
      cumActualCost: parseMoneyInput(fd.get('cumActualCost')),
      prevYearCumCost: parseMoneyInput(fd.get('prevYearCumCost')),
      outsourcingPayable: parseMoneyInput(fd.get('outsourcingPayable')),
      cumBilledAmount: parseMoneyInput(fd.get('cumBilledAmount')),
      cumCollectedAmount: parseMoneyInput(fd.get('cumCollectedAmount')),
      outsourcingEstSettlement: parseMoneyInput(fd.get('outsourcingEstSettlement')),
      pmName: selectedPmName,
      pmEmail: selectedPmEmail
    };
    if (isAdmin) {
      payload.status = String(fd.get('status') || 'active');
    }

    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/projects/${encodeURIComponent(proj.projNo)}`, {
        method: 'PUT',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '儲存失敗');
        return;
      }
      showToast(
        data?.pmPermissionSynced
          ? `已更新計畫 ${proj.projNo}，並自動指派檢視權限給新主辦 ${selectedPmName}！`
          : `已更新計畫 ${proj.projNo} 資料！`
      );
      await loadProjectsDashboard();
    } catch {
      showToast('儲存失敗，請檢查網路連線');
    }
  });

  document.getElementById('btn-delete-project')?.addEventListener('click', async () => {
    if (!window.confirm(`確定要永久刪除控管計畫 ${proj.projNo} 嗎？若僅結案建議改為「已結案歸檔」。`)) return;
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/projects/${encodeURIComponent(proj.projNo)}`, {
        method: 'DELETE',
        headers: buildAuthHeaders()
      });
      if (res.ok) {
        selectedProjNo = null;
        panel.classList.add('hidden');
        showToast(`已刪除計畫 ${proj.projNo}`);
        await loadProjectsDashboard();
      }
    } catch {
      showToast('刪除失敗');
    }
  });
}

/**
 * 產生 Chrome 書籤小工具（Bookmarklet）：
 * - 透過本機瀏覽器 #sync_proj 橋接導回已登入之公文小老師頁面，攜帶 Cloudflare Zero Trust JWT 安全寫入 D1（100% 免疫內網 CSP）。
 * - 併發擷取各計畫 MIS 報表大幅縮短等待時間；若瀏覽器阻擋自動彈出分頁，保留右上角提示框並提供可點擊按鈕完成寫入。
 */
export function buildMisSyncBookmarkletCode() {
  const activeNos = cachedProjects.filter(p => p.status === 'active').map(p => p.projNo);
  const fallbackTargets = activeNos.length > 0 ? activeNos : ['13120', '14124', '15091', '15138', '16937', '16938'];
  const appOrigin = window.location.origin;

  const prevRocDec = `${new Date().getFullYear() - 1911 - 1}/12`;
  const script = `(async()=>{if(!location.hostname.includes('ceci.com.tw')){alert('請先開啟公司內網 ona.ceci.com.tw（例如計畫名單頁）再點擊此書籤！');return;}const box=document.createElement('div');box.style.cssText='position:fixed;top:16px;right:16px;z-index:999999;background:#141413;color:#f4f3ee;padding:14px 18px;border-radius:10px;font:13px/1.6 sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);max-width:380px;border:1px solid #34d399;';box.textContent='正在擷取控管計畫資料...';document.body.appendChild(box);const num=s=>Number(String(s||'').replace(/[^0-9.-]/g,''))||0;const txt=u=>fetch(u,{credentials:'include'}).then(r=>r.text()).catch(()=>'');const openTarget=(url,doneMsg,blockMsg,btnText)=>{const w=window.open(url,'_blank');if(w&&!w.closed){box.textContent=doneMsg;setTimeout(()=>box.remove(),4000);return;}box.style.border='1px solid #f59e0b';box.textContent='';const p=document.createElement('div');p.textContent=blockMsg;p.style.marginBottom='10px';const row=document.createElement('div');row.style.cssText='display:flex;gap:8px;align-items:center;flex-wrap:wrap;';const a=document.createElement('a');a.href=url;a.target='_blank';a.rel='noopener';a.textContent=btnText;a.style.cssText='background:#10b981;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-weight:600;display:inline-block;';a.addEventListener('click',()=>setTimeout(()=>box.remove(),800));const btn=document.createElement('button');btn.type='button';btn.textContent='關閉';btn.style.cssText='background:#292524;color:#e7e5e4;border:1px solid #57534e;padding:6px 10px;border-radius:6px;cursor:pointer;';btn.addEventListener('click',()=>box.remove());row.appendChild(a);row.appendChild(btn);box.appendChild(p);box.appendChild(row);};const list=${JSON.stringify(fallbackTargets)};let done=0;const out=await Promise.all(list.map(async no=>{const item={projNo:no};const [t1,t2,t3,t4]=await Promise.all([txt('/Application/PJM/IncomeAndCost/ProjIncomeAndCost/ProjectCost/Index?ProjNo='+no),txt('/Application/PJM/IncomeAndCost/ProjIncomeAndCost/ProjectIncome/Index?ProjNo='+no),txt('/Application/FNE/Outsourcing/OutsourcingPayment.aspx?strPjNo='+no+'IS'),txt('/SheetLayout/ProjMonthlyRpt/ProgressesView.aspx?ProjNo='+no+'&DeptCode=IS')]);if(t1){try{const mName=t1.match(new RegExp('計畫[：:]\\\\s*'+no+'\\\\s+([^<\\r\\n]+)'));if(mName)item.projName=mName[1].trim();const mFee=t1.match(/服務費[：:]\\s*([\\d,]+)/);if(mFee)item.deptServiceFee=num(mFee[1]);const mCol=t1.match(/已收款[^：:]*[：:]\\s*([\\d,]+)/);if(mCol)item.cumCollectedAmount=num(mCol[1]);const mPm=t1.match(/主辦工程師[：:]\\s*([^<\\s]+)/);if(mPm)item.pmName=mPm[1].trim();const mPay=t1.match(/委外應付成本([\\d,]+)元/);if(mPay)item.outsourcingPayable=num(mPay[1]);const d1=new DOMParser().parseFromString(t1,'text/html');d1.querySelectorAll('tr').forEach(tr=>{const c=[...tr.querySelectorAll('td,th')].map(x=>x.textContent.trim());if(c[0]==='總計'){item.cumActualCost=num(c[4]);item.budgetAmount=num(c[6]);const p=num(c[8]);if(p>0)item.actualProgress=p/100;}else if(c[0]&&c[0].includes('人員薪資')&&!c[0].includes('業務推廣')){item.costSalary=num(c[4]);}else if(c[0]&&c[0].includes('配合工作費')){item.costSupport=num(c[4]);}else if(c[0]==='間接成本'){item.costIndirect=num(c[4]);}});}catch(e){}}if(t2){try{const d2=new DOMParser().parseFromString(t2,'text/html');d2.querySelectorAll('tr').forEach(tr=>{const c=[...tr.querySelectorAll('td,th')].map(x=>x.textContent.trim());if(c[0]==='合計'&&!item.cumBilledAmount){item.cumBilledAmount=num(c[2]);if(num(c[5])>0)item.cumCollectedAmount=num(c[5]);}});}catch(e){}}if(t3){try{const d3=new DOMParser().parseFromString(t3,'text/html');let est=0,paid=0,est03=0,paid03=0,est08=0,paid08=0;d3.querySelectorAll('tr').forEach(tr=>{const c=[...tr.querySelectorAll('td')].map(x=>x.textContent.trim());if(c.length===6&&/^[\\d,]+$/.test(c[3]||'')){const eVal=num(c[3]),pVal=num(c[4]);est+=eVal;paid+=pVal;const lbl=c[0]||'';if(lbl.startsWith('03')&&!lbl.includes('派遣')){est03+=eVal;paid03+=pVal;}else if(lbl.startsWith('08')&&!lbl.includes('定期')&&!lbl.includes('顧問')&&!lbl.includes('工讀')){est08+=eVal;paid08+=pVal;}}});if(est>0)item.outsourcingEstSettlement=est;if(paid>0)item.outsourcingPaid=paid;item.outsourcingEst03=est03;item.outsourcingPaid03=paid03;item.outsourcingEst08=est08;item.outsourcingPaid08=paid08;}catch(e){}}if(t4){try{const d4=new DOMParser().parseFromString(t4,'text/html');let feeRef=item.deptServiceFee||0;const costBase=item.budgetAmount||feeRef;const ymMap={};d4.querySelectorAll('tr').forEach(tr=>{const c=[...tr.querySelectorAll('td')].map(x=>x.textContent.trim());const ym=(c[0]||'').replace(/\\s+/g,'');if(c.length>=8&&/^\\d{3}\\/\\d{2}$/.test(ym)){const off=(c.length===12||c.length===8)?0:1;if(off===1&&num(c[1])>1000)feeRef=num(c[1]);const recPct=num(c[1+off]);const actPct=num(c[3+off]);const costPct=num(c[7+off]);ymMap[ym]={recPct,actPct,costPct,fee:feeRef};if(recPct>0)item.customRecognizedProgress=recPct/100;if(actPct>0||recPct>0||costPct>0)item.dataYm=ym;if(ym==='${prevRocDec}'){if(recPct>0&&feeRef>0)item.prevYearCumRecognized=Math.round(feeRef*(recPct/100));if(costPct>0&&(costBase||feeRef)>0)item.prevYearCumCost=Math.round((costBase||feeRef)*(costPct/100));}}});const ymKeys=Object.keys(ymMap).filter(ym=>(!item.dataYm||ym<=item.dataYm)&&(ymMap[ym].recPct>0||ymMap[ym].actPct>0||ymMap[ym].costPct>0)).sort().reverse().slice(0,24);if(ymKeys.length>0){item.monthlyHistory=ymKeys.map(ym=>({ym,recPct:ymMap[ym].recPct,actPct:ymMap[ym].actPct,costPct:ymMap[ym].costPct,fee:ymMap[ym].fee||feeRef||0}));}if(item.dataYm&&feeRef>0){const pts=item.dataYm.split('/');const py=Number(pts[0])-1;const p2=Number(pts[0])-2;const prevSame=py+'/'+pts[1];const prev2Dec=p2+'/12';item.prevYearSameMonthYm=prevSame;if(ymMap[prevSame]){const bRec=(ymMap[prev2Dec]&&ymMap[prev2Dec].recPct)||0;const bCost=(ymMap[prev2Dec]&&ymMap[prev2Dec].costPct)||0;const yRec=feeRef*((ymMap[prevSame].recPct-bRec)/100);const yCost=(costBase||feeRef)*((ymMap[prevSame].costPct-bCost)/100);item.prevYearSameMonthProfit=Math.round(yRec-yCost);}else{item.prevYearSameMonthProfit=0;}}}catch(e){}}done++;box.textContent='正在擷取控管計畫 ('+done+'/'+list.length+')...';return item;}));const b64=btoa(unescape(encodeURIComponent(JSON.stringify({projects:out}))));const targetUrl='${appOrigin}/#sync_proj='+encodeURIComponent(b64);openTarget(targetUrl,'已擷取 '+out.length+' 個計畫（含歷月進度），正在自動開啟公文小老師安全寫入...','已擷取 '+out.length+' 個計畫，但瀏覽器阻擋了自動開啟分頁，請點擊下方按鈕完成安全寫入：','前往公文小老師完成寫入 ↗');})();`;

  return `javascript:${encodeURIComponent(script)}`;
}

/**
 * 接收來自書籤 #sync_proj 橋接的計畫資料並自動寫入雲端 D1
 */
export async function handleIncomingProjectSyncHash(b64Payload) {
  await resolveCurrentUserIdentity();
  try {
    const jsonStr = decodeURIComponent(escape(atob(decodeURIComponent(b64Payload))));
    const parsed = JSON.parse(jsonStr);
    const list = Array.isArray(parsed?.projects) ? parsed.projects : [];
    if (list.length === 0) return false;

    showToast(`正在將 MIS 擷取的 ${list.length} 個計畫寫入雲端資料庫...`);
    const res = await fetch(`${PROXY_BASE_URL}/api/projects/sync`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ projects: list })
    });
    const data = await res.json();
    if (res.ok) {
      showToast(`MIS 計畫同步完成！已更新 ${data.count} 個計畫`);
      return true;
    }
    showToast(`計畫同步失敗：${data?.error || res.status}`);
  } catch (err) {
    console.error('Project hash sync error:', err);
    showToast('解析同步資料失敗，請重試');
  }
  return false;
}

function exportProjectsCsv() {
  if (cachedProjects.length === 0) {
    showToast('目前無計畫資料可匯出');
    return;
  }
  const headers = [
    '計畫編號',
    '計畫名稱',
    '主辦',
    '人數',
    '部門服務費',
    '實際計畫進度(%)',
    '認列進度(%)',
    '年度認列金額',
    '年度實耗成本',
    '累計已請款',
    '年度達成值',
    '累積達成值',
    '前月達成差',
    '年度人均獲利',
    '認列瓶頸',
    '備註'
  ];
  const rows = cachedProjects.map(p => {
    const c = calculateBR208(p, cachedSettings);
    const mom = computeMomProfit(p, c);
    return [
      p.projNo,
      p.projName,
      p.pmName,
      p.headcount,
      Math.round(c.A),
      (c.N * 100).toFixed(2),
      (c.M * 100).toFixed(2),
      Math.round(c.F),
      Math.round(c.yearTotalCost),
      Math.round(c.J),
      Math.round(c.K),
      Math.round(c.cumK),
      mom.hasPrev ? Math.round(mom.diff) : '',
      Math.round(c.L),
      c.bottleneck.label,
      p.notes
    ]
      .map(v => `"${String(v ?? '').replace(/"/g, '""')}"`)
      .join(',');
  });
  const csv = `\ufeff${headers.join(',')}\n${rows.join('\n')}`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const rocToday = formatRocDate(todayIsoTw()).replaceAll('/', '-');
  a.download = `營運管理組計畫執行概況_${rocToday}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast('已匯出計畫執行概況 CSV（可直接以 Excel 開啟）！');
}

function formatSafeChatText(rawText) {
  const escaped = escapeHtml(String(rawText || ''));
  return escaped
    .replace(/\*\*(.+?)\*\*/g, '<strong class="font-semibold text-stone-900 dark:text-stone-50">$1</strong>')
    .replace(/\n/g, '<br />');
}

function syncProjectChatContext() {
  const selectEl = document.getElementById('project-chat-focus-select');
  const focusBar = document.getElementById('project-chat-focus-bar');

  if (selectEl) {
    const validNos = new Set(cachedProjects.map(p => p.projNo));
    if (projectChatFocusProjNo && !validNos.has(projectChatFocusProjNo)) {
      projectChatFocusProjNo = '';
    }
    if (cachedProjects.length <= 1) {
      projectChatFocusProjNo = cachedProjects[0]?.projNo || '';
      if (focusBar) focusBar.classList.add('hidden');
    } else {
      if (focusBar) focusBar.classList.remove('hidden');
      selectEl.innerHTML = [
        `<option value="">全部計畫（${cachedProjects.length} 案）</option>`,
        ...cachedProjects.map(
          p => `<option value="${escapeHtml(p.projNo)}">${escapeHtml(p.projNo)} ${escapeHtml((p.projName || '').slice(0, 18))}</option>`
        )
      ].join('');
      selectEl.value = projectChatFocusProjNo;
    }
  }

  renderProjectChatMessages();
}

function renderProjectChatMessages() {
  const listEl = document.getElementById('project-chat-messages');
  if (!listEl) return;

  if (projectChatHistory.length === 0 && !projectChatBusy) {
    const isAdmin = appState.projectAccess?.role === 'admin';
    const viewerName = String(appState.projectAccess?.displayName || '').trim();
    listEl.innerHTML = `
      <div class="p-3 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/25 border border-emerald-200/70 dark:border-emerald-800/60 text-[0.8125rem] text-stone-700 dark:text-stone-300 leading-relaxed space-y-1.5">
        <div class="font-semibold text-emerald-900 dark:text-emerald-200">👋 ${viewerName ? `${escapeHtml(viewerName)} 您好` : '您好'}，我是計畫執行 AI 問答助手</div>
        <p>${isAdmin ? '您可以詢問任一控管計畫的執行數字、前月達成差原因，或進行全組跨案比較。' : '系統已依您的登入身分鎖定授權範圍，僅會根據您負責的計畫數據回覆，無法查詢其他計畫。'}</p>
        <p class="text-xs text-stone-600 dark:text-stone-400">可直接輸入例如：「為什麼本月達成值與前月有差異？」、「再請款 500 萬能多認列多少？」</p>
      </div>
    `;
    return;
  }

  const bubbles = projectChatHistory
    .map(msg => {
      if (msg.role === 'user') {
        return `
          <div class="flex justify-end">
            <div class="max-w-[85%] px-3 py-2 rounded-2xl rounded-tr-sm bg-brand-600 text-white text-[0.8125rem] leading-relaxed whitespace-pre-wrap">${escapeHtml(msg.text)}</div>
          </div>
        `;
      }
      const badge = msg.meta
        ? `<div class="mt-1.5 text-[0.6875rem] text-stone-500 dark:text-stone-400 font-mono">${escapeHtml(msg.meta)}</div>`
        : '';
      return `
        <div class="flex justify-start">
          <div class="max-w-[92%] px-3 py-2 rounded-2xl rounded-tl-sm bg-stone-100 dark:bg-stone-800/90 border border-stone-200/70 dark:border-stone-700 text-stone-800 dark:text-stone-100 text-[0.8125rem] leading-relaxed">
            <div>${formatSafeChatText(msg.text)}</div>
            ${badge}
          </div>
        </div>
      `;
    })
    .join('');

  const loadingHtml = projectChatBusy
    ? `
      <div class="flex justify-start">
        <div class="px-3 py-2 rounded-2xl rounded-tl-sm bg-stone-100 dark:bg-stone-800 border border-stone-200/70 dark:border-stone-700 text-xs text-stone-600 dark:text-stone-300">
          正在分析授權計畫數據與 BR208 公式...
        </div>
      </div>
    `
    : '';

  listEl.innerHTML = bubbles + loadingHtml;
  listEl.scrollTop = listEl.scrollHeight;
}

async function sendProjectChatMessage(rawQuestion) {
  const question = String(rawQuestion || '').trim();
  if (!question || projectChatBusy) return;

  const inputEl = document.getElementById('project-chat-input');
  const sendBtn = document.getElementById('btn-send-project-chat');
  const historyPayload = projectChatHistory
    .slice(-6)
    .map(m => ({ role: m.role, text: m.text }));

  projectChatHistory.push({ role: 'user', text: question });
  projectChatBusy = true;
  if (inputEl) inputEl.value = '';
  if (inputEl) inputEl.disabled = true;
  if (sendBtn) sendBtn.disabled = true;
  renderProjectChatMessages();

  try {
    const model = document.getElementById('model-selector')?.value || 'gemini-3.5-flash-lite';
    const res = await fetch(`${PROXY_BASE_URL}/api/projects/chat`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        question,
        focusProjNo: projectChatFocusProjNo,
        history: historyPayload,
        model
      })
    });
    const data = await res.json();
    if (!res.ok) {
      projectChatHistory.push({
        role: 'model',
        text: data?.error || `查詢失敗（${res.status}），請稍後再試。`,
        meta: '系統提示'
      });
    } else {
      const metaLabel = data.usedModel === 'policy-guard'
        ? '權限守衛攔截（未呼叫 AI）'
        : `模型：${data.usedModel || model}`;
      projectChatHistory.push({
        role: 'model',
        text: data.answer || '未取得回覆內容',
        meta: metaLabel
      });
    }
  } catch {
    projectChatHistory.push({
      role: 'model',
      text: '連線異常，無法取得 AI 回覆，請稍後重試。',
      meta: '系統提示'
    });
  } finally {
    projectChatBusy = false;
    if (inputEl) inputEl.disabled = false;
    if (sendBtn) sendBtn.disabled = false;
    renderProjectChatMessages();
    inputEl?.focus();
  }
}

export function bindProjectsEvents() {
  document.getElementById('projects-dashboard-body')?.addEventListener('click', e => {
    const sortBtn = e.target.closest('[data-sort-proj]');
    if (sortBtn) {
      const col = sortBtn.dataset.sortProj;
      if (projSortCol === col) {
        projSortDir = projSortDir === 'asc' ? 'desc' : 'asc';
      } else {
        projSortCol = col;
        projSortDir = col === 'momProfitDiff' ? 'desc' : 'asc';
      }
      renderProjectsDashboard();
      return;
    }

    const row = e.target.closest('[data-open-project]');
    if (!row) return;
    const proj = cachedProjects.find(p => p.projNo === row.dataset.openProject);
    if (proj) {
      selectedProjNo = proj.projNo;
      const drawer = document.getElementById('project-chat-drawer');
      if (drawer && !drawer.classList.contains('hidden')) {
        projectChatFocusProjNo = proj.projNo;
      }
      renderProjectsDashboard();
      const panel = document.getElementById('project-detail-panel');
      panel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  });

  // Project AI Chat Drawer controls
  const chatDrawer = document.getElementById('project-chat-drawer');
  const openChatDrawer = () => {
    if (!chatDrawer) return;
    chatDrawer.classList.remove('hidden');
    syncProjectChatContext();
    document.getElementById('project-chat-input')?.focus();
  };
  const closeChatDrawer = () => chatDrawer?.classList.add('hidden');
  document.getElementById('btn-open-project-chat')?.addEventListener('click', openChatDrawer);
  document.getElementById('fab-project-chat')?.addEventListener('click', openChatDrawer);
  document.getElementById('btn-close-project-chat')?.addEventListener('click', closeChatDrawer);
  document.getElementById('btn-clear-project-chat')?.addEventListener('click', () => {
    projectChatHistory = [];
    renderProjectChatMessages();
  });
  document.getElementById('project-chat-focus-select')?.addEventListener('change', e => {
    projectChatFocusProjNo = String(e.target.value || '').trim();
  });
  document.getElementById('form-project-chat')?.addEventListener('submit', e => {
    e.preventDefault();
    sendProjectChatMessage(document.getElementById('project-chat-input')?.value || '');
  });
  const projChatInput = document.getElementById('project-chat-input');
  if (projChatInput) {
    let isProjImeComposing = false;
    let lastProjImeEndAt = 0;
    projChatInput.addEventListener('compositionstart', () => {
      isProjImeComposing = true;
    });
    projChatInput.addEventListener('compositionend', () => {
      isProjImeComposing = false;
      lastProjImeEndAt = Date.now();
    });
    projChatInput.addEventListener('keydown', e => {
      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.isComposing &&
        !isProjImeComposing &&
        e.keyCode !== 229 &&
        Date.now() - lastProjImeEndAt >= 120
      ) {
        e.preventDefault();
        sendProjectChatMessage(e.target.value || '');
      }
    });
  }

  // 切回瀏覽器分頁時自動靜默刷新最新同步數據（免 Ctrl + F5）
  window.addEventListener('focus', () => {
    const ws = document.getElementById('projects-workspace');
    if (ws && !ws.classList.contains('hidden')) {
      loadProjectsDashboard();
    }
  });

  document.getElementById('btn-refresh-projects')?.addEventListener('click', () => {
    loadProjectsDashboard();
    showToast('已重新載入最新計畫數據');
  });

  document.getElementById('toggle-archived-projects')?.addEventListener('change', e => {
    showArchivedProjects = Boolean(e.target.checked);
    loadProjectsDashboard();
  });

  document.getElementById('btn-export-projects-csv')?.addEventListener('click', exportProjectsCsv);

  document.getElementById('btn-apply-roster-headcounts')?.addEventListener('click', async () => {
    const activeWithRoster = cachedProjects.filter(
      p => p.status === 'active' && Number(cachedRosterHeadcounts[String(p.projNo || '').toUpperCase()] || 0) > 0
    );
    if (activeWithRoster.length === 0) {
      showToast('尚未於「權限」分頁設定同仁的主要歸屬計畫，請先設定後再一鍵帶入');
      return;
    }
    const previewLines = activeWithRoster.map(
      p => `• ${p.projNo}：${p.headcount} 人 → ${cachedRosterHeadcounts[String(p.projNo || '').toUpperCase()]} 人`
    );
    if (!window.confirm(`確定依「權限」名單主要歸屬計畫，批次更新以下計畫人數嗎？\n\n${previewLines.join('\n')}\n\n（未設定歸屬名單之計畫維持原人數；更新後仍可手動微調 0.5 人）`)) {
      return;
    }
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/projects/apply-roster-headcounts`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '批次帶入人數失敗');
        return;
      }
      showToast(`已依權限名單更新 ${data.updatedCount} 案計畫人數（合計 ${data.usedHeadcount} 人）！`);
      await loadProjectsDashboard();
    } catch {
      showToast('批次帶入人數失敗，請檢查網路連線');
    }
  });

  // Add Project Modal (backdrop + close + cancel + auto-close on submit)
  const addModal = document.getElementById('modal-add-project');
  const closeAddModal = () => addModal?.classList.add('hidden');
  document.getElementById('btn-open-add-project')?.addEventListener('click', () => {
    addModal?.classList.remove('hidden');
  });
  document.getElementById('btn-close-add-project')?.addEventListener('click', closeAddModal);
  document.getElementById('btn-cancel-add-project')?.addEventListener('click', closeAddModal);
  addModal?.addEventListener('click', e => {
    if (e.target === addModal) closeAddModal();
  });
  document.getElementById('form-add-project')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      projNo: String(fd.get('projNo') || '').trim(),
      projName: String(fd.get('projName') || '').trim()
    };
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/projects`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '新增計畫失敗');
        return;
      }
      e.target.reset();
      closeAddModal();
      showToast(`已新增計畫 ${data.project.projNo}！點一下 Chrome 書籤即可自動帶出名稱與財務數據`);
      await loadProjectsDashboard();
    } catch {
      showToast('新增計畫失敗');
    }
  });

  // Chrome Bookmarklet Modal (backdrop + X + bottom close button)
  const misModal = document.getElementById('modal-mis-sync');
  const closeMisModal = () => misModal?.classList.add('hidden');
  document.getElementById('btn-open-mis-sync')?.addEventListener('click', () => {
    const code = buildMisSyncBookmarkletCode();
    const dragLink = document.getElementById('mis-bookmarklet-link');
    const codeBox = document.getElementById('mis-bookmarklet-code');
    if (dragLink) dragLink.setAttribute('href', code);
    if (codeBox) codeBox.value = code;
    misModal?.classList.remove('hidden');
  });
  document.getElementById('btn-close-mis-sync')?.addEventListener('click', closeMisModal);
  document.getElementById('btn-close-mis-sync-footer')?.addEventListener('click', closeMisModal);
  misModal?.addEventListener('click', e => {
    if (e.target === misModal) closeMisModal();
  });
  document.getElementById('btn-copy-bookmarklet')?.addEventListener('click', async () => {
    const code = document.getElementById('mis-bookmarklet-code')?.value || '';
    if (!code) return;
    await navigator.clipboard.writeText(code);
    showToast('已複製書籤程式碼！請於 Chrome 書籤列新增書籤並貼在「網址」欄位');
  });
}

export function getCachedProjectNumbers() {
  return cachedProjects.map(p => ({ projNo: p.projNo, projName: p.projName }));
}
