/**
 * 批次 2：「考核」分頁 Phase 1 後端 API (/api/appraisal)
 * - 嚴格 RBAC 隔離（由 Cloudflare Access RS256 JWT 驗簽身分把關）：
 *   * admin：全部目標計畫季評、組務會議實績、獎項核定、參數與代理人、手動重新開放／調整視窗、跨案 AI 考核小幫手
 *   * pm / pm_deputy：僅限自己轄管之 14124 蘇花 或 13120 南迴（彼此隔離），且不可存取 /settings 或手動重新開放
 *   * 其他同仁：一律 403 Forbidden
 * - 季度考評開放／自動鎖定規則：
 *   * 該季結束次月（4/7/10/1 月）月曆第 2 週第一個上班日（週一）開放並發 Teams 通知
 *   * 至遲於第 3 週第一個上班日（週一）完成；逾期自動鎖定僅供檢視（僅副理可手動重新開放）
 */

import { callGeminiWithFailover } from './gemini.js';
import { handleAppraisalAnnualRequest, loadAnnualContextForChat } from './appraisal-annual.js';
import {
  formatProjectShortName,
  formatRocDate,
  getTaiwanDateParts,
  todayIsoTw
} from './roc-date.js';
import { getWorkSettings, isTeamsEligibleEmail, sendTeamsDirectMessage } from './work.js';

const DEFAULT_ADMIN_EMAILS = ['derek.lu@ceci.com.tw'];
const DEFAULT_TARGET_PROJECTS = ['14124', '13120'];
export const APPRAISAL_START_YEAR = 2026;
export const APPRAISAL_START_QUARTER = 4;
export const APPRAISAL_START_YM = '2026-10';

export function isBeforeAppraisalStart(year, quarter) {
  const y = Number(year);
  const q = Number(quarter);
  return y < APPRAISAL_START_YEAR || (y === APPRAISAL_START_YEAR && q < APPRAISAL_START_QUARTER);
}
const DEFAULT_RUBRIC =
  '做到該職級本分為基準（中段）；須有具體流程優化、關鍵介面整合、重大危機處理或跨組支援成果方可列為前段；嚴禁僅因字數多或形容詞修飾給予加分。';
const DEFAULT_CALIBRATION_WEIGHTS = {
  '14124': { complexity: 4, hardship: 0 },
  '13120': { complexity: 0, hardship: 1 },
  awardCap: 12
};
const VALID_AWARD_TIERS = ['national', 'company', 'department'];
const VALID_SOURCE_TYPES = ['pdf_upload', 'manual_supervisor', 'system_sync'];
const APP_PUBLIC_URL = 'https://doc-checker-7el.pages.dev';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8'
    }
  });
}

function parseJsonSafe(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function getAdminSet(env) {
  const raw = env?.ADMIN_EMAILS || '';
  const list = raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  return new Set(list.length > 0 ? list : DEFAULT_ADMIN_EMAILS);
}

function isValidEmail(em) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(em || '').trim());
}

function addDaysIso(isoDate, deltaDays) {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function escapeHtmlLite(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function extractReplyPartsText(geminiData) {
  const candidate = geminiData?.candidates?.[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const text = parts
    .filter(p => !p?.thought && typeof p?.text === 'string')
    .map(p => p.text)
    .join('');
  return {
    text: text.trim(),
    finishReason: candidate?.finishReason || ''
  };
}

function stripJsonFence(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return s;
}

/**
 * 計算指定年度季度（1..4）於次月（4/7/10/1 月）月曆第 2 週與第 3 週第一個上班日（週一）
 * - 以台灣標準週日～週六月曆驗證全部 7 種起始星期皆為精準值：
 *   week2MondayDay = 9 - firstDow, week3MondayDay = 16 - firstDow
 */
export function computeQuarterlyWindow(year, quarter, overrides = {}) {
  const y = Number(year);
  const q = Math.max(1, Math.min(4, Number(quarter) || 1));
  const reviewYear = q === 4 ? y + 1 : y;
  const reviewMonth = q === 4 ? 1 : q * 3 + 1;
  const firstDow = new Date(Date.UTC(reviewYear, reviewMonth - 1, 1)).getUTCDay();
  const week2MonDay = 9 - firstDow;
  const week3MonDay = 16 - firstDow;
  const defaultOpenDate = `${reviewYear}-${pad2(reviewMonth)}-${pad2(week2MonDay)}`;
  const defaultCloseDate = `${reviewYear}-${pad2(reviewMonth)}-${pad2(week3MonDay)}`;
  const customOpen = /^\d{4}-\d{2}-\d{2}$/.test(String(overrides.customOpenDate || '').trim())
    ? String(overrides.customOpenDate).trim()
    : '';
  const customClose = /^\d{4}-\d{2}-\d{2}$/.test(String(overrides.customCloseDate || '').trim())
    ? String(overrides.customCloseDate).trim()
    : '';

  return {
    year: y,
    quarter: q,
    reviewYear,
    reviewMonth,
    defaultOpenDate,
    defaultCloseDate,
    openDate: customOpen || defaultOpenDate,
    closeDate: customClose || defaultCloseDate,
    hasCustomOverride: Boolean(customOpen || customClose)
  };
}

/**
 * 判斷單一季度考評當下之編輯／鎖定狀態
 */
export function evaluateCycleEditState(cycle, windowInfo, nowDate = new Date()) {
  const todayIso = todayIsoTw(nowDate);
  const openDate = windowInfo.openDate;
  const closeDate = windowInfo.closeDate;
  const manualOverride = Number(cycle?.manual_open_override ?? cycle?.manualOpenOverride ?? 0) === 1;
  const manualUntil = String(cycle?.manual_open_until ?? cycle?.manualOpenUntil ?? '').trim();
  const status = String(cycle?.status || 'draft');

  if (manualOverride && (!manualUntil || todayIso <= manualUntil)) {
    return {
      state: 'open',
      label: manualUntil ? `副理手動開放中（至 ${formatRocDate(manualUntil)}）` : '副理手動開放中',
      canPmEdit: true,
      isManualReopened: true,
      openDate,
      closeDate,
      effectiveCloseDate: manualUntil || closeDate
    };
  }

  if (status === 'submitted') {
    return {
      state: 'submitted',
      label: '已送出（唯讀檢視）',
      canPmEdit: false,
      isManualReopened: false,
      openDate,
      closeDate,
      effectiveCloseDate: closeDate
    };
  }

  if (todayIso < openDate) {
    return {
      state: 'before_open',
      label: `尚未開放（${formatRocDate(openDate)} 開放）`,
      canPmEdit: false,
      isManualReopened: false,
      openDate,
      closeDate,
      effectiveCloseDate: closeDate
    };
  }

  if (todayIso <= closeDate) {
    return {
      state: 'open',
      label: `開放評核中（${formatRocDate(closeDate)} 截止）`,
      canPmEdit: true,
      isManualReopened: false,
      openDate,
      closeDate,
      effectiveCloseDate: closeDate
    };
  }

  return {
    state: 'closed_locked',
    label: `已逾截止日鎖定（${formatRocDate(closeDate)} 截止，僅供檢視）`,
    canPmEdit: false,
    isManualReopened: false,
    openDate,
    closeDate,
    effectiveCloseDate: closeDate
  };
}

/**
 * 計算指定季度（Q1..Q4）實際在職月數（0～3），精準處理過去年度留停區間
 */
export function computeQuarterActiveMonths(leavePeriods = [], year, quarter) {
  const y = Number(year);
  const q = Math.max(1, Math.min(4, Number(quarter) || 1));
  const startMonth = (q - 1) * 3 + 1;
  let totalMonths = 0;

  for (let offset = 0; offset < 3; offset++) {
    const m = startMonth + offset;
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let leaveDays = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${y}-${pad2(m)}-${pad2(d)}`;
      const onLeave = (leavePeriods || []).some(lp => {
        const s = String(lp.startDate ?? lp.start_date ?? '').trim();
        const e = String(lp.endDate ?? lp.end_date ?? '').trim();
        if (!s) return false;
        if (iso < s) return false;
        if (e && iso > e) return false;
        return true;
      });
      if (onLeave) leaveDays += 1;
    }
    totalMonths += Math.max(0, (daysInMonth - leaveDays) / daysInMonth);
  }
  return Math.round(totalMonths * 10) / 10;
}

export function isFullMonthOnLeave(leavePeriods = [], yearMonth) {
  const match = String(yearMonth || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${y}-${pad2(m)}-${pad2(d)}`;
    const onLeave = (leavePeriods || []).some(lp => {
      const s = String(lp.startDate ?? lp.start_date ?? '').trim();
      const e = String(lp.endDate ?? lp.end_date ?? '').trim();
      if (!s || iso < s) return false;
      if (e && iso > e) return false;
      return true;
    });
    if (!onLeave) return false;
  }
  return true;
}

/**
 * 中點百分位基礎分與前 X% 標籤（消除 14124 蘇花 vs 13120 南迴人數規模偏差）
 */
export function computeMidpointPercentile(rank, total) {
  const r = Number(rank);
  const n = Number(total);
  if (!Number.isFinite(r) || !Number.isFinite(n) || r <= 0 || n <= 0 || r > n) {
    return { baseScore: null, topPct: null };
  }
  const baseScore = Math.round(((100 * (n - r + 0.5)) / n) * 10) / 10;
  const topPct = Math.ceil((r / n) * 100);
  return { baseScore, topPct };
}

function getQuarterDateRange(year, quarter) {
  const y = Number(year);
  const q = Math.max(1, Math.min(4, Number(quarter) || 1));
  const sm = (q - 1) * 3 + 1;
  const em = sm + 2;
  const lastDay = new Date(Date.UTC(y, em, 0)).getUTCDate();
  return {
    startIso: `${y}-${pad2(sm)}-01`,
    endIso: `${y}-${pad2(em)}-${pad2(lastDay)}`,
    yearMonths: [`${y}-${pad2(sm)}`, `${y}-${pad2(sm + 1)}`, `${y}-${pad2(em)}`]
  };
}

function getRawMostRecentCompletedQuarter(nowDate = new Date()) {
  const tw = getTaiwanDateParts(nowDate);
  const m = tw.month;
  if (m >= 1 && m <= 3) return { year: tw.year - 1, quarter: 4 };
  if (m >= 4 && m <= 6) return { year: tw.year, quarter: 1 };
  if (m >= 7 && m <= 9) return { year: tw.year, quarter: 2 };
  return { year: tw.year, quarter: 3 };
}

export function getMostRecentCompletedQuarter(nowDate = new Date()) {
  const raw = getRawMostRecentCompletedQuarter(nowDate);
  if (isBeforeAppraisalStart(raw.year, raw.quarter)) {
    return { year: APPRAISAL_START_YEAR, quarter: APPRAISAL_START_QUARTER };
  }
  return raw;
}

async function getAppraisalSettings(db) {
  const { results } = await db
    .prepare(
      `SELECT key, value FROM unit_settings WHERE key IN (
        'appraisal_target_projects', 'appraisal_remind_days_before', 'appraisal_pm_deputies',
        'appraisal_ai_model', 'appraisal_scoring_rubric', 'appraisal_calibration_weights',
        'appraisal_self_review_open'
      )`
    )
    .all();
  const map = new Map();
  for (const r of results || []) {
    if (r.key) map.set(r.key, r.value);
  }
  const targetProjectsRaw = parseJsonSafe(map.get('appraisal_target_projects'), DEFAULT_TARGET_PROJECTS);
  const targetProjects = Array.isArray(targetProjectsRaw) && targetProjectsRaw.length > 0
    ? targetProjectsRaw.map(p => String(p).trim().toUpperCase()).filter(Boolean)
    : [...DEFAULT_TARGET_PROJECTS];
  const remindDaysBefore = Math.max(0, Math.min(14, Number(map.get('appraisal_remind_days_before') ?? 3) || 0));
  const pmDeputiesRaw = parseJsonSafe(map.get('appraisal_pm_deputies'), {});
  const pmDeputies = pmDeputiesRaw && typeof pmDeputiesRaw === 'object' ? pmDeputiesRaw : {};
  const aiModel = map.get('appraisal_ai_model') === 'gemini-3.5-flash-lite'
    ? 'gemini-3.5-flash-lite'
    : 'gemini-helium';
  const scoringRubric = String(map.get('appraisal_scoring_rubric') || DEFAULT_RUBRIC).trim();
  const calibrationWeightsRaw = parseJsonSafe(map.get('appraisal_calibration_weights'), DEFAULT_CALIBRATION_WEIGHTS);
  const calibrationWeights = calibrationWeightsRaw && typeof calibrationWeightsRaw === 'object'
    ? calibrationWeightsRaw
    : { ...DEFAULT_CALIBRATION_WEIGHTS };

  const selfReviewPortalOpen = String(map.get('appraisal_self_review_open') || '0') === '1';

  return {
    targetProjects,
    remindDaysBefore,
    pmDeputies,
    aiModel,
    scoringRubric,
    calibrationWeights,
    selfReviewPortalOpen
  };
}

async function upsertSetting(db, key, value, now) {
  await db
    .prepare(
      `INSERT INTO unit_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, String(value), now)
    .run();
}

async function loadAllMembersWithLeave(db) {
  let rows = [];
  try {
    const q = await db
      .prepare(
        `SELECT email, emp_no, display_name, is_in_unit, role, org_level, primary_project,
                work_project_scope, work_specialty,
                COALESCE(is_on_leave, 0) AS is_on_leave,
                COALESCE(default_deputy_email, '') AS default_deputy_email
         FROM user_permissions
         ORDER BY emp_no ASC, email ASC`
      )
      .all();
    rows = q.results || [];
  } catch {
    const q = await db
      .prepare(
        `SELECT email, emp_no, display_name, is_in_unit, role, org_level, primary_project,
                work_project_scope, work_specialty
         FROM user_permissions
         ORDER BY emp_no ASC, email ASC`
      )
      .all();
    rows = q.results || [];
  }
  const leaveMap = new Map();
  try {
    const lq = await db
      .prepare('SELECT id, email, start_date, end_date, note FROM user_leave_periods ORDER BY start_date DESC')
      .all();
    for (const lp of lq.results || []) {
      const em = String(lp.email || '').trim().toLowerCase();
      if (!em) continue;
      if (!leaveMap.has(em)) leaveMap.set(em, []);
      leaveMap.get(em).push({
        id: lp.id,
        startDate: lp.start_date || '',
        endDate: lp.end_date || '',
        note: lp.note || ''
      });
    }
  } catch {
    // ignore missing table in legacy mock
  }

  return rows.map(r => {
    const email = String(r.email || '').trim().toLowerCase();
    return {
      email,
      empNo: r.emp_no || '',
      displayName: r.display_name || email.split('@')[0],
      isInUnit: Boolean(r.is_in_unit),
      role: r.role || 'user',
      orgLevel: r.org_level || 'engineer',
      primaryProject: String(r.primary_project || '').trim().toUpperCase(),
      workProjectScope: parseJsonSafe(r.work_project_scope, []),
      workSpecialty: parseJsonSafe(r.work_specialty, []),
      isOnLeave: Boolean(r.is_on_leave),
      defaultDeputyEmail: String(r.default_deputy_email || '').trim().toLowerCase(),
      leavePeriods: leaveMap.get(email) || []
    };
  });
}

function projectScopeMatchesNo(scopeArr, projNo) {
  if (!Array.isArray(scopeArr) || !projNo) return false;
  return scopeArr.some(sc => String(sc || '').toUpperCase().includes(String(projNo).toUpperCase()));
}

function resolveProjectEvaluatorPairs(members, settings) {
  const result = {};
  for (const projNo of settings.targetProjects) {
    const pms = members.filter(
      m => !m.isOnLeave && m.orgLevel === 'pm' && (projectScopeMatchesNo(m.workProjectScope, projNo) || m.primaryProject === projNo)
    );
    const pmEmails = pms.map(p => p.email);
    const explicitDeputy = String(settings.pmDeputies?.[projNo] || '').trim().toLowerCase();
    const inheritedDeputy = pms.map(p => p.defaultDeputyEmail).find(Boolean) || '';
    const effectiveDeputy = explicitDeputy || inheritedDeputy;
    const deputyMember = effectiveDeputy ? members.find(m => m.email === effectiveDeputy) : null;
    result[projNo] = {
      pmEmails,
      pmNames: pms.map(p => p.displayName),
      explicitDeputyEmail: explicitDeputy,
      inheritedDeputyEmail: inheritedDeputy,
      effectiveDeputyEmail: deputyMember && !deputyMember.isOnLeave ? effectiveDeputy : explicitDeputy,
      effectiveDeputyName: deputyMember ? deputyMember.displayName : effectiveDeputy ? effectiveDeputy.split('@')[0] : ''
    };
  }
  return result;
}

/**
 * 解析使用者於「考核」分頁的權限範圍（供 /api/projects/me 與 /api/appraisal 共用）
 */
export async function resolveAppraisalAccess(env, user) {
  const email = String(user?.email || '').trim().toLowerCase();
  if (!email || email === 'anonymous') {
    return { canViewAppraisal: false, role: 'none', isAdmin: false, scopedProjects: [], canManageSettings: false };
  }
  const admins = getAdminSet(env);
  let settings = { targetProjects: [...DEFAULT_TARGET_PROJECTS], pmDeputies: {} };
  if (env?.DB) {
    try {
      settings = await getAppraisalSettings(env.DB);
    } catch {
      // ignore if migration not yet applied
    }
  }
  if (admins.has(email)) {
    return {
      canViewAppraisal: true,
      role: 'admin',
      isAdmin: true,
      displayName: email.split('@')[0],
      scopedProjects: settings.targetProjects,
      canManageSettings: true
    };
  }
  if (!env?.DB) {
    return { canViewAppraisal: false, role: 'none', isAdmin: false, scopedProjects: [], canManageSettings: false };
  }
  let members = [];
  try {
    members = await loadAllMembersWithLeave(env.DB);
  } catch {
    return { canViewAppraisal: false, role: 'none', isAdmin: false, scopedProjects: [], canManageSettings: false };
  }
  const me = members.find(m => m.email === email);
  if (me?.isOnLeave) {
    return { canViewAppraisal: false, role: 'none', isAdmin: false, scopedProjects: [], canManageSettings: false };
  }
  const pairs = resolveProjectEvaluatorPairs(members, settings);
  const pmProjects = [];
  const deputyProjects = [];
  for (const projNo of settings.targetProjects) {
    const info = pairs[projNo];
    if (info.pmEmails.includes(email)) {
      pmProjects.push(projNo);
    } else if (info.effectiveDeputyEmail === email) {
      deputyProjects.push(projNo);
    }
  }
  const scopedProjects = Array.from(new Set([...pmProjects, ...deputyProjects]));
  if (scopedProjects.length === 0) {
    return { canViewAppraisal: false, role: 'none', isAdmin: false, scopedProjects: [], canManageSettings: false };
  }
  return {
    canViewAppraisal: true,
    role: pmProjects.length > 0 ? 'pm' : 'pm_deputy',
    isAdmin: false,
    displayName: me?.displayName || email.split('@')[0],
    pmProjects,
    deputyProjects,
    scopedProjects,
    canManageSettings: false
  };
}

function getProjectRoster(members, projNo, adminSet) {
  return members.filter(
    m =>
      m.isInUnit &&
      m.primaryProject === String(projNo).toUpperCase() &&
      m.orgLevel !== 'pm' &&
      m.orgLevel !== 'manager' &&
      !adminSet.has(m.email)
  );
}

function buildAppraisalDmHtml(title, lines) {
  const html = `<b>${escapeHtmlLite(title)}</b><br>${lines.map(l => escapeHtmlLite(l)).join('<br>')}<br><br><a href="${APP_PUBLIC_URL}">前往公文小老師考核分頁</a>`;
  const plain = `${title}\n${lines.join('\n')}\n\n前往系統檢視：${APP_PUBLIC_URL}`;
  return { html, plain };
}

async function sendAppraisalNotice(env, recipientEmails, subject, lines) {
  try {
    const workSettings = await getWorkSettings(env.DB);
    if (!workSettings.teamsWebhookConfigured) return { sent: 0 };
    const unique = Array.from(
      new Set(
        (recipientEmails || [])
          .map(e => String(e || '').trim().toLowerCase())
          .filter(e => (workSettings.allowExternalEmail ? isValidEmail(e) : isTeamsEligibleEmail(e, env)))
      )
    );
    let sent = 0;
    const { html, plain } = buildAppraisalDmHtml(subject, lines);
    for (const em of unique) {
      const r = await sendTeamsDirectMessage(workSettings.teamsWebhookUrl, em, subject, html, plain, env);
      if (r.ok) sent += 1;
    }
    return { sent };
  } catch {
    return { sent: 0 };
  }
}

/**
 * 每日 08:30 Cron：
 * 1. 於各季次月第 2 週第一個上班日（週一）開放時發送 Teams 通知給計畫經理＋代理人
 * 2. 於截止日前 N 天（預設 3 天）至截止日當日，每日提醒未送出之計畫經理＋代理人（每日至多一次）
 */
export async function runAppraisalDailyCron(env, nowDate = new Date()) {
  if (!env?.DB) return { ok: false, reason: 'D1 not configured' };
  const todayIso = todayIsoTw(nowDate);
  const rawCompleted = getRawMostRecentCompletedQuarter(nowDate);
  if (isBeforeAppraisalStart(rawCompleted.year, rawCompleted.quarter)) {
    return {
      ok: true,
      skipped: true,
      reason: 'before_appraisal_start',
      year: rawCompleted.year,
      quarter: rawCompleted.quarter,
      openedSent: 0,
      remindedSent: 0
    };
  }
  const { year, quarter } = rawCompleted;
  const settings = await getAppraisalSettings(env.DB);
  const members = await loadAllMembersWithLeave(env.DB);
  const pairs = resolveProjectEvaluatorPairs(members, settings);
  const nowIso = nowDate.toISOString();

  let openedSent = 0;
  let remindedSent = 0;

  for (const projNo of settings.targetProjects) {
    const cycle = await env.DB.prepare(
      'SELECT * FROM appraisal_quarterly_cycles WHERE year = ? AND quarter = ? AND project_no = ?'
    )
      .bind(year, quarter, projNo)
      .first();
    if (cycle?.status === 'submitted') continue;

    const win = computeQuarterlyWindow(year, quarter, {
      customOpenDate: cycle?.custom_open_date || '',
      customCloseDate: cycle?.custom_close_date || ''
    });
    const evalInfo = pairs[projNo];
    const recipients = Array.from(
      new Set([...(evalInfo?.pmEmails || []), evalInfo?.effectiveDeputyEmail].filter(Boolean))
    );
    if (recipients.length === 0) continue;

    const projLabel = formatProjectShortName(projNo);
    const remindStartDate = addDaysIso(win.closeDate, -settings.remindDaysBefore);

    if (todayIso === win.openDate && cycle?.last_opened_notified_date !== todayIso) {
      const r = await sendAppraisalNotice(
        env,
        recipients,
        `📋【季度考核已開放】${year - 1911} 年 Q${quarter} ${projLabel}`,
        [
          `${year - 1911} 年第 ${quarter} 季「${projLabel}」計畫經理排序考核已開放填寫。`,
          `截止期限：${formatRocDate(win.closeDate)}（第 3 週第一個上班日前完成，逾期自動鎖定僅供檢視）。`,
          `請登入系統至「考核」分頁檢視 AI 彙整實績並完成排序與送出。`
        ]
      );
      if (r.sent > 0) {
        openedSent += r.sent;
        await env.DB.prepare(
          `INSERT INTO appraisal_quarterly_cycles (year, quarter, project_no, last_opened_notified_date, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(year, quarter, project_no) DO UPDATE SET last_opened_notified_date = excluded.last_opened_notified_date, updated_at = excluded.updated_at`
        )
          .bind(year, quarter, projNo, todayIso, nowIso)
          .run();
      }
    } else if (todayIso >= remindStartDate && todayIso <= win.closeDate && cycle?.last_reminded_date !== todayIso) {
      const r = await sendAppraisalNotice(
        env,
        recipients,
        `⏰【季度考核截止提醒】${year - 1911} 年 Q${quarter} ${projLabel}`,
        [
          `提醒：${year - 1911} 年第 ${quarter} 季「${projLabel}」考評尚未送出。`,
          `截止期限：${formatRocDate(win.closeDate)}（逾期後系統將自動鎖定為唯讀，須由副理手動重新開放）。`,
          `若計畫經理不便評核，可由指定代理人代為完成並送出。`
        ]
      );
      if (r.sent > 0) {
        remindedSent += r.sent;
        await env.DB.prepare(
          `INSERT INTO appraisal_quarterly_cycles (year, quarter, project_no, last_reminded_date, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(year, quarter, project_no) DO UPDATE SET last_reminded_date = excluded.last_reminded_date, updated_at = excluded.updated_at`
        )
          .bind(year, quarter, projNo, todayIso, nowIso)
          .run();
      }
    }
  }

  return { ok: true, year, quarter, openedSent, remindedSent };
}

export async function handleAppraisalRequest(request, env, corsHeaders, user) {
  if (!env.DB) {
    return jsonResponse({ error: 'D1 database not configured' }, 503, corsHeaders);
  }

  const access = await resolveAppraisalAccess(env, user);
  if (!access.canViewAppraisal) {
    return jsonResponse(
      { error: 'Forbidden: 「考核」分頁僅開放副理、14124／13120 計畫經理及其指定代理人使用' },
      403,
      corsHeaders
    );
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const adminSet = getAdminSet(env);
  const settings = await getAppraisalSettings(env.DB);
  const members = await loadAllMembersWithLeave(env.DB);
  const pairs = resolveProjectEvaluatorPairs(members, settings);
  const recentQ = getMostRecentCompletedQuarter();

  const { results: projRows } = await env.DB.prepare(
    "SELECT proj_no, proj_name FROM managed_projects WHERE status = 'active' ORDER BY proj_no ASC"
  ).all();
  const projNameMap = new Map((projRows || []).map(p => [String(p.proj_no).toUpperCase(), p.proj_name || '']));

  const canAccessProject = projNo => access.isAdmin || access.scopedProjects.includes(String(projNo || '').toUpperCase());

  // ── /api/appraisal/annual* (Phase 2：副理專用年度總表與反偏見 4 欄評語) ──
  if (path === '/api/appraisal/annual' || path.startsWith('/api/appraisal/annual/')) {
    return handleAppraisalAnnualRequest(request, env, corsHeaders, user, {
      access,
      settings,
      members,
      adminSet,
      recentQ,
      computeMidpointPercentile,
      computeQuarterActiveMonths
    });
  }

  // ── GET /api/appraisal/bootstrap ──
  if (request.method === 'GET' && path === '/api/appraisal/bootstrap') {
    const year = Number(url.searchParams.get('year')) || recentQ.year;
    const quarter = Math.max(1, Math.min(4, Number(url.searchParams.get('quarter')) || recentQ.quarter));
    const { results: cycles } = await env.DB.prepare(
      'SELECT * FROM appraisal_quarterly_cycles WHERE year = ? AND quarter = ?'
    )
      .bind(year, quarter)
      .all();
    const cycleMap = new Map((cycles || []).map(c => [String(c.project_no).toUpperCase(), c]));

    const projects = settings.targetProjects
      .filter(no => canAccessProject(no))
      .map(no => {
        const c = cycleMap.get(no) || null;
        const win = computeQuarterlyWindow(year, quarter, {
          customOpenDate: c?.custom_open_date || '',
          customCloseDate: c?.custom_close_date || ''
        });
        const editState = evaluateCycleEditState(c, win);
        return {
          projNo: no,
          shortName: formatProjectShortName(no, projNameMap.get(no) || ''),
          fullName: projNameMap.get(no) || no,
          evaluators: pairs[no] || {},
          cycleStatus: c?.status || 'draft',
          evaluatorName: c?.evaluator_name || '',
          isDeputy: Boolean(c?.is_deputy),
          submittedAt: c?.submitted_at || '',
          window: win,
          editState
        };
      });

    return jsonResponse(
      {
        access,
        startYear: APPRAISAL_START_YEAR,
        startQuarter: APPRAISAL_START_QUARTER,
        startYm: APPRAISAL_START_YM,
        defaultYear: recentQ.year,
        defaultQuarter: recentQ.quarter,
        projects,
        settings: access.isAdmin
          ? settings
          : {
              targetProjects: settings.targetProjects,
              remindDaysBefore: settings.remindDaysBefore,
              aiModel: settings.aiModel
            },
        allEvaluators: access.isAdmin ? pairs : undefined,
        unitMembers: members
          .filter(m => m.isInUnit)
          .map(m => ({
            email: m.email,
            empNo: m.empNo,
            displayName: m.displayName,
            primaryProject: m.primaryProject,
            orgLevel: m.orgLevel,
            isOnLeave: m.isOnLeave,
            defaultDeputyEmail: m.defaultDeputyEmail
          }))
      },
      200,
      corsHeaders
    );
  }

  // ── PUT /api/appraisal/settings (Admin Only) ──
  if (request.method === 'PUT' && path === '/api/appraisal/settings') {
    if (!access.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅副理（管理員）可修改考核參數與代理人設定' }, 403, corsHeaders);
    }
    const body = await request.json();
    const now = new Date().toISOString();
    if (body.remindDaysBefore !== undefined) {
      const n = Math.max(0, Math.min(14, Math.round(Number(body.remindDaysBefore) || 0)));
      await upsertSetting(env.DB, 'appraisal_remind_days_before', n, now);
    }
    if (body.pmDeputies && typeof body.pmDeputies === 'object') {
      const cleaned = {};
      for (const [k, v] of Object.entries(body.pmDeputies)) {
        const pNo = String(k).trim().toUpperCase();
        const em = String(v || '').trim().toLowerCase();
        if (pNo && (!em || isValidEmail(em))) cleaned[pNo] = em;
      }
      await upsertSetting(env.DB, 'appraisal_pm_deputies', JSON.stringify(cleaned), now);
    }
    if (body.aiModel === 'gemini-helium' || body.aiModel === 'gemini-3.5-flash-lite') {
      await upsertSetting(env.DB, 'appraisal_ai_model', body.aiModel, now);
    }
    if (body.scoringRubric !== undefined) {
      await upsertSetting(env.DB, 'appraisal_scoring_rubric', String(body.scoringRubric).trim().slice(0, 1500), now);
    }
    if (body.calibrationWeights && typeof body.calibrationWeights === 'object') {
      await upsertSetting(env.DB, 'appraisal_calibration_weights', JSON.stringify(body.calibrationWeights), now);
    }
    if (body.selfReviewPortalOpen !== undefined) {
      await upsertSetting(env.DB, 'appraisal_self_review_open', body.selfReviewPortalOpen ? '1' : '0', now);
    }
    const updated = await getAppraisalSettings(env.DB);
    return jsonResponse({ settings: updated }, 200, corsHeaders);
  }

  // ── POST /api/appraisal/settings/test-notify (Admin Only) ──
  if (request.method === 'POST' && path === '/api/appraisal/settings/test-notify') {
    if (!access.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅副理可測試發送考核提醒' }, 403, corsHeaders);
    }
    const adminEmail = String(user?.email || '').trim().toLowerCase();
    const win = computeQuarterlyWindow(recentQ.year, recentQ.quarter);
    const r = await sendAppraisalNotice(
      env,
      [adminEmail],
      `📋【考核提醒測試】${recentQ.year - 1911} 年 Q${recentQ.quarter}`,
      [
        `此為考核提醒 1 對 1 私訊測試。`,
        `本期預定開放日：${formatRocDate(win.openDate)}（次月第 2 週週一）`,
        `本期預定截止日：${formatRocDate(win.closeDate)}（次月第 3 週週一，逾期自動鎖定）`,
        `截止前提醒天數：${settings.remindDaysBefore} 天`
      ]
    );
    if (r.sent === 0) {
      return jsonResponse({ ok: false, error: '未送出任何私訊，請確認「工作」分頁 Teams Webhook 與公司信箱設定' }, 400, corsHeaders);
    }
    return jsonResponse({ ok: true, sent: r.sent, recipientEmail: adminEmail }, 200, corsHeaders);
  }

  // ── GET /api/appraisal/quarterly ──
  if (request.method === 'GET' && path === '/api/appraisal/quarterly') {
    const year = Number(url.searchParams.get('year')) || recentQ.year;
    const quarter = Math.max(1, Math.min(4, Number(url.searchParams.get('quarter')) || recentQ.quarter));
    const projNo = String(url.searchParams.get('projectNo') || access.scopedProjects[0] || '').trim().toUpperCase();
    if (!canAccessProject(projNo)) {
      return jsonResponse({ error: `Forbidden: 您無權檢視 ${projNo} 計畫之季度考評` }, 403, corsHeaders);
    }

    const cycle = await env.DB.prepare(
      'SELECT * FROM appraisal_quarterly_cycles WHERE year = ? AND quarter = ? AND project_no = ?'
    )
      .bind(year, quarter, projNo)
      .first();
    const win = computeQuarterlyWindow(year, quarter, {
      customOpenDate: cycle?.custom_open_date || '',
      customCloseDate: cycle?.custom_close_date || ''
    });
    const editState = evaluateCycleEditState(cycle, win);
    const canEdit = access.isAdmin || editState.canPmEdit;

    const roster = getProjectRoster(members, projNo, adminSet);
    const { results: entryRows } = await env.DB.prepare(
      'SELECT * FROM appraisal_quarterly_entries WHERE year = ? AND quarter = ? AND project_no = ?'
    )
      .bind(year, quarter, projNo)
      .all();
    const entryMap = new Map((entryRows || []).map(r => [String(r.employee_email).toLowerCase(), r]));

    // 撈取本季工單客觀統計（排除誤繕／測試移除單）
    const { startIso, endIso } = getQuarterDateRange(year, quarter);
    const { results: taskRows } = await env.DB.prepare(
      `SELECT assignee_email, status, cancel_reason, due_date, closed_at, extension_count, created_at
       FROM work_tasks
       WHERE project_group LIKE ? AND (due_date BETWEEN ? AND ? OR substr(created_at, 1, 10) BETWEEN ? AND ?)`
    )
      .bind(`${projNo}%`, startIso, endIso, startIso, endIso)
      .all();

    const taskStatsByEmail = new Map();
    for (const t of taskRows || []) {
      if (t.status === 'cancelled' && (t.cancel_reason === '誤繕' || t.cancel_reason === '測試')) continue;
      const em = String(t.assignee_email || '').trim().toLowerCase();
      if (!em) continue;
      if (!taskStatsByEmail.has(em)) {
        taskStatsByEmail.set(em, { total: 0, closed: 0, overdue: 0, extensions: 0 });
      }
      const st = taskStatsByEmail.get(em);
      st.total += 1;
      if (t.status === 'closed') {
        st.closed += 1;
        if (t.closed_at && t.due_date && String(t.closed_at).slice(0, 10) > t.due_date) st.overdue += 1;
      } else if (t.due_date && t.due_date < todayIsoTw()) {
        st.overdue += 1;
      }
      st.extensions += Number(t.extension_count || 0);
    }

    const activeItems = [];
    const exemptItems = [];
    for (const m of roster) {
      const saved = entryMap.get(m.email);
      const activeMonths = computeQuarterActiveMonths(m.leavePeriods, year, quarter);
      const fullQuarterLeave = activeMonths === 0;
      const isExempt = fullQuarterLeave || Number(saved?.is_exempt || 0) === 1;
      const item = {
        employeeEmail: m.email,
        employeeName: m.displayName,
        empNo: m.empNo,
        orgLevel: m.orgLevel,
        activeMonths,
        fullQuarterLeave,
        leavePeriods: m.leavePeriods,
        isExempt,
        exemptReason: fullQuarterLeave ? '全季留職停薪' : (saved?.exempt_reason || ''),
        rankOrder: Number(saved?.rank_order || 0),
        commentPerformance: saved?.comment_performance || '',
        commentImprovement: saved?.comment_improvement || '',
        aiWorkDescription: saved?.ai_work_description || '',
        aiWorkExecution: saved?.ai_work_execution || '',
        aiWorkMetrics: taskStatsByEmail.get(m.email) || parseJsonSafe(saved?.ai_work_metrics_json, { total: 0, closed: 0, overdue: 0, extensions: 0 }),
        aiSummarizedAt: saved?.ai_summarized_at || ''
      };
      if (isExempt) exemptItems.push(item);
      else activeItems.push(item);
    }

    activeItems.sort((a, b) => {
      if (a.rankOrder > 0 && b.rankOrder > 0) return a.rankOrder - b.rankOrder;
      if (a.rankOrder > 0) return -1;
      if (b.rankOrder > 0) return 1;
      return String(a.empNo || a.employeeName).localeCompare(String(b.empNo || b.employeeName), 'zh-Hant', { numeric: true });
    });

    const totalRanked = activeItems.length;
    const rankedWithPr = activeItems.map((it, idx) => {
      const rank = it.rankOrder > 0 ? it.rankOrder : idx + 1;
      const pr = computeMidpointPercentile(rank, totalRanked);
      return { ...it, rankOrder: rank, baseScore: pr.baseScore, topPct: pr.topPct };
    });

    return jsonResponse(
      {
        year,
        quarter,
        projectNo: projNo,
        projectShortName: formatProjectShortName(projNo, projNameMap.get(projNo) || ''),
        window: win,
        editState,
        canEdit,
        cycle: {
          status: cycle?.status || 'draft',
          evaluatorEmail: cycle?.evaluator_email || '',
          evaluatorName: cycle?.evaluator_name || '',
          isDeputy: Boolean(cycle?.is_deputy),
          submittedAt: cycle?.submitted_at || '',
          manualOpenOverride: Boolean(cycle?.manual_open_override),
          manualOpenUntil: cycle?.manual_open_until || ''
        },
        entries: rankedWithPr,
        exemptEntries: exemptItems
      },
      200,
      corsHeaders
    );
  }

  // ── PUT /api/appraisal/quarterly/window (Admin Only: manual reopen / lock / holiday dates) ──
  if (request.method === 'PUT' && path === '/api/appraisal/quarterly/window') {
    if (!access.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅副理可手動重新開放、鎖定或調整考評視窗' }, 403, corsHeaders);
    }
    const body = await request.json();
    const year = Number(body.year) || recentQ.year;
    const quarter = Math.max(1, Math.min(4, Number(body.quarter) || recentQ.quarter));
    const projNo = String(body.projectNo || '').trim().toUpperCase();
    if (!projNo) return jsonResponse({ error: '請指定計畫編號' }, 400, corsHeaders);

    const existing = await env.DB.prepare(
      'SELECT * FROM appraisal_quarterly_cycles WHERE year = ? AND quarter = ? AND project_no = ?'
    )
      .bind(year, quarter, projNo)
      .first();
    const now = new Date().toISOString();
    const nextOverride = body.manualOpenOverride !== undefined ? (body.manualOpenOverride ? 1 : 0) : Number(existing?.manual_open_override || 0);
    const nextUntil = body.manualOpenUntil !== undefined ? String(body.manualOpenUntil || '').trim().slice(0, 10) : (existing?.manual_open_until || '');
    const nextCustomOpen = body.customOpenDate !== undefined ? String(body.customOpenDate || '').trim().slice(0, 10) : (existing?.custom_open_date || '');
    const nextCustomClose = body.customCloseDate !== undefined ? String(body.customCloseDate || '').trim().slice(0, 10) : (existing?.custom_close_date || '');
    const nextStatus = nextOverride === 1 ? 'draft' : (existing?.status || 'draft');

    await env.DB.prepare(
      `INSERT INTO appraisal_quarterly_cycles (
         year, quarter, project_no, status, manual_open_override, manual_open_until,
         custom_open_date, custom_close_date, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(year, quarter, project_no) DO UPDATE SET
         status = excluded.status,
         manual_open_override = excluded.manual_open_override,
         manual_open_until = excluded.manual_open_until,
         custom_open_date = excluded.custom_open_date,
         custom_close_date = excluded.custom_close_date,
         updated_at = excluded.updated_at`
    )
      .bind(year, quarter, projNo, nextStatus, nextOverride, nextUntil, nextCustomOpen, nextCustomClose, now)
      .run();

    const updated = await env.DB.prepare(
      'SELECT * FROM appraisal_quarterly_cycles WHERE year = ? AND quarter = ? AND project_no = ?'
    )
      .bind(year, quarter, projNo)
      .first();
    const win = computeQuarterlyWindow(year, quarter, {
      customOpenDate: updated?.custom_open_date || '',
      customCloseDate: updated?.custom_close_date || ''
    });
    return jsonResponse({ cycle: updated, window: win, editState: evaluateCycleEditState(updated, win) }, 200, corsHeaders);
  }

  // ── PUT /api/appraisal/quarterly/save & POST /api/appraisal/quarterly/submit ──
  if (
    (request.method === 'PUT' && path === '/api/appraisal/quarterly/save') ||
    (request.method === 'POST' && path === '/api/appraisal/quarterly/submit')
  ) {
    const isSubmit = path.endsWith('/submit');
    const body = await request.json();
    const year = Number(body.year) || recentQ.year;
    const quarter = Math.max(1, Math.min(4, Number(body.quarter) || recentQ.quarter));
    const projNo = String(body.projectNo || '').trim().toUpperCase();
    if (!canAccessProject(projNo)) {
      return jsonResponse({ error: `Forbidden: 您無權評核 ${projNo} 計畫` }, 403, corsHeaders);
    }

    const cycle = await env.DB.prepare(
      'SELECT * FROM appraisal_quarterly_cycles WHERE year = ? AND quarter = ? AND project_no = ?'
    )
      .bind(year, quarter, projNo)
      .first();
    const win = computeQuarterlyWindow(year, quarter, {
      customOpenDate: cycle?.custom_open_date || '',
      customCloseDate: cycle?.custom_close_date || ''
    });
    const editState = evaluateCycleEditState(cycle, win);
    if (!access.isAdmin && !editState.canPmEdit) {
      return jsonResponse(
        { error: `此季考評目前為唯讀鎖定狀態（${editState.label}），如需重新開放請聯繫副理。` },
        403,
        corsHeaders
      );
    }

    const entries = Array.isArray(body.entries) ? body.entries : [];
    const activeEntries = entries.filter(e => !e.isExempt);
    if (isSubmit && activeEntries.length > 0) {
      const rankSet = new Set();
      for (const e of activeEntries) {
        const r = Number(e.rankOrder);
        if (!Number.isInteger(r) || r < 1 || r > activeEntries.length || rankSet.has(r)) {
          return jsonResponse(
            { error: `送出前請確認所有受評同仁（${activeEntries.length} 人）皆已設定不重複且連續之排名 1～${activeEntries.length}` },
            400,
            corsHeaders
          );
        }
        rankSet.add(r);
      }

      const requiredRanks = activeEntries.length === 1 ? [1] : [1, activeEntries.length];
      const missingDetails = [];
      for (const reqRank of requiredRanks) {
        const target = activeEntries.find(e => Number(e.rankOrder) === reqRank);
        if (!target) continue;
        const missingFields = [];
        if (!String(target.commentPerformance || '').trim()) missingFields.push('工作表現');
        if (!String(target.commentImprovement || '').trim()) missingFields.push('改善事項');
        if (missingFields.length > 0) {
          const rankLabel = reqRank === 1 ? '第 1 名' : `最後一名（第 ${reqRank} 名）`;
          const name = String(target.employeeName || target.employeeEmail || '').trim();
          missingDetails.push(`${rankLabel} ${name}（缺：${missingFields.join('、')}）`);
        }
      }
      if (missingDetails.length > 0) {
        return jsonResponse(
          { error: `送出失敗：第 1 名與最後一名之「工作表現」與「改善事項」皆為必填。\n缺少：${missingDetails.join('；')}` },
          400,
          corsHeaders
        );
      }
    }

    const now = new Date().toISOString();
    const actorEmail = String(user?.email || '').trim().toLowerCase();
    const isDeputy = !access.isAdmin && access.deputyProjects?.includes(projNo) ? 1 : 0;

    for (const e of entries) {
      const em = String(e.employeeEmail || '').trim().toLowerCase();
      if (!em) continue;
      await env.DB.prepare(
        `INSERT INTO appraisal_quarterly_entries (
           year, quarter, project_no, employee_email, employee_name, emp_no,
           rank_order, is_exempt, exempt_reason, active_months,
           comment_performance, comment_improvement, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(year, quarter, project_no, employee_email) DO UPDATE SET
           rank_order = excluded.rank_order,
           is_exempt = excluded.is_exempt,
           exempt_reason = excluded.exempt_reason,
           active_months = excluded.active_months,
           comment_performance = excluded.comment_performance,
           comment_improvement = excluded.comment_improvement,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
        .bind(
          year,
          quarter,
          projNo,
          em,
          String(e.employeeName || '').trim().slice(0, 60),
          String(e.empNo || '').trim().slice(0, 20),
          e.isExempt ? 0 : Math.max(1, Math.round(Number(e.rankOrder) || 1)),
          e.isExempt ? 1 : 0,
          String(e.exemptReason || '').trim().slice(0, 120),
          Number(e.activeMonths ?? 3),
          String(e.commentPerformance || '').trim().slice(0, 800),
          String(e.commentImprovement || '').trim().slice(0, 800),
          actorEmail,
          now
        )
        .run();
    }

    if (isSubmit) {
      await env.DB.prepare(
        `INSERT INTO appraisal_quarterly_cycles (
           year, quarter, project_no, status, manual_open_override,
           evaluator_email, evaluator_name, is_deputy, submitted_at, updated_at
         ) VALUES (?, ?, ?, 'submitted', 0, ?, ?, ?, ?, ?)
         ON CONFLICT(year, quarter, project_no) DO UPDATE SET
           status = 'submitted',
           manual_open_override = 0,
           evaluator_email = excluded.evaluator_email,
           evaluator_name = excluded.evaluator_name,
           is_deputy = excluded.is_deputy,
           submitted_at = excluded.submitted_at,
           updated_at = excluded.updated_at`
      )
        .bind(year, quarter, projNo, actorEmail, access.displayName, isDeputy, now, now)
        .run();

      await sendAppraisalNotice(
        env,
        Array.from(adminSet),
        `✅【季度考核已送出】${year - 1911} 年 Q${quarter} ${formatProjectShortName(projNo)}`,
        [
          `評核人：${access.displayName}${isDeputy ? '（代理人代評）' : ''}`,
          `完成排序人數：${activeEntries.length} 人`,
          `送出時間：${formatRocDate(now)}`
        ]
      );
    } else {
      await env.DB.prepare(
        `INSERT INTO appraisal_quarterly_cycles (year, quarter, project_no, evaluator_email, evaluator_name, is_deputy, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(year, quarter, project_no) DO UPDATE SET updated_at = excluded.updated_at`
      )
        .bind(year, quarter, projNo, actorEmail, access.displayName, isDeputy, now)
        .run();
    }

    return jsonResponse({ ok: true, submitted: isSubmit, count: entries.length }, 200, corsHeaders);
  }

  // ── POST /api/appraisal/quarterly/summarize (AI dual-column work summary) ──
  if (request.method === 'POST' && path === '/api/appraisal/quarterly/summarize') {
    const body = await request.json();
    const year = Number(body.year) || recentQ.year;
    const quarter = Math.max(1, Math.min(4, Number(body.quarter) || recentQ.quarter));
    const projNo = String(body.projectNo || '').trim().toUpperCase();
    if (!canAccessProject(projNo)) {
      return jsonResponse({ error: `Forbidden: 您無權執行 ${projNo} 計畫之 AI 彙整` }, 403, corsHeaders);
    }

    const roster = getProjectRoster(members, projNo, adminSet);
    if (roster.length === 0) {
      return jsonResponse({ summaries: [], count: 0 }, 200, corsHeaders);
    }
    const { startIso, endIso, yearMonths } = getQuarterDateRange(year, quarter);
    const { results: taskRows } = await env.DB.prepare(
      `SELECT assignee_email, title, specialty, subsystem, progress_note, status, cancel_reason, due_date, closed_at, extension_count
       FROM work_tasks
       WHERE project_group LIKE ? AND (due_date BETWEEN ? AND ? OR substr(created_at, 1, 10) BETWEEN ? AND ?)`
    )
      .bind(`${projNo}%`, startIso, endIso, startIso, endIso)
      .all();

    const { results: evRows } = await env.DB.prepare(
      `SELECT employee_email, year_month, main_duties, prev_month_work, curr_month_work,
              supervisor_assignments_status, routine_delivery, highlights, issues_to_improve, cross_team_collab
       FROM appraisal_monthly_evidence
       WHERE year_month IN (?, ?, ?)`
    )
      .bind(yearMonths[0], yearMonths[1], yearMonths[2])
      .all();

    const contextList = roster.map(m => {
      const mTasks = (taskRows || [])
        .filter(t => String(t.assignee_email || '').toLowerCase() === m.email && !(t.status === 'cancelled' && (t.cancel_reason === '誤繕' || t.cancel_reason === '測試')))
        .map(t => ({
          title: t.title,
          specialty: t.specialty,
          subsystem: t.subsystem,
          status: t.status,
          dueDate: formatRocDate(t.due_date),
          extensions: Number(t.extension_count || 0),
          note: String(t.progress_note || '').slice(0, 120)
        }));
      const mEvidence = (evRows || [])
        .filter(ev => String(ev.employee_email || '').toLowerCase() === m.email)
        .map(ev => ({
          month: ev.year_month,
          mainDuties: ev.main_duties,
          prevWork: ev.prev_month_work,
          currWork: ev.curr_month_work,
          assignments: ev.supervisor_assignments_status,
          highlights: ev.highlights,
          issues: ev.issues_to_improve
        }));
      const activeMonths = computeQuarterActiveMonths(m.leavePeriods, year, quarter);
      return {
        email: m.email,
        name: m.displayName,
        activeMonths,
        tasks: mTasks,
        meetingEvidence: mEvidence
      };
    });

    const prompt = [
      `你是公共工程顧問公司考核彙整助理。請根據以下 ${year - 1911} 年第 ${quarter} 季客觀紀錄，為每位同仁產出兩段精簡、客觀、無情緒形容詞之中文說明：`,
      `1. workDescription（「工作內容描述」）：概括主要負責之業務/系統/任務範圍（≤80字）。`,
      `2. workExecution（「工作執行說明」）：陳述具體完成事實、逾期/展延次數與組務會議亮點或待改善事實（≤100字）；若無特殊異常或資料筆數少，固定寫「例行業務穩定達成，無逾期或異常紀錄」，嚴禁因字數少給予負評；若 activeMonths < 3 須註明實際在職月數，留停期間絕不視為缺席或低產出。`,
      `嚴格只回傳 JSON 陣列：[{"email":"...","workDescription":"...","workExecution":"..."}]，不要加任何多餘文字。`,
      `資料：${JSON.stringify(contextList)}`
    ].join('\n');

    const aiRes = await callGeminiWithFailover(
      env,
      settings.aiModel,
      {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      },
      { user }
    );
    if (!aiRes.ok) {
      return jsonResponse({ error: aiRes.error || 'AI 彙整失敗，請稍後再試' }, aiRes.status || 502, corsHeaders);
    }
    const { text } = extractReplyPartsText(aiRes.data);
    const parsed = parseJsonSafe(stripJsonFence(text), []);
    if (!Array.isArray(parsed)) {
      return jsonResponse({ error: 'AI 回傳格式異常，請重試' }, 502, corsHeaders);
    }

    const now = new Date().toISOString();
    let updatedCount = 0;
    for (const s of parsed) {
      const em = String(s.email || '').trim().toLowerCase();
      const member = roster.find(m => m.email === em);
      if (!member) continue;
      await env.DB.prepare(
        `INSERT INTO appraisal_quarterly_entries (
           year, quarter, project_no, employee_email, employee_name, emp_no,
           active_months, ai_work_description, ai_work_execution, ai_summarized_at, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(year, quarter, project_no, employee_email) DO UPDATE SET
           ai_work_description = excluded.ai_work_description,
           ai_work_execution = excluded.ai_work_execution,
           ai_summarized_at = excluded.ai_summarized_at,
           updated_at = excluded.updated_at`
      )
        .bind(
          year,
          quarter,
          projNo,
          em,
          member.displayName,
          member.empNo,
          computeQuarterActiveMonths(member.leavePeriods, year, quarter),
          String(s.workDescription || '').trim().slice(0, 300),
          String(s.workExecution || '例行業務穩定達成，無逾期或異常紀錄').trim().slice(0, 400),
          now,
          String(user?.email || '').trim().toLowerCase(),
          now
        )
        .run();
      updatedCount += 1;
    }

    return jsonResponse({ ok: true, count: updatedCount, summarizedAt: now }, 200, corsHeaders);
  }

  // ── GET /api/appraisal/evidence (12-month coverage matrix + records) ──
  if (request.method === 'GET' && path === '/api/appraisal/evidence') {
    const year = Number(url.searchParams.get('year')) || recentQ.year;
    const projFilter = String(url.searchParams.get('projectNo') || '').trim().toUpperCase();
    if (!access.isAdmin && projFilter && !canAccessProject(projFilter)) {
      return jsonResponse({ error: 'Forbidden' }, 403, corsHeaders);
    }

    const { results: evRows } = await env.DB.prepare(
      'SELECT * FROM appraisal_monthly_evidence WHERE substr(year_month, 1, 4) = ? ORDER BY year_month DESC, employee_name ASC'
    )
      .bind(String(year))
      .all();

    const targetRoster = members.filter(m => {
      if (!m.isInUnit) return false;
      if (adminSet.has(m.email)) return false;
      if (projFilter) return m.primaryProject === projFilter;
      if (!access.isAdmin) return access.scopedProjects.includes(m.primaryProject);
      return true;
    });
    const rosterEmails = new Set(targetRoster.map(m => m.email));

    const records = (evRows || [])
      .filter(r => access.isAdmin || rosterEmails.has(String(r.employee_email || '').toLowerCase()))
      .map(r => ({
        id: r.id,
        yearMonth: r.year_month,
        projectNo: r.project_no || '',
        employeeEmail: r.employee_email,
        employeeName: r.employee_name || '',
        mainDuties: r.main_duties || '',
        prevMonthWork: r.prev_month_work || '',
        currMonthWork: r.curr_month_work || '',
        supervisorAssignmentsStatus: r.supervisor_assignments_status || '',
        routineDelivery: r.routine_delivery || '',
        highlights: r.highlights || '',
        issuesToImprove: r.issues_to_improve || '',
        crossTeamCollab: r.cross_team_collab || '',
        sourceType: r.source_type,
        sourceFileName: r.source_file_name || '',
        updatedAt: r.updated_at || ''
      }));

    const months = Array.from({ length: 12 }, (_, idx) => `${year}-${pad2(idx + 1)}`);
    const recordLookup = new Set(records.map(r => `${r.employeeEmail}|${r.yearMonth}`));
    const matrix = targetRoster.map(m => ({
      employeeEmail: m.email,
      employeeName: m.displayName,
      empNo: m.empNo,
      primaryProject: m.primaryProject,
      months: months.map(ym => {
        if (recordLookup.has(`${m.email}|${ym}`)) return 'done';
        if (isFullMonthOnLeave(m.leavePeriods, ym)) return 'on_leave';
        if (ym < APPRAISAL_START_YM) return 'not_started';
        return 'missing';
      })
    }));

    return jsonResponse({ year, months, matrix, records }, 200, corsHeaders);
  }

  // ── POST /api/appraisal/evidence/parse-pdf ──
  if (request.method === 'POST' && path === '/api/appraisal/evidence/parse-pdf') {
    const body = await request.json();
    const yearMonth = String(body.yearMonth || '').trim();
    const projNo = String(body.projectNo || '').trim().toUpperCase();
    const rawText = String(body.text || '').trim().slice(0, 60000);
    if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
      return jsonResponse({ error: '請指定正確的組務會議年月（例 115/12）' }, 400, corsHeaders);
    }
    if (!rawText) {
      return jsonResponse({ error: '未取得 PDF 文字內容，請確認檔案是否為有效 PDF 或已執行 OCR' }, 400, corsHeaders);
    }
    if (!access.isAdmin && projNo && !canAccessProject(projNo)) {
      return jsonResponse({ error: 'Forbidden' }, 403, corsHeaders);
    }

    const expectedRoster = members.filter(m => {
      if (!m.isInUnit || adminSet.has(m.email)) return false;
      if (isFullMonthOnLeave(m.leavePeriods, yearMonth)) return false;
      if (projNo) return m.primaryProject === projNo;
      if (!access.isAdmin) return access.scopedProjects.includes(m.primaryProject);
      return true;
    });

    const prompt = [
      `你是「組務會議紀錄結構化拆解助理」。請從以下 ${yearMonth} 組務會議文件內容中，辨識每位同仁說明的四項固定內容與客觀事實：`,
      `1. employeeName：同仁姓名`,
      `2. mainDuties：主要工作執掌`,
      `3. prevMonthWork：上個月工作事項（僅留客觀事實與成果）`,
      `4. currMonthWork：這個月工作事項（僅留客觀事實與計畫）`,
      `5. supervisorAssignmentsStatus：前次主管交辦事項辦理情形`,
      `6. highlights：具體亮點事蹟（無則留空，禁止寫「表現積極、態度佳」等情緒標籤）`,
      `7. issuesToImprove：異常或待改善客觀事實（無則留空）`,
      `8. crossTeamCollab：跨組協作事實（無則留空）`,
      `已知在職名單供姓名核對：${expectedRoster.map(m => m.displayName).join('、')}`,
      `嚴格只回傳 JSON 陣列，不要任何說明文字。`,
      `文件內容：\n${rawText}`
    ].join('\n');

    const aiRes = await callGeminiWithFailover(
      env,
      settings.aiModel,
      {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      },
      { user }
    );
    if (!aiRes.ok) {
      return jsonResponse({ error: aiRes.error || 'AI 解析組務會議失敗' }, aiRes.status || 502, corsHeaders);
    }
    const { text } = extractReplyPartsText(aiRes.data);
    const parsedArr = parseJsonSafe(stripJsonFence(text), []);
    const byName = new Map(expectedRoster.map(m => [m.displayName.replace(/\s+/g, ''), m]));
    const matchedEmails = new Set();

    const items = (Array.isArray(parsedArr) ? parsedArr : []).map(it => {
      const cleanName = String(it.employeeName || '').replace(/\s+/g, '');
      const hit = byName.get(cleanName) || members.find(m => m.displayName && cleanName && m.displayName.replace(/\s+/g, '') === cleanName);
      if (hit) matchedEmails.add(hit.email);
      return {
        parsedName: String(it.employeeName || '').trim(),
        employeeEmail: hit ? hit.email : '',
        employeeName: hit ? hit.displayName : String(it.employeeName || '').trim(),
        projectNo: hit ? hit.primaryProject : projNo,
        needsManualMatch: !hit,
        mainDuties: String(it.mainDuties || '').trim(),
        prevMonthWork: String(it.prevMonthWork || '').trim(),
        currMonthWork: String(it.currMonthWork || '').trim(),
        supervisorAssignmentsStatus: String(it.supervisorAssignmentsStatus || '').trim(),
        routineDelivery: '例行業務穩定達成',
        highlights: String(it.highlights || '').trim(),
        issuesToImprove: String(it.issuesToImprove || '').trim(),
        crossTeamCollab: String(it.crossTeamCollab || '').trim()
      };
    });

    const missingMembers = expectedRoster
      .filter(m => !matchedEmails.has(m.email))
      .map(m => ({ email: m.email, displayName: m.displayName, empNo: m.empNo, primaryProject: m.primaryProject }));

    return jsonResponse({ yearMonth, items, missingMembers, expectedCount: expectedRoster.length }, 200, corsHeaders);
  }

  // ── POST /api/appraisal/evidence/import (confirmed preview / future external JSON API) ──
  if (request.method === 'POST' && path === '/api/appraisal/evidence/import') {
    const body = await request.json();
    const items = Array.isArray(body.items) ? body.items : [];
    const syncBaselines = Boolean(body.syncBaselines);
    const sourceFileName = String(body.sourceFileName || '').trim().slice(0, 120);
    const defaultSourceType = VALID_SOURCE_TYPES.includes(body.sourceType) ? body.sourceType : 'pdf_upload';
    const byEmpNo = new Map(members.filter(m => m.empNo).map(m => [m.empNo, m]));
    const byEmail = new Map(members.map(m => [m.email, m]));
    const now = new Date().toISOString();
    const actor = String(user?.email || '').trim().toLowerCase();
    let saved = 0;

    for (const it of items) {
      const yearMonth = String(it.yearMonth || body.yearMonth || '').trim();
      if (!/^\d{4}-\d{2}$/.test(yearMonth)) continue;
      let target = byEmail.get(String(it.employeeEmail || '').trim().toLowerCase());
      if (!target && it.empNo) target = byEmpNo.get(String(it.empNo).trim());
      if (!target) continue;
      if (!access.isAdmin && !canAccessProject(target.primaryProject)) continue;

      const sType = VALID_SOURCE_TYPES.includes(it.sourceType) ? it.sourceType : defaultSourceType;
      await env.DB.prepare(
        `INSERT INTO appraisal_monthly_evidence (
           year_month, project_no, employee_email, employee_name,
           main_duties, prev_month_work, curr_month_work, supervisor_assignments_status,
           routine_delivery, highlights, issues_to_improve, cross_team_collab,
           source_type, source_file_name, created_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(year_month, employee_email, source_type) DO UPDATE SET
           main_duties = excluded.main_duties,
           prev_month_work = excluded.prev_month_work,
           curr_month_work = excluded.curr_month_work,
           supervisor_assignments_status = excluded.supervisor_assignments_status,
           routine_delivery = excluded.routine_delivery,
           highlights = excluded.highlights,
           issues_to_improve = excluded.issues_to_improve,
           cross_team_collab = excluded.cross_team_collab,
           source_file_name = excluded.source_file_name,
           updated_at = excluded.updated_at`
      )
        .bind(
          yearMonth,
          target.primaryProject || String(it.projectNo || '').trim().toUpperCase(),
          target.email,
          target.displayName,
          String(it.mainDuties || '').trim().slice(0, 600),
          String(it.prevMonthWork || '').trim().slice(0, 1000),
          String(it.currMonthWork || '').trim().slice(0, 1000),
          String(it.supervisorAssignmentsStatus || '').trim().slice(0, 800),
          String(it.routineDelivery || '例行業務穩定達成').trim().slice(0, 200),
          String(it.highlights || '').trim().slice(0, 600),
          String(it.issuesToImprove || '').trim().slice(0, 600),
          String(it.crossTeamCollab || '').trim().slice(0, 600),
          sType,
          sourceFileName,
          actor,
          now
        )
        .run();

      if (syncBaselines && it.mainDuties) {
        await env.DB.prepare(
          `INSERT INTO appraisal_job_baselines (employee_email, role_duties, updated_by, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(employee_email) DO UPDATE SET role_duties = excluded.role_duties, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
        )
          .bind(target.email, String(it.mainDuties).trim().slice(0, 600), actor, now)
          .run();
      }
      saved += 1;
    }

    return jsonResponse({ ok: true, saved }, 200, corsHeaders);
  }

  // ── DELETE /api/appraisal/evidence/:id ──
  const evDelMatch = path.match(/^\/api\/appraisal\/evidence\/(\d+)$/);
  if (request.method === 'DELETE' && evDelMatch) {
    const id = Number(evDelMatch[1]);
    const existing = await env.DB.prepare('SELECT * FROM appraisal_monthly_evidence WHERE id = ?').bind(id).first();
    if (!existing) return jsonResponse({ error: '找不到紀錄' }, 404, corsHeaders);
    if (!access.isAdmin && !canAccessProject(existing.project_no)) {
      return jsonResponse({ error: 'Forbidden' }, 403, corsHeaders);
    }
    await env.DB.prepare('DELETE FROM appraisal_monthly_evidence WHERE id = ?').bind(id).run();
    return jsonResponse({ deleted: true, id }, 200, corsHeaders);
  }

  // ── GET / POST / PUT / DELETE /api/appraisal/awards ──
  if (request.method === 'GET' && path === '/api/appraisal/awards') {
    const year = Number(url.searchParams.get('year')) || recentQ.year;
    const { results } = await env.DB.prepare(
      'SELECT * FROM appraisal_awards WHERE year = ? ORDER BY created_at DESC'
    )
      .bind(year)
      .all();
    const awards = (results || [])
      .filter(a => access.isAdmin || canAccessProject(a.project_no))
      .map(a => ({
        id: a.id,
        year: a.year,
        employeeEmail: a.employee_email,
        employeeName: a.employee_name,
        projectNo: a.project_no,
        awardTitle: a.award_title,
        tier: a.tier,
        roleType: a.role_type,
        basePoints: Number(a.base_points || 0),
        effectivePoints: Number(a.effective_points || 0),
        awardDate: a.award_date || '',
        description: a.description || '',
        status: a.status,
        submittedBy: a.submitted_by || '',
        approvedBy: a.approved_by || '',
        createdAt: a.created_at || ''
      }));
    return jsonResponse({ year, awards }, 200, corsHeaders);
  }

  if (request.method === 'POST' && path === '/api/appraisal/awards') {
    const body = await request.json();
    const em = String(body.employeeEmail || '').trim().toLowerCase();
    const target = members.find(m => m.email === em);
    if (!target) return jsonResponse({ error: '找不到指定的同仁' }, 400, corsHeaders);
    if (!access.isAdmin && !canAccessProject(target.primaryProject)) {
      return jsonResponse({ error: 'Forbidden: 僅能為自己轄管計畫同仁提報獎項' }, 403, corsHeaders);
    }
    const awardTitle = String(body.awardTitle || '').trim().slice(0, 120);
    if (!awardTitle) return jsonResponse({ error: '請填寫獎項或榮譽名稱' }, 400, corsHeaders);
    const tier = VALID_AWARD_TIERS.includes(body.tier) ? body.tier : 'company';
    const roleType = body.roleType === 'support' ? 'support' : 'lead';
    const basePoints = Math.max(0, Math.min(20, Number(body.basePoints) || 3));
    const effectivePoints = Math.round(basePoints * (roleType === 'support' ? 0.5 : 1) * 10) / 10;
    const awardDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.awardDate || '').trim())
      ? String(body.awardDate).trim()
      : todayIsoTw();
    const year = Number(body.year) || Number(awardDate.slice(0, 4)) || recentQ.year;
    const status = access.isAdmin ? 'approved' : 'pending';
    const actor = String(user?.email || '').trim().toLowerCase();
    const now = new Date().toISOString();

    const ins = await env.DB.prepare(
      `INSERT INTO appraisal_awards (
         year, employee_email, employee_name, project_no, award_title, tier, role_type,
         base_points, effective_points, award_date, description, status, submitted_by, approved_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        year,
        target.email,
        target.displayName,
        target.primaryProject || '',
        awardTitle,
        tier,
        roleType,
        basePoints,
        effectivePoints,
        awardDate,
        String(body.description || '').trim().slice(0, 400),
        status,
        actor,
        access.isAdmin ? actor : '',
        now,
        now
      )
      .run();
    return jsonResponse({ ok: true, id: ins?.meta?.last_row_id || 0, status, effectivePoints }, 201, corsHeaders);
  }

  const awardMatch = path.match(/^\/api\/appraisal\/awards\/(\d+)$/);
  if (awardMatch && (request.method === 'PUT' || request.method === 'DELETE')) {
    const id = Number(awardMatch[1]);
    const existing = await env.DB.prepare('SELECT * FROM appraisal_awards WHERE id = ?').bind(id).first();
    if (!existing) return jsonResponse({ error: '找不到指定的獎項紀錄' }, 404, corsHeaders);
    if (request.method === 'DELETE') {
      if (!access.isAdmin && existing.submitted_by !== String(user?.email || '').toLowerCase()) {
        return jsonResponse({ error: 'Forbidden' }, 403, corsHeaders);
      }
      await env.DB.prepare('DELETE FROM appraisal_awards WHERE id = ?').bind(id).run();
      return jsonResponse({ deleted: true, id }, 200, corsHeaders);
    }
    if (!access.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅副理可核定或退回獎項加分' }, 403, corsHeaders);
    }
    const body = await request.json();
    const status = ['approved', 'rejected', 'pending'].includes(body.status) ? body.status : existing.status;
    const now = new Date().toISOString();
    await env.DB.prepare('UPDATE appraisal_awards SET status = ?, approved_by = ?, updated_at = ? WHERE id = ?')
      .bind(status, String(user?.email || '').toLowerCase(), now, id)
      .run();
    return jsonResponse({ ok: true, id, status }, 200, corsHeaders);
  }

  // ── POST /api/appraisal/chat (RBAC-isolated AI 考核小幫手) ──
  if (request.method === 'POST' && path === '/api/appraisal/chat') {
    const body = await request.json();
    const question = String(body.question || '').trim().slice(0, 1000);
    const focusProject = String(body.focusProject || '').trim().toUpperCase();
    const year = Number(body.year) || recentQ.year;
    if (!question) return jsonResponse({ error: '請輸入詢問問題' }, 400, corsHeaders);

    // 政策守衛：計畫經理不可問及他案或全組年度總排序
    if (!access.isAdmin) {
      const mentionsOther = settings.targetProjects.some(
        p => !access.scopedProjects.includes(p) && question.toUpperCase().includes(p)
      );
      if (mentionsOther || (focusProject && !canAccessProject(focusProject))) {
        return jsonResponse(
          {
            reply: `抱歉 ${access.displayName}，依權限隔離規範，您目前僅可查詢轄管計畫（${access.scopedProjects.join('、')}）同仁之工作、組務會議與季評紀錄，無法查詢他案資料。`,
            blocked: true
          },
          200,
          corsHeaders
        );
      }
    }

    const allowedProjs = focusProject && canAccessProject(focusProject) ? [focusProject] : access.scopedProjects;
    const scopedMembers = members.filter(m =>
      access.isAdmin ? m.isInUnit : (m.isInUnit && allowedProjs.includes(m.primaryProject))
    );
    const scopedEmails = new Set(scopedMembers.map(m => m.email));

    const [{ results: evRows }, { results: entryRows }, { results: awardRows }, { results: taskRows }] = await Promise.all([
      env.DB.prepare('SELECT year_month, employee_name, employee_email, main_duties, prev_month_work, curr_month_work, supervisor_assignments_status, highlights, issues_to_improve FROM appraisal_monthly_evidence WHERE substr(year_month, 1, 4) = ? ORDER BY year_month DESC LIMIT 200').bind(String(year)).all(),
      env.DB.prepare('SELECT quarter, project_no, employee_name, employee_email, rank_order, is_exempt, active_months, comment_performance, comment_improvement, ai_work_description, ai_work_execution FROM appraisal_quarterly_entries WHERE year = ? LIMIT 300').bind(year).all(),
      env.DB.prepare('SELECT employee_name, employee_email, award_title, tier, role_type, effective_points, status FROM appraisal_awards WHERE year = ?').bind(year).all(),
      env.DB.prepare('SELECT id, project_group, specialty, title, assignee_name, assignee_email, status, due_date, extension_count FROM work_tasks WHERE substr(created_at, 1, 4) = ? ORDER BY id DESC LIMIT 200').bind(String(year)).all()
    ]);

    const annualChatCtx = access.isAdmin ? await loadAnnualContextForChat(env.DB, year) : null;
    const ctxObj = {
      viewerName: access.displayName,
      scope: allowedProjs,
      roster: scopedMembers.map(m => ({ name: m.displayName, project: m.primaryProject, orgLevel: m.orgLevel, isOnLeave: m.isOnLeave, leavePeriods: m.leavePeriods })),
      monthlyEvidence: (evRows || []).filter(r => scopedEmails.has(String(r.employee_email || '').toLowerCase())),
      quarterlyEntries: (entryRows || []).filter(r => scopedEmails.has(String(r.employee_email || '').toLowerCase())),
      awards: (awardRows || []).filter(r => scopedEmails.has(String(r.employee_email || '').toLowerCase())),
      tasks: (taskRows || []).filter(r => scopedEmails.has(String(r.assignee_email || '').toLowerCase())).slice(0, 120),
      ...(annualChatCtx || {})
    };

    const sysPrompt = [
      `你是「AI 考核小幫手」，目前回答 ${access.displayName}。請遵守：`,
      `1. 結論優先、精簡條列、禁止使用 LaTeX 原碼或英文變數名。`,
      `2. 每一項判斷皆必須標註來源出處（例如：民國年月組務會議、季評或工作單號）；查無資料就誠實說尚無紀錄，絕不捏造。`,
      `3. 嚴禁使用情緒標籤，只陳述客觀事實；留職停薪月份絕不視為缺席或低產出。`,
      `4. 僅根據下方授權範圍資料回答。`
    ].join('\n');

    const aiRes = await callGeminiWithFailover(
      env,
      settings.aiModel,
      {
        systemInstruction: { parts: [{ text: sysPrompt }] },
        contents: [
          {
            role: 'user',
            parts: [{ text: `授權資料（${year - 1911}年）：${JSON.stringify(ctxObj)}\n\n問題：${question}` }]
          }
        ]
      },
      { user }
    );
    if (!aiRes.ok) {
      return jsonResponse({ error: aiRes.error || 'AI 考核小幫手回覆失敗' }, aiRes.status || 502, corsHeaders);
    }
    const first = extractReplyPartsText(aiRes.data);
    let reply = first.text;
    if (first.finishReason === 'MAX_TOKENS' && reply) {
      const cont = await callGeminiWithFailover(
        env,
        settings.aiModel,
        {
          systemInstruction: { parts: [{ text: sysPrompt }] },
          contents: [
            { role: 'user', parts: [{ text: `問題：${question}` }] },
            { role: 'model', parts: [{ text: reply }] },
            { role: 'user', parts: [{ text: '請接續剛剛未說完的部分簡潔完成，不要重複前文。' }] }
          ]
        },
        { user }
      );
      if (cont.ok) {
        const cText = extractReplyPartsText(cont.data).text;
        if (cText) reply = `${reply}\n${cText}`;
      }
    }

    return jsonResponse({ reply, modelUsed: aiRes.targetModel }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
