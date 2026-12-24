/**
 * Phase 2：「權限」管理分頁模組（僅管理員可見）
 * - 支援一鍵同步公司通訊錄（營運管理組全員：員工編號、姓名、Email），自動更新人數上限與最後更新時間
 * - 自動同步 Cloudflare Zero Trust 大門允許名單（取代本機 allowed-emails.txt）
 * - 最左欄顯示「員工編號」，且各欄位支援升冪／降冪點擊排序
 */

import { PROXY_BASE_URL } from './config.js';
import { resolveCurrentUserIdentity } from './history.js';
import { buildAuthHeaders } from './auth-client.js';
import { escapeHtml, showToast } from './ui-renderer.js';

let cachedUsers = [];
let cachedUsageSummary = null;
let usagePeriod = 'month'; // 'month' | 'quarter' | 'year'
let showEmailColumn = false;
let cachedUnitSettings = {
  unitName: '營運管理組',
  unitHeadcountLimit: 52,
  unitMemberCount: 0,
  directoryLastSyncedAt: ''
};
let cachedAllProjectNos = ['13120', '14124', '15091', '15138', '16937', '16938'];
let cachedProjectList = [];
let permFilterUnit = 'all'; // 'all' | 'unit' | 'other'
let permSearchKw = '';
let sortCol = 'empNo';
let sortDir = 'asc';
let selectedEditEmail = '';

export async function loadPermissionsDashboard() {
  await resolveCurrentUserIdentity();
  const listEl = document.getElementById('permissions-table-body');
  if (listEl) {
    listEl.innerHTML = `<div class="p-8 text-center text-sm text-stone-600 dark:text-stone-300">正在載入人員權限設定...</div>`;
  }

  try {
    const [permRes, projRes] = await Promise.all([
      fetch(`${PROXY_BASE_URL}/api/permissions`, {
        method: 'GET',
        headers: buildAuthHeaders({ Accept: 'application/json' })
      }),
      fetch(`${PROXY_BASE_URL}/api/projects?includeArchived=true`, {
        method: 'GET',
        headers: buildAuthHeaders({ Accept: 'application/json' })
      })
    ]);

    const permData = await permRes.json();
    if (!permRes.ok) {
      if (listEl) {
        listEl.innerHTML = `<div class="p-8 text-center text-sm text-rose-600">${escapeHtml(permData?.error || '無存取權限')}</div>`;
      }
      return;
    }

    cachedUsers = Array.isArray(permData.users) ? permData.users : [];
    cachedUsageSummary = permData.tokenUsageSummary || null;
    if (permData.settings) cachedUnitSettings = permData.settings;

    if (projRes.ok) {
      const projData = await projRes.json();
      if (Array.isArray(projData.projects) && projData.projects.length > 0) {
        cachedProjectList = projData.projects.map(p => ({
          projNo: p.projNo,
          projName: p.projName || '',
          status: p.status || 'active'
        }));
        cachedAllProjectNos = projData.projects.map(p => p.projNo);
      }
    }

    renderUnitSettingsBar();
    renderAssignProjectCheckboxes();
    renderPrimaryProjectSelect('');
    renderPermissionsTable();
  } catch {
    if (listEl) {
      listEl.innerHTML = `<div class="p-8 text-center text-sm text-rose-600">無法連線至權限資料庫</div>`;
    }
  }
}

function renderUnitSettingsBar() {
  const memberBadge = document.getElementById('setting-unit-member-count');
  const syncTimeEl = document.getElementById('directory-sync-time');

  if (memberBadge) {
    const unitCnt = cachedUnitSettings.unitMemberCount || cachedUnitSettings.unitHeadcountLimit || 0;
    const otherCount = cachedUsers.filter(u => !u.isInUnit).length;
    memberBadge.textContent = `營運管理組總人數：${unitCnt} 人（其他組別 ${otherCount} 人）`;
  }
  if (syncTimeEl) {
    syncTimeEl.textContent = cachedUnitSettings.directoryLastSyncedAt
      ? `通訊錄最後同步：${new Date(cachedUnitSettings.directoryLastSyncedAt).toLocaleString('zh-TW', { hour12: false })}`
      : '通訊錄尚未同步';
  }
}

function renderAssignProjectCheckboxes(selected = []) {
  const box = document.getElementById('perm-assigned-projects-box');
  if (!box) return;
  const selSet = new Set(selected);
  box.innerHTML = cachedAllProjectNos
    .filter(Boolean)
    .map(
      no => `
      <label class="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-stone-50 dark:bg-stone-800 border border-stone-200 dark:border-stone-700 text-[0.8125rem] cursor-pointer">
        <input type="checkbox" name="assignedProjects" value="${escapeHtml(no)}" aria-label="指派可檢視計畫 ${escapeHtml(no)}" ${selSet.has(no) ? 'checked' : ''} class="accent-brand-600" />
        <span class="font-mono font-medium">${escapeHtml(no)}</span>
      </label>
    `
    )
    .join('');
}

function getShortProjLabel(projNo, projName = '') {
  if (projNo === '14124') return '14124 蘇花';
  if (projNo === '13120') return '13120 南迴';
  const clean = String(projName || '').replace(/^[「『]/, '').slice(0, 8);
  return clean ? `${projNo} ${clean}` : projNo;
}

function renderPrimaryProjectSelect(selectedProjNo = '') {
  const sel = document.getElementById('perm-primary-project');
  if (!sel) return;
  const activeProjs = cachedProjectList.filter(p => p.status === 'active');
  const opts = ['<option value="">組務／跨計畫支援</option>'];
  const seen = new Set(['']);
  for (const p of activeProjs) {
    if (!p.projNo || seen.has(p.projNo)) continue;
    seen.add(p.projNo);
    opts.push(
      `<option value="${escapeHtml(p.projNo)}" ${selectedProjNo === p.projNo ? 'selected' : ''}>${escapeHtml(getShortProjLabel(p.projNo, p.projName))}</option>`
    );
  }
  if (selectedProjNo && !seen.has(selectedProjNo)) {
    opts.push(`<option value="${escapeHtml(selectedProjNo)}" selected>${escapeHtml(selectedProjNo)}（已結案／原資料）</option>`);
  }
  sel.innerHTML = opts.join('');
  sel.value = selectedProjNo || '';
}

function formatTokenCount(n) {
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 1_000_000) {
    return `${(num / 1_000_000).toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}M`;
  }
  if (num >= 1_000) {
    return `${(num / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return num.toLocaleString('zh-TW');
}

function getUsageBucket(userOrTotals, period = usagePeriod) {
  const source = userOrTotals?.tokenUsage ? userOrTotals.tokenUsage : userOrTotals;
  const b = source?.[period] || {};
  return {
    companyTotal: Number(b.companyTotal || 0),
    companyPrompt: Number(b.companyPrompt || 0),
    companyOutput: Number(b.companyOutput || 0),
    companyRequests: Number(b.companyRequests || 0),
    freeTotal: Number(b.freeTotal || 0),
    freeRequests: Number(b.freeRequests || 0),
    paidTotal: Number(b.paidTotal || 0),
    paidRequests: Number(b.paidRequests || 0),
    customTotal: Number(b.customTotal || 0),
    customPrompt: Number(b.customPrompt || 0),
    customOutput: Number(b.customOutput || 0),
    customRequests: Number(b.customRequests || 0)
  };
}

function getPeriodMeta(period = usagePeriod) {
  const periods = cachedUsageSummary?.periods || {};
  if (period === 'quarter') {
    return {
      shortLabel: '本季',
      colLabel: 'Token 用量（本季）',
      rangeLabel: periods.labelQuarter ? `本季 (${periods.labelQuarter})` : '本季'
    };
  }
  if (period === 'year') {
    return {
      shortLabel: '本年',
      colLabel: 'Token 用量（本年）',
      rangeLabel: periods.labelYear ? `本年 (${periods.labelYear})` : '本年'
    };
  }
  return {
    shortLabel: '本月',
    colLabel: 'Token 用量（本月）',
    rangeLabel: periods.labelMonth ? `本月 (${periods.labelMonth})` : '本月'
  };
}

function renderUsageSummaryBar() {
  const summaryEl = document.getElementById('perm-usage-team-summary');
  const meta = getPeriodMeta(usagePeriod);

  document.querySelectorAll('[data-perm-usage-period]').forEach(btn => {
    const active = btn.dataset.permUsagePeriod === usagePeriod;
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.className = active
      ? 'px-2.5 py-1 rounded-md font-semibold bg-brand-600 text-white transition'
      : 'px-2.5 py-1 rounded-md font-medium text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800 transition';
  });

  const emailToggleBtn = document.getElementById('btn-toggle-perm-email');
  const emailToggleLabel = document.getElementById('btn-toggle-perm-email-label');
  if (emailToggleBtn) {
    emailToggleBtn.setAttribute('aria-pressed', showEmailColumn ? 'true' : 'false');
    emailToggleBtn.className = showEmailColumn
      ? 'px-2.5 py-1.5 rounded-lg border border-brand-500 dark:border-brand-500 bg-brand-50 dark:bg-brand-900/40 text-brand-800 dark:text-brand-200 font-semibold text-xs transition inline-flex items-center gap-1 whitespace-nowrap'
      : 'px-2.5 py-1.5 rounded-lg border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 hover:bg-stone-100 dark:hover:bg-stone-800 text-stone-700 dark:text-stone-200 font-medium text-xs transition inline-flex items-center gap-1 whitespace-nowrap';
  }
  if (emailToggleLabel) {
    emailToggleLabel.textContent = showEmailColumn ? '隱藏 Email' : '顯示 Email';
  }

  if (!summaryEl) return;
  const totals = getUsageBucket(cachedUsageSummary?.teamTotals, usagePeriod);
  if (totals.companyTotal === 0 && totals.companyRequests === 0) {
    const customHint = totals.customTotal > 0
      ? `｜另計自備 Key：${formatTokenCount(totals.customTotal)} (${totals.customRequests} 次)`
      : '';
    summaryEl.innerHTML = `
      <div><strong class="font-semibold text-stone-900 dark:text-stone-100">全組${escapeHtml(meta.rangeLabel)}：</strong>尚無公司金鑰用量紀錄${escapeHtml(customHint)}</div>
      <div class="text-stone-600 dark:text-stone-400">自啟用日起累計，滑鼠移至個人用量可檢視輸入／輸出與金鑰明細</div>
    `;
    return;
  }
  const freePct = totals.companyTotal > 0 ? Math.round((totals.freeTotal / totals.companyTotal) * 100) : 0;
  const paidPct = totals.companyTotal > 0 ? 100 - freePct : 0;
  const customHint = totals.customTotal > 0
    ? `｜另計自備 Key：<span class="font-mono">${escapeHtml(formatTokenCount(totals.customTotal))}</span>（${totals.customRequests} 次）`
    : '';
  summaryEl.innerHTML = `
    <div>
      <strong class="font-semibold text-stone-900 dark:text-stone-100">全組${escapeHtml(meta.rangeLabel)}：</strong>
      <span class="font-mono font-bold text-brand-700 dark:text-brand-300 tabular-nums">${escapeHtml(formatTokenCount(totals.companyTotal))}</span> tokens
      （免費池 ${freePct}% ／ 付費備援 ${paidPct}%｜${totals.companyRequests.toLocaleString('zh-TW')} 次）${customHint}
    </div>
    <div class="text-stone-600 dark:text-stone-400">自啟用日起累計，滑鼠移至個人用量可檢視輸入／輸出與金鑰明細</div>
  `;
}

function getSortedUsers(list) {
  const copy = [...list];
  const dir = sortDir === 'asc' ? 1 : -1;
  copy.sort((a, b) => {
    let va = '';
    let vb = '';
    if (sortCol === 'empNo') {
      va = a.empNo || 'ZZZZZZ';
      vb = b.empNo || 'ZZZZZZ';
    } else if (sortCol === 'email') {
      va = a.email || '';
      vb = b.email || '';
    } else if (sortCol === 'displayName') {
      va = a.displayName || '';
      vb = b.displayName || '';
    } else if (sortCol === 'isInUnit') {
      return ((a.isInUnit ? 1 : 0) - (b.isInUnit ? 1 : 0)) * dir;
    } else if (sortCol === 'role') {
      const rank = { admin: 0, pm: 1, user: 2 };
      return ((rank[a.role] ?? 9) - (rank[b.role] ?? 9)) * dir;
    } else if (sortCol === 'orgLevel') {
      const rank = { manager: 0, pm: 1, pe: 2, engineer: 3 };
      const diff = (rank[a.orgLevel] ?? 9) - (rank[b.orgLevel] ?? 9);
      if (diff !== 0) return diff * dir;
      va = (a.workSpecialty || []).join(',') || 'ZZZZZZ';
      vb = (b.workSpecialty || []).join(',') || 'ZZZZZZ';
    } else if (sortCol === 'primaryProject') {
      va = a.primaryProject || 'ZZZZZZ';
      vb = b.primaryProject || 'ZZZZZZ';
    } else if (sortCol === 'assignedProjects') {
      va = a.role === 'admin' ? '00000_ALL' : (a.assignedProjects || []).join(',') || 'ZZZZZZ';
      vb = b.role === 'admin' ? '00000_ALL' : (b.assignedProjects || []).join(',') || 'ZZZZZZ';
    } else if (sortCol === 'tokenUsage') {
      const ua = getUsageBucket(a, usagePeriod);
      const ub = getUsageBucket(b, usagePeriod);
      const tokenDiff = ua.companyTotal - ub.companyTotal;
      if (tokenDiff !== 0) return tokenDiff * dir;
      return (ua.companyRequests - ub.companyRequests) * dir;
    }
    return String(va).localeCompare(String(vb), 'zh-Hant', { numeric: true }) * dir;
  });
  return copy;
}

function sortHeader(colKey, label) {
  const isActive = sortCol === colKey;
  const arrow = isActive ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
  return `<button type="button" data-sort-perm="${colKey}" class="inline-flex items-center gap-0.5 hover:text-brand-700 dark:hover:text-brand-400 transition font-semibold">${escapeHtml(label)}<span class="text-xs opacity-70">${arrow}</span></button>`;
}

function renderPermissionsTable() {
  renderUsageSummaryBar();
  const container = document.getElementById('permissions-table-body');
  if (!container) return;

  const kw = permSearchKw.trim().toLowerCase();
  const filtered = cachedUsers.filter(u => {
    if (permFilterUnit === 'unit' && !u.isInUnit) return false;
    if (permFilterUnit === 'other' && u.isInUnit) return false;
    if (kw) {
      const hay = `${u.empNo || ''} ${u.email} ${u.displayName} ${u.primaryProject || ''} ${(u.assignedProjects || []).join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    container.innerHTML = `<div class="p-8 text-center text-sm text-stone-600 dark:text-stone-300">尚無符合條件的人員資料，請點擊上方「Chrome 一鍵同步通訊錄」或手動新增</div>`;
    return;
  }

  const sorted = getSortedUsers(filtered);

  const roleBadge = role => {
    if (role === 'admin') {
      return '<span class="px-2 py-0.5 rounded-md bg-brand-100 dark:bg-brand-900/60 text-brand-800 dark:text-brand-300 text-xs font-semibold">總控管理員</span>';
    }
    if (role === 'pm') {
      return '<span class="px-2 py-0.5 rounded-md bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-300 text-xs font-semibold">計畫主辦</span>';
    }
    return '<span class="px-2 py-0.5 rounded-md bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 text-xs font-medium">一般同仁</span>';
  };

  const orgLevelBadge = lv => {
    const map = {
      manager: { label: '副理／組長', cls: 'bg-brand-100 dark:bg-brand-900/60 text-brand-800 dark:text-brand-300' },
      pm: { label: '計畫經理', cls: 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300' },
      pe: { label: '計畫工程師', cls: 'bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-300' },
      engineer: { label: '承辦工程師', cls: 'bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300' }
    };
    const m = map[lv] || map.engineer;
    return `<span class="px-1.5 py-0.5 rounded text-xs font-semibold ${m.cls}">${m.label}</span>`;
  };

  const rows = sorted
    .map(u => {
      const unitPill = u.isInUnit
        ? '<span class="px-2 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300 text-xs font-semibold">營運管理組</span>'
        : `<div class="flex flex-wrap items-center gap-1"><span class="px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 text-xs font-medium">其他組別（不計入人數）</span>${u.canAccessWork ? '<span class="px-1.5 py-0.5 rounded-md bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-300 text-xs font-semibold">可用工作</span>' : ''}</div>`;
      const projs =
        u.role === 'admin'
          ? '<span class="text-[0.8125rem] text-brand-700 dark:text-brand-400 font-medium">全部控管計畫</span>'
          : (u.assignedProjects || []).length > 0
            ? u.assignedProjects
                .map(
                  p =>
                    `<span class="inline-block px-1.5 py-0.5 rounded bg-stone-100 dark:bg-stone-800 font-mono text-xs text-stone-700 dark:text-stone-200 mr-1">${escapeHtml(p)}</span>`
                )
                .join('')
            : '<span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">-</span>';
      const workMeta = [
        ...(u.workProjectScope || []),
        ...(u.workSpecialty || [])
      ].join(' / ');

      const b = getUsageBucket(u, usagePeriod);
      const freePct = b.companyTotal > 0 ? Math.round((b.freeTotal / b.companyTotal) * 100) : 0;
      const paidPct = b.companyTotal > 0 ? 100 - freePct : 0;
      const customTooltip = b.customRequests > 0
        ? `｜自備 Key 另計 ${b.customTotal.toLocaleString('zh-TW')} (${b.customRequests} 次)`
        : '';
      const usageTooltip = `輸入 ${b.companyPrompt.toLocaleString('zh-TW')} ／ 輸出 ${b.companyOutput.toLocaleString('zh-TW')} tokens｜免費池 ${formatTokenCount(b.freeTotal)} (${freePct}%) ／ 付費備援 ${formatTokenCount(b.paidTotal)} (${paidPct}%)｜呼叫 ${b.companyRequests} 次${customTooltip}`;
      const customBadge = b.customTotal > 0
        ? `<div class="text-[0.6875rem] text-sky-700 dark:text-sky-300 font-mono">自備 ${escapeHtml(formatTokenCount(b.customTotal))}</div>`
        : '';
      const usageCellHtml = b.companyTotal === 0 && b.companyRequests === 0
        ? `<span class="text-stone-400 dark:text-stone-500 font-mono tabular-nums">0</span>${customBadge}`
        : `<div class="font-mono font-semibold text-stone-900 dark:text-stone-100 tabular-nums">${escapeHtml(formatTokenCount(b.companyTotal))}</div><div class="text-xs text-stone-600 dark:text-stone-300 tabular-nums">${b.companyRequests.toLocaleString('zh-TW')} 次</div>${customBadge}`;

      const emailCell = showEmailColumn
        ? `<td class="py-2.5 px-2.5 text-sm font-mono text-stone-800 dark:text-stone-100">${escapeHtml(u.email)}</td>`
        : '';

      const isSelected = selectedEditEmail === u.email;
      const rowCls = isSelected
        ? 'bg-brand-50/60 dark:bg-brand-900/25 border-l-4 border-l-brand-600 cursor-pointer transition'
        : 'hover:bg-stone-50/90 dark:hover:bg-stone-800/50 cursor-pointer transition';

      const primaryProjMeta = u.primaryProject
        ? cachedProjectList.find(p => p.projNo === u.primaryProject)
        : null;
      const primaryProjCell = u.primaryProject
        ? `<span class="inline-block px-1.5 py-0.5 rounded bg-brand-50 dark:bg-brand-900/40 text-brand-800 dark:text-brand-200 text-xs font-medium whitespace-nowrap">${escapeHtml(getShortProjLabel(u.primaryProject, primaryProjMeta?.projName || ''))}</span>`
        : '<span class="text-xs text-stone-500 dark:text-stone-400">組務／跨案</span>';

      return `
        <tr data-edit-user="${escapeHtml(u.email)}" title="點擊帶入上方表單編輯或移除" class="${rowCls}">
          <td class="py-2.5 px-3 text-sm font-mono font-semibold text-stone-700 dark:text-stone-200 whitespace-nowrap">${escapeHtml(u.empNo || '-')}</td>
          ${emailCell}
          <td class="py-2.5 px-2.5 text-sm text-stone-700 dark:text-stone-200 whitespace-nowrap">${escapeHtml(u.displayName || '-')}</td>
          <td class="py-2.5 px-2.5 whitespace-nowrap">${unitPill}</td>
          <td class="py-2.5 px-2.5 whitespace-nowrap">${primaryProjCell}</td>
          <td class="py-2.5 px-2.5 whitespace-nowrap">${roleBadge(u.role)}</td>
          <td class="py-2.5 px-2.5 whitespace-nowrap">
            ${orgLevelBadge(u.orgLevel)}
            ${workMeta ? `<div class="text-xs text-stone-600 dark:text-stone-300 mt-0.5">${escapeHtml(workMeta)}</div>` : ''}
          </td>
          <td class="py-2.5 px-2.5">${projs}</td>
          <td class="py-2.5 px-3 whitespace-nowrap text-right text-sm" title="${escapeHtml(usageTooltip)}">${usageCellHtml}</td>
        </tr>
      `;
    })
    .join('');

  const periodMeta = getPeriodMeta(usagePeriod);
  const emailHeader = showEmailColumn
    ? `<th class="py-2.5 px-2.5">${sortHeader('email', '帳號 Email')}</th>`
    : '';

  container.innerHTML = `
    <div class="px-3 py-1.5 bg-stone-50/40 dark:bg-stone-800/20 border-b border-stone-200/70 dark:border-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300">
      💡 直接點擊任一人員列，即可自動帶入上方表單進行編輯（含完整 Email）或移除；點各欄位名稱可排序
    </div>
    <div class="overflow-x-auto max-h-[68vh] overflow-y-auto custom-scrollbar">
      <table class="w-full text-left border-collapse">
        <thead>
          <tr class="sticky top-0 z-10 border-b border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300">
            <th class="py-2.5 px-3">${sortHeader('empNo', '員工編號')}</th>
            ${emailHeader}
            <th class="py-2.5 px-2.5">${sortHeader('displayName', '姓名')}</th>
            <th class="py-2.5 px-2.5">${sortHeader('isInUnit', '所屬組別')}</th>
            <th class="py-2.5 px-2.5">${sortHeader('primaryProject', '主要歸屬計畫')}</th>
            <th class="py-2.5 px-2.5">${sortHeader('role', '系統角色')}</th>
            <th class="py-2.5 px-2.5">${sortHeader('orgLevel', '組內職階／專業')}</th>
            <th class="py-2.5 px-2.5">${sortHeader('assignedProjects', '可檢視計畫')}</th>
            <th class="py-2.5 px-3 text-right whitespace-nowrap">${sortHeader('tokenUsage', periodMeta.colLabel)}</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-stone-100 dark:divide-stone-800">
          ${rows}
        </tbody>
      </table>
    </div>
  `;
}

/**
 * 產生「Chrome 一鍵同步公司通訊錄（營運管理組）」書籤小工具：
 * - 若已在通訊錄頁直接讀取目前頁面 DOM（零額外請求）；否則以同源 fetch 讀取智慧系統部通訊錄
 * - 透過 #sync_dir 橋接導回公文小老師完成安全寫入（100% 免疫內網 CSP）；若瀏覽器阻擋自動彈窗，顯示可點擊按鈕完成同步。
 */
export function buildDirectorySyncBookmarkletCode() {
  const appOrigin = window.location.origin;
  const script = `(async()=>{if(!location.hostname.includes('ceci.com.tw')){alert('請先開啟公司內網 ona.ceci.com.tw（通訊錄頁或任意頁面）再點擊此書籤！');return;}const box=document.createElement('div');box.style.cssText='position:fixed;top:16px;right:16px;z-index:999999;background:#141413;color:#f4f3ee;padding:14px 18px;border-radius:10px;font:13px/1.6 sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);max-width:380px;border:1px solid #34d399;';box.textContent='正在讀取智慧系統部通訊錄...';document.body.appendChild(box);const openTarget=(url,doneMsg,blockMsg,btnText)=>{const w=window.open(url,'_blank');if(w&&!w.closed){box.textContent=doneMsg;setTimeout(()=>box.remove(),4000);return;}box.style.border='1px solid #f59e0b';box.textContent='';const p=document.createElement('div');p.textContent=blockMsg;p.style.marginBottom='10px';const row=document.createElement('div');row.style.cssText='display:flex;gap:8px;align-items:center;flex-wrap:wrap;';const a=document.createElement('a');a.href=url;a.target='_blank';a.rel='noopener';a.textContent=btnText;a.style.cssText='background:#10b981;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-weight:600;display:inline-block;';a.addEventListener('click',()=>setTimeout(()=>box.remove(),800));const btn=document.createElement('button');btn.type='button';btn.textContent='關閉';btn.style.cssText='background:#292524;color:#e7e5e4;border:1px solid #57534e;padding:6px 10px;border-radius:6px;cursor:pointer;';btn.addEventListener('click',()=>box.remove());row.appendChild(a);row.appendChild(btn);box.appendChild(p);box.appendChild(row);};try{let d=document;if(!location.pathname.includes('QueryTelDept')){const r=await fetch('/Application/HRM/AddressBook/AddressBook/QueryTel/QueryTelDept?code=IS&dn=%E6%99%BA%E6%85%A7%E7%B3%BB%E7%B5%B1%E9%83%A8',{credentials:'include'});d=new DOMParser().parseFromString(await r.text(),'text/html');}const members=[];let inUnit=false;let spanLeft=0;d.querySelectorAll('tr').forEach(tr=>{const cells=[...tr.querySelectorAll('td')];if(cells.length<4)return;const firstText=cells[0].textContent.trim();const rs=parseInt(cells[0].getAttribute('rowspan')||'0',10);if(rs>0){inUnit=firstText.includes('營運管理組');spanLeft=rs;}else if(spanLeft>0){spanLeft--;}if(!inUnit)return;const offset=rs>0?1:0;const empNo=(cells[offset]?.textContent||'').trim();const name=(cells[offset+1]?.textContent||'').trim();const link=tr.querySelector('a[href^="mailto:"]');let em=link?link.textContent.trim():'';if(!em){for(const c of cells){const m=c.textContent.match(/[A-Za-z0-9._%+-]+@ceci\\.com\\.tw/i);if(m){em=m[0];break;}}}if(em){members.push({empNo,displayName:name,email:em.toLowerCase()});}});if(!members.length){box.textContent='未解析到營運管理組名單，請確認已開啟智慧系統部通訊錄（以組織排序）。';setTimeout(()=>box.remove(),6000);return;}const b64=btoa(unescape(encodeURIComponent(JSON.stringify({members}))));const targetUrl='${appOrigin}/#sync_dir='+encodeURIComponent(b64);openTarget(targetUrl,'已擷取營運管理組 '+members.length+' 人，正在自動開啟公文小老師安全寫入...','已擷取營運管理組 '+members.length+' 人，但瀏覽器阻擋了自動開啟分頁，請點擊下方按鈕完成安全同步：','前往公文小老師完成同步 ↗');}catch(err){box.textContent='解析失敗：'+err.message;setTimeout(()=>box.remove(),6000);}})();`;

  return `javascript:${encodeURIComponent(script)}`;
}

/**
 * 接收來自書籤 #sync_dir 橋接的通訊錄名單並自動寫入雲端 D1 ＋ 同步 Zero Trust
 */
export async function handleIncomingDirectorySyncHash(b64Payload) {
  await resolveCurrentUserIdentity();
  try {
    const jsonStr = decodeURIComponent(escape(atob(decodeURIComponent(b64Payload))));
    const parsed = JSON.parse(jsonStr);
    const members = Array.isArray(parsed?.members) ? parsed.members : [];
    if (members.length === 0) return false;

    showToast(`正在同步營運管理組 ${members.length} 人通訊錄至雲端...`);
    const res = await fetch(`${PROXY_BASE_URL}/api/permissions/sync-directory`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ members })
    });
    const data = await res.json();
    if (res.ok) {
      const ztNote = data.zeroTrust?.synced ? '（已同步 Zero Trust 大門）' : '';
      showToast(`通訊錄同步完成！營運管理組共 ${data.unitCount} 人，移出 ${data.removed} 人${ztNote}`);
      return true;
    }
    showToast(`通訊錄同步失敗：${data?.error || res.status}`);
  } catch (err) {
    console.error('Directory hash sync error:', err);
    showToast('解析通訊錄同步資料失敗，請重試');
  }
  return false;
}

export function bindPermissionsEvents() {
  // 切回瀏覽器分頁時自動靜默更新權限清單
  window.addEventListener('focus', () => {
    const ws = document.getElementById('permissions-workspace');
    if (ws && !ws.classList.contains('hidden')) {
      loadPermissionsDashboard();
    }
  });

  document.getElementById('btn-refresh-permissions')?.addEventListener('click', () => {
    loadPermissionsDashboard();
    showToast('已重新載入最新權限與通訊錄名單');
  });

  // Directory Sync Bookmarklet Modal
  const dirModal = document.getElementById('modal-dir-sync');
  const closeDirModal = () => dirModal?.classList.add('hidden');
  document.getElementById('btn-open-dir-sync')?.addEventListener('click', () => {
    const code = buildDirectorySyncBookmarkletCode();
    const dragLink = document.getElementById('dir-bookmarklet-link');
    const codeBox = document.getElementById('dir-bookmarklet-code');
    if (dragLink) dragLink.setAttribute('href', code);
    if (codeBox) codeBox.value = code;
    dirModal?.classList.remove('hidden');
  });
  document.getElementById('btn-close-dir-sync')?.addEventListener('click', closeDirModal);
  document.getElementById('btn-close-dir-sync-footer')?.addEventListener('click', closeDirModal);
  dirModal?.addEventListener('click', e => {
    if (e.target === dirModal) closeDirModal();
  });
  document.getElementById('btn-copy-dir-bookmarklet')?.addEventListener('click', async () => {
    const code = document.getElementById('dir-bookmarklet-code')?.value || '';
    if (!code) return;
    await navigator.clipboard.writeText(code);
    showToast('已複製通訊錄同步書籤程式碼！');
  });

  const resetPermForm = () => {
    const form = document.getElementById('form-save-permission');
    form?.reset();
    selectedEditEmail = '';
    renderAssignProjectCheckboxes([]);
    renderPrimaryProjectSelect('');
    document.getElementById('btn-delete-selected-user')?.classList.add('hidden');
    renderPermissionsTable();
  };

  document.getElementById('btn-reset-perm-form')?.addEventListener('click', resetPermForm);

  document.getElementById('btn-delete-selected-user')?.addEventListener('click', async () => {
    if (!selectedEditEmail) return;
    if (!window.confirm(`確定要從權限清單移除 ${selectedEditEmail} 嗎？`)) return;
    const res = await fetch(`${PROXY_BASE_URL}/api/permissions/${encodeURIComponent(selectedEditEmail)}`, {
      method: 'DELETE',
      headers: buildAuthHeaders()
    });
    if (res.ok) {
      showToast(`已移除 ${selectedEditEmail}`);
      resetPermForm();
      await loadPermissionsDashboard();
    }
  });

  // Add / Update single user
  document.getElementById('form-save-permission')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const assignedProjects = fd.getAll('assignedProjects').map(String);
    const workProjectScope = fd.getAll('workProjectScope').map(String);
    const workSpecialty = fd.getAll('workSpecialty').map(String);
    const payload = {
      empNo: String(fd.get('empNo') || '').trim(),
      email: String(fd.get('email') || '').trim(),
      displayName: String(fd.get('displayName') || '').trim(),
      isInUnit: fd.get('isInUnit') === 'true',
      canAccessWork: Boolean(e.target.elements.canAccessWork?.checked),
      role: String(fd.get('role') || 'user'),
      primaryProject: String(fd.get('primaryProject') || '').trim(),
      assignedProjects,
      orgLevel: String(fd.get('orgLevel') || 'engineer'),
      workProjectScope,
      workSpecialty
    };

    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/permissions`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '儲存人員權限失敗');
        return;
      }
      resetPermForm();
      showToast(`已儲存 ${payload.email} 的權限設定`);
      await loadPermissionsDashboard();
    } catch {
      showToast('儲存失敗');
    }
  });

  // Bulk import emails
  document.getElementById('btn-bulk-import-users')?.addEventListener('click', async () => {
    const raw = document.getElementById('perm-bulk-emails')?.value || '';
    const emails = raw
      .split(/[\r\n,;]+/)
      .map(s => s.trim())
      .filter(Boolean);
    if (emails.length === 0) {
      showToast('請先貼上 Email 名單（一行一筆）');
      return;
    }
    const isInUnit = document.getElementById('perm-bulk-is-unit')?.value === 'true';
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/permissions/bulk`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ emails, isInUnit })
      });
      const data = await res.json();
      if (res.ok) {
        const box = document.getElementById('perm-bulk-emails');
        if (box) box.value = '';
        showToast(`已批次匯入 ${data.imported} 筆人員（${isInUnit ? '營運管理組' : '其他組別'}）`);
        await loadPermissionsDashboard();
      }
    } catch {
      showToast('批次匯入失敗');
    }
  });

  // Filter & Search + Email Toggle + Token Usage Period Switcher
  document.getElementById('perm-filter-unit')?.addEventListener('change', e => {
    permFilterUnit = e.target.value;
    renderPermissionsTable();
  });
  document.getElementById('perm-search-input')?.addEventListener('input', e => {
    permSearchKw = e.target.value;
    renderPermissionsTable();
  });
  document.getElementById('btn-toggle-perm-email')?.addEventListener('click', () => {
    showEmailColumn = !showEmailColumn;
    if (!showEmailColumn && sortCol === 'email') {
      sortCol = 'empNo';
      sortDir = 'asc';
    }
    renderPermissionsTable();
  });
  document.querySelectorAll('[data-perm-usage-period]').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextPeriod = btn.dataset.permUsagePeriod;
      if (!['month', 'quarter', 'year'].includes(nextPeriod) || usagePeriod === nextPeriod) return;
      usagePeriod = nextPeriod;
      renderPermissionsTable();
    });
  });

  // Table header sorting + Edit / Delete row delegation
  document.getElementById('permissions-table-body')?.addEventListener('click', async e => {
    const sortBtn = e.target.closest('[data-sort-perm]');
    if (sortBtn) {
      const col = sortBtn.dataset.sortPerm;
      if (sortCol === col) {
        sortDir = sortDir === 'asc' ? 'desc' : 'asc';
      } else {
        sortCol = col;
        sortDir = col === 'tokenUsage' ? 'desc' : 'asc';
      }
      renderPermissionsTable();
      return;
    }

    const editRow = e.target.closest('[data-edit-user]');
    if (editRow) {
      const user = cachedUsers.find(u => u.email === editRow.dataset.editUser);
      if (!user) return;
      selectedEditEmail = user.email;
      const form = document.getElementById('form-save-permission');
      if (!form) return;
      form.elements.empNo.value = user.empNo || '';
      form.elements.email.value = user.email;
      form.elements.displayName.value = user.displayName || '';
      form.elements.isInUnit.value = user.isInUnit ? 'true' : 'false';
      if (form.elements.canAccessWork) form.elements.canAccessWork.checked = Boolean(user.canAccessWork);
      form.elements.role.value = user.role || 'user';
      if (form.elements.orgLevel) form.elements.orgLevel.value = user.orgLevel || 'engineer';
      const scopeSet = new Set(user.workProjectScope || []);
      form.querySelectorAll('input[name="workProjectScope"]').forEach(cb => {
        cb.checked = scopeSet.has(cb.value);
      });
      const specSet = new Set(user.workSpecialty || []);
      form.querySelectorAll('input[name="workSpecialty"]').forEach(cb => {
        cb.checked = specSet.has(cb.value);
      });
      renderAssignProjectCheckboxes(user.assignedProjects || []);
      renderPrimaryProjectSelect(user.primaryProject || '');
      document.getElementById('btn-delete-selected-user')?.classList.remove('hidden');
      renderPermissionsTable();
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast(`已帶入 ${user.email} 至上方編輯表單`);
    }
  });
}
