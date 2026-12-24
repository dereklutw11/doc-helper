/**
 * 營運管理組「工作」控管、多層級簽核、展延審核、主管統計分析與 Teams 推播前端模組
 * - 暫時預設僅管理員可見（可於「設定」內隨時一鍵開放給全營運管理組）
 * - 支援 計畫（含編號）→ 專業 → 子系統 階層式複選篩選、全欄位排序、紅橘燈逾期警示
 * - 支援 3 種結案簽核層級（計畫工程師／計畫經理／副理）與預計完成日展延審核
 * - 內建主管專屬統計與長期分析（依職階自動限定可視範圍：副理看全組、計畫經理看該計畫、計畫工程師看該專業）
 */

import { PROXY_BASE_URL } from './config.js';
import { appState } from './state.js';
import { resolveCurrentUserIdentity } from './history.js';
import { buildAuthHeaders } from './auth-client.js';
import {
  formatProjectShortName as formatCanonicalProjectShortName,
  formatRocDate,
  formatRocDateTime,
  getRocInputIso,
  initRocDatePicker,
  setRocInputIso,
  todayIsoTw
} from './roc-date.js';
import { escapeHtml, showToast } from './ui-renderer.js';

const SPECIALTY_OPTIONS = ['機電', '交控', '防災', '交管', '行政', '綜合'];

let cachedTasks = [];
let cachedSubsystems = [];
let cachedWorkSettings = {
  dueSoonDays: 3,
  stage1Days: 7,
  stage2Days: 3,
  stage3Days: 1,
  unassignedEscalateDays: 1,
  teamsMode: 'dm',
  instantNotify: true,
  teamsWebhookConfigured: false
};
let cachedWorkUser = { email: '', displayName: '', isAdmin: false, orgLevel: 'engineer', workProjectScope: [], workSpecialty: [] };
let cachedUnitMembers = [];
let cachedProjectOptions = ['14124 蘇花', '13120 南迴', '組務／跨案'];
let cachedProjectFullNames = {};
let cachedRecurringRules = [];
let newTaskDeputyManuallyChanged = false;

function formatShortProjectName(raw) {
  return formatCanonicalProjectShortName(raw);
}

function getActiveSelectableMembers(keepEmail = '') {
  const keep = String(keepEmail || '').trim().toLowerCase();
  return cachedUnitMembers.filter(m => {
    const em = String(m.email || '').trim().toLowerCase();
    return !m.isOnLeave || (keep && em === keep);
  });
}

function getMemberByEmail(email) {
  const em = String(email || '').trim().toLowerCase();
  if (!em) return null;
  return cachedUnitMembers.find(m => String(m.email || '').trim().toLowerCase() === em) || null;
}

function getFullProjectName(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d+)/);
  if (m && cachedProjectFullNames[m[1]]) return cachedProjectFullNames[m[1]];
  return s;
}

function buildProjectComboItems(projects) {
  return projects.map(p => ({
    value: p,
    label: formatShortProjectName(p),
    title: getFullProjectName(p),
    searchText: getFullProjectName(p)
  }));
}

let activeWorkView = 'mine'; // 'mine' | 'all' | 'closed' | 'analytics'
let closedSubFilter = 'all'; // 'all' | 'closed' | 'cancelled'
let filterProjects = new Set();
let filterSpecialties = new Set();
let filterSubsystems = new Set();
let filterAlertStatus = 'all'; // 'all' | 'overdue' | 'due_soon' | 'review' | 'pending_due'
let filterKeyword = '';
let analyticsPeriod = 'all'; // 'month' | 'quarter' | 'year' | 'all'
let analyticsProjects = new Set();
let analyticsSpecialties = new Set();
let analyticsIncludeZero = false;
let workSortCol = 'dueDate';
let workSortDir = 'asc';
let selectedTaskId = null;
let pendingCancelTaskId = null;

function isTaskClosedOrCancelled(task) {
  return task?.status === 'closed' || task?.status === 'cancelled';
}

function getManageableSubsystemSpecialties(user) {
  if (!user) return [];
  if (user.isAdmin || user.orgLevel === 'manager' || user.orgLevel === 'pm') {
    return [...SPECIALTY_OPTIONS];
  }
  const scoped = Array.isArray(user.workSpecialty)
    ? user.workSpecialty.filter(s => SPECIALTY_OPTIONS.includes(s))
    : [];
  if (user.orgLevel === 'pe') {
    return scoped.length > 0 ? scoped : [...SPECIALTY_OPTIONS];
  }
  return scoped;
}

function daysUntil(dueDateStr) {
  if (!dueDateStr) return 999;
  const now = new Date();
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const parts = String(dueDateStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return 999;
  return Math.round((Date.UTC(parts[0], parts[1] - 1, parts[2]) - todayUtc) / 86400000);
}

function getStatusMeta(task) {
  const levelSteps =
    task.approvalLevel === 'manager'
      ? ['辦理中', '計畫工程師', '計畫經理', '副理', '已結案']
      : task.approvalLevel === 'pm'
        ? ['辦理中', '計畫工程師', '計畫經理', '已結案']
        : ['辦理中', '計畫工程師', '已結案'];

  if (task.status === 'cancelled') {
    const r = task.cancelReason || '已移除';
    const clsMap = {
      免列管歸檔: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200',
      誤繕: 'bg-orange-100 dark:bg-orange-900/50 text-orange-800 dark:text-orange-200',
      測試: 'bg-stone-200 dark:bg-stone-700 text-stone-700 dark:text-stone-200'
    };
    const labelMap = {
      免列管歸檔: '免列管歸檔',
      誤繕: '誤繕移除',
      測試: '測試移除'
    };
    return {
      label: labelMap[r] || r,
      step: 0,
      cls: clsMap[r] || clsMap.測試,
      levelSteps: ['已移除／歸檔'],
      pct: 100
    };
  }

  const map = {
    in_progress: { label: '辦理中', step: 0, cls: 'bg-stone-100 dark:bg-stone-800 text-stone-700 dark:text-stone-200' },
    review_pe: { label: '待計畫工程師審', step: 1, cls: 'bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-300' },
    review_pm: { label: '待計畫經理審', step: 2, cls: 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300' },
    review_manager: { label: '待副理核定', step: 3, cls: 'bg-purple-100 dark:bg-purple-900/50 text-purple-800 dark:text-purple-300' },
    closed: { label: '已結案', step: levelSteps.length - 1, cls: 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300' }
  };
  const info = map[task.status] || map.in_progress;
  const pct = Math.round((info.step / Math.max(1, levelSteps.length - 1)) * 100);
  return { ...info, levelSteps, pct };
}

function projectMatchesScopeClient(scopeArr, projectGroup) {
  if (!Array.isArray(scopeArr) || scopeArr.length === 0) return true;
  const pg = String(projectGroup || '').trim();
  const projMatch = pg.match(/^(\d+)/);
  const projNo = projMatch ? projMatch[1] : '';
  return scopeArr.some(sc => {
    const s = String(sc || '').trim();
    if (!s) return false;
    return (projNo && s.includes(projNo)) || (pg && pg.includes(s)) || (pg && s.includes(pg));
  });
}

function specialtyMatchesScopeClient(scopeArr, specialty) {
  if (!Array.isArray(scopeArr) || scopeArr.length === 0) return true;
  return scopeArr.some(sc => String(sc || '').trim() === specialty);
}

function isTaskSelfClient(task) {
  const userEmail = String(cachedWorkUser.email || '').trim().toLowerCase();
  const assigneeEmail = String(task?.assigneeEmail || '').trim().toLowerCase();
  return Boolean(userEmail && assigneeEmail && userEmail === assigneeEmail);
}

function isSupervisorInTaskScopeClient(task) {
  if (cachedWorkUser.isAdmin || cachedWorkUser.orgLevel === 'manager') return true;
  if (cachedWorkUser.orgLevel === 'pm') {
    return projectMatchesScopeClient(cachedWorkUser.workProjectScope, task.projectGroup);
  }
  if (cachedWorkUser.orgLevel === 'pe') {
    return (
      projectMatchesScopeClient(cachedWorkUser.workProjectScope, task.projectGroup) &&
      specialtyMatchesScopeClient(cachedWorkUser.workSpecialty, task.specialty)
    );
  }
  return false;
}

function canEditTaskClient(task) {
  if (cachedWorkUser.isAdmin || cachedWorkUser.orgLevel === 'manager') return true;
  const userEmail = String(cachedWorkUser.email || '').trim().toLowerCase();
  const assigneeEmail = String(task?.assigneeEmail || '').trim().toLowerCase();
  const deputyEmail = String(task?.deputyEmail || '').trim().toLowerCase();
  const creatorEmail = String(task?.createdByEmail || '').trim().toLowerCase();
  if (userEmail && assigneeEmail && userEmail === assigneeEmail) return true;
  if (userEmail && deputyEmail && userEmail === deputyEmail) return true;
  if (!assigneeEmail && userEmail && creatorEmail && userEmail === creatorEmail) return true;
  return isSupervisorInTaskScopeClient(task);
}

function canSubmitTaskClient(task) {
  return (
    task.status === 'in_progress' &&
    Boolean(task.assigneeEmail) &&
    Boolean(task.dueDate) &&
    canEditTaskClient(task)
  );
}

function getAssigneeOrgLevelClient(task) {
  const assigneeEmail = String(task?.assigneeEmail || '').trim().toLowerCase();
  if (!assigneeEmail) return 'engineer';
  const matched = cachedUnitMembers.find(m => String(m.email || '').trim().toLowerCase() === assigneeEmail);
  return matched?.orgLevel || 'engineer';
}

function canReviewTask(task) {
  if (cachedWorkUser.isAdmin) return true;
  if (isTaskSelfClient(task)) return false;
  if (!isSupervisorInTaskScopeClient(task)) return false;
  if (cachedWorkUser.orgLevel === 'manager') return true;
  if (task.status === 'review_pe') return cachedWorkUser.orgLevel === 'pe' || cachedWorkUser.orgLevel === 'pm';
  if (task.status === 'review_pm') return cachedWorkUser.orgLevel === 'pm';
  return false;
}

function canApproveDue(task) {
  if (task.dueChangeStatus !== 'pending') return false;
  if (cachedWorkUser.isAdmin) return true;
  if (isTaskSelfClient(task)) return false;
  if (!isSupervisorInTaskScopeClient(task)) return false;
  const assigneeLevel = getAssigneeOrgLevelClient(task);
  if (assigneeLevel === 'pm') return cachedWorkUser.orgLevel === 'manager';
  if (assigneeLevel === 'pe') return cachedWorkUser.orgLevel === 'pm' || cachedWorkUser.orgLevel === 'manager';
  return cachedWorkUser.orgLevel !== 'engineer';
}

function isSupervisor() {
  return cachedWorkUser.isAdmin || cachedWorkUser.orgLevel !== 'engineer';
}

export async function loadWorkDashboard() {
  await resolveCurrentUserIdentity();
  const bodyEl = document.getElementById('work-table-body');
  if (bodyEl) {
    bodyEl.innerHTML = `<div class="p-10 text-center text-sm text-stone-600 dark:text-stone-300">正在載入營運管理組工作清單...</div>`;
  }
  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/work`, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    const data = await res.json();
    if (!res.ok) {
      if (bodyEl) {
        bodyEl.innerHTML = `<div class="p-8 text-center text-sm text-rose-600">${escapeHtml(data?.error || '無法載入工作資料')}</div>`;
      }
      return;
    }
    cachedTasks = Array.isArray(data.tasks) ? data.tasks : [];
    if (data.settings) cachedWorkSettings = data.settings;
    if (data.currentUser) cachedWorkUser = data.currentUser;
    cachedUnitMembers = Array.isArray(data.unitMembers) ? data.unitMembers : [];
    cachedProjectOptions = Array.isArray(data.projectOptions) && data.projectOptions.length > 0
      ? data.projectOptions
      : ['14124 蘇花', '13120 南迴', '組務／其他'];
    cachedProjectFullNames = data.projectFullNames && typeof data.projectFullNames === 'object' ? data.projectFullNames : {};
    cachedSubsystems = Array.isArray(data.subsystems) ? data.subsystems : [];

    renderWorkDashboard();
  } catch {
    if (bodyEl) {
      bodyEl.innerHTML = `<div class="p-8 text-center text-sm text-rose-600">連線異常，無法讀取雲端工作資料庫</div>`;
    }
  }
}

function isTaskInMyAlertScope(task) {
  if (cachedWorkUser.isAdmin || cachedWorkUser.orgLevel === 'manager') return true;
  const myEmail = String(cachedWorkUser.email || '').trim().toLowerCase();
  if (myEmail) {
    if (String(task?.assigneeEmail || '').trim().toLowerCase() === myEmail) return true;
    if (String(task?.deputyEmail || '').trim().toLowerCase() === myEmail) return true;
  }
  if (cachedWorkUser.orgLevel === 'pm' || cachedWorkUser.orgLevel === 'pe') {
    return isSupervisorInTaskScopeClient(task);
  }
  return false;
}

function getMyAlertScopeLabel() {
  if (cachedWorkUser.isAdmin || cachedWorkUser.orgLevel === 'manager') return '全組';
  if (cachedWorkUser.orgLevel === 'pm' || cachedWorkUser.orgLevel === 'pe') return '轄管業務';
  return '個人承辦／代理';
}

function renderWorkDashboard() {
  const manageableSpecs = getManageableSubsystemSpecialties(cachedWorkUser);
  document.getElementById('btn-open-work-settings')?.classList.toggle('hidden', !cachedWorkUser.isAdmin);
  document.getElementById('btn-open-work-subsystems')?.classList.toggle('hidden', manageableSpecs.length === 0);
  document.getElementById('work-view-analytics')?.classList.toggle('hidden', !isSupervisor());

  // 頂部逾期／待審預警橫幅（依職階轄管範圍統計到期件數，排除已結案與免列管／移除）
  const openTasks = cachedTasks.filter(t => !isTaskClosedOrCancelled(t));
  const scopedOpenTasks = openTasks.filter(isTaskInMyAlertScope);
  const overdueCnt = scopedOpenTasks.filter(t => daysUntil(t.dueDate) < 0).length;
  const dueSoonCnt = scopedOpenTasks.filter(t => {
    const d = daysUntil(t.dueDate);
    return d >= 0 && d <= cachedWorkSettings.dueSoonDays;
  }).length;
  const myPendingReviewCnt = openTasks.filter(t => ['review_pe', 'review_pm', 'review_manager'].includes(t.status) && canReviewTask(t)).length;
  const myPendingDueCnt = openTasks.filter(t => canApproveDue(t)).length;
  const scopeLabel = getMyAlertScopeLabel();

  const alertBanner = document.getElementById('work-alert-banner');
  if (alertBanner) {
    if (overdueCnt > 0 || dueSoonCnt > 0 || myPendingReviewCnt > 0 || myPendingDueCnt > 0) {
      alertBanner.classList.remove('hidden');
      alertBanner.innerHTML = `
        <div class="px-3.5 py-2.5 rounded-lg bg-rose-50/80 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/70 flex flex-wrap items-center justify-between gap-2 text-sm">
          <div class="flex flex-wrap items-center gap-3">
            ${overdueCnt > 0 ? `<span class="font-semibold text-rose-700 dark:text-rose-300">🔴 已逾期：${overdueCnt} 件</span>` : ''}
            ${dueSoonCnt > 0 ? `<span class="font-semibold text-amber-700 dark:text-amber-300">🟠 ${cachedWorkSettings.dueSoonDays} 天內到期：${dueSoonCnt} 件</span>` : ''}
            ${myPendingReviewCnt > 0 ? `<span class="font-semibold text-sky-700 dark:text-sky-300">🔵 待您審查結案：${myPendingReviewCnt} 件</span>` : ''}
            ${myPendingDueCnt > 0 ? `<span class="font-semibold text-purple-700 dark:text-purple-300">⏱ 待核准展延：${myPendingDueCnt} 件</span>` : ''}
          </div>
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">範圍：${scopeLabel} ｜ 預警門檻：到期前 ${cachedWorkSettings.dueSoonDays} 天${cachedWorkSettings.teamsWebhookConfigured ? ' ｜ Teams 推播已啟用' : ''}</span>
        </div>
      `;
    } else {
      alertBanner.classList.add('hidden');
      alertBanner.innerHTML = '';
    }
  }

  // 視角切換按鈕樣式
  ['mine', 'all', 'closed', 'analytics'].forEach(v => {
    const btn = document.getElementById(`work-view-${v}`);
    if (!btn) return;
    const active = activeWorkView === v;
    const isHidden = btn.classList.contains('hidden');
    btn.className =
      (isHidden ? 'hidden ' : '') +
      (active
        ? 'px-3 py-1.5 rounded-md text-sm font-semibold whitespace-nowrap bg-white dark:bg-stone-700 text-brand-700 dark:text-brand-300 dark:ring-1 dark:ring-brand-400/50 shadow-2xs transition'
        : 'px-3 py-1.5 rounded-md text-sm font-medium whitespace-nowrap text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white transition');
  });

  // 手機版篩選數量徽章
  const mobileFilterBadge = document.getElementById('work-mobile-filter-badge');
  if (mobileFilterBadge) {
    const activeFilterCount =
      filterProjects.size +
      filterSpecialties.size +
      filterSubsystems.size +
      (filterAlertStatus !== 'all' ? 1 : 0) +
      (filterKeyword.trim() ? 1 : 0);
    mobileFilterBadge.textContent = String(activeFilterCount);
    mobileFilterBadge.classList.toggle('hidden', activeFilterCount === 0);
  }

  const isAnalytics = activeWorkView === 'analytics';
  document.getElementById('work-list-section')?.classList.toggle('hidden', isAnalytics);
  document.getElementById('work-analytics-section')?.classList.toggle('hidden', !isAnalytics);

  if (isAnalytics) {
    renderWorkAnalytics();
  } else {
    renderHierarchicalFilters();
    renderWorkTable();
  }
}

function renderHierarchicalFilters() {
  const projBox = document.getElementById('work-filter-projects');
  const specBox = document.getElementById('work-filter-specialties');
  const subBox = document.getElementById('work-filter-subsystems');

  const pillCls = active =>
    active
      ? 'px-2.5 py-1 rounded-md text-[0.8125rem] font-semibold bg-brand-600 text-white transition cursor-pointer'
      : 'px-2.5 py-1 rounded-md text-[0.8125rem] font-medium bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 hover:bg-stone-200/80 dark:hover:bg-stone-700 transition cursor-pointer';

  if (projBox) {
    const allProjects = Array.from(new Set([...cachedProjectOptions, ...cachedTasks.map(t => t.projectGroup).filter(Boolean)]));
    projBox.innerHTML = allProjects
      .map(
        p =>
          `<button type="button" data-filter-proj="${escapeHtml(p)}" title="${escapeHtml(getFullProjectName(p))}" class="${pillCls(filterProjects.has(p))}">${escapeHtml(formatShortProjectName(p))}</button>`
      )
      .join('');
  }

  if (specBox) {
    specBox.innerHTML = SPECIALTY_OPTIONS.map(
      s => `<button type="button" data-filter-spec="${escapeHtml(s)}" class="${pillCls(filterSpecialties.has(s))}">${escapeHtml(s)}</button>`
    ).join('');
  }

  const subRow = document.getElementById('work-filter-subsystems-row');
  if (subRow && subBox) {
    // 子系統平時隱藏，先點選專業後才顯示對應子系統
    if (filterSpecialties.size === 0) {
      subRow.classList.add('hidden');
      filterSubsystems.clear();
      subBox.innerHTML = '';
    } else {
      subRow.classList.remove('hidden');
      const subSet = new Set();
      cachedSubsystems.forEach(s => {
        if (filterSpecialties.has(s.specialty)) subSet.add(s.name);
      });
      cachedTasks.forEach(t => {
        if (filterProjects.size > 0 && !filterProjects.has(t.projectGroup)) return;
        if (filterSpecialties.has(t.specialty) && t.subsystem) subSet.add(t.subsystem);
      });
      const subs = Array.from(subSet);
      subBox.innerHTML =
        subs.length > 0
          ? subs
              .map(s => `<button type="button" data-filter-sub="${escapeHtml(s)}" class="${pillCls(filterSubsystems.has(s))}">${escapeHtml(s)}</button>`)
              .join('')
          : '<span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">此專業尚未建置子系統（可由主管於「子系統管理」新增）</span>';
    }
  }
}

function renderWorkTable() {
  const bodyEl = document.getElementById('work-table-body');
  if (!bodyEl) return;

  const myEmail = (cachedWorkUser.email || '').toLowerCase();
  const kw = filterKeyword.trim().toLowerCase();

  let list = cachedTasks.filter(t => {
    if (activeWorkView === 'closed') {
      if (!isTaskClosedOrCancelled(t)) return false;
      if (closedSubFilter === 'closed' && t.status !== 'closed') return false;
      if (closedSubFilter === 'cancelled' && t.status !== 'cancelled') return false;
    } else if (activeWorkView === 'mine') {
      if (isTaskClosedOrCancelled(t)) return false;
      const isMine = (t.assigneeEmail || '').toLowerCase() === myEmail;
      const isDeputy = Boolean(myEmail) && (t.deputyEmail || '').toLowerCase() === myEmail;
      const needMyReview = ['review_pe', 'review_pm', 'review_manager'].includes(t.status) && canReviewTask(t);
      const needMyDue = canApproveDue(t);
      if (!isMine && !isDeputy && !needMyReview && !needMyDue) return false;
    } else {
      if (isTaskClosedOrCancelled(t)) return false;
    }

    if (filterProjects.size > 0 && !filterProjects.has(t.projectGroup)) return false;
    if (filterSpecialties.size > 0 && !filterSpecialties.has(t.specialty)) return false;
    if (filterSubsystems.size > 0 && !filterSubsystems.has(t.subsystem)) return false;

    const d = daysUntil(t.dueDate);
    if (filterAlertStatus === 'overdue' && !(!isTaskClosedOrCancelled(t) && d < 0)) return false;
    if (filterAlertStatus === 'due_soon' && !(!isTaskClosedOrCancelled(t) && d >= 0 && d <= cachedWorkSettings.dueSoonDays)) return false;
    if (filterAlertStatus === 'review' && !['review_pe', 'review_pm', 'review_manager'].includes(t.status)) return false;
    if (filterAlertStatus === 'pending_due' && t.dueChangeStatus !== 'pending') return false;

    if (kw) {
      const hay = `${t.id} ${t.projectGroup} ${getFullProjectName(t.projectGroup)} ${t.specialty} ${t.subsystem} ${t.title} ${t.assigneeName} ${t.deputyName || ''} ${t.progressNote}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  const dir = workSortDir === 'asc' ? 1 : -1;
  list.sort((a, b) => {
    const pick = x => {
      switch (workSortCol) {
        case 'id': return x.id;
        case 'projectGroup': return x.projectGroup;
        case 'specialty': return x.specialty;
        case 'subsystem': return x.subsystem;
        case 'title': return x.title;
        case 'assigneeName': return x.assigneeName;
        case 'status': return getStatusMeta(x).pct;
        case 'createdAt': return x.createdAt;
        case 'dueDate': return x.dueDate || '9999-12-31';
        default: return x.id;
      }
    };
    const va = pick(a);
    const vb = pick(b);
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va).localeCompare(String(vb), 'zh-Hant', { numeric: true }) * dir;
  });

  const sortBtn = (col, label) => {
    const active = workSortCol === col;
    const arrow = active ? (workSortDir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
    return `<button type="button" data-sort-work="${col}" class="inline-flex items-center gap-0.5 hover:text-brand-700 dark:hover:text-brand-400 font-semibold transition">${escapeHtml(label)}<span class="text-xs opacity-70">${arrow}</span></button>`;
  };

  const closedFilterBarHtml =
    activeWorkView === 'closed'
      ? `<div class="px-3 py-2 border-b border-stone-200/70 dark:border-stone-800 bg-stone-50/60 dark:bg-stone-800/30 flex flex-wrap items-center gap-1.5 text-xs">
          <span class="text-stone-600 dark:text-stone-300 font-medium mr-1">歸檔類別：</span>
          ${[
            ['all', '全部（含免列管／移除）'],
            ['closed', '正常結案'],
            ['cancelled', '免列管／誤繕／測試']
          ]
            .map(
              ([k, lbl]) =>
                `<button type="button" data-closed-subfilter="${k}" class="px-2.5 py-1 rounded-md font-medium transition ${closedSubFilter === k ? 'bg-brand-600 text-white font-semibold' : 'bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800'}">${lbl}</button>`
            )
            .join('')}
        </div>`
      : '';

  if (list.length === 0) {
    bodyEl.innerHTML = `${closedFilterBarHtml}<div class="p-10 text-center text-sm text-stone-600 dark:text-stone-300">目前沒有符合篩選條件的工作事項，可點擊上方「+ 登錄／指派工作」建立！</div>`;
    return;
  }

  const cardsHtml = list
    .map(t => {
      const d = daysUntil(t.dueDate);
      const isOverdue = !isTaskClosedOrCancelled(t) && d < 0;
      const isDueSoon = !isTaskClosedOrCancelled(t) && d >= 0 && d <= cachedWorkSettings.dueSoonDays;
      const st = getStatusMeta(t);
      const dueBadge =
        t.status === 'cancelled'
          ? `<span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs">${escapeHtml(st.label)}</span>`
          : t.status === 'closed'
            ? '<span class="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 text-xs">已結案</span>'
            : isOverdue
              ? `<span class="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/60 text-rose-700 dark:text-rose-200 text-xs font-semibold">逾期 ${Math.abs(d)} 天</span>`
              : isDueSoon
                ? `<span class="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200 text-xs font-semibold">${d === 0 ? '今日到期' : `剩 ${d} 天`}</span>`
                : '';
      const cardBg =
        selectedTaskId === t.id
          ? 'bg-brand-50/70 dark:bg-brand-900/25 border-l-4 border-l-brand-600'
          : isOverdue
            ? 'bg-rose-50/60 dark:bg-rose-950/20'
            : isDueSoon
              ? 'bg-amber-50/40 dark:bg-amber-950/15'
              : 'bg-white dark:bg-stone-900/40';
      return `
        <div data-open-task="${t.id}" class="${cardBg} p-3 space-y-1.5 cursor-pointer active:bg-stone-100 dark:active:bg-stone-800/60 transition">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 min-w-0 text-[0.8125rem]">
              <span class="font-mono font-semibold text-stone-600 dark:text-stone-300 shrink-0">${t.id}</span>
              <span class="font-medium text-stone-800 dark:text-stone-100 truncate">${escapeHtml(formatShortProjectName(t.projectGroup))}</span>
              <span class="text-stone-600 dark:text-stone-300 shrink-0">· ${escapeHtml(t.specialty)}${t.subsystem ? `/${escapeHtml(t.subsystem)}` : ''}</span>
            </div>
            <span class="px-2 py-0.5 rounded-md text-xs font-semibold shrink-0 ${st.cls}">${escapeHtml(st.label)}</span>
          </div>
          <div class="text-sm font-semibold text-stone-900 dark:text-stone-100 leading-snug line-clamp-2 flex items-start gap-1">
            ${t.recurringRuleId ? '<span class="px-1 py-0.2 rounded bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200 text-xs font-medium shrink-0 mt-0.5">例行</span>' : ''}
            ${t.sourceSheetNo ? `<span class="px-1 py-0.2 rounded bg-sky-100 dark:bg-sky-900/50 text-sky-700 dark:text-sky-300 text-xs font-medium shrink-0 mt-0.5">${escapeHtml(t.sourceFormType || '來文')}</span>` : ''}
            <span>${escapeHtml(t.title)}</span>
          </div>
          ${t.progressNote ? `<div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 line-clamp-1">${escapeHtml(t.progressNote)}</div>` : ''}
          <div class="flex flex-wrap items-center justify-between gap-2 pt-1 text-[0.8125rem]">
            <span class="text-stone-600 dark:text-stone-300">
              ${t.assigneeEmail ? `承辦：${escapeHtml(t.assigneeName || '-')}${getMemberByEmail(t.assigneeEmail)?.isOnLeave && !isTaskClosedOrCancelled(t) ? ' <span class="px-1 rounded bg-amber-200 dark:bg-amber-900/70 text-amber-900 dark:text-amber-100 text-xs font-semibold">留停中</span>' : ''}` : '<span class="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-xs font-semibold">待指派</span>'}
              ${t.deputyName ? `<span class="text-xs text-stone-600 dark:text-stone-300 ml-1">（代：${escapeHtml(t.deputyName)}）</span>` : ''}
            </span>
            <div class="flex items-center gap-1 font-mono">
              ${
                t.dueDate
                  ? `<span class="${isOverdue ? 'text-rose-700 dark:text-rose-300 font-bold' : 'text-stone-600 dark:text-stone-300'}">${escapeHtml(formatRocDate(t.dueDate))}</span>${dueBadge}`
                  : '<span class="px-1.5 py-0.5 rounded bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 text-xs font-medium">待分派設定</span>'
              }
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  const rowsHtml = list
    .map(t => {
      const d = daysUntil(t.dueDate);
      const isOverdue = t.status !== 'closed' && d < 0;
      const isDueSoon = t.status !== 'closed' && d >= 0 && d <= cachedWorkSettings.dueSoonDays;
      const st = getStatusMeta(t);
      const dueBadge =
        t.status === 'cancelled'
          ? `<span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs">${escapeHtml(st.label)}</span>`
          : t.status === 'closed'
            ? '<span class="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 text-xs">已結案</span>'
            : isOverdue
              ? `<span class="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/60 text-rose-700 dark:text-rose-200 text-xs font-semibold">逾期 ${Math.abs(d)} 天</span>`
              : isDueSoon
                ? `<span class="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200 text-xs font-semibold">${d === 0 ? '今日到期' : `剩 ${d} 天`}</span>`
                : '';
      const extBadge =
        t.dueChangeStatus === 'pending'
          ? `<div class="mt-0.5 text-xs text-purple-700 dark:text-purple-300 font-medium">⏱ 申請展延至 ${escapeHtml(formatRocDate(t.pendingDueDate))}</div>`
          : '';
      const rowBg =
        selectedTaskId === t.id
          ? 'bg-brand-50/70 dark:bg-brand-900/25 border-l-4 border-l-brand-600'
          : isOverdue
            ? 'bg-rose-50/60 dark:bg-rose-950/20 hover:bg-rose-50 dark:hover:bg-rose-950/35'
            : isDueSoon
              ? 'bg-amber-50/40 dark:bg-amber-950/15 hover:bg-amber-50/80 dark:hover:bg-amber-950/30'
              : 'hover:bg-stone-50/90 dark:hover:bg-stone-800/40';
      const createdDate = t.createdAt ? formatRocDate(t.createdAt) : '-';
      const assigneeOnLeave = !isTaskClosedOrCancelled(t) && Boolean(getMemberByEmail(t.assigneeEmail)?.isOnLeave);

      return `
        <tr data-open-task="${t.id}" class="${rowBg} cursor-pointer transition">
          <td class="py-2.5 px-3 font-mono text-sm font-semibold text-stone-600 dark:text-stone-300 whitespace-nowrap">${t.id}</td>
          <td class="py-2.5 px-2 text-sm font-medium text-stone-800 dark:text-stone-100 whitespace-nowrap" title="${escapeHtml(getFullProjectName(t.projectGroup))}">${escapeHtml(formatShortProjectName(t.projectGroup))}</td>
          <td class="py-2.5 px-2 text-sm text-stone-700 dark:text-stone-200 whitespace-nowrap">${escapeHtml(t.specialty)}</td>
          <td class="py-2.5 px-2 text-sm text-stone-600 dark:text-stone-300 whitespace-nowrap">${escapeHtml(t.subsystem || '-')}</td>
          <td class="py-2.5 px-2 text-sm text-stone-900 dark:text-stone-100 max-w-[260px]">
            <div class="font-semibold line-clamp-1 flex items-center gap-1" title="${escapeHtml(t.title)}">
              ${t.recurringRuleId ? '<span class="px-1 py-0.2 rounded bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200 text-xs font-medium shrink-0">例行</span>' : ''}
              ${t.sourceSheetNo ? `<span class="px-1 py-0.2 rounded bg-sky-100 dark:bg-sky-900/50 text-sky-700 dark:text-sky-300 text-xs font-medium shrink-0">${escapeHtml(t.sourceFormType || '來文')}</span>` : ''}
              <span class="truncate">${escapeHtml(t.title)}</span>
            </div>
            ${t.progressNote ? `<div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 line-clamp-1" title="${escapeHtml(t.progressNote)}">${escapeHtml(t.progressNote)}</div>` : ''}
          </td>
          <td class="py-2.5 px-2 text-sm text-stone-700 dark:text-stone-200 whitespace-nowrap">
            <div>${t.assigneeEmail ? `${escapeHtml(t.assigneeName || '-')}${assigneeOnLeave ? ' <span class="px-1 py-0.2 rounded bg-amber-200 dark:bg-amber-900/70 text-amber-900 dark:text-amber-100 text-xs font-semibold">留停中</span>' : ''}` : '<span class="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-xs font-semibold">待指派</span>'}</div>
            ${t.deputyName ? `<div class="text-xs text-stone-600 dark:text-stone-300">代：${escapeHtml(t.deputyName)}${myEmail && (t.deputyEmail || '').toLowerCase() === myEmail ? ' <span class="px-1 rounded bg-sky-100 dark:bg-sky-900/50 text-sky-700 dark:text-sky-300 font-semibold">我代理</span>' : ''}</div>` : ''}
          </td>
          <td class="py-2.5 px-2 whitespace-nowrap">
            <span class="px-2 py-0.5 rounded-md text-xs font-semibold ${st.cls}">${escapeHtml(st.label)}</span>
            <div class="w-20 h-1 rounded-full bg-stone-200 dark:bg-stone-700 mt-1 overflow-hidden">
              <div class="h-full bg-brand-600" style="width:${st.pct}%"></div>
            </div>
          </td>
          <td class="py-2.5 px-2 font-mono text-[0.8125rem] text-stone-600 dark:text-stone-300 whitespace-nowrap">${escapeHtml(createdDate)}</td>
          <td class="py-2.5 px-3 font-mono text-sm whitespace-nowrap">
            <div class="flex items-center gap-1.5">
              ${
                t.dueDate
                  ? `<span class="${isOverdue ? 'text-rose-700 dark:text-rose-300 font-bold' : 'text-stone-700 dark:text-stone-200'}">${escapeHtml(formatRocDate(t.dueDate))}</span>${dueBadge}`
                  : '<span class="px-1.5 py-0.5 rounded bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 text-xs font-medium">待分派設定</span>'
              }
            </div>
            ${extBadge}
          </td>
        </tr>
      `;
    })
    .join('');

  bodyEl.innerHTML = `
    ${closedFilterBarHtml}
    <div class="px-3 py-1.5 bg-stone-50/40 dark:bg-stone-800/20 border-b border-stone-200/70 dark:border-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300 flex items-center justify-between gap-2">
      <span>💡 點擊任一工作即可展開編輯、提交審查、主管簽核或申請展延<span class="hidden md:inline">；點欄位名稱可排序</span></span>
      <span class="font-mono whitespace-nowrap shrink-0">共 ${list.length} 件</span>
    </div>
    <div class="md:hidden divide-y divide-stone-100 dark:divide-stone-800">
      ${cardsHtml}
    </div>
    <div class="hidden md:block overflow-x-auto max-h-[68vh] overflow-y-auto custom-scrollbar">
      <table class="w-full text-left border-collapse">
        <thead>
          <tr class="sticky top-0 z-10 border-b border-stone-200 dark:border-stone-700 bg-stone-50 dark:bg-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300">
            <th class="py-2.5 px-3">${sortBtn('id', '項次')}</th>
            <th class="py-2.5 px-2">${sortBtn('projectGroup', '計畫')}</th>
            <th class="py-2.5 px-2">${sortBtn('specialty', '專業')}</th>
            <th class="py-2.5 px-2">${sortBtn('subsystem', '子系統')}</th>
            <th class="py-2.5 px-2">${sortBtn('title', '工作事項／辦理情形')}</th>
            <th class="py-2.5 px-2">${sortBtn('assigneeName', '承辦工程師')}</th>
            <th class="py-2.5 px-2">${sortBtn('status', '審查進度')}</th>
            <th class="py-2.5 px-2">${sortBtn('createdAt', '登錄時間')}</th>
            <th class="py-2.5 px-3">${sortBtn('dueDate', '預計完成時間')}</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-stone-100 dark:divide-stone-800">${rowsHtml}</tbody>
      </table>
    </div>
  `;

  if (selectedTaskId) {
    const found = cachedTasks.find(x => x.id === selectedTaskId);
    if (found) renderWorkDetailPanel(found);
  }
}

async function renderWorkDetailPanel(task) {
  selectedTaskId = task.id;
  const panel = document.getElementById('work-detail-panel');
  if (!panel) return;
  panel.classList.remove('hidden');

  const st = getStatusMeta(task);
  const isCancelled = task.status === 'cancelled';
  const canApprove = !isCancelled && ['review_pe', 'review_pm', 'review_manager'].includes(task.status) && canReviewTask(task);
  const canExtAct = !isCancelled && canApproveDue(task);
  const canAssignOthers = cachedWorkUser.isAdmin || cachedWorkUser.orgLevel !== 'engineer';
  const canEdit = !isCancelled && canEditTaskClient(task);
  const canSubmit = !isCancelled && canSubmitTaskClient(task);
  const canDelete = !isCancelled && (cachedWorkUser.isAdmin || isSupervisorInTaskScopeClient(task));
  const canHardDelete = isCancelled && cachedWorkUser.isAdmin;
  const editDisabledAttr = canEdit ? '' : 'disabled';
  const assigneeDisabledAttr = !canEdit || !canAssignOthers ? 'disabled' : '';
  const levelDisabledAttr = !canEdit || !canAssignOthers ? 'disabled' : '';

  const editProjPool = task.projectGroup && !cachedProjectOptions.includes(task.projectGroup)
    ? [...cachedProjectOptions, task.projectGroup]
    : cachedProjectOptions;
  const projOpts = editProjPool
    .map(p => `<option value="${escapeHtml(p)}" ${task.projectGroup === p ? 'selected' : ''}>${escapeHtml(formatShortProjectName(p))}</option>`)
    .join('');
  const specOpts = SPECIALTY_OPTIONS.map(
    s => `<option value="${escapeHtml(s)}" ${task.specialty === s ? 'selected' : ''}>${escapeHtml(s)}</option>`
  ).join('');
  const memberOpts = getActiveSelectableMembers(task.assigneeEmail)
    .map(m => {
      const val = `${m.displayName}||${m.email}`;
      const sel = m.email.toLowerCase() === (task.assigneeEmail || '').toLowerCase() ? 'selected' : '';
      const leaveTag = m.isOnLeave ? ' [留停中]' : '';
      return `<option value="${escapeHtml(val)}" ${sel}>${escapeHtml(m.displayName)}${leaveTag} (${escapeHtml(m.empNo || m.email)})</option>`;
    })
    .join('');
  const deputyOpts = [
    '<option value="">-- 無代理人 --</option>',
    ...getActiveSelectableMembers(task.deputyEmail).map(m => {
      const val = `${m.displayName}||${m.email}`;
      const sel = m.email.toLowerCase() === (task.deputyEmail || '').toLowerCase() ? 'selected' : '';
      const leaveTag = m.isOnLeave ? ' [留停中]' : '';
      return `<option value="${escapeHtml(val)}" ${sel}>${escapeHtml(m.displayName)}${leaveTag} (${escapeHtml(m.empNo || m.email)})</option>`;
    })
  ].join('');
  const buildSubOpts = (spec, currentSub) => {
    const names = cachedSubsystems.filter(s => s.specialty === spec).map(s => s.name);
    const list = ['<option value="">-- 請選擇子系統 --</option>', ...names.map(n => `<option value="${escapeHtml(n)}" ${n === currentSub ? 'selected' : ''}>${escapeHtml(n)}</option>`)];
    if (currentSub && !names.includes(currentSub)) {
      list.push(`<option value="${escapeHtml(currentSub)}" selected>${escapeHtml(currentSub)}（原資料）</option>`);
    }
    return list.join('');
  };

  const stepperHtml = st.levelSteps
    .map((label, idx) => {
      const done = idx < st.step;
      const cur = idx === st.step;
      const cls = done
        ? 'bg-brand-600 text-white'
        : cur
          ? 'bg-brand-100 dark:bg-brand-900/60 text-brand-800 dark:text-brand-200 ring-2 ring-brand-500 font-bold'
          : 'bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300';
      return `<span class="px-2.5 py-1 rounded-full text-[0.8125rem] ${cls}">${idx + 1}. ${escapeHtml(label)}</span>`;
    })
    .join('<span class="text-stone-300 dark:text-stone-600">→</span>');

  panel.innerHTML = `
    <div class="surface-card p-4 sm:p-5 space-y-4">
      <div class="flex flex-wrap items-start justify-between gap-2 border-b border-stone-200 dark:border-stone-800 pb-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2 py-0.5 rounded bg-brand-50 dark:bg-brand-900/40 text-brand-700 dark:text-brand-400 font-mono text-sm font-bold">${task.id}</span>
            <h3 class="font-bold text-sm text-stone-900 dark:text-stone-100">${escapeHtml(task.title)}</h3>
            <span class="px-2 py-0.5 rounded text-xs font-semibold ${st.cls}">${escapeHtml(st.label)}</span>
          </div>
          <p class="text-[0.8125rem] text-stone-600 dark:text-stone-300 mt-1">
            登錄人：${escapeHtml(task.createdByName || '-')} ｜ 登錄時間：${escapeHtml(task.createdAt ? formatRocDateTime(task.createdAt, { includeSeconds: true }) : '-')} ｜ 累計展延：${task.extensionCount} 次
            ${
              task.sourceSheetNo
                ? ` ｜ 來源：${escapeHtml(task.sourceFormType || '內網表單')} <span class="font-mono">${escapeHtml(task.sourceSheetNo)}</span>${task.sourceDocNo ? ` (${escapeHtml(task.sourceDocNo)})` : ''}${task.sourceUrl && task.sourceUrl.startsWith('https://ona.ceci.com.tw/') ? ` <a href="${escapeHtml(task.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="text-brand-700 dark:text-brand-400 hover:underline font-medium">開啟原表單↗</a>` : ''}`
                : ''
            }
          </p>
        </div>
        <button type="button" id="btn-close-work-detail" class="px-2.5 py-1 rounded-md border border-stone-200 dark:border-stone-700 text-sm text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800">關閉明細</button>
      </div>

      <!-- Visual Approval Stepper -->
      <div class="flex flex-wrap items-center gap-1.5 bg-stone-50/80 dark:bg-stone-800/40 p-2.5 rounded-lg border border-stone-200/70 dark:border-stone-700/70">
        ${stepperHtml}
      </div>

      ${
        task.lastReviewNote
          ? `<div class="p-2.5 rounded-lg bg-sky-50/80 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800 text-sm text-sky-900 dark:text-sky-200">💬 最新審查／簽核意見：${escapeHtml(task.lastReviewNote)}</div>`
          : ''
      }

      ${
        task.dueChangeStatus === 'pending'
          ? `
        <div class="p-3 rounded-lg bg-purple-50 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-800 flex flex-wrap items-center justify-between gap-2 text-sm">
          <div class="text-purple-900 dark:text-purple-200">
            <strong>⏱ 預計完成時間展延申請：</strong>由 <span class="font-mono">${escapeHtml(formatRocDate(task.dueDate))}</span> 申請調整為 <span class="font-mono font-bold">${escapeHtml(formatRocDate(task.pendingDueDate))}</span>（原因：${escapeHtml(task.dueChangeReason || '未填寫')}）
          </div>
          ${
            canExtAct
              ? `
            <div class="flex items-center gap-1.5">
              <button type="button" id="btn-approve-due" class="px-3 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[0.8125rem] font-semibold">核准展延</button>
              <button type="button" id="btn-reject-due" class="px-3 py-1 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-[0.8125rem] font-semibold">退回展延</button>
            </div>
          `
              : '<span class="text-[0.8125rem] text-purple-600">等待上一層主管核准中</span>'
          }
        </div>
      `
          : ''
      }

      <!-- Workflow Action Strip -->
      <div class="flex flex-wrap items-center gap-2">
        ${
          canSubmit
            ? `<button type="button" id="btn-submit-task-review" class="px-3.5 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold flex items-center gap-1.5"><i class="ph-bold ph-paper-plane-tilt"></i><span>工作完成，提交主管審查</span></button>`
            : ''
        }
        ${
          canApprove
            ? `
          <button type="button" id="btn-approve-task" class="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold flex items-center gap-1.5"><i class="ph-bold ph-check-circle"></i><span>審查通過（核定／續送）</span></button>
          <button type="button" id="btn-reject-task" class="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-sm font-semibold flex items-center gap-1.5"><i class="ph-bold ph-arrow-u-up-left"></i><span>退回修正</span></button>
        `
            : ''
        }
      </div>

      ${
        isCancelled
          ? `<div class="p-3 rounded-lg bg-slate-100 dark:bg-slate-800/80 border border-slate-300 dark:border-slate-700 text-sm text-slate-800 dark:text-slate-100">
              <strong>🗂 已移除歸檔（${escapeHtml(task.cancelReason || '已移除')}）：</strong>${escapeHtml(task.lastReviewNote || '未填寫補充說明')}
              <div class="text-xs text-slate-600 dark:text-slate-300 mt-0.5">${task.cancelReason === '免列管歸檔' ? '已保留原內網來文單號防重複匯入；本筆不計入主管統計分析。' : '已解除原內網來文單號鎖定，允許重新匯入建單；本筆不計入主管統計分析。'}</div>
            </div>`
          : !canEdit
            ? `<div class="p-2.5 rounded-lg bg-stone-100 dark:bg-stone-800/70 border border-stone-200 dark:border-stone-700 text-sm text-stone-700 dark:text-stone-200">🔒 唯讀檢視模式（僅承辦人、代理人或負責主管可修改此工作）</div>`
            : ''
      }

      <!-- Edit Form (single-field searchable comboboxes) -->
      <form id="work-edit-form" class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-sm pt-2 border-t border-stone-200/80 dark:border-stone-800">
        <div class="flex flex-col gap-1">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">計畫</span>
          <select id="edit-task-project" name="projectGroup" ${editDisabledAttr} class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 disabled:opacity-60">${projOpts}</select>
        </div>
        <div class="flex flex-col gap-1">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">專業</span>
          <select id="edit-task-specialty" name="specialty" ${editDisabledAttr} class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 disabled:opacity-60">${specOpts}</select>
        </div>
        <div class="flex flex-col gap-1">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">子系統</span>
          <select id="edit-task-subsystem" name="subsystem" ${editDisabledAttr} class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 disabled:opacity-60">${buildSubOpts(task.specialty, task.subsystem)}</select>
        </div>
        <label class="flex flex-col gap-1">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">結案審核層級</span>
          <select name="approvalLevel" ${levelDisabledAttr} class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 disabled:opacity-60">
            <option value="pe" ${task.approvalLevel === 'pe' ? 'selected' : ''}>承辦 → 計畫工程師（結案）</option>
            <option value="pm" ${task.approvalLevel === 'pm' ? 'selected' : ''}>承辦 → 計畫工程師 → 計畫經理（結案）</option>
            <option value="manager" ${task.approvalLevel === 'manager' ? 'selected' : ''}>承辦 → 計畫工程師 → 計畫經理 → 副理（結案）</option>
          </select>
        </label>
        <label class="flex flex-col gap-1 sm:col-span-2">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">工作事項</span>
          <input type="text" name="title" value="${escapeHtml(task.title)}" ${editDisabledAttr} required class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 disabled:opacity-60" />
        </label>
        <div class="flex flex-col gap-1">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">承辦工程師</span>
          <select id="edit-task-assignee" name="assigneeSelect" ${assigneeDisabledAttr} class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 disabled:opacity-60">${memberOpts}</select>
        </div>
        <div class="flex flex-col gap-1">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">代理人（可代更新與送審）</span>
          <select id="edit-task-deputy" name="deputySelect" ${editDisabledAttr} class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 disabled:opacity-60">${deputyOpts}</select>
        </div>
        <label class="flex flex-col gap-1">
          <span id="edit-task-due-label" class="text-[0.8125rem] text-stone-600 dark:text-stone-300">${task.dueDate ? '預計完成時間（民國，修改須主管同意）' : '預計完成時間（民國，待分派時可選填）'}</span>
          <input type="text" id="edit-task-due-date" name="dueDate" data-roc-date="true" data-iso="${escapeHtml(task.dueDate)}" value="${escapeHtml(formatRocDate(task.dueDate))}" placeholder="例：115/12/31" ${editDisabledAttr} ${task.dueDate || task.assigneeEmail ? 'required' : ''} class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 font-mono disabled:opacity-60" />
        </label>
        <label class="flex flex-col gap-1 col-span-2 sm:col-span-3">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300">辦理情形（每次更新皆會留存歷次更新紀錄）</span>
          <textarea name="progressNote" rows="4" ${editDisabledAttr} class="px-2.5 py-1.5 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 resize-y leading-relaxed disabled:opacity-60">${escapeHtml(task.progressNote)}</textarea>
        </label>
        <div class="col-span-2 sm:col-span-4 flex items-center justify-between pt-1">
          ${
            canHardDelete
              ? `<button type="button" id="btn-hard-delete-work-task" class="px-2.5 py-1.5 rounded-md text-sm text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 hover:bg-rose-50 dark:hover:bg-rose-950/50">徹底永久刪除</button>`
              : canDelete
                ? `<button type="button" id="btn-delete-work-task" class="px-2.5 py-1.5 rounded-md text-sm text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50">移除／免列管</button>`
                : '<span></span>'
          }
          ${canEdit ? `<button type="submit" class="px-4 py-1.5 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-semibold">儲存修改</button>` : ''}
        </div>
      </form>

      <!-- Approval & Change Log -->
      <div id="work-task-logs-box" class="pt-2 border-t border-stone-200/70 dark:border-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300">正在載入簽核歷程...</div>
    </div>
  `;

  document.getElementById('btn-close-work-detail')?.addEventListener('click', () => {
    selectedTaskId = null;
    panel.classList.add('hidden');
  });

  const runAction = async (action, promptMsg = '') => {
    let note = '';
    if (promptMsg) {
      const inp = window.prompt(promptMsg, '');
      if (inp === null) return;
      note = inp;
    }
    const res = await fetch(`${PROXY_BASE_URL}/api/work/${task.id}/action`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action, note })
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '操作失敗');
      return;
    }
    showToast('已更新簽核狀態！');
    await loadWorkDashboard();
  };

  document.getElementById('btn-submit-task-review')?.addEventListener('click', () => runAction('submit', '可填寫本次提交審查補充說明（選填）：'));
  document.getElementById('btn-approve-task')?.addEventListener('click', () => runAction('approve', '可填寫審查意見（選填）：'));
  document.getElementById('btn-reject-task')?.addEventListener('click', () => runAction('reject', '請填寫退回修正原因：'));
  document.getElementById('btn-approve-due')?.addEventListener('click', () => runAction('approve_due'));
  document.getElementById('btn-reject-due')?.addEventListener('click', () => runAction('reject_due', '請填寫退回展延原因（選填）：'));

  document.getElementById('btn-delete-work-task')?.addEventListener('click', () => {
    pendingCancelTaskId = task.id;
    const modal = document.getElementById('modal-cancel-work-task');
    const titleEl = document.getElementById('cancel-work-modal-title');
    const form = document.getElementById('form-cancel-work-task');
    form?.reset();
    if (titleEl) {
      titleEl.textContent = `即將移除工作 ${task.id}「${task.title}」。請選擇原因，系統將留存歷程並列入「已結案」供日後查核。`;
    }
    modal?.classList.remove('hidden');
  });

  document.getElementById('btn-hard-delete-work-task')?.addEventListener('click', async () => {
    if (!window.confirm(`確定要「徹底永久刪除」工作 ${task.id} 嗎？刪除後將完全無法復原！`)) return;
    const res = await fetch(`${PROXY_BASE_URL}/api/work/${task.id}?permanent=true`, {
      method: 'DELETE',
      headers: buildAuthHeaders()
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(d?.error || '永久刪除失敗');
      return;
    }
    selectedTaskId = null;
    panel.classList.add('hidden');
    showToast(`已徹底永久刪除工作 ${task.id}`);
    await loadWorkDashboard();
  });

  const syncEditSubPool = (spec, curSub) => {
    const names = cachedSubsystems.filter(s => s.specialty === spec).map(s => s.name);
    const items = [{ value: '', label: '-- 請選擇子系統 --' }, ...names.map(n => ({ value: n, label: n }))];
    if (curSub && !names.includes(curSub)) items.push({ value: curSub, label: `${curSub}（原資料）` });
    setSearchableSelectOptions('edit-task-subsystem', items, curSub);
  };
  const editAssigneePoolItems = getActiveSelectableMembers(task.assigneeEmail).map(m => ({
    value: `${m.displayName}||${m.email}`,
    label: `${m.displayName}${m.isOnLeave ? ' [留停中]' : ''}${m.empNo ? ` (${m.empNo})` : ''}`
  }));
  const editDeputyPoolItems = getActiveSelectableMembers(task.deputyEmail).map(m => ({
    value: `${m.displayName}||${m.email}`,
    label: `${m.displayName}${m.isOnLeave ? ' [留停中]' : ''}${m.empNo ? ` (${m.empNo})` : ''}`
  }));
  const editAssigneeItems = !task.assigneeEmail
    ? [{ value: '', label: '-- 尚未指派（待主管分派） --' }, ...editAssigneePoolItems]
    : editAssigneePoolItems;
  const curAssItem = editAssigneePoolItems.find(x => x.value.toLowerCase().endsWith(`||${(task.assigneeEmail || '').toLowerCase()}`));
  const curDepItem = editDeputyPoolItems.find(x => x.value.toLowerCase().endsWith(`||${(task.deputyEmail || '').toLowerCase()}`));
  const editProjPoolForCombo = task.projectGroup && !cachedProjectOptions.includes(task.projectGroup)
    ? [...cachedProjectOptions, task.projectGroup]
    : cachedProjectOptions;
  setSearchableSelectOptions('edit-task-project', buildProjectComboItems(editProjPoolForCombo), task.projectGroup);
  setSearchableSelectOptions('edit-task-specialty', SPECIALTY_OPTIONS.map(s => ({ value: s, label: s })), task.specialty);
  syncEditSubPool(task.specialty, task.subsystem);
  setSearchableSelectOptions('edit-task-assignee', editAssigneeItems, curAssItem ? curAssItem.value : '');
  setSearchableSelectOptions('edit-task-deputy', [{ value: '', label: '-- 無代理人 --' }, ...editDeputyPoolItems], curDepItem ? curDepItem.value : '');

  initRocDatePicker(document.getElementById('edit-task-due-date'));

  [
    ['edit-task-project', '選擇或輸入計畫...'],
    ['edit-task-specialty', '選擇或輸入專業...'],
    ['edit-task-subsystem', '選擇或輸入子系統...'],
    ['edit-task-assignee', '選擇或輸入姓名／員編...'],
    ['edit-task-deputy', '選擇或輸入代理人...']
  ].forEach(([sId, ph]) => enhanceSearchableCombobox(sId, ph));

  const syncEditDueDateRequirement = () => {
    const dueInput = document.getElementById('edit-task-due-date');
    const dueLabel = document.getElementById('edit-task-due-label');
    const hasAssignee = Boolean(document.getElementById('edit-task-assignee')?.value || (!canAssignOthers && task.assigneeEmail));
    if (dueInput) dueInput.required = hasAssignee || Boolean(task.dueDate);
    if (dueLabel) {
      if (task.dueDate) {
        dueLabel.textContent = '預計完成時間（修改須主管同意）';
      } else if (hasAssignee) {
        dueLabel.textContent = '預計完成時間 *（指派承辦人時必填）';
      } else {
        dueLabel.textContent = '預計完成時間（待分派時可選填，指派承辦人時必填）';
      }
    }
  };
  syncEditDueDateRequirement();
  document.getElementById('edit-task-assignee')?.addEventListener('change', syncEditDueDateRequirement);

  document.getElementById('edit-task-specialty')?.addEventListener('change', e => {
    syncEditSubPool(e.target.value, '');
  });

  document.getElementById('work-edit-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    if (!canEdit) return;
    const fd = new FormData(e.target);
    const newDue = getRocInputIso(document.getElementById('edit-task-due-date'));
    const selAssignee = String(fd.get('assigneeSelect') || '');
    const [aName = '', aEmail = ''] = selAssignee
      ? selAssignee.split('||')
      : canAssignOthers
        ? ['', '']
        : [task.assigneeName, task.assigneeEmail];
    if (aEmail && !newDue) {
      showToast('指派承辦人時，請填寫正確的民國預計完成時間（例：115/12/31）');
      document.getElementById('edit-task-due-date')?.focus();
      return;
    }
    let dueChangeReason = '';
    if (task.dueDate && newDue && newDue !== task.dueDate) {
      const r = window.prompt(`修改預計完成時間（${formatRocDate(task.dueDate)} → ${formatRocDate(newDue)}）須經上一層主管同意，請填寫展延／調整原因：`, '');
      if (r === null) return;
      dueChangeReason = r;
    }
    const selDeputy = String(fd.get('deputySelect') || '');
    const [dName = '', dEmail = ''] = selDeputy ? selDeputy.split('||') : ['', ''];
    const payload = {
      projectGroup: String(fd.get('projectGroup') || ''),
      specialty: String(fd.get('specialty') || ''),
      subsystem: String(fd.get('subsystem') || ''),
      approvalLevel: canAssignOthers
        ? String(fd.get('approvalLevel') || task.approvalLevel || 'pe')
        : task.approvalLevel,
      title: String(fd.get('title') || ''),
      progressNote: String(fd.get('progressNote') || ''),
      dueDate: newDue,
      dueChangeReason,
      assigneeName: aName,
      assigneeEmail: aEmail,
      deputyName: dName,
      deputyEmail: dEmail
    };
    const res = await fetch(`${PROXY_BASE_URL}/api/work/${task.id}`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '儲存失敗');
      return;
    }
    showToast(d?.dueApprovalRequested ? '已儲存修改，預計完成時間異動已送出待主管核准！' : '已儲存工作內容！');
    await loadWorkDashboard();
  });

  // Load logs
  try {
    const res = await fetch(`${PROXY_BASE_URL}/api/work/${task.id}/logs`, {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'application/json' })
    });
    const d = await res.json();
    const logsBox = document.getElementById('work-task-logs-box');
    if (logsBox) {
      const logs = Array.isArray(d.logs) ? d.logs : [];
      const logActionLabelMap = { cancel: '移除／免列管' };
      logsBox.innerHTML =
        logs.length > 0
          ? `<div class="font-semibold text-stone-700 dark:text-stone-200 mb-1.5">歷次更新與簽核歷程（共 ${logs.length} 筆）</div>` +
            `<div class="space-y-1.5 max-h-48 overflow-y-auto custom-scrollbar pr-1">` +
            logs
              .map(l => {
                const ts = formatRocDateTime(l.created_at, { includeSeconds: true });
                const actionLabel = logActionLabelMap[l.action] || l.action;
                return `<div class="px-2.5 py-1.5 rounded-md bg-stone-50/90 dark:bg-stone-800/50 border border-stone-200/70 dark:border-stone-700/70 flex flex-col gap-0.5">
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-semibold text-stone-800 dark:text-stone-100">${escapeHtml(actionLabel)} <span class="font-normal text-stone-600 dark:text-stone-300">（${escapeHtml(l.actor_name || l.actor_email)}）</span></span>
                    <span class="font-mono text-xs text-stone-600 dark:text-stone-300 shrink-0">${escapeHtml(ts)}</span>
                  </div>
                  <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300 leading-relaxed">${escapeHtml(l.detail)}</div>
                </div>`;
              })
              .join('') +
            `</div>`
          : '尚無歷次更新與簽核歷程';
    }
  } catch {
    // ignore
  }
}

function renderWorkAnalytics() {
  const container = document.getElementById('work-analytics-body');
  if (!container) return;

  // 依主管層級過濾可視分析範圍
  const now = new Date();
  const cutoff = (() => {
    if (analyticsPeriod === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
    if (analyticsPeriod === 'quarter') return new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1);
    if (analyticsPeriod === 'year') return new Date(now.getFullYear(), 0, 1);
    return null;
  })();

  const isManagerOrAdmin = cachedWorkUser.isAdmin || cachedWorkUser.orgLevel === 'manager';
  const pScope = cachedWorkUser.workProjectScope || [];
  const sScope = cachedWorkUser.workSpecialty || [];

  const availableProjects = cachedProjectOptions.filter(p => {
    if (isManagerOrAdmin) return true;
    return pScope.length === 0 || pScope.includes('全組') || projectMatchesScopeClient(pScope, p);
  });
  const availableSpecialties = SPECIALTY_OPTIONS.filter(s => {
    if (isManagerOrAdmin || cachedWorkUser.orgLevel === 'pm') return true;
    return sScope.length === 0 || sScope.includes(s);
  });

  // 清除已不在可視範圍內的舊篩選
  for (const p of Array.from(analyticsProjects)) {
    if (!availableProjects.includes(p)) analyticsProjects.delete(p);
  }
  for (const s of Array.from(analyticsSpecialties)) {
    if (!availableSpecialties.includes(s)) analyticsSpecialties.delete(s);
  }

  const scopedTasks = cachedTasks.filter(t => {
    if (t.status === 'cancelled') return false;
    if (cutoff && t.createdAt && new Date(t.createdAt) < cutoff) return false;
    if (!isManagerOrAdmin) {
      if (pScope.length > 0 && !pScope.includes('全組') && !projectMatchesScopeClient(pScope, t.projectGroup)) return false;
      if (cachedWorkUser.orgLevel === 'pe' && sScope.length > 0 && !sScope.includes(t.specialty)) return false;
    }
    if (analyticsProjects.size > 0 && !analyticsProjects.has(t.projectGroup)) return false;
    if (analyticsSpecialties.size > 0 && !analyticsSpecialties.has(t.specialty)) return false;
    return true;
  });

  const openList = scopedTasks.filter(t => t.status !== 'closed');
  const closedList = scopedTasks.filter(t => t.status === 'closed');
  const overdueOpen = openList.filter(t => daysUntil(t.dueDate) < 0);
  const dueSoonOpen = openList.filter(t => {
    const d = daysUntil(t.dueDate);
    return d >= 0 && d <= cachedWorkSettings.dueSoonDays;
  });

  // 依承辦人彙整勞逸負荷與逾期指標
  const byPerson = new Map();
  if (analyticsIncludeZero) {
    for (const m of cachedUnitMembers) {
      if (m.isOnLeave) continue;
      if (!m.displayName && !m.email) continue;
      const mKey = m.displayName || m.email;
      const mProj = String(m.primaryProject || '').trim().toUpperCase();
      if (analyticsProjects.size > 0) {
        const matchSelectedProj = Array.from(analyticsProjects).some(pg => {
          const pm = String(pg || '').match(/^(\d+)/);
          const pNo = pm ? pm[1].toUpperCase() : '';
          if (pNo) return mProj === pNo;
          return !mProj;
        });
        if (!matchSelectedProj) continue;
      } else if (!isManagerOrAdmin && pScope.length > 0 && !pScope.includes('全組')) {
        if (mProj && !projectMatchesScopeClient(pScope, mProj)) continue;
      }
      if (!byPerson.has(mKey)) {
        byPerson.set(mKey, { name: mKey, open: 0, closed: 0, overdueTotal: 0, extensions: 0 });
      }
    }
  }
  for (const t of scopedTasks) {
    const key = t.assigneeName || t.assigneeEmail || '未指派';
    if (!byPerson.has(key)) {
      byPerson.set(key, { name: key, open: 0, closed: 0, overdueTotal: 0, extensions: 0 });
    }
    const stat = byPerson.get(key);
    if (t.status === 'closed') {
      stat.closed += 1;
      if (t.closedAt && t.dueDate && t.closedAt.slice(0, 10) > t.dueDate) {
        stat.overdueTotal += 1;
      }
    } else {
      stat.open += 1;
      if (daysUntil(t.dueDate) < 0) stat.overdueTotal += 1;
    }
    stat.extensions += Number(t.extensionCount || 0);
  }

  const personStats = Array.from(byPerson.values()).sort((a, b) => b.open + b.closed - (a.open + a.closed));
  const maxLoad = Math.max(1, ...personStats.map(p => p.open + p.closed));
  const overdueRanked = [...personStats].sort((a, b) => b.overdueTotal - a.overdueTotal || b.extensions - a.extensions);

  const scopeLabel =
    isManagerOrAdmin
      ? '全組（全專案＋全專業）'
      : `${pScope.join('、') || '所屬計畫'}${cachedWorkUser.orgLevel === 'pe' ? ` / ${sScope.join('、') || '所屬專業'}` : ''}`;

  const chipCls = active =>
    active
      ? 'px-2.5 py-1 rounded-md text-[0.8125rem] font-semibold bg-brand-600 text-white transition cursor-pointer'
      : 'px-2.5 py-1 rounded-md text-[0.8125rem] bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 transition cursor-pointer';

  container.innerHTML = `
    <div class="space-y-4">
      <div class="surface-card p-3.5 space-y-2.5 text-sm">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-stone-600 dark:text-stone-300">分析可視範圍：<strong class="text-brand-700 dark:text-brand-400">${escapeHtml(scopeLabel)}</strong><span class="text-xs text-stone-500 dark:text-stone-400 ml-2">（已自動排除免列管／誤繕／測試資料）</span></span>
          <div class="flex items-center gap-1 bg-stone-100 dark:bg-stone-800 p-1 rounded-lg">
            ${[
              ['month', '本月'],
              ['quarter', '本季'],
              ['year', '本年度'],
              ['all', '全部期間']
            ]
              .map(
                ([k, lbl]) =>
                  `<button type="button" data-analytics-period="${k}" class="px-2.5 py-1 rounded text-[0.8125rem] ${analyticsPeriod === k ? 'bg-white dark:bg-stone-700 font-semibold text-brand-700 dark:text-brand-400 shadow-2xs' : 'text-stone-600 dark:text-stone-300'}">${lbl}</button>`
              )
              .join('')}
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-stone-200/70 dark:border-stone-800">
          <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300 font-medium mr-1">篩選計畫：</span>
          <button type="button" data-analytics-project="__ALL__" class="${chipCls(analyticsProjects.size === 0)}">全專案</button>
          ${availableProjects
            .map(
              p =>
                `<button type="button" data-analytics-project="${escapeHtml(p)}" class="${chipCls(analyticsProjects.has(p))}" title="${escapeHtml(getFullProjectName(p))}">${escapeHtml(formatShortProjectName(p))}</button>`
            )
            .join('')}
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[0.8125rem] text-stone-600 dark:text-stone-300 font-medium mr-1">篩選專業：</span>
            <button type="button" data-analytics-specialty="__ALL__" class="${chipCls(analyticsSpecialties.size === 0)}">全部專業</button>
            ${availableSpecialties
              .map(s => `<button type="button" data-analytics-specialty="${escapeHtml(s)}" class="${chipCls(analyticsSpecialties.has(s))}">${escapeHtml(s)}</button>`)
              .join('')}
          </div>
          <label class="inline-flex items-center gap-1.5 text-[0.8125rem] text-stone-700 dark:text-stone-200 cursor-pointer select-none">
            <input type="checkbox" id="toggle-analytics-include-zero" ${analyticsIncludeZero ? 'checked' : ''} class="accent-brand-600 rounded" />
            <span>顯示該範圍 0 件未派工同仁（依權限歸屬計畫）</span>
          </label>
        </div>
      </div>

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="surface-card p-3.5">
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">目前辦理中工作</div>
          <div class="text-xl font-bold font-mono text-stone-900 dark:text-stone-100 mt-1">${openList.length} 件</div>
        </div>
        <div class="surface-card p-3.5">
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">即將逾期（${cachedWorkSettings.dueSoonDays} 天內）</div>
          <div class="text-xl font-bold font-mono text-amber-600 dark:text-amber-400 mt-1">${dueSoonOpen.length} 件</div>
        </div>
        <div class="surface-card p-3.5">
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">目前逾期未結案</div>
          <div class="text-xl font-bold font-mono text-rose-600 dark:text-rose-400 mt-1">${overdueOpen.length} 件</div>
        </div>
        <div class="surface-card p-3.5">
          <div class="text-[0.8125rem] text-stone-600 dark:text-stone-300">期間累計已結案</div>
          <div class="text-xl font-bold font-mono text-emerald-700 dark:text-emerald-400 mt-1">${closedList.length} 件</div>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="surface-card p-4 space-y-2.5">
          <div class="text-sm font-bold text-stone-800 dark:text-stone-100">同仁工作負荷分布（勞逸均衡分析）</div>
          ${
            personStats.length > 0
              ? personStats
                  .map(p => {
                    const total = p.open + p.closed;
                    const openW = Math.round((p.open / maxLoad) * 100);
                    const closedW = Math.round((p.closed / maxLoad) * 100);
                    return `
                      <div class="space-y-1 text-sm">
                        <div class="flex items-center justify-between">
                          <span class="font-medium text-stone-700 dark:text-stone-200">${escapeHtml(p.name)}</span>
                          <span class="font-mono text-[0.8125rem] text-stone-600 dark:text-stone-300">辦理中 ${p.open} ｜ 已結案 ${p.closed}（共 ${total} 件）</span>
                        </div>
                        <div class="w-full h-2.5 rounded-full bg-stone-100 dark:bg-stone-800 overflow-hidden flex">
                          <div class="h-full bg-brand-600" style="width:${openW}%" title="辦理中 ${p.open} 件"></div>
                          <div class="h-full bg-emerald-300 dark:bg-emerald-700" style="width:${closedW}%" title="已結案 ${p.closed} 件"></div>
                        </div>
                      </div>
                    `;
                  })
                  .join('')
              : '<div class="text-sm text-stone-600 dark:text-stone-300 py-6 text-center">此期間尚無工作資料</div>'
          }
        </div>

        <div class="surface-card p-4 space-y-2.5">
          <div class="text-sm font-bold text-stone-800 dark:text-stone-100">逾期件數、展延次數與準時率排行</div>
          <div class="overflow-x-auto">
            <table class="w-full text-left border-collapse text-sm">
              <thead>
                <tr class="border-b border-stone-200 dark:border-stone-800 text-[0.8125rem] text-stone-600 dark:text-stone-300">
                  <th class="py-1.5 px-2">同仁</th>
                  <th class="py-1.5 px-2 text-right">總件數</th>
                  <th class="py-1.5 px-2 text-right">累計逾期</th>
                  <th class="py-1.5 px-2 text-right">展延次數</th>
                  <th class="py-1.5 px-2 text-right">準時率</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-stone-100 dark:divide-stone-800">
                ${
                  overdueRanked.length > 0
                    ? overdueRanked
                        .map(p => {
                          const total = p.open + p.closed;
                          const onTimePct = total > 0 ? Math.round(((total - p.overdueTotal) / total) * 100) : 100;
                          const warnCls = p.overdueTotal >= 2 ? 'text-rose-600 font-bold' : 'text-stone-700 dark:text-stone-200';
                          return `
                            <tr>
                              <td class="py-1.5 px-2 font-medium">${escapeHtml(p.name)}</td>
                              <td class="py-1.5 px-2 text-right font-mono">${total}</td>
                              <td class="py-1.5 px-2 text-right font-mono ${warnCls}">${p.overdueTotal}</td>
                              <td class="py-1.5 px-2 text-right font-mono">${p.extensions}</td>
                              <td class="py-1.5 px-2 text-right font-mono ${onTimePct < 80 ? 'text-rose-600 font-bold' : 'text-emerald-700 dark:text-emerald-400'}">${onTimePct}%</td>
                            </tr>
                          `;
                        })
                        .join('')
                    : '<tr><td colspan="5" class="py-6 text-center text-stone-600 dark:text-stone-300">尚無資料</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  `;
}

const selectOptionPool = new Map();

function syncComboboxDisplay(selectId) {
  const sel = document.getElementById(selectId);
  const wrap = document.querySelector(`[data-combo-for="${selectId}"]`);
  if (!sel || !wrap) return;
  const inp = wrap.querySelector('[data-combo-input]');
  const btn = wrap.querySelector('[data-combo-toggle]');
  const pool = selectOptionPool.get(selectId) || [];
  const matched = pool.find(it => it.value === sel.value);
  if (inp) {
    inp.value = matched ? matched.label : '';
    inp.title = matched ? (matched.title || matched.label) : '';
    inp.disabled = Boolean(sel.disabled);
  }
  if (btn) {
    btn.disabled = Boolean(sel.disabled);
  }
}

function setSearchableSelectOptions(selectId, items, defaultVal = '') {
  selectOptionPool.set(selectId, items);
  const sel = document.getElementById(selectId);
  if (!sel) return;
  sel.innerHTML = items
    .map(
      it =>
        `<option value="${escapeHtml(it.value)}" ${it.value === defaultVal ? 'selected' : ''}>${escapeHtml(it.label)}</option>`
    )
    .join('');
  syncComboboxDisplay(selectId);
}

/**
 * 單一欄位整合型「可點選下拉＋即時打字搜尋」Combobox：
 * - 視覺與原生下拉選單完全一致（單一欄位含箭頭，不佔額外高度）
 * - 點擊即展開完整清單，直接打字即即時過濾（支援姓名、員編、計畫、專業、子系統）
 * - 支援方向鍵上下選擇、Enter 確認、Esc 關閉，並與隱藏的原生 <select> 完全雙向同步
 */
function enhanceSearchableCombobox(selectId, placeholder = '點選或輸入搜尋...') {
  const sel = document.getElementById(selectId);
  if (!sel) return;

  sel.classList.add('hidden');
  let wrap = sel.parentElement?.querySelector(`[data-combo-for="${selectId}"]`);
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'relative w-full';
    wrap.dataset.comboFor = selectId;
    wrap.innerHTML = `
      <input type="text" autocomplete="off" data-combo-input placeholder="${escapeHtml(placeholder)}" class="w-full px-2.5 py-1.5 pr-7 rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-950 text-sm text-stone-800 dark:text-stone-100 cursor-pointer focus:cursor-text focus:ring-1 focus:ring-brand-500 focus:border-brand-500 outline-none disabled:opacity-60 disabled:cursor-not-allowed" />
      <button type="button" tabindex="-1" data-combo-toggle aria-label="展開選單" class="absolute right-0 top-0 bottom-0 px-2 flex items-center text-stone-600 dark:text-stone-300 hover:text-stone-600 dark:hover:text-stone-200 disabled:opacity-40 disabled:cursor-not-allowed">
        <svg class="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clip-rule="evenodd"/></svg>
      </button>
      <div data-combo-menu class="hidden absolute left-0 right-0 top-full mt-1 z-50 max-h-56 overflow-y-auto rounded-lg border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 shadow-lg py-1 text-sm"></div>
    `;
    sel.insertAdjacentElement('afterend', wrap);

    const inp = wrap.querySelector('[data-combo-input]');
    const btn = wrap.querySelector('[data-combo-toggle]');
    const menu = wrap.querySelector('[data-combo-menu]');
    let activeIdx = -1;
    let currentFiltered = [];

    const renderMenu = kw => {
      const pool = selectOptionPool.get(selectId) || [];
      const q = (kw || '').trim().toLowerCase();
      currentFiltered = q
        ? pool.filter(it => `${it.label} ${it.value} ${it.searchText || ''} ${it.title || ''}`.toLowerCase().includes(q))
        : pool;
      activeIdx = currentFiltered.findIndex(it => it.value === sel.value);
      if (currentFiltered.length === 0) {
        menu.innerHTML = '<div class="px-3 py-2 text-[0.8125rem] text-stone-600 dark:text-stone-300 text-center">無符合項目</div>';
        return;
      }
      menu.innerHTML = currentFiltered
        .map((it, idx) => {
          const isSel = it.value === sel.value;
          const cls = isSel
            ? 'bg-brand-50 dark:bg-brand-900/40 text-brand-700 dark:text-brand-300 font-semibold'
            : 'text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800';
          return `<div data-combo-idx="${idx}" title="${escapeHtml(it.title || it.label)}" class="px-2.5 py-1.5 cursor-pointer truncate ${cls}">${escapeHtml(it.label)}</div>`;
        })
        .join('');
    };

    const highlightActive = () => {
      const rows = menu.querySelectorAll('[data-combo-idx]');
      rows.forEach((row, idx) => {
        if (idx === activeIdx) {
          row.classList.add('bg-stone-100', 'dark:bg-stone-800');
          row.scrollIntoView({ block: 'nearest' });
        } else {
          row.classList.remove('bg-stone-100', 'dark:bg-stone-800');
        }
      });
    };

    const openMenu = (filterText = '') => {
      if (sel.disabled) return;
      renderMenu(filterText);
      menu.classList.remove('hidden');
    };

    const closeMenu = () => {
      menu.classList.add('hidden');
      syncComboboxDisplay(selectId);
    };

    const commitOption = opt => {
      if (!opt) return;
      const changed = sel.value !== opt.value;
      sel.value = opt.value;
      inp.value = opt.label;
      inp.title = opt.title || opt.label || '';
      menu.classList.add('hidden');
      if (changed) {
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };

    inp.addEventListener('focus', () => {
      if (sel.disabled) return;
      openMenu('');
      inp.select();
    });

    inp.addEventListener('click', () => {
      if (sel.disabled) return;
      if (menu.classList.contains('hidden')) {
        openMenu('');
        inp.select();
      }
    });

    inp.addEventListener('input', () => {
      openMenu(inp.value);
    });

    inp.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (menu.classList.contains('hidden')) openMenu('');
        if (currentFiltered.length > 0) {
          activeIdx = (activeIdx + 1) % currentFiltered.length;
          highlightActive();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (menu.classList.contains('hidden')) openMenu('');
        if (currentFiltered.length > 0) {
          activeIdx = (activeIdx - 1 + currentFiltered.length) % currentFiltered.length;
          highlightActive();
        }
      } else if (e.key === 'Enter') {
        if (!menu.classList.contains('hidden')) {
          e.preventDefault();
          const target = currentFiltered[activeIdx >= 0 ? activeIdx : 0];
          if (target) commitOption(target);
        }
      } else if (e.key === 'Escape') {
        closeMenu();
        inp.blur();
      }
    });

    inp.addEventListener('blur', () => {
      setTimeout(() => {
        if (!wrap.contains(document.activeElement)) {
          closeMenu();
        }
      }, 120);
    });

    btn.addEventListener('mousedown', e => {
      e.preventDefault();
      if (sel.disabled) return;
      if (menu.classList.contains('hidden')) {
        inp.focus();
        openMenu('');
        inp.select();
      } else {
        closeMenu();
        inp.blur();
      }
    });

    menu.addEventListener('mousedown', e => {
      const row = e.target.closest('[data-combo-idx]');
      if (!row) return;
      e.preventDefault();
      const idx = Number(row.dataset.comboIdx);
      commitOption(currentFiltered[idx]);
    });
  }

  syncComboboxDisplay(selectId);
}

function refreshNewTaskSubsystemOptions() {
  const specVal = document.getElementById('new-task-specialty')?.value || '機電';
  const subs = cachedSubsystems.filter(s => s.specialty === specVal).map(s => ({ value: s.name, label: s.name }));
  const items = [{ value: '', label: subs.length > 0 ? '-- 請選擇子系統 --' : '（此專業尚未建置子系統）' }, ...subs];
  setSearchableSelectOptions('new-task-subsystem', items, '');
}

function getUserTaskDefaultsKey() {
  const em = (cachedWorkUser.email || appState.currentUserEmail || 'default').toLowerCase();
  return `DOC_CHECKER_WORK_DEFAULTS_${em}`;
}

function loadUserTaskDefaults() {
  try {
    const raw = localStorage.getItem(getUserTaskDefaultsKey());
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveUserTaskDefaults(defaults) {
  try {
    localStorage.setItem(getUserTaskDefaultsKey(), JSON.stringify(defaults));
  } catch {
    // ignore storage errors
  }
}

function applyDefaultDeputyForAssignee(assigneeSelectVal, { force = false } = {}) {
  if (!force && newTaskDeputyManuallyChanged) return;
  const deputySel = document.getElementById('new-task-deputy');
  if (!deputySel) return;
  const [, aEmail = ''] = String(assigneeSelectVal || '').split('||');
  const member = aEmail ? getMemberByEmail(aEmail) : null;
  const defDepEmail = String(member?.defaultDeputyEmail || '').trim().toLowerCase();
  if (!defDepEmail) {
    if (force) {
      deputySel.value = '';
      syncComboboxDisplay('new-task-deputy');
    }
    return;
  }
  const depMeta = getMemberByEmail(defDepEmail);
  if (depMeta && depMeta.isOnLeave) {
    deputySel.value = '';
    syncComboboxDisplay('new-task-deputy');
    return;
  }
  const matchedOpt = [...deputySel.options].find(o => o.value.toLowerCase().endsWith(`||${defDepEmail}`));
  if (matchedOpt) {
    deputySel.value = matchedOpt.value;
    syncComboboxDisplay('new-task-deputy');
  }
}

function updateNewTaskRecurringPreview() {
  const preview = document.getElementById('new-task-rec-preview');
  const isRec = Boolean(document.getElementById('new-task-is-recurring')?.checked);
  const dueWrap = document.getElementById('new-task-due-date');
  const dueLabel = document.getElementById('new-task-due-label');
  const submitBtn = document.getElementById('btn-submit-new-task');
  if (submitBtn) submitBtn.textContent = isRec ? '建立例行排程' : '建立工作';
  if (dueWrap) dueWrap.required = !isRec && Boolean(document.getElementById('new-task-assignee')?.value);
  if (dueLabel && isRec) {
    dueLabel.textContent = '預計完成時間（由排程依每月到期日自動計算）';
  }
  if (!preview || !isRec) return;
  const dueDay = Number(document.getElementById('new-task-rec-due-day')?.value || 25);
  const leadDays = Number(document.getElementById('new-task-rec-lead-days')?.value || 7);
  const dueText = dueDay >= 31 ? '月底最後一天' : `每月 ${dueDay} 號`;
  const titleVal = document.querySelector('#form-new-work-task [name="title"]')?.value?.trim() || '例行工作名稱';
  const todayParts = todayIsoTw().split('-').map(Number);
  const rocTag = todayParts.length === 3 ? `[${todayParts[0] - 1911}/${String(todayParts[1]).padStart(2, '0')}]` : '[115/01]';
  preview.textContent = `預覽：${rocTag} ${titleVal}（${dueText}到期、提前 ${leadDays} 天開單）`;
}

function syncNewTaskDueDateRequirement() {
  const isRec = Boolean(document.getElementById('new-task-is-recurring')?.checked);
  const dueInput = document.getElementById('new-task-due-date');
  const dueLabel = document.getElementById('new-task-due-label');
  const hasAssignee = Boolean(document.getElementById('new-task-assignee')?.value);
  if (dueInput) dueInput.required = !isRec && hasAssignee;
  if (dueLabel) {
    dueLabel.textContent = isRec
      ? '預計完成時間（由排程依每月到期日自動計算）'
      : hasAssignee
        ? '預計完成時間（民國） *'
        : '預計完成時間（待指派時可選填）';
  }
}

function populateNewTaskModalSelects({ fromIntranetDoc = false, defaultRecurring = false } = {}) {
  newTaskDeputyManuallyChanged = false;
  const saved = loadUserTaskDefaults();
  const defProject = saved.projectGroup && cachedProjectOptions.includes(saved.projectGroup)
    ? saved.projectGroup
    : cachedProjectOptions[0] || '';
  const defSpecialty = saved.specialty && SPECIALTY_OPTIONS.includes(saved.specialty)
    ? saved.specialty
    : '機電';

  setSearchableSelectOptions(
    'new-task-project',
    buildProjectComboItems(cachedProjectOptions),
    defProject
  );
  setSearchableSelectOptions(
    'new-task-specialty',
    SPECIALTY_OPTIONS.map(s => ({ value: s, label: s })),
    defSpecialty
  );
  refreshNewTaskSubsystemOptions();
  if (saved.subsystem) {
    const subSel = document.getElementById('new-task-subsystem');
    if (subSel && [...subSel.options].some(o => o.value === saved.subsystem)) {
      subSel.value = saved.subsystem;
      syncComboboxDisplay('new-task-subsystem');
    }
  }

  const canAssignOthers = cachedWorkUser.isAdmin || cachedWorkUser.orgLevel !== 'engineer';
  const assigneeSel = document.getElementById('new-task-assignee');
  const activeMembers = getActiveSelectableMembers();
  const memberItems = activeMembers.map(m => ({
    value: `${m.displayName}||${m.email}`,
    label: `${m.displayName}${m.empNo ? ` (${m.empNo})` : ''}`
  }));
  const myItem = memberItems.find(x => x.value.toLowerCase().endsWith(`||${(cachedWorkUser.email || '').toLowerCase()}`));
  let assigneePool;
  let defaultAssignee;
  if (canAssignOthers) {
    if (assigneeSel) assigneeSel.disabled = false;
    assigneePool = [{ value: '', label: '-- 尚未指派（通知計畫工程師分派） --' }, ...memberItems];
    defaultAssignee = fromIntranetDoc ? '' : (myItem ? myItem.value : '');
  } else {
    if (assigneeSel) assigneeSel.disabled = true;
    if (fromIntranetDoc) {
      assigneePool = [{ value: '', label: '-- 尚未指派（通知計畫工程師分派） --' }];
      defaultAssignee = '';
    } else {
      const selfItem = myItem || {
        value: `${cachedWorkUser.displayName || cachedWorkUser.email || '本人'}||${cachedWorkUser.email || ''}`,
        label: cachedWorkUser.displayName || cachedWorkUser.email || '本人'
      };
      assigneePool = [selfItem];
      defaultAssignee = selfItem.value;
    }
  }
  setSearchableSelectOptions('new-task-assignee', assigneePool, defaultAssignee);
  const deputyPool = [{ value: '', label: '-- 無代理人 --' }, ...memberItems];
  const defDeputy = saved.deputySelect && deputyPool.some(x => x.value === saved.deputySelect) ? saved.deputySelect : '';
  setSearchableSelectOptions('new-task-deputy', deputyPool, defDeputy);

  const form = document.getElementById('form-new-work-task');
  if (form?.elements?.approvalLevel && saved.approvalLevel) {
    form.elements.approvalLevel.value = saved.approvalLevel;
  }

  const recCb = document.getElementById('new-task-is-recurring');
  const recFields = document.getElementById('new-task-recurring-fields');
  const recWrap = document.getElementById('new-task-recurring-wrap');
  if (recWrap) recWrap.classList.toggle('hidden', fromIntranetDoc);
  if (recCb) recCb.checked = Boolean(!fromIntranetDoc && defaultRecurring);
  if (recFields) recFields.classList.toggle('hidden', !recCb?.checked);
  setRocInputIso(document.getElementById('new-task-rec-end-date'), '');

  [
    ['new-task-project', '選擇或輸入計畫...'],
    ['new-task-specialty', '選擇或輸入專業...'],
    ['new-task-subsystem', '選擇或輸入子系統...'],
    ['new-task-assignee', '選擇或輸入姓名／員編...'],
    ['new-task-deputy', '選擇或輸入代理人...']
  ].forEach(([selId, ph]) => enhanceSearchableCombobox(selId, ph));
  initRocDatePicker(document.getElementById('new-task-due-date'));
  initRocDatePicker(document.getElementById('new-task-rec-end-date'));

  // 優先帶入選定承辦人在「權限」頁設定的預設代理人
  if (defaultAssignee) {
    applyDefaultDeputyForAssignee(defaultAssignee, { force: false });
  }
  syncNewTaskDueDateRequirement();
  updateNewTaskRecurringPreview();
}

function renderManageSubsystemsList() {
  const box = document.getElementById('manage-subsystems-list');
  const spec = document.getElementById('manage-sub-specialty')?.value || '機電';
  if (!box) return;
  const list = cachedSubsystems.filter(s => s.specialty === spec);
  if (list.length === 0) {
    box.innerHTML = `<div class="py-6 text-center text-stone-600 dark:text-stone-300">「${escapeHtml(spec)}」專業目前尚未建置任何子系統</div>`;
    return;
  }
  box.innerHTML = list
    .map(
      s => `
      <div class="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-stone-50 dark:bg-stone-800/60 border border-stone-200/80 dark:border-stone-700">
        <span class="font-medium text-stone-700 dark:text-stone-200">${escapeHtml(s.name)}</span>
        <button type="button" data-del-subsystem="${s.id}" class="text-stone-600 dark:text-stone-300 hover:text-rose-600 text-sm px-1" title="移除子系統">✕</button>
      </div>`
    )
    .join('');
}

function convertRocDateToIso(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/(1[0-4]\d)[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (m) {
    const y = Number(m[1]) + 1911;
    const mo = String(Number(m[2])).padStart(2, '0');
    const d = String(Number(m[3])).padStart(2, '0');
    return `${y}-${mo}-${d}`;
  }
  const w = s.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (w) {
    return `${w[1]}-${String(Number(w[2])).padStart(2, '0')}-${String(Number(w[3])).padStart(2, '0')}`;
  }
  const fallback = new Date(Date.now() + 7 * 86400000);
  return `${fallback.getFullYear()}-${String(fallback.getMonth() + 1).padStart(2, '0')}-${String(fallback.getDate()).padStart(2, '0')}`;
}

function predictSpecialtyFromText(text) {
  const s = String(text || '');
  if (/(交控|CCTV|CMS|AVI|VD|資訊可變標誌|號誌|監控|系統整合|軟體|網路)/i.test(s)) return '交控';
  if (/(防災|消防|排煙|水霧|偵煙|避難|逃生|火警|廣播|緊急照明)/i.test(s)) return '防災';
  if (/(交管|交通維持|交維|改道|封閉|車道|管制|施工標誌)/i.test(s)) return '交管';
  if (/(機電|照明|電力|變電|高壓|發電機|通風|隧道|泵浦|給排水|空調)/i.test(s)) return '機電';
  if (/(行政|契約|請款|估驗|公文|會議|簡報|督導|查核|考核|報價|預算)/i.test(s)) return '行政';
  return '綜合';
}

function predictSubsystemFromText(specialty, text) {
  const s = String(text || '').toLowerCase();
  const list = cachedSubsystems.filter(x => x.specialty === specialty);
  const hit = list.find(x => x.name && s.includes(x.name.toLowerCase()));
  return hit ? hit.name : '';
}

function buildIntranetDocBookmarklet() {
  const appOrigin = window.location.origin;
  const script = `(()=>{if(!location.hostname.includes('ona.ceci.com.tw')){alert('請先在公司內網 ona.ceci.com.tw 開啟「來文單」或「洽公／會議／電話紀要」表單頁，再點此書籤！');return;}const docs=[document];document.querySelectorAll('iframe').forEach(f=>{try{if(f.contentDocument)docs.push(f.contentDocument);}catch(e){}});const q=new URLSearchParams(location.search);const formId=q.get('FormID')||'';const sheetNo=q.get('SheetNo')||'';const isMeeting=formId==='Meeting'||location.pathname.includes('/Meeting/');const formType=isMeeting?'洽公紀要':'來文單';const getVal=el=>el?(el.value||el.textContent||'').replace(/\\s+/g,' ').trim():'';const findByLabel=kws=>{for(const d of docs){const cells=[...d.querySelectorAll('td,th,label,span')];for(const c of cells){const lbl=(c.textContent||'').replace(/[\\s*：:]/g,'');if(!lbl||lbl.length>14)continue;if(kws.some(k=>lbl===k||lbl.includes(k))){const next=c.nextElementSibling;if(next){const ctrl=next.querySelector('input,textarea,select');const v=ctrl?(ctrl.tagName==='SELECT'?ctrl.options[ctrl.selectedIndex]?.text:ctrl.value):getVal(next);if(v&&v.length<1500)return v.trim();}}}}return '';};const fullText=docs.map(d=>(d.body?.innerText||'')).join('\\n');const docNo=isMeeting?findByLabel(['單位文號']):(findByLabel(['總收文號','來文字號']));const subject=findByLabel(['主旨']);const dueRaw=findByLabel(['應結案時間']);const summary=isMeeting?(findByLabel(['摘要/結論','摘要結論','摘要','結論'])||findByLabel(['擬辦'])):(findByLabel(['簽/核意見','附件內容說明','備註'])||'');let projNo='';const projRaw=findByLabel(['計畫']);const pm=projRaw.match(/\\b(\\d{4,6})\\b/)||fullText.match(/計畫\\s*[:：]?\\s*(\\d{4,6})/);if(pm)projNo=pm[1];const payload={formType,sheetNo:sheetNo||(fullText.match(/單號\\s*[:：]?\\s*([A-Z0-9]{8,12})/)||[])[1]||'',docNo,subject,dueRaw,summary,projNo,sourceUrl:location.href};const b64=btoa(unescape(encodeURIComponent(JSON.stringify(payload))));const targetUrl='${appOrigin}/#sync_doc='+encodeURIComponent(b64);const w=window.open(targetUrl,'_blank');if(!w||w.closed){const box=document.createElement('div');box.style.cssText='position:fixed;top:16px;right:16px;z-index:999999;background:#141413;color:#f4f3ee;padding:14px 18px;border-radius:10px;font:13px/1.6 sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);max-width:380px;border:1px solid #f59e0b;';const p=document.createElement('div');p.textContent='已擷取表單資料，但瀏覽器阻擋了自動開啟分頁，請點擊下方按鈕開啟公文小老師帶入表單：';p.style.marginBottom='10px';const row=document.createElement('div');row.style.cssText='display:flex;gap:8px;align-items:center;flex-wrap:wrap;';const a=document.createElement('a');a.href=targetUrl;a.target='_blank';a.rel='noopener';a.textContent='開啟公文小老師帶入表單 ↗';a.style.cssText='background:#10b981;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-weight:600;display:inline-block;';a.addEventListener('click',()=>setTimeout(()=>box.remove(),800));const btn=document.createElement('button');btn.type='button';btn.textContent='關閉';btn.style.cssText='background:#292524;color:#e7e5e4;border:1px solid #57534e;padding:6px 10px;border-radius:6px;cursor:pointer;';btn.addEventListener('click',()=>box.remove());row.appendChild(a);row.appendChild(btn);box.appendChild(p);box.appendChild(row);document.body.appendChild(box);}})();`;
  return `javascript:${encodeURIComponent(script)}`;
}

export async function openNewWorkTaskModalWithPrefill({ title = '', owner = '', dueDate = '', note = '' } = {}) {
  if (!cachedWorkUser) {
    await loadWorkDashboard();
  }
  populateNewTaskModalSelects({ fromIntranetDoc: false });
  const form = document.getElementById('form-new-work-task');
  const modal = document.getElementById('modal-work-task');
  const banner = document.getElementById('new-task-source-banner');
  if (!form || !modal) return;
  if (banner) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
  }
  if (form.elements.title) form.elements.title.value = String(title || '').trim();
  if (form.elements.dueDate) {
    const raw = String(dueDate || '').trim();
    let iso = '';
    const west = raw.match(/((?:19|20)\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
    const roc = !west ? raw.match(/(1[0-4]\d)[-/.年](\d{1,2})[-/.月](\d{1,2})/) : null;
    if (west) {
      iso = `${west[1]}-${west[2].padStart(2, '0')}-${west[3].padStart(2, '0')}`;
    } else if (roc) {
      iso = `${Number(roc[1]) + 1911}-${roc[2].padStart(2, '0')}-${roc[3].padStart(2, '0')}`;
    }
    setRocInputIso(form.elements.dueDate, iso);
  }
  if (form.elements.progressNote) {
    form.elements.progressNote.value = [owner ? `權責單位：${owner}` : '', note].filter(Boolean).join('｜');
  }
  modal.classList.remove('hidden');
}

export async function handleIncomingDocSyncHash(b64Payload) {
  let payload = null;
  try {
    const jsonStr = decodeURIComponent(escape(atob(decodeURIComponent(b64Payload))));
    payload = JSON.parse(jsonStr);
  } catch {
    showToast('無法解析內網書籤傳回的表單資料');
    return;
  }

  await loadWorkDashboard();
  populateNewTaskModalSelects({ fromIntranetDoc: true });

  const form = document.getElementById('form-new-work-task');
  const modal = document.getElementById('modal-work-task');
  const banner = document.getElementById('new-task-source-banner');
  if (!form || !modal) return;

  const formType = String(payload.formType || '來文單').trim();
  const sheetNo = String(payload.sheetNo || '').trim();
  const docNo = String(payload.docNo || '').trim();
  const sourceUrl = String(payload.sourceUrl || '').trim();
  const subject = String(payload.subject || '').trim();
  const summary = String(payload.summary || '').trim();
  const projNo = String(payload.projNo || '').trim();
  const dueIso = convertRocDateToIso(payload.dueRaw);

  form.elements.sourceFormType.value = formType;
  form.elements.sourceSheetNo.value = sheetNo;
  form.elements.sourceDocNo.value = docNo;
  form.elements.sourceUrl.value = sourceUrl.startsWith('https://ona.ceci.com.tw/') ? sourceUrl : '';
  form.elements.title.value = subject;
  form.elements.progressNote.value = summary;
  setRocInputIso(form.elements.dueDate, dueIso);

  // 計畫自動比對
  if (projNo) {
    const matchedProj = cachedProjectOptions.find(p => p.startsWith(projNo) || p.includes(projNo));
    if (matchedProj) {
      const projSel = document.getElementById('new-task-project');
      if (projSel) {
        projSel.value = matchedProj;
        syncComboboxDisplay('new-task-project');
      }
    }
  }

  // 專業與子系統自動預判（仍供秘書於視窗內調整）
  const combinedText = `${subject} ${summary}`;
  const predSpec = predictSpecialtyFromText(combinedText);
  const specSel = document.getElementById('new-task-specialty');
  if (specSel) {
    specSel.value = predSpec;
    syncComboboxDisplay('new-task-specialty');
    refreshNewTaskSubsystemOptions();
  }
  const predSub = predictSubsystemFromText(predSpec, combinedText);
  if (predSub) {
    const subSel = document.getElementById('new-task-subsystem');
    if (subSel && [...subSel.options].some(o => o.value === predSub)) {
      subSel.value = predSub;
      syncComboboxDisplay('new-task-subsystem');
    }
  }

  // 預設設為「尚未指派」，存檔後自動通知該計畫計畫工程師分派
  const assigneeSel = document.getElementById('new-task-assignee');
  if (assigneeSel) {
    assigneeSel.value = '';
    syncComboboxDisplay('new-task-assignee');
  }
  syncNewTaskDueDateRequirement();

  // 檢查是否已匯入過（防重複）
  let dupTask = sheetNo ? cachedTasks.find(t => t.sourceSheetNo === sheetNo) : null;
  if (!dupTask && sheetNo) {
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/work/by-source?sheetNo=${encodeURIComponent(sheetNo)}`, {
        method: 'GET',
        headers: buildAuthHeaders({ Accept: 'application/json' })
      });
      if (res.ok) {
        const d = await res.json();
        if (d?.existingTask) dupTask = d.existingTask;
      }
    } catch {
      // ignore check error
    }
  }

  if (banner) {
    banner.classList.remove('hidden');
    if (dupTask) {
      banner.className = 'p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-[0.8125rem] text-rose-900 dark:text-rose-200 space-y-1';
      banner.innerHTML = `
        <div class="font-bold">⚠️ 來源單號「${escapeHtml(sheetNo)}」先前已匯入為工作 #${dupTask.id}（${escapeHtml(dupTask.title)}）！</div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" data-jump-existing-task="${dupTask.id}" class="px-2.5 py-0.5 rounded bg-rose-600 hover:bg-rose-700 text-white font-semibold">前往既有工作 #${dupTask.id}</button>
          <span class="text-xs opacity-80">若仍要建立另一筆，按下「建立工作」時會再次請您確認。</span>
        </div>
      `;
    } else {
      banner.className = 'p-2.5 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-300 dark:border-sky-800 text-[0.8125rem] text-sky-900 dark:text-sky-200 space-y-0.5';
      banner.innerHTML = `
        <div class="font-semibold">📥 已自內網「${escapeHtml(formType)}」自動帶入欄位${sheetNo ? `（單號：${escapeHtml(sheetNo)}）` : ''}${docNo ? ` ｜ 文號：${escapeHtml(docNo)}` : ''}</div>
        <div class="text-xs opacity-90">已預判計畫、專業／子系統與預計完成日；請確認後按「建立工作」，系統將自動私訊通知該計畫<strong>計畫工程師</strong>指派承辦人。</div>
      `;
    }
  }

  modal.classList.remove('hidden');
  showToast(`已從內網「${formType}」預填工作表單！`);
}

export function bindWorkEvents() {
  ['mine', 'all', 'closed', 'analytics'].forEach(v => {
    document.getElementById(`work-view-${v}`)?.addEventListener('click', () => {
      activeWorkView = v;
      renderWorkDashboard();
    });
  });

  document.getElementById('btn-refresh-work')?.addEventListener('click', () => {
    loadWorkDashboard();
    showToast('已重新載入最新工作清單');
  });

  document.getElementById('btn-toggle-work-filters')?.addEventListener('click', () => {
    const body = document.getElementById('work-filter-body');
    const btn = document.getElementById('btn-toggle-work-filters');
    const caret = document.getElementById('work-filter-toggle-caret');
    if (!body || !btn) return;
    const isHidden = body.classList.toggle('hidden');
    btn.setAttribute('aria-expanded', isHidden ? 'false' : 'true');
    if (caret) caret.style.transform = isHidden ? '' : 'rotate(180deg)';
  });

  document.getElementById('work-filter-projects')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-filter-proj]');
    if (!btn) return;
    const val = btn.dataset.filterProj;
    if (filterProjects.has(val)) filterProjects.delete(val);
    else filterProjects.add(val);
    renderWorkDashboard();
  });

  document.getElementById('work-filter-specialties')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-filter-spec]');
    if (!btn) return;
    const val = btn.dataset.filterSpec;
    if (filterSpecialties.has(val)) filterSpecialties.delete(val);
    else filterSpecialties.add(val);
    renderWorkDashboard();
  });

  document.getElementById('work-filter-subsystems')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-filter-sub]');
    if (!btn) return;
    const val = btn.dataset.filterSub;
    if (filterSubsystems.has(val)) filterSubsystems.delete(val);
    else filterSubsystems.add(val);
    renderWorkDashboard();
  });

  document.getElementById('btn-clear-work-filters')?.addEventListener('click', () => {
    filterProjects.clear();
    filterSpecialties.clear();
    filterSubsystems.clear();
    filterAlertStatus = 'all';
    filterKeyword = '';
    const sel = document.getElementById('work-filter-alert');
    const kw = document.getElementById('work-search-input');
    if (sel) sel.value = 'all';
    if (kw) kw.value = '';
    renderWorkDashboard();
  });

  document.getElementById('work-filter-alert')?.addEventListener('change', e => {
    filterAlertStatus = e.target.value;
    renderWorkTable();
  });
  document.getElementById('work-search-input')?.addEventListener('input', e => {
    filterKeyword = e.target.value;
    renderWorkTable();
  });

  document.getElementById('work-table-body')?.addEventListener('click', e => {
    const cSub = e.target.closest('[data-closed-subfilter]');
    if (cSub) {
      closedSubFilter = cSub.dataset.closedSubfilter || 'all';
      renderWorkTable();
      return;
    }
    const sortEl = e.target.closest('[data-sort-work]');
    if (sortEl) {
      const col = sortEl.dataset.sortWork;
      if (workSortCol === col) workSortDir = workSortDir === 'asc' ? 'desc' : 'asc';
      else {
        workSortCol = col;
        workSortDir = 'asc';
      }
      renderWorkTable();
      return;
    }
    const row = e.target.closest('[data-open-task]');
    if (row) {
      const id = Number(row.dataset.openTask);
      const task = cachedTasks.find(t => t.id === id);
      if (task) {
        selectedTaskId = id;
        renderWorkTable();
        document.getElementById('work-detail-panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  });

  document.getElementById('work-analytics-body')?.addEventListener('click', e => {
    const pBtn = e.target.closest('[data-analytics-period]');
    if (pBtn) {
      analyticsPeriod = pBtn.dataset.analyticsPeriod;
      renderWorkAnalytics();
      return;
    }
    const projBtn = e.target.closest('[data-analytics-project]');
    if (projBtn) {
      const val = projBtn.dataset.analyticsProject;
      if (val === '__ALL__') {
        analyticsProjects.clear();
      } else if (analyticsProjects.has(val)) {
        analyticsProjects.delete(val);
      } else {
        analyticsProjects.add(val);
      }
      renderWorkAnalytics();
      return;
    }
    const specBtn = e.target.closest('[data-analytics-specialty]');
    if (specBtn) {
      const val = specBtn.dataset.analyticsSpecialty;
      if (val === '__ALL__') {
        analyticsSpecialties.clear();
      } else if (analyticsSpecialties.has(val)) {
        analyticsSpecialties.delete(val);
      } else {
        analyticsSpecialties.add(val);
      }
      renderWorkAnalytics();
    }
  });
  document.getElementById('work-analytics-body')?.addEventListener('change', e => {
    if (e.target?.id === 'toggle-analytics-include-zero') {
      analyticsIncludeZero = Boolean(e.target.checked);
      renderWorkAnalytics();
    }
  });

  // New Task Modal
  const taskModal = document.getElementById('modal-work-task');
  const clearSourceBanner = () => {
    const form = document.getElementById('form-new-work-task');
    if (form?.elements?.sourceFormType) form.elements.sourceFormType.value = '';
    if (form?.elements?.sourceSheetNo) form.elements.sourceSheetNo.value = '';
    if (form?.elements?.sourceDocNo) form.elements.sourceDocNo.value = '';
    if (form?.elements?.sourceUrl) form.elements.sourceUrl.value = '';
    const banner = document.getElementById('new-task-source-banner');
    if (banner) {
      banner.classList.add('hidden');
      banner.innerHTML = '';
    }
  };
  const closeTaskModal = () => {
    clearSourceBanner();
    taskModal?.classList.add('hidden');
  };
  document.getElementById('btn-open-new-task')?.addEventListener('click', () => {
    clearSourceBanner();
    populateNewTaskModalSelects();
    taskModal?.classList.remove('hidden');
  });
  document.getElementById('new-task-source-banner')?.addEventListener('click', e => {
    const jumpBtn = e.target.closest('[data-jump-existing-task]');
    if (!jumpBtn) return;
    const tid = Number(jumpBtn.dataset.jumpExistingTask);
    closeTaskModal();
    activeWorkView = 'all';
    selectedTaskId = tid;
    renderWorkDashboard();
    document.getElementById('work-detail-panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  document.getElementById('btn-close-new-task')?.addEventListener('click', closeTaskModal);
  document.getElementById('btn-cancel-new-task')?.addEventListener('click', closeTaskModal);
  taskModal?.addEventListener('click', e => {
    if (e.target === taskModal) closeTaskModal();
  });

  // Intranet Incoming Doc Bookmarklet Modal
  const docSyncModal = document.getElementById('modal-doc-sync');
  const closeDocSyncModal = () => docSyncModal?.classList.add('hidden');
  document.getElementById('btn-open-doc-sync')?.addEventListener('click', () => {
    const code = buildIntranetDocBookmarklet();
    const link = document.getElementById('doc-bookmarklet-link');
    const codeBox = document.getElementById('doc-bookmarklet-code');
    if (link) link.href = code;
    if (codeBox) codeBox.value = code;
    docSyncModal?.classList.remove('hidden');
  });
  document.getElementById('btn-close-doc-sync')?.addEventListener('click', closeDocSyncModal);
  document.getElementById('btn-close-doc-sync-footer')?.addEventListener('click', closeDocSyncModal);
  docSyncModal?.addEventListener('click', e => {
    if (e.target === docSyncModal) closeDocSyncModal();
  });
  document.getElementById('btn-copy-doc-bookmarklet')?.addEventListener('click', async () => {
    const code = document.getElementById('doc-bookmarklet-code')?.value || '';
    if (!code) return;
    await navigator.clipboard.writeText(code).catch(() => {});
    showToast('已複製內網來文／紀要同步書籤程式碼！');
  });

  document.getElementById('new-task-specialty')?.addEventListener('change', refreshNewTaskSubsystemOptions);
  document.getElementById('new-task-assignee')?.addEventListener('change', e => {
    syncNewTaskDueDateRequirement();
    applyDefaultDeputyForAssignee(e.target.value, { force: true });
  });
  document.getElementById('new-task-deputy')?.addEventListener('change', () => {
    newTaskDeputyManuallyChanged = true;
  });
  document.getElementById('new-task-is-recurring')?.addEventListener('change', e => {
    document.getElementById('new-task-recurring-fields')?.classList.toggle('hidden', !e.target.checked);
    syncNewTaskDueDateRequirement();
    updateNewTaskRecurringPreview();
  });
  document.getElementById('new-task-rec-due-day')?.addEventListener('change', updateNewTaskRecurringPreview);
  document.getElementById('new-task-rec-lead-days')?.addEventListener('input', updateNewTaskRecurringPreview);
  document.querySelector('#form-new-work-task [name="title"]')?.addEventListener('input', updateNewTaskRecurringPreview);

  document.getElementById('form-new-work-task')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const isRecurring = Boolean(document.getElementById('new-task-is-recurring')?.checked);
    const selAssignee = String(document.getElementById('new-task-assignee')?.value || fd.get('assigneeSelect') || '');
    const [aName = '', aEmail = ''] = selAssignee ? selAssignee.split('||') : ['', ''];
    const selDeputy = String(fd.get('deputySelect') || '');
    const [dName = '', dEmail = ''] = selDeputy ? selDeputy.split('||') : ['', ''];

    if (isRecurring) {
      const recEndDate = getRocInputIso(document.getElementById('new-task-rec-end-date'));
      const rawEnd = String(document.getElementById('new-task-rec-end-date')?.value || '').trim();
      if (rawEnd && !recEndDate) {
        showToast('自動終止日格式不正確（請輸入民國日期，例：116/12/31）');
        return;
      }
      const recPayload = {
        projectGroup: String(fd.get('projectGroup') || ''),
        specialty: String(fd.get('specialty') || ''),
        subsystem: String(fd.get('subsystem') || '').trim(),
        titleTemplate: String(fd.get('title') || '').trim(),
        progressNote: String(fd.get('progressNote') || '').trim(),
        approvalLevel: String(fd.get('approvalLevel') || 'pe'),
        assigneeName: aName,
        assigneeEmail: aEmail,
        deputyName: dName,
        deputyEmail: dEmail,
        dueDay: Number(fd.get('recurringDueDay') || 25),
        leadDays: Number(fd.get('recurringLeadDays') || 7),
        endDate: recEndDate,
        createCurrentNow: Boolean(e.target.elements.createCurrentNow?.checked)
      };
      const rRes = await fetch(`${PROXY_BASE_URL}/api/work/recurring`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(recPayload)
      });
      const rData = await rRes.json();
      if (!rRes.ok) {
        showToast(rData?.error || '建立例行排程失敗');
        return;
      }
      saveUserTaskDefaults({
        projectGroup: recPayload.projectGroup,
        specialty: recPayload.specialty,
        subsystem: recPayload.subsystem,
        deputySelect: selDeputy,
        approvalLevel: recPayload.approvalLevel
      });
      e.target.reset();
      closeTaskModal();
      const createdMsg = rData?.generated?.createdCount > 0 ? '，並已同步建立本期工作！' : '！';
      showToast(`已建立每月例行排程${createdMsg}`);
      await loadWorkDashboard();
      return;
    }

    const dueDate = getRocInputIso(document.getElementById('new-task-due-date'));
    if (aEmail && !dueDate) {
      showToast('已指派承辦人時，請填寫正確的民國預計完成時間（例：115/12/31）');
      document.getElementById('new-task-due-date')?.focus();
      return;
    }
    const payload = {
      projectGroup: String(fd.get('projectGroup') || ''),
      specialty: String(fd.get('specialty') || ''),
      subsystem: String(fd.get('subsystem') || '').trim(),
      title: String(fd.get('title') || '').trim(),
      progressNote: String(fd.get('progressNote') || '').trim(),
      dueDate,
      approvalLevel: String(fd.get('approvalLevel') || 'pe'),
      assigneeName: aName,
      assigneeEmail: aEmail,
      deputyName: dName,
      deputyEmail: dEmail,
      allowUnassigned: !aEmail,
      sourceFormType: String(fd.get('sourceFormType') || '').trim(),
      sourceSheetNo: String(fd.get('sourceSheetNo') || '').trim(),
      sourceDocNo: String(fd.get('sourceDocNo') || '').trim(),
      sourceUrl: String(fd.get('sourceUrl') || '').trim()
    };
    let res = await fetch(`${PROXY_BASE_URL}/api/work`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    let d = await res.json();
    if (res.status === 409 && d?.existingTask) {
      if (!window.confirm(`${d.error}\n\n按「確定」仍強制建立重複工作，按「取消」返回。`)) {
        return;
      }
      res = await fetch(`${PROXY_BASE_URL}/api/work`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ ...payload, forceDuplicateSource: true })
      });
      d = await res.json();
    }
    if (!res.ok) {
      showToast(d?.error || '新增工作失敗');
      return;
    }
    saveUserTaskDefaults({
      projectGroup: payload.projectGroup,
      specialty: payload.specialty,
      subsystem: payload.subsystem,
      deputySelect: selDeputy,
      approvalLevel: payload.approvalLevel
    });
    e.target.reset();
    closeTaskModal();
    showToast(aEmail ? `已登錄工作 ${d.task.id}！` : `已建立待指派工作 ${d.task.id}，並通知計畫工程師分派！`);
    await loadWorkDashboard();
  });

  // Recurring Monthly Work Schedule Manager Modal
  const recModal = document.getElementById('modal-work-recurring');
  const closeRecModal = () => recModal?.classList.add('hidden');
  const renderRecurringRulesList = () => {
    const listEl = document.getElementById('work-recurring-list');
    if (!listEl) return;
    if (cachedRecurringRules.length === 0) {
      listEl.innerHTML = '<div class="p-8 text-center text-stone-600 dark:text-stone-300">目前尚未設定任何每月例行工作排程，點擊下方「＋ 新增例行工作」即可開始設定！</div>';
      return;
    }
    listEl.innerHTML = cachedRecurringRules
      .map(r => {
        const dueTxt = r.dueDay >= 31 ? '月底最後一天' : `每月 ${r.dueDay} 號`;
        const endTxt = r.endDate ? `｜終止：${formatRocDate(r.endDate)}` : '';
        const assMeta = r.assigneeEmail ? getMemberByEmail(r.assigneeEmail) : null;
        const leaveHint = assMeta?.isOnLeave ? ' <span class="px-1 rounded bg-amber-200 dark:bg-amber-900/70 text-amber-900 dark:text-amber-100 text-xs font-semibold">留停中（自動改派代理）</span>' : '';
        const statusPill = r.isActive
          ? '<span class="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200 text-xs font-semibold">啟用中</span>'
          : '<span class="px-1.5 py-0.5 rounded bg-stone-200 dark:bg-stone-700 text-stone-700 dark:text-stone-200 text-xs font-semibold">已暫停</span>';
        return `<div class="p-3 rounded-lg border border-stone-200 dark:border-stone-700 bg-stone-50/50 dark:bg-stone-800/30 flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0 flex-1 space-y-1">
            <div class="flex flex-wrap items-center gap-1.5">
              ${statusPill}
              <span class="font-semibold text-stone-900 dark:text-stone-100">${escapeHtml(r.titleTemplate)}</span>
            </div>
            <div class="text-xs text-stone-600 dark:text-stone-300 flex flex-wrap gap-x-2 gap-y-0.5">
              <span>${escapeHtml(formatShortProjectName(r.projectGroup))}｜${escapeHtml(r.specialty)}${r.subsystem ? `/${escapeHtml(r.subsystem)}` : ''}</span>
              <span>承辦：${escapeHtml(r.assigneeName || '待指派')}${leaveHint}</span>
              ${r.deputyName ? `<span>代理：${escapeHtml(r.deputyName)}</span>` : ''}
            </div>
            <div class="text-xs font-mono text-stone-600 dark:text-stone-300">
              ${escapeHtml(dueTxt)}到期｜提前 ${r.leadDays} 天自動開單${escapeHtml(endTxt)}${r.lastGeneratedPeriod ? `｜最近已建：${escapeHtml(r.lastGeneratedPeriod)}` : ''}
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-rec-trigger="${r.id}" class="px-2 py-1 rounded border border-brand-300 dark:border-brand-700 text-brand-700 dark:text-brand-300 hover:bg-brand-50 dark:hover:bg-brand-900/40 text-xs font-semibold">補建本期</button>
            <button type="button" data-rec-toggle="${r.id}" data-rec-next="${r.isActive ? '0' : '1'}" class="px-2 py-1 rounded border border-stone-300 dark:border-stone-600 text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-700 text-xs font-medium">${r.isActive ? '暫停' : '啟用'}</button>
            <button type="button" data-rec-delete="${r.id}" class="px-2 py-1 rounded border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/50 text-xs font-medium">刪除</button>
          </div>
        </div>`;
      })
      .join('');
  };
  const loadRecurringRules = async () => {
    const listEl = document.getElementById('work-recurring-list');
    if (listEl) listEl.innerHTML = '<div class="p-6 text-center text-stone-600 dark:text-stone-300">正在載入例行排程...</div>';
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/work/recurring`, {
        method: 'GET',
        headers: buildAuthHeaders({ Accept: 'application/json' })
      });
      const d = await res.json();
      if (!res.ok) {
        if (listEl) listEl.innerHTML = `<div class="p-6 text-center text-rose-600">${escapeHtml(d?.error || '載入失敗')}</div>`;
        return;
      }
      cachedRecurringRules = Array.isArray(d.rules) ? d.rules : [];
      renderRecurringRulesList();
    } catch {
      if (listEl) listEl.innerHTML = '<div class="p-6 text-center text-rose-600">無法載入例行排程</div>';
    }
  };
  document.getElementById('btn-open-work-recurring')?.addEventListener('click', () => {
    recModal?.classList.remove('hidden');
    loadRecurringRules();
  });
  document.getElementById('btn-close-work-recurring')?.addEventListener('click', closeRecModal);
  document.getElementById('btn-done-work-recurring')?.addEventListener('click', closeRecModal);
  recModal?.addEventListener('click', e => {
    if (e.target === recModal) closeRecModal();
  });
  document.getElementById('btn-new-recurring-from-modal')?.addEventListener('click', () => {
    closeRecModal();
    clearSourceBanner();
    populateNewTaskModalSelects({ defaultRecurring: true });
    taskModal?.classList.remove('hidden');
  });
  document.getElementById('work-recurring-list')?.addEventListener('click', async e => {
    const trigBtn = e.target.closest('[data-rec-trigger]');
    if (trigBtn) {
      const id = trigBtn.dataset.recTrigger;
      const res = await fetch(`${PROXY_BASE_URL}/api/work/recurring/${id}/trigger`, {
        method: 'POST',
        headers: buildAuthHeaders()
      });
      const d = await res.json();
      if (!res.ok) {
        showToast(d?.error || '補建失敗');
        return;
      }
      showToast(`已補建本期例行工作（${d.period?.rocTag || ''}）！`);
      await loadRecurringRules();
      await loadWorkDashboard();
      return;
    }
    const togBtn = e.target.closest('[data-rec-toggle]');
    if (togBtn) {
      const id = togBtn.dataset.recToggle;
      const isActive = togBtn.dataset.recNext === '1';
      const res = await fetch(`${PROXY_BASE_URL}/api/work/recurring/${id}`, {
        method: 'PUT',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ isActive })
      });
      if (res.ok) {
        showToast(isActive ? '已啟用例行排程' : '已暫停例行排程');
        await loadRecurringRules();
      }
      return;
    }
    const delBtn = e.target.closest('[data-rec-delete]');
    if (delBtn) {
      if (!window.confirm('確定要刪除此例行排程嗎？（過去已自動產生的工作紀錄仍會保留）')) return;
      const id = delBtn.dataset.recDelete;
      const res = await fetch(`${PROXY_BASE_URL}/api/work/recurring/${id}`, {
        method: 'DELETE',
        headers: buildAuthHeaders()
      });
      if (res.ok) {
        showToast('已刪除例行排程');
        await loadRecurringRules();
      }
    }
  });

  // Supervisor / Specialty-scoped Subsystem Manager Modal
  const subModal = document.getElementById('modal-work-subsystems');
  const closeSubModal = () => subModal?.classList.add('hidden');
  document.getElementById('btn-open-work-subsystems')?.addEventListener('click', () => {
    const allowedSpecs = getManageableSubsystemSpecialties(cachedWorkUser);
    const specSel = document.getElementById('manage-sub-specialty');
    if (specSel && allowedSpecs.length > 0) {
      const prev = specSel.value;
      specSel.innerHTML = allowedSpecs
        .map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`)
        .join('');
      specSel.value = allowedSpecs.includes(prev) ? prev : allowedSpecs[0];
    }
    renderManageSubsystemsList();
    subModal?.classList.remove('hidden');
  });
  document.getElementById('btn-close-work-subsystems')?.addEventListener('click', closeSubModal);
  document.getElementById('btn-done-work-subsystems')?.addEventListener('click', closeSubModal);
  subModal?.addEventListener('click', e => {
    if (e.target === subModal) closeSubModal();
  });
  document.getElementById('manage-sub-specialty')?.addEventListener('change', renderManageSubsystemsList);
  document.getElementById('form-add-work-subsystem')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const specialty = String(fd.get('specialty') || '').trim();
    const name = String(fd.get('name') || '').trim();
    if (!specialty || !name) return;
    const res = await fetch(`${PROXY_BASE_URL}/api/work/subsystems`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ specialty, name })
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '新增子系統失敗');
      return;
    }
    if (Array.isArray(d.subsystems)) cachedSubsystems = d.subsystems;
    e.target.elements.name.value = '';
    renderManageSubsystemsList();
    renderHierarchicalFilters();
    showToast(`已於「${specialty}」新增子系統「${name}」`);
  });
  document.getElementById('manage-subsystems-list')?.addEventListener('click', async e => {
    const delBtn = e.target.closest('[data-del-subsystem]');
    if (!delBtn) return;
    const id = Number(delBtn.dataset.delSubsystem);
    if (!window.confirm('確定要移除此子系統選項嗎？（已登錄的歷史工作不會被刪除）')) return;
    const res = await fetch(`${PROXY_BASE_URL}/api/work/subsystems/${id}`, {
      method: 'DELETE',
      headers: buildAuthHeaders()
    });
    const d = await res.json();
    if (res.ok && Array.isArray(d.subsystems)) {
      cachedSubsystems = d.subsystems;
      renderManageSubsystemsList();
      renderHierarchicalFilters();
      showToast('已移除子系統');
    } else if (!res.ok) {
      showToast(d?.error || '移除子系統失敗');
    }
  });

  // Cancel / Remove Work Task Reason Modal
  const cancelModal = document.getElementById('modal-cancel-work-task');
  const closeCancelModal = () => {
    pendingCancelTaskId = null;
    cancelModal?.classList.add('hidden');
  };
  document.getElementById('btn-close-cancel-work-modal')?.addEventListener('click', closeCancelModal);
  document.getElementById('btn-cancel-work-cancel')?.addEventListener('click', closeCancelModal);
  cancelModal?.addEventListener('click', e => {
    if (e.target === cancelModal) closeCancelModal();
  });
  document.getElementById('form-cancel-work-task')?.addEventListener('submit', async e => {
    e.preventDefault();
    if (!pendingCancelTaskId) return;
    const fd = new FormData(e.target);
    const reason = String(fd.get('cancelReason') || '').trim();
    const note = String(fd.get('cancelNote') || '').trim();
    if (!reason) {
      showToast('請選擇移除原因（免列管歸檔、誤繕或測試）');
      return;
    }
    const taskId = pendingCancelTaskId;
    const res = await fetch(`${PROXY_BASE_URL}/api/work/${taskId}`, {
      method: 'DELETE',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ reason, note })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(d?.error || '移除失敗');
      return;
    }
    closeCancelModal();
    selectedTaskId = null;
    document.getElementById('work-detail-panel')?.classList.add('hidden');
    showToast(`已將工作 ${taskId} 標記為「${reason}」並移入已結案查核`);
    await loadWorkDashboard();
  });

  // Admin Work Settings Modal (3-stage alerts + unassigned escalate days + Teams DM/Channel mode)
  const setModal = document.getElementById('modal-work-settings');
  const closeSetModal = () => setModal?.classList.add('hidden');
  document.getElementById('btn-open-work-settings')?.addEventListener('click', () => {
    const form = document.getElementById('form-work-settings');
    if (form) {
      if (form.elements.teamsMode) form.elements.teamsMode.value = cachedWorkSettings.teamsMode || 'dm';
      if (form.elements.stage1Days) form.elements.stage1Days.value = String(cachedWorkSettings.stage1Days ?? 7);
      if (form.elements.stage2Days) form.elements.stage2Days.value = String(cachedWorkSettings.stage2Days ?? 3);
      if (form.elements.stage3Days) form.elements.stage3Days.value = String(cachedWorkSettings.stage3Days ?? 1);
      if (form.elements.unassignedEscalateDays) form.elements.unassignedEscalateDays.value = String(cachedWorkSettings.unassignedEscalateDays ?? 1);
      if (form.elements.instantNotify) form.elements.instantNotify.checked = cachedWorkSettings.instantNotify !== false;
      if (form.elements.allowExternalEmail) form.elements.allowExternalEmail.checked = Boolean(cachedWorkSettings.allowExternalEmail);
    }
    const statusEl = document.getElementById('work-teams-status-hint');
    if (statusEl) {
      statusEl.textContent = cachedWorkSettings.teamsWebhookConfigured
        ? '目前狀態：已設定 Teams Webhook（留空不變更，輸入新網址將覆蓋）；每日台灣時間 08:30 自動彙整推播。'
        : '目前狀態：尚未設定 Teams Webhook';
    }
    const lastRunEl = document.getElementById('work-teams-last-run-hint');
    if (lastRunEl) {
      const lr = cachedWorkSettings.lastRun;
      if (lr && lr.at) {
        const dt = formatRocDateTime(lr.at, { includeSeconds: true });
        const src = lr.source === 'cron' ? '每日 08:30 排程' : '手動推播';
        if (lr.skipped) {
          lastRunEl.textContent = `最近一次執行（${src}）：${dt}｜${lr.reason || '無須提醒，略過推播'}`;
        } else {
          const skipExt = lr.skippedExternalCount > 0 ? `、略過外部信箱 ${lr.skippedExternalCount} 人` : '';
          lastRunEl.textContent = `最近一次執行（${src}）：${dt}｜成功 ${lr.sentCount || 0} 人、失敗 ${lr.failedCount || 0} 人${skipExt}（逾期 ${lr.overdueCount || 0}、預警 ${lr.dueSoonCount || 0}、升級 ${lr.escalatedCount || 0}）`;
        }
      } else {
        lastRunEl.textContent = '最近一次執行：尚無排程／彙整執行紀錄';
      }
    }
    setModal?.classList.remove('hidden');
  });
  document.getElementById('btn-close-work-settings')?.addEventListener('click', closeSetModal);
  document.getElementById('btn-cancel-work-settings')?.addEventListener('click', closeSetModal);
  setModal?.addEventListener('click', e => {
    if (e.target === setModal) closeSetModal();
  });

  document.getElementById('form-work-settings')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const webhookVal = String(fd.get('teamsWebhookUrl') || '').trim();
    const payload = {
      teamsMode: String(fd.get('teamsMode') || 'dm'),
      stage1Days: Number(fd.get('stage1Days') || 7),
      stage2Days: Number(fd.get('stage2Days') || 3),
      stage3Days: Number(fd.get('stage3Days') ?? 1),
      unassignedEscalateDays: Number(fd.get('unassignedEscalateDays') || 1),
      instantNotify: Boolean(e.target.elements.instantNotify?.checked),
      allowExternalEmail: Boolean(e.target.elements.allowExternalEmail?.checked)
    };
    if (webhookVal) payload.teamsWebhookUrl = webhookVal;
    const res = await fetch(`${PROXY_BASE_URL}/api/work/settings`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    const d = await res.json();
    if (!res.ok) {
      showToast(d?.error || '儲存設定失敗');
      return;
    }
    if (d.settings) cachedWorkSettings = d.settings;
    closeSetModal();
    showToast('已更新三階段預警與 Teams 通知參數！');
    renderWorkDashboard();
  });

  const triggerTeams = async isTest => {
    showToast(isTest ? '正在發送 Teams 測試私訊...' : '正在發送今日彙整預警至 Teams...');
    const res = await fetch(`${PROXY_BASE_URL}/api/work/notify-teams`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ isTest })
    });
    const d = await res.json();
    if (!res.ok || !d.ok) {
      showToast(d?.error || 'Teams 推播失敗');
      return;
    }
    if (d.skipped) {
      showToast('今日無須提醒或升級之工作，略過推播');
    } else if (d.mode === 'dm' && isTest) {
      showToast(`已發送測試私訊給 ${d.recipientEmail}！請至 Teams 流程機器人查看。`);
    } else if (d.mode === 'dm') {
      showToast(`Teams 私訊發送完成！共 ${d.sentCount || 0} 人（逾期 ${d.overdueCount || 0}、預警 ${d.dueSoonCount || 0}、升級 ${d.escalatedCount || 0}）`);
    } else {
      showToast(`Teams 推播成功！（已逾期 ${d.overdueCount || 0} 件、即將逾期 ${d.dueSoonCount || 0} 件）`);
    }
  };
  document.getElementById('btn-test-teams-push')?.addEventListener('click', () => triggerTeams(true));
  document.getElementById('btn-send-teams-now')?.addEventListener('click', () => triggerTeams(false));
}
