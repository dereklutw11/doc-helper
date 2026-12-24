/**
 * 營運管理組「工作」控管、多層級簽核、展延審核、Teams 1 對 1 私訊預警與內網公文來源追蹤 API (/api/work)
 * - 三階段自由設定預警天數：預設 7 天（承辦＋代理）、3 天（＋計畫工程師）、1 天與已逾期（＋計畫經理＋副理）
 * - 每日台灣時間 08:30 自動彙整 1 對 1 流程機器人私訊（配合同仁輪班），亦相容舊群組頻道 Webhook 模式
 * - 即時事件私訊：指派新工作、待指派來文／紀要通知計畫工程師、提交審查、展延申請、核准／退回
 * - 內網表單來源追蹤：記錄 source_form_type / source_sheet_no / source_doc_no / source_url，防重複並支援待指派逾時升級
 */

import {
  compareProjectsCanonical,
  formatProjectShortName,
  formatRocDate,
  formatRocPeriodTag,
  getTaiwanDateParts
} from './roc-date.js';

const DEFAULT_ADMIN_EMAILS = ['derek.lu@ceci.com.tw'];
const VALID_APPROVAL_LEVELS = ['pe', 'pm', 'manager'];
const VALID_ORG_LEVELS = ['engineer', 'pe', 'pm', 'manager'];
const ALL_WORK_SPECIALTIES = ['機電', '交控', '防災', '交管', '行政', '綜合'];
const VALID_CANCEL_REASONS = ['免列管歸檔', '誤繕', '測試'];
const TEAMS_WEBHOOK_REGEX = /^https:\/\/[a-z0-9.-]+\.(office\.com|logic\.azure\.com|powerplatform\.com)(?::443)?\//i;
const APP_PUBLIC_URL = 'https://doc-checker-7el.pages.dev';

/**
 * 計算使用者可管理的「子系統管理」專業清單：
 * - 管理員／副理／計畫經理：全部專業
 * - 計畫工程師：若已指定負責專業則限定該範圍，否則可管理全部
 * - 承辦工程師：僅限管理所勾選的「負責專業」（例如僅勾「行政」則僅可增刪行政子系統）
 */
export function getManageableSubsystemSpecialties(workUser) {
  if (!workUser) return [];
  if (workUser.isAdmin || workUser.orgLevel === 'manager' || workUser.orgLevel === 'pm') {
    return [...ALL_WORK_SPECIALTIES];
  }
  const scoped = Array.isArray(workUser.workSpecialty)
    ? workUser.workSpecialty.filter(s => ALL_WORK_SPECIALTIES.includes(s))
    : [];
  if (workUser.orgLevel === 'pe') {
    return scoped.length > 0 ? scoped : [...ALL_WORK_SPECIALTIES];
  }
  return scoped;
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

function parseJsonArr(raw) {
  try {
    const p = JSON.parse(raw || '[]');
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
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

function isAdminEmail(env, email) {
  const em = (email || '').trim().toLowerCase();
  return getAdminSet(env).has(em);
}

function escapeHtmlLite(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isValidEmail(em) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(em || '').trim());
}

/**
 * 檢查是否為允許發送 Teams 1 對 1 私訊的公司組織信箱（預設限定 @ceci.com.tw，避免 Graph API 報錯）
 */
export function isTeamsEligibleEmail(email, env = {}) {
  const em = String(email || '').trim().toLowerCase();
  if (!isValidEmail(em)) return false;
  const rawDomains = String(env?.TEAMS_ALLOWED_DOMAINS || '').trim();
  const domains = rawDomains
    ? rawDomains
        .split(',')
        .map(d => d.trim().toLowerCase().replace(/^@/, ''))
        .filter(Boolean)
    : ['ceci.com.tw'];
  return domains.some(d => em.endsWith(`@${d}`));
}

export async function getWorkSettings(db) {
  const { results } = await db
    .prepare(
      `SELECT key, value FROM unit_settings WHERE key IN (
        'work_due_soon_days', 'work_teams_webhook_url',
        'work_teams_mode', 'work_stage1_days', 'work_stage2_days', 'work_stage3_days',
        'work_unassigned_escalate_days', 'work_instant_notify', 'work_teams_allow_external', 'work_teams_last_run'
      )`
    )
    .all();
  const map = new Map([
    ['work_due_soon_days', '3'],
    ['work_teams_webhook_url', ''],
    ['work_teams_mode', 'dm'],
    ['work_stage1_days', '7'],
    ['work_stage2_days', '3'],
    ['work_stage3_days', '1'],
    ['work_unassigned_escalate_days', '1'],
    ['work_instant_notify', 'true'],
    ['work_teams_allow_external', 'false'],
    ['work_teams_last_run', '']
  ]);
  for (const r of results || []) {
    if (r.key) map.set(r.key, r.value);
  }
  const s2Fallback = Number(map.get('work_due_soon_days')) || 3;
  const stage3Days = Math.max(0, Math.min(60, Number(map.get('work_stage3_days') ?? 1) || 0));
  const stage2Days = Math.max(stage3Days, Math.min(60, Number(map.get('work_stage2_days')) || s2Fallback));
  const stage1Days = Math.max(stage2Days, Math.min(60, Number(map.get('work_stage1_days')) || 7));
  const unassignedEscalateDays = Math.max(1, Math.min(14, Number(map.get('work_unassigned_escalate_days')) || 1));
  const teamsMode = String(map.get('work_teams_mode') || 'dm').toLowerCase() === 'channel' ? 'channel' : 'dm';
  const instantNotify = String(map.get('work_instant_notify') || 'true').toLowerCase() !== 'false';
  const allowExternalEmail = String(map.get('work_teams_allow_external') || 'false').toLowerCase() === 'true';
  const teamsWebhookUrl = String(map.get('work_teams_webhook_url') || '').trim();
  let lastRun = null;
  const rawLastRun = map.get('work_teams_last_run');
  if (rawLastRun) {
    try {
      lastRun = JSON.parse(rawLastRun);
    } catch {
      lastRun = null;
    }
  }

  return {
    dueSoonDays: stage2Days,
    stage1Days,
    stage2Days,
    stage3Days,
    unassignedEscalateDays,
    teamsMode,
    instantNotify,
    allowExternalEmail,
    teamsWebhookUrl,
    teamsWebhookConfigured: Boolean(teamsWebhookUrl),
    lastRun
  };
}

function serializePublicSettings(settings) {
  return {
    dueSoonDays: settings.dueSoonDays,
    stage1Days: settings.stage1Days,
    stage2Days: settings.stage2Days,
    stage3Days: settings.stage3Days,
    unassignedEscalateDays: settings.unassignedEscalateDays,
    teamsMode: settings.teamsMode,
    instantNotify: settings.instantNotify,
    allowExternalEmail: Boolean(settings.allowExternalEmail),
    teamsWebhookConfigured: settings.teamsWebhookConfigured,
    lastRun: settings.lastRun || null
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

function mapTaskRow(r) {
  return {
    id: r.id,
    projectGroup: r.project_group || '',
    specialty: r.specialty || '',
    subsystem: r.subsystem || '',
    title: r.title || '',
    progressNote: r.progress_note || '',
    assigneeEmail: r.assignee_email || '',
    assigneeName: r.assignee_name || '',
    deputyEmail: r.deputy_email || '',
    deputyName: r.deputy_name || '',
    createdByEmail: r.created_by_email || '',
    createdByName: r.created_by_name || '',
    approvalLevel: r.approval_level || 'pe',
    status: r.status || 'in_progress',
    dueDate: r.due_date || '',
    pendingDueDate: r.pending_due_date || '',
    dueChangeReason: r.due_change_reason || '',
    dueChangeStatus: r.due_change_status || '',
    extensionCount: Number(r.extension_count || 0),
    lastReviewNote: r.last_review_note || '',
    cancelReason: r.cancel_reason || '',
    submittedAt: r.submitted_at || '',
    closedAt: r.closed_at || '',
    sourceFormType: r.source_form_type || '',
    sourceSheetNo: r.source_sheet_no || '',
    sourceDocNo: r.source_doc_no || '',
    sourceUrl: r.source_url || '',
    unassignedEscalatedAt: r.unassigned_escalated_at || '',
    recurringRuleId: r.recurring_rule_id || null,
    recurringPeriod: r.recurring_period || '',
    createdAt: r.created_at || '',
    updatedAt: r.updated_at || ''
  };
}

function mapRecurringRuleRow(r) {
  return {
    id: r.id,
    projectGroup: r.project_group || '',
    specialty: r.specialty || '',
    subsystem: r.subsystem || '',
    titleTemplate: r.title_template || '',
    assigneeEmail: r.assignee_email || '',
    assigneeName: r.assignee_name || '',
    deputyEmail: r.deputy_email || '',
    deputyName: r.deputy_name || '',
    approvalLevel: r.approval_level || 'pe',
    progressNote: r.progress_note || '',
    dueDay: Number(r.due_day || 25),
    leadDays: Number(r.lead_days ?? 7),
    endDate: r.end_date || '',
    isActive: Number(r.is_active ?? 1) === 1,
    lastGeneratedPeriod: r.last_generated_period || '',
    createdByEmail: r.created_by_email || '',
    createdByName: r.created_by_name || '',
    createdAt: r.created_at || '',
    updatedAt: r.updated_at || ''
  };
}

function computeDueDateIsoForMonth(year, month, dueDay) {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const clamped = dueDay >= 31 ? daysInMonth : Math.max(1, Math.min(daysInMonth, Number(dueDay) || 25));
  return `${year}-${String(month).padStart(2, '0')}-${String(clamped).padStart(2, '0')}`;
}

function addDaysToIsoDate(isoDate, deltaDays) {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * 計算每月例行工作規則在指定日期（台灣時區）應自動建立的期別清單
 * 同時檢查「當月」與「次月」，支援如「每月 5 號到期、提前 7 天自動開單」之跨月情境
 */
export function computeRecurringScheduleForDate(rule, nowDate = new Date()) {
  const tw = getTaiwanDateParts(nowDate);
  if (!tw) return [];
  const todayIso = tw.isoDate;
  const dueDay = Number(rule.dueDay ?? rule.due_day ?? 25);
  const leadDays = Math.max(0, Math.min(30, Number(rule.leadDays ?? rule.lead_days ?? 7)));
  const endDate = String(rule.endDate ?? rule.end_date ?? '').trim();

  const nextMonth = tw.month === 12 ? 1 : tw.month + 1;
  const nextYear = tw.month === 12 ? tw.year + 1 : tw.year;
  const candidates = [
    { year: tw.year, month: tw.month },
    { year: nextYear, month: nextMonth }
  ];

  const matched = [];
  for (const c of candidates) {
    const dueDate = computeDueDateIsoForMonth(c.year, c.month, dueDay);
    if (endDate && dueDate > endDate) continue;
    const generateDate = addDaysToIsoDate(dueDate, -leadDays);
    if (todayIso >= generateDate && todayIso <= dueDate) {
      matched.push({
        year: c.year,
        month: c.month,
        period: `${c.year}-${String(c.month).padStart(2, '0')}`,
        rocTag: formatRocPeriodTag(c.year, c.month),
        dueDate,
        generateDate
      });
    }
  }
  return matched;
}

export function getNextUpcomingPeriodForRule(rule, nowDate = new Date()) {
  const tw = getTaiwanDateParts(nowDate);
  if (!tw) return null;
  const todayIso = tw.isoDate;
  const dueDay = Number(rule.dueDay ?? rule.due_day ?? 25);
  const leadDays = Math.max(0, Math.min(30, Number(rule.leadDays ?? rule.lead_days ?? 7)));
  const endDate = String(rule.endDate ?? rule.end_date ?? '').trim();

  for (let offset = 0; offset <= 1; offset++) {
    const dt = new Date(Date.UTC(tw.year, tw.month - 1 + offset, 1));
    const y = dt.getUTCFullYear();
    const m = dt.getUTCMonth() + 1;
    const dueDate = computeDueDateIsoForMonth(y, m, dueDay);
    if (endDate && dueDate > endDate) continue;
    if (dueDate >= todayIso) {
      return {
        year: y,
        month: m,
        period: `${y}-${String(m).padStart(2, '0')}`,
        rocTag: formatRocPeriodTag(y, m),
        dueDate,
        generateDate: addDaysToIsoDate(dueDate, -leadDays)
      };
    }
  }
  return null;
}

/**
 * 依排程規則自動建立每月例行工作（具唯一鍵防重複、支援留職停薪自動改派代理人）
 */
export async function materializeRecurringWorkTasks(
  env,
  { nowDate = new Date(), ruleId = null, forcePeriod = null, actor = null, ctx = null } = {}
) {
  if (!env?.DB) return { createdCount: 0, skippedCount: 0, createdTasks: [] };
  const adminList = Array.from(getAdminSet(env));
  const actorInfo = actor || { email: 'system@doc-checker', displayName: '系統例行排程' };
  const nowIso = nowDate.toISOString();

  let ruleRows = [];
  if (ruleId) {
    const r = await env.DB.prepare('SELECT * FROM work_recurring_rules WHERE id = ?').bind(Number(ruleId)).first();
    if (r) ruleRows = [r];
  } else {
    const q = await env.DB.prepare('SELECT * FROM work_recurring_rules WHERE is_active = 1 ORDER BY id ASC').all();
    ruleRows = q.results || [];
  }
  if (ruleRows.length === 0) return { createdCount: 0, skippedCount: 0, createdTasks: [] };

  let memberRows = [];
  try {
    const mq = await env.DB.prepare(
      `SELECT email, display_name, org_level, work_project_scope, work_specialty,
              COALESCE(is_on_leave, 0) AS is_on_leave,
              COALESCE(default_deputy_email, '') AS default_deputy_email
       FROM user_permissions`
    ).all();
    memberRows = mq.results || [];
  } catch {
    const mq = await env.DB.prepare(
      'SELECT email, display_name, org_level, work_project_scope, work_specialty FROM user_permissions'
    ).all();
    memberRows = mq.results || [];
  }
  const memberMap = new Map();
  for (const m of memberRows) {
    const em = String(m.email || '').trim().toLowerCase();
    if (em) memberMap.set(em, m);
  }

  let createdCount = 0;
  let skippedCount = 0;
  const createdTasks = [];

  for (const rawRule of ruleRows) {
    const rule = mapRecurringRuleRow(rawRule);
    const periods = forcePeriod ? [forcePeriod] : computeRecurringScheduleForDate(rule, nowDate);
    if (periods.length === 0) continue;

    for (const p of periods) {
      // 預先檢查是否已建立（避免無謂寫入）
      const dup = await env.DB.prepare(
        'SELECT id FROM work_tasks WHERE recurring_rule_id = ? AND recurring_period = ? LIMIT 1'
      )
        .bind(rule.id, p.period)
        .first();
      if (dup) {
        skippedCount += 1;
        continue;
      }

      const rawTitle = String(rule.titleTemplate || '').trim();
      const fullTitle = rawTitle.startsWith('[') ? rawTitle : `${p.rocTag} ${rawTitle}`;

      // 留職停薪自動改派邏輯：規則代理人 → 預設代理人 → 待分派（通知計畫工程師）
      let finalAssigneeEmail = rule.assigneeEmail.trim().toLowerCase();
      let finalAssigneeName = rule.assigneeName || (memberMap.get(finalAssigneeEmail)?.display_name || '');
      let finalDeputyEmail = rule.deputyEmail.trim().toLowerCase();
      let finalDeputyName = rule.deputyName || (memberMap.get(finalDeputyEmail)?.display_name || '');
      let leaveNote = '';
      let unassignedDueToLeave = false;

      if (finalAssigneeEmail) {
        const assigneeMeta = memberMap.get(finalAssigneeEmail);
        if (assigneeMeta && Number(assigneeMeta.is_on_leave || 0) === 1) {
          const origName = finalAssigneeName || assigneeMeta.display_name || finalAssigneeEmail.split('@')[0];
          const ruleDeputyMeta = finalDeputyEmail ? memberMap.get(finalDeputyEmail) : null;
          const fallbackEmail = String(assigneeMeta.default_deputy_email || '').trim().toLowerCase();
          const fallbackMeta = fallbackEmail ? memberMap.get(fallbackEmail) : null;

          if (finalDeputyEmail && (!ruleDeputyMeta || Number(ruleDeputyMeta.is_on_leave || 0) === 0)) {
            finalAssigneeEmail = finalDeputyEmail;
            finalAssigneeName = finalDeputyName || ruleDeputyMeta?.display_name || finalDeputyEmail.split('@')[0];
            finalDeputyEmail = '';
            finalDeputyName = '';
            leaveNote = `（原承辦 ${origName} 留職停薪中，本期自動改派代理人辦理）`;
          } else if (fallbackEmail && (!fallbackMeta || Number(fallbackMeta.is_on_leave || 0) === 0)) {
            finalAssigneeEmail = fallbackEmail;
            finalAssigneeName = fallbackMeta?.display_name || fallbackEmail.split('@')[0];
            finalDeputyEmail = '';
            finalDeputyName = '';
            leaveNote = `（原承辦 ${origName} 留職停薪中，本期自動改派預設代理人辦理）`;
          } else {
            finalAssigneeEmail = '';
            finalAssigneeName = '';
            finalDeputyEmail = '';
            finalDeputyName = '';
            unassignedDueToLeave = true;
            leaveNote = `（原承辦 ${origName} 留職停薪中且無可用代理人，轉待分派）`;
          }
        }
      }

      if (finalDeputyEmail) {
        const dm = memberMap.get(finalDeputyEmail);
        if (dm && Number(dm.is_on_leave || 0) === 1) {
          finalDeputyEmail = '';
          finalDeputyName = '';
        }
      }

      const finalProgressNote = [rule.progressNote, leaveNote].filter(Boolean).join('\n');

      try {
        const ins = await env.DB.prepare(
          `INSERT INTO work_tasks (
            project_group, specialty, subsystem, title, progress_note,
            assignee_email, assignee_name, deputy_email, deputy_name,
            created_by_email, created_by_name,
            approval_level, status, due_date,
            recurring_rule_id, recurring_period,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?)`
        )
          .bind(
            rule.projectGroup,
            rule.specialty,
            rule.subsystem,
            fullTitle.slice(0, 200),
            finalProgressNote.slice(0, 1000),
            finalAssigneeEmail,
            finalAssigneeName,
            finalDeputyEmail,
            finalDeputyName,
            actorInfo.email,
            actorInfo.displayName,
            VALID_APPROVAL_LEVELS.includes(rule.approvalLevel) ? rule.approvalLevel : 'pe',
            p.dueDate,
            rule.id,
            p.period,
            nowIso,
            nowIso
          )
          .run();

        const taskId = ins?.meta?.last_row_id || 0;
        await insertLog(
          env.DB,
          taskId,
          '例行工作自動建立',
          actorInfo,
          `期別 ${p.rocTag}，預計完成：${formatRocDate(p.dueDate)}${leaveNote ? ` ${leaveNote}` : ''}`,
          nowIso
        );
        await env.DB.prepare(
          'UPDATE work_recurring_rules SET last_generated_period = ?, updated_at = ? WHERE id = ?'
        )
          .bind(p.period, nowIso, rule.id)
          .run();

        createdCount += 1;
        createdTasks.push({ id: taskId, title: fullTitle, dueDate: p.dueDate, period: p.period, assigneeEmail: finalAssigneeEmail });

        if (unassignedDueToLeave) {
          const sups = resolveSupervisorsForTask(memberRows, { projectGroup: rule.projectGroup, specialty: rule.specialty }, adminList);
          const peEmails = sups.pes.length > 0 ? sups.pes.map(x => x.email) : sups.pms.map(x => x.email);
          await dispatchInstantNotice(env, ctx, peEmails, `🔔【例行工作待分派】${fullTitle}`, [
            `計畫／專業：${rule.projectGroup}｜${rule.specialty}`,
            `預計完成日：${formatRocDate(p.dueDate)}`,
            `說明：${leaveNote}`
          ]);
        }
      } catch (err) {
        if (String(err?.message || '').includes('UNIQUE')) {
          skippedCount += 1;
        } else {
          throw err;
        }
      }
    }
  }

  return { createdCount, skippedCount, createdTasks };
}

async function resolveWorkUser(env, user) {
  const email = (user?.email || '').trim().toLowerCase();
  const isAdmin = isAdminEmail(env, email);
  const row = email
    ? await env.DB.prepare(
        'SELECT email, emp_no, display_name, is_in_unit, can_access_work, role, org_level, work_project_scope, work_specialty FROM user_permissions WHERE email = ?'
      )
        .bind(email)
        .first()
    : null;
  const isInUnit = isAdmin || Number(row?.is_in_unit || 0) === 1;
  const canAccessWork = isAdmin || Number(row?.can_access_work || 0) === 1;
  const orgLevel = isAdmin
    ? 'manager'
    : VALID_ORG_LEVELS.includes(row?.org_level)
      ? row.org_level
      : 'engineer';
  return {
    email,
    displayName: row?.display_name || (email ? email.split('@')[0] : ''),
    isAdmin,
    isInUnit,
    canAccessWork,
    orgLevel,
    workProjectScope: parseJsonArr(row?.work_project_scope),
    workSpecialty: parseJsonArr(row?.work_specialty)
  };
}

function isTaskSelf(workUser, task) {
  const userEmail = String(workUser?.email || '').trim().toLowerCase();
  const assigneeEmail = String(task?.assignee_email ?? task?.assigneeEmail ?? '').trim().toLowerCase();
  return Boolean(userEmail && assigneeEmail && userEmail === assigneeEmail);
}

function getTaskProjMeta(task) {
  const projectGroup = String(task?.project_group ?? task?.projectGroup ?? '').trim();
  const specialty = String(task?.specialty ?? '').trim();
  const projMatch = projectGroup.match(/^(\d+)/);
  const projNo = projMatch ? projMatch[1] : '';
  return { projNo, projectGroup, specialty };
}

function isSupervisorInTaskScope(workUser, task) {
  if (workUser.isAdmin || workUser.orgLevel === 'manager') return true;
  if (!task) return workUser.orgLevel !== 'engineer';
  const { projNo, projectGroup, specialty } = getTaskProjMeta(task);
  if (workUser.orgLevel === 'pm') {
    return projectMatchesScope(workUser.workProjectScope, projNo, projectGroup);
  }
  if (workUser.orgLevel === 'pe') {
    return (
      projectMatchesScope(workUser.workProjectScope, projNo, projectGroup) &&
      specialtyMatchesScope(workUser.workSpecialty, specialty)
    );
  }
  return false;
}

function canEditTask(workUser, task) {
  if (workUser.isAdmin || workUser.orgLevel === 'manager') return true;
  const userEmail = String(workUser?.email || '').trim().toLowerCase();
  const assigneeEmail = String(task?.assignee_email ?? task?.assigneeEmail ?? '').trim().toLowerCase();
  const deputyEmail = String(task?.deputy_email ?? task?.deputyEmail ?? '').trim().toLowerCase();
  const creatorEmail = String(task?.created_by_email ?? task?.createdByEmail ?? '').trim().toLowerCase();
  if (userEmail && assigneeEmail && userEmail === assigneeEmail) return true;
  if (userEmail && deputyEmail && userEmail === deputyEmail) return true;
  if (!assigneeEmail && userEmail && creatorEmail && userEmail === creatorEmail) return true;
  return isSupervisorInTaskScope(workUser, task);
}

function canSupervisorAct(workUser, requiredStage, task = null, assigneeOrgLevel = 'engineer') {
  if (workUser.isAdmin) return true;
  if (task && isTaskSelf(workUser, task)) return false;
  if (task && !isSupervisorInTaskScope(workUser, task)) return false;
  if (requiredStage === 'review_pe') return ['pe', 'pm', 'manager'].includes(workUser.orgLevel);
  if (requiredStage === 'review_pm') return ['pm', 'manager'].includes(workUser.orgLevel);
  if (requiredStage === 'review_manager') return workUser.orgLevel === 'manager';
  if (requiredStage === 'due') {
    if (assigneeOrgLevel === 'pm') return workUser.orgLevel === 'manager';
    if (assigneeOrgLevel === 'pe') return workUser.orgLevel === 'pm' || workUser.orgLevel === 'manager';
    return ['pe', 'pm', 'manager'].includes(workUser.orgLevel);
  }
  return workUser.orgLevel !== 'engineer';
}

async function insertLog(db, taskId, action, actor, detail, now) {
  await db
    .prepare(
      'INSERT INTO work_task_logs (task_id, action, actor_email, actor_name, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .bind(taskId, action, actor.email, actor.displayName, String(detail || '').slice(0, 400), now)
    .run();
}

function daysUntilDate(dueDateStr, nowDate = new Date()) {
  if (!dueDateStr) return 999;
  const twNow = new Date(nowDate.getTime() + 8 * 3600 * 1000);
  const todayUtc = Date.UTC(twNow.getUTCFullYear(), twNow.getUTCMonth(), twNow.getUTCDate());
  const parts = String(dueDateStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return 999;
  const dueUtc = Date.UTC(parts[0], parts[1] - 1, parts[2]);
  return Math.round((dueUtc - todayUtc) / 86400000);
}

/**
 * 計算剩餘天數所落入的預警階段：3（含已逾期）/ 2 / 1 / 0（尚未進入提醒期）
 */
export function computeTaskAlertStage(diffDays, settings = {}) {
  const s3 = Number(settings.stage3Days ?? 1);
  const s2 = Number(settings.stage2Days ?? 3);
  const s1 = Number(settings.stage1Days ?? 7);
  if (diffDays < 0 || diffDays <= s3) return 3;
  if (diffDays <= s2) return 2;
  if (diffDays <= s1) return 1;
  return 0;
}

/**
 * 以台灣時區（UTC+8）計算兩個時間之間經過的工作天數（排除週六、週日）
 */
export function countBusinessDaysBetween(fromIso, nowDate = new Date()) {
  if (!fromIso) return 0;
  const fromDate = new Date(fromIso);
  if (Number.isNaN(fromDate.getTime())) return 0;
  const twFrom = new Date(fromDate.getTime() + 8 * 3600 * 1000);
  const twNow = new Date(nowDate.getTime() + 8 * 3600 * 1000);
  const cur = new Date(Date.UTC(twFrom.getUTCFullYear(), twFrom.getUTCMonth(), twFrom.getUTCDate()));
  const end = new Date(Date.UTC(twNow.getUTCFullYear(), twNow.getUTCMonth(), twNow.getUTCDate()));
  if (end <= cur) return 0;
  let days = 0;
  while (cur < end) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const dow = cur.getUTCDay();
    if (dow !== 0 && dow !== 6) days += 1;
  }
  return days;
}

function projectMatchesScope(scopeArr, projNo, projectGroup) {
  if (!Array.isArray(scopeArr) || scopeArr.length === 0) return true;
  return scopeArr.some(sc => {
    const s = String(sc || '').trim();
    if (!s) return false;
    return (projNo && s.includes(projNo)) || (projectGroup && projectGroup.includes(s)) || (projectGroup && s.includes(projectGroup));
  });
}

function specialtyMatchesScope(scopeArr, specialty) {
  if (!Array.isArray(scopeArr) || scopeArr.length === 0) return true;
  return scopeArr.some(sc => String(sc || '').trim() === specialty);
}

/**
 * 依據計畫編號與專業，解析工作對應的三層主管（PE / PM / Manager）
 */
export function resolveSupervisorsForTask(members = [], task = {}, adminEmails = []) {
  const projMatch = String(task.projectGroup || '').match(/^(\d+)/);
  const projNo = projMatch ? projMatch[1] : '';
  const specialty = String(task.specialty || '').trim();

  const normalized = (members || [])
    .map(m => ({
      email: String(m.email || '').trim().toLowerCase(),
      displayName: m.displayName || m.display_name || '',
      orgLevel: m.orgLevel || m.org_level || 'engineer',
      workProjectScope: Array.isArray(m.workProjectScope)
        ? m.workProjectScope
        : parseJsonArr(m.work_project_scope),
      workSpecialty: Array.isArray(m.workSpecialty)
        ? m.workSpecialty
        : parseJsonArr(m.work_specialty)
    }))
    .filter(m => isValidEmail(m.email));

  const projectPes = normalized.filter(
    m => m.orgLevel === 'pe' && projectMatchesScope(m.workProjectScope, projNo, task.projectGroup)
  );
  const exactPes = projectPes.filter(m => specialtyMatchesScope(m.workSpecialty, specialty));
  const pes = exactPes.length > 0 ? exactPes : projectPes;

  const pms = normalized.filter(
    m => m.orgLevel === 'pm' && projectMatchesScope(m.workProjectScope, projNo, task.projectGroup)
  );

  const managers = normalized.filter(m => m.orgLevel === 'manager');
  const managerEmailSet = new Set(managers.map(m => m.email));
  if (Array.isArray(adminEmails)) {
    for (const rawAdmin of adminEmails) {
      const em = String(rawAdmin || '').trim().toLowerCase();
      if (isValidEmail(em) && !managerEmailSet.has(em)) {
        managers.push({ email: em, displayName: em.split('@')[0], orgLevel: 'manager' });
        managerEmailSet.add(em);
      }
    }
  }

  return { pes, pms, managers };
}

/**
 * 計算急件建立或首次設期限時，依三階段門檻應立即通知的收件名單
 */
export function resolveUrgentTierRecipients(taskObj, settings = {}, members = [], adminEmails = [], nowDate = new Date()) {
  if (!taskObj?.dueDate || !taskObj?.assigneeEmail) {
    return { stage: 0, diffDays: 999, recipients: [] };
  }
  const diffDays = daysUntilDate(taskObj.dueDate, nowDate);
  const stage = computeTaskAlertStage(diffDays, settings);
  if (stage === 0) {
    return { stage: 0, diffDays, recipients: [] };
  }
  const sups = resolveSupervisorsForTask(members, taskObj, adminEmails);
  const raw = [taskObj.assigneeEmail];
  if (taskObj.deputyEmail) raw.push(taskObj.deputyEmail);
  if (stage >= 2) {
    for (const pe of sups.pes) raw.push(pe.email);
  }
  if (stage >= 3) {
    for (const pm of sups.pms) raw.push(pm.email);
    for (const mg of sups.managers) raw.push(mg.email);
  }
  const recipients = Array.from(
    new Set(raw.map(e => String(e || '').trim().toLowerCase()).filter(isValidEmail))
  );
  return { stage, diffDays, recipients };
}

async function loadWorkMembersForNotify(db) {
  const { results } = await db
    .prepare(
      "SELECT email, display_name, org_level, work_project_scope, work_specialty FROM user_permissions WHERE is_in_unit = 1 OR can_access_work = 1 OR role = 'admin'"
    )
    .all();
  return results || [];
}

export async function sendTeamsDirectMessage(webhookUrl, recipientEmail, subject, htmlMessage, plainText, env = {}) {
  const email = String(recipientEmail || '').trim().toLowerCase();
  const payload = {
    recipientEmail: email,
    isExternal: !isTeamsEligibleEmail(email, env),
    subject,
    message: htmlMessage,
    text: plainText,
    url: APP_PUBLIC_URL
  };
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, error: errText.slice(0, 160) };
  }
  return { ok: true };
}

function buildHtmlAndPlain(title, lines) {
  const safeLines = lines.map(l => escapeHtmlLite(l));
  const html = `<b>${escapeHtmlLite(title)}</b><br>${safeLines.join('<br>')}<br><br><a href="${APP_PUBLIC_URL}">前往公文小老師檢視</a>`;
  const plain = `${title}\n${lines.join('\n')}\n\n前往系統檢視：${APP_PUBLIC_URL}`;
  return { html, plain };
}

async function dispatchInstantNotice(env, ctx, recipientEmails, subject, lines) {
  try {
    const settings = await getWorkSettings(env.DB);
    if (!settings.teamsWebhookConfigured || !TEAMS_WEBHOOK_REGEX.test(settings.teamsWebhookUrl)) return;
    if (settings.teamsMode !== 'dm' || !settings.instantNotify) return;

    const unique = Array.from(
      new Set(
        (recipientEmails || [])
          .map(e => String(e || '').trim().toLowerCase())
          .filter(e => (settings.allowExternalEmail ? isValidEmail(e) : isTeamsEligibleEmail(e, env)))
      )
    );
    if (unique.length === 0) return;

    const { html, plain } = buildHtmlAndPlain(subject, lines);
    const job = Promise.allSettled(
      unique.map(email => sendTeamsDirectMessage(settings.teamsWebhookUrl, email, subject, html, plain, env))
    );
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(job);
    } else {
      await job;
    }
  } catch {
    // 通知失敗絕不阻斷主要工作存檔流程
  }
}

/**
 * 傳送即將逾期、已逾期與待指派升級通知至 Microsoft Teams
 * - dm 模式：透過單一 Power Automate Flow 機器人發送 1 對 1 彙整私訊（不洗版群組）
 * - channel 模式：相容原有群組頻道 Adaptive Card 廣播
 */
export async function sendTeamsDueReminder(
  env,
  { isTest = false, testRecipientEmail = '', nowDate = new Date(), triggerSource = 'manual' } = {}
) {
  if (!env.DB) return { ok: false, error: 'D1 未設定' };
  const settings = await getWorkSettings(env.DB);
  if (!settings.teamsWebhookUrl) {
    return { ok: false, error: '尚未設定 Microsoft Teams Webhook 網址' };
  }
  if (!TEAMS_WEBHOOK_REGEX.test(settings.teamsWebhookUrl)) {
    return { ok: false, error: 'Teams Webhook 網址必須為合法的 Microsoft Teams / Power Automate HTTPS 端點' };
  }

  const adminList = Array.from(getAdminSet(env));
  const recordLastRun = async summary => {
    if (isTest) return;
    try {
      await upsertSetting(
        env.DB,
        'work_teams_last_run',
        JSON.stringify({
          at: nowDate.toISOString(),
          source: triggerSource,
          mode: settings.teamsMode,
          ...summary
        }),
        nowDate.toISOString()
      );
    } catch {
      // 紀錄狀態寫入失敗不中斷推播結果
    }
  };

  if (settings.teamsMode === 'dm') {
    if (isTest) {
      const target = isValidEmail(testRecipientEmail) ? testRecipientEmail.trim().toLowerCase() : adminList[0];
      if (!target) {
        return { ok: false, error: '找不到測試私訊接收者 Email' };
      }
      if (!settings.allowExternalEmail && !isTeamsEligibleEmail(target, env)) {
        return {
          ok: false,
          error: 'Teams 1 對 1 私訊僅支援公司組織信箱（@ceci.com.tw），無法寄送至外部信箱。'
        };
      }
      const { html, plain } = buildHtmlAndPlain('【公文小老師 — 1 對 1 私訊測試成功】', [
        `接收帳號：${target}`,
        `三階段預警天數：${settings.stage1Days} / ${settings.stage2Days} / ${settings.stage3Days} 天`,
        `待指派升級天數：${settings.unassignedEscalateDays} 個工作天`,
        `每日台灣時間 08:30 將自動彙整個人與旗下工作發送私訊。`
      ]);
      const r = await sendTeamsDirectMessage(settings.teamsWebhookUrl, target, '公文小老師私訊測試', html, plain, env);
      if (!r.ok) {
        return { ok: false, error: `Teams 回傳錯誤 (${r.status})：${r.error}` };
      }
      return { ok: true, mode: 'dm', sentCount: 1, recipientEmail: target };
    }

    const [{ results: taskRows }, members] = await Promise.all([
      env.DB.prepare("SELECT * FROM work_tasks WHERE status NOT IN ('closed', 'cancelled') ORDER BY due_date ASC").all(),
      loadWorkMembersForNotify(env.DB)
    ]);
    const tasks = (taskRows || []).map(mapTaskRow);
    const buckets = new Map();
    const skippedExternalEmails = new Set();
    const ensureBucket = email => {
      const em = String(email || '').trim().toLowerCase();
      if (!isValidEmail(em)) return null;
      if (!settings.allowExternalEmail && !isTeamsEligibleEmail(em, env)) {
        skippedExternalEmails.add(em);
        return null;
      }
      if (!buckets.has(em)) {
        buckets.set(em, { overdue: [], stage3: [], stage2: [], stage1: [], unassigned: [], escalated: [] });
      }
      return buckets.get(em);
    };
    const pushUnique = (arr, item) => {
      if (!arr.some(x => x.id === item.id)) arr.push(item);
    };

    let overdueCount = 0;
    let dueSoonCount = 0;
    let escalatedCount = 0;
    const nowIso = nowDate.toISOString();

    for (const t of tasks) {
      const diff = daysUntilDate(t.dueDate, nowDate);
      const item = { ...t, diffDays: diff };
      const sups = resolveSupervisorsForTask(members, t, adminList);

      // 尚未指派之來文／洽公紀要工作
      if (!t.assigneeEmail) {
        const bizDays = countBusinessDaysBetween(t.createdAt, nowDate);
        for (const pe of sups.pes) {
          const b = ensureBucket(pe.email);
          if (b) pushUnique(b.unassigned, item);
        }
        if (bizDays >= settings.unassignedEscalateDays && !t.unassignedEscalatedAt) {
          escalatedCount += 1;
          for (const sup of [...sups.pms, ...sups.managers]) {
            const b = ensureBucket(sup.email);
            if (b) pushUnique(b.escalated, item);
          }
          await env.DB.prepare('UPDATE work_tasks SET unassigned_escalated_at = ? WHERE id = ?')
            .bind(nowIso, t.id)
            .run();
          await insertLog(
            env.DB,
            t.id,
            '待指派逾時升級通知',
            { email: 'system@doc-checker', displayName: '系統排程' },
            `已逾 ${bizDays} 個工作天未指派承辦人，自動升級通知上一層主管`,
            nowIso
          );
        }
      }

      const stage = computeTaskAlertStage(diff, settings);
      if (stage === 0) continue;
      if (diff < 0) overdueCount += 1;
      else dueSoonCount += 1;

      const recipients = [];
      if (t.assigneeEmail) recipients.push(t.assigneeEmail);
      if (t.deputyEmail) recipients.push(t.deputyEmail);
      if (stage >= 2) {
        for (const pe of sups.pes) recipients.push(pe.email);
      }
      if (stage >= 3) {
        for (const pm of sups.pms) recipients.push(pm.email);
        for (const mg of sups.managers) recipients.push(mg.email);
      }

      const catKey = diff < 0 ? 'overdue' : stage === 3 ? 'stage3' : stage === 2 ? 'stage2' : 'stage1';
      for (const em of new Set(recipients.map(e => String(e || '').trim().toLowerCase()).filter(Boolean))) {
        const b = ensureBucket(em);
        if (!b) continue;
        if (catKey === 'overdue') pushUnique(b.overdue, item);
        else if (catKey === 'stage3') pushUnique(b.stage3, item);
        else if (catKey === 'stage2') pushUnique(b.stage2, item);
        else pushUnique(b.stage1, item);
      }
    }

    if (buckets.size === 0) {
      const reason =
        skippedExternalEmails.size > 0
          ? `今日無符合公司信箱（@ceci.com.tw）之提醒對象（已略過外部信箱 ${skippedExternalEmails.size} 人）`
          : '今日無須提醒或升級之工作';
      await recordLastRun({
        sentCount: 0,
        failedCount: 0,
        skippedExternalCount: skippedExternalEmails.size,
        overdueCount,
        dueSoonCount,
        escalatedCount,
        skipped: true,
        reason
      });
      return {
        ok: true,
        mode: 'dm',
        skipped: true,
        skippedExternalCount: skippedExternalEmails.size,
        reason
      };
    }

    let sentCount = 0;
    let failedCount = 0;
    const fmtRow = x => {
      const who = x.assigneeName ? `承辦：${x.assigneeName}${x.deputyName ? `／代理：${x.deputyName}` : ''}` : '尚未指派';
      if (!x.dueDate) {
        return `• [#${x.id}] ${x.projectGroup}｜${x.specialty}｜${x.title}（${who}，預計完成時間待分派設定）`;
      }
      const dueTxt = x.diffDays < 0 ? `逾期 ${Math.abs(x.diffDays)} 天` : x.diffDays === 0 ? '今日到期' : `剩 ${x.diffDays} 天`;
      return `• [${x.id}] ${x.projectGroup}｜${x.specialty}｜${x.title}（${who}，${dueTxt}，期限 ${formatRocDate(x.dueDate)}）`;
    };

    for (const [email, b] of buckets.entries()) {
      const lines = [];
      if (b.escalated.length > 0) {
        lines.push(`🚨 待指派逾時升級（${b.escalated.length} 件）：`);
        b.escalated.slice(0, 10).forEach(x => lines.push(fmtRow(x)));
      }
      if (b.unassigned.length > 0) {
        lines.push(`📥 待指派新工作（${b.unassigned.length} 件）：`);
        b.unassigned.slice(0, 10).forEach(x => lines.push(fmtRow(x)));
      }
      if (b.overdue.length > 0) {
        lines.push(`🔴 已逾期工作（${b.overdue.length} 件）：`);
        b.overdue.slice(0, 10).forEach(x => lines.push(fmtRow(x)));
      }
      if (b.stage3.length > 0) {
        lines.push(`⚠️ 階段三提醒（${settings.stage3Days} 天內到期，${b.stage3.length} 件）：`);
        b.stage3.slice(0, 10).forEach(x => lines.push(fmtRow(x)));
      }
      if (b.stage2.length > 0) {
        lines.push(`🟠 階段二提醒（${settings.stage2Days} 天內到期，${b.stage2.length} 件）：`);
        b.stage2.slice(0, 10).forEach(x => lines.push(fmtRow(x)));
      }
      if (b.stage1.length > 0) {
        lines.push(`🟡 階段一提醒（${settings.stage1Days} 天內到期，${b.stage1.length} 件）：`);
        b.stage1.slice(0, 10).forEach(x => lines.push(fmtRow(x)));
      }
      const { html, plain } = buildHtmlAndPlain('【營運管理組工作控管 — 每日個人彙整提醒】', lines);
      const r = await sendTeamsDirectMessage(settings.teamsWebhookUrl, email, '營運管理組每日工作提醒', html, plain, env);
      if (r.ok) sentCount += 1;
      else failedCount += 1;
    }

    await recordLastRun({
      sentCount,
      failedCount,
      skippedExternalCount: skippedExternalEmails.size,
      overdueCount,
      dueSoonCount,
      escalatedCount,
      skipped: false
    });

    return {
      ok: sentCount > 0 || failedCount === 0,
      mode: 'dm',
      sentCount,
      failedCount,
      skippedExternalCount: skippedExternalEmails.size,
      overdueCount,
      dueSoonCount,
      escalatedCount
    };
  }

  // 群組頻道廣播模式（舊模式相容）
  const { results } = await env.DB.prepare(
    "SELECT * FROM work_tasks WHERE status NOT IN ('closed', 'cancelled') ORDER BY due_date ASC"
  ).all();
  const tasks = (results || []).map(mapTaskRow);
  const overdue = [];
  const dueSoon = [];
  for (const t of tasks) {
    const d = daysUntilDate(t.dueDate, nowDate);
    if (d < 0) overdue.push({ ...t, diffDays: d });
    else if (d <= settings.stage2Days) dueSoon.push({ ...t, diffDays: d });
  }

  if (!isTest && overdue.length === 0 && dueSoon.length === 0) {
    return { ok: true, mode: 'channel', skipped: true, reason: '今日無即將逾期或已逾期工作' };
  }

  const lines = [];
  lines.push(`**【營運管理組工作控管 — ${isTest ? '連線測試' : '每日逾期預警'}】**`);
  lines.push(`紅燈已逾期：${overdue.length} 件 ｜ 橘燈 ${settings.stage2Days} 天內到期：${dueSoon.length} 件`);
  if (overdue.length > 0) {
    lines.push('\n🔴 **已逾期工作**：');
    overdue.slice(0, 15).forEach(t => {
      const people = t.deputyName ? `${t.assigneeName || '未指派'}／代理：${t.deputyName}` : t.assigneeName || '未指派';
      lines.push(`- [${t.id}] ${t.projectGroup}｜${t.specialty}｜${t.title}（承辦：${people}，逾期 ${Math.abs(t.diffDays)} 天，期限 ${formatRocDate(t.dueDate)}）`);
    });
  }
  if (dueSoon.length > 0) {
    lines.push(`\n🟠 **即將逾期（${settings.stage2Days} 天內）**：`);
    dueSoon.slice(0, 15).forEach(t => {
      const people = t.deputyName ? `${t.assigneeName || '未指派'}／代理：${t.deputyName}` : t.assigneeName || '未指派';
      lines.push(`- [${t.id}] ${t.projectGroup}｜${t.specialty}｜${t.title}（承辦：${people}，${t.diffDays === 0 ? '今日到期' : `剩 ${t.diffDays} 天`}，期限 ${formatRocDate(t.dueDate)}）`);
    });
  }
  if (isTest && overdue.length === 0 && dueSoon.length === 0) {
    lines.push('\n✅ 測試連線成功！目前所有進行中工作皆未逾期。');
  }
  lines.push(`\n👉 前往系統檢視：${APP_PUBLIC_URL}`);

  const textBody = lines.join('\n');
  const payload = {
    text: textBody,
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: [{ type: 'TextBlock', text: textBody, wrap: true }]
        }
      }
    ]
  };

  const res = await fetch(settings.teamsWebhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, error: `Teams 回傳錯誤 (${res.status})：${errText.slice(0, 160)}` };
  }
  return { ok: true, mode: 'channel', overdueCount: overdue.length, dueSoonCount: dueSoon.length };
}

export async function handleWorkRequest(request, env, corsHeaders, user, ctx) {
  if (!env.DB) {
    return jsonResponse({ error: 'D1 database not configured' }, 503, corsHeaders);
  }

  const workUser = await resolveWorkUser(env, user);
  const settings = await getWorkSettings(env.DB);

  // 限營運管理組（is_in_unit = 1）或經管理員個別授權（can_access_work = 1）之其他組別同仁使用
  if (!workUser.isAdmin && !workUser.isInUnit && !workUser.canAccessWork) {
    return jsonResponse({ error: 'Forbidden: 「工作」分頁僅開放營運管理組及經授權同仁使用' }, 403, corsHeaders);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const adminList = Array.from(getAdminSet(env));

  // GET /api/work/by-source?sheetNo=XXX — 查詢來源表單是否已匯入過（防重複）
  if (request.method === 'GET' && path === '/api/work/by-source') {
    const sheetNo = String(url.searchParams.get('sheetNo') || '').trim().slice(0, 60);
    if (!sheetNo) {
      return jsonResponse({ existingTask: null }, 200, corsHeaders);
    }
    const row = await env.DB.prepare('SELECT * FROM work_tasks WHERE source_sheet_no = ? ORDER BY id DESC LIMIT 1')
      .bind(sheetNo)
      .first();
    return jsonResponse({ existingTask: row ? mapTaskRow(row) : null }, 200, corsHeaders);
  }

  // GET /api/work
  if (request.method === 'GET' && path === '/api/work') {
    const { results: taskRows } = await env.DB.prepare(
      'SELECT * FROM work_tasks ORDER BY id DESC LIMIT 1000'
    ).all();
    const { results: memberRows } = await env.DB.prepare(
      `SELECT emp_no, display_name, email, org_level, primary_project, work_project_scope, work_specialty,
              COALESCE(is_on_leave, 0) AS is_on_leave, COALESCE(default_deputy_email, '') AS default_deputy_email
       FROM user_permissions
       WHERE is_in_unit = 1 OR can_access_work = 1
       ORDER BY is_in_unit DESC, is_on_leave ASC, emp_no ASC, display_name ASC`
    ).all();
    const { results: projRows } = await env.DB.prepare(
      "SELECT proj_no, proj_name FROM managed_projects WHERE status = 'active' ORDER BY proj_no ASC"
    ).all();
    const { results: subRows } = await env.DB.prepare(
      'SELECT id, specialty, name FROM work_subsystems ORDER BY specialty ASC, id ASC'
    ).all();

    // 組合計畫編號選項（全站統一縮寫與排序：14124 蘇花、13120 南迴優先，其餘依編號排序）
    const projectFullNames = {};
    const sortedProjs = [...(projRows || [])].sort((a, b) => compareProjectsCanonical(a.proj_no, b.proj_no));
    const projectOptions = [];
    const seenProj = new Set();
    for (const p of sortedProjs) {
      const cleanFullName = String(p.proj_name || '').trim();
      if (p.proj_no) {
        projectFullNames[p.proj_no] = cleanFullName ? `${p.proj_no} ${cleanFullName}` : p.proj_no;
      }
      const lbl = formatProjectShortName(p.proj_no, p.proj_name);
      if (!seenProj.has(lbl)) {
        seenProj.add(lbl);
        projectOptions.push(lbl);
      }
    }
    if (!seenProj.has('14124 蘇花')) projectOptions.unshift('14124 蘇花');
    if (!seenProj.has('13120 南迴')) projectOptions.splice(1, 0, '13120 南迴');
    projectOptions.push('組務／跨案');

    return jsonResponse(
      {
        tasks: (taskRows || []).map(mapTaskRow),
        settings: serializePublicSettings(settings),
        currentUser: workUser,
        unitMembers: (memberRows || []).map(m => ({
          empNo: m.emp_no || '',
          displayName: m.display_name || '',
          email: m.email || '',
          orgLevel: m.org_level || 'engineer',
          primaryProject: m.primary_project || '',
          isOnLeave: Boolean(m.is_on_leave),
          defaultDeputyEmail: String(m.default_deputy_email || '').trim().toLowerCase(),
          workProjectScope: parseJsonArr(m.work_project_scope),
          workSpecialty: parseJsonArr(m.work_specialty)
        })),
        projectOptions,
        projectFullNames,
        subsystems: (subRows || []).map(s => ({ id: s.id, specialty: s.specialty, name: s.name }))
      },
      200,
      corsHeaders
    );
  }

  // GET /api/work/recurring — 取得每月例行性重複工作規則清單
  if (request.method === 'GET' && path === '/api/work/recurring') {
    const { results } = await env.DB.prepare(
      'SELECT * FROM work_recurring_rules ORDER BY is_active DESC, id DESC'
    ).all();
    const rules = (results || [])
      .map(mapRecurringRuleRow)
      .filter(r => {
        if (workUser.isAdmin || workUser.orgLevel === 'manager') return true;
        if (r.assigneeEmail && r.assigneeEmail.toLowerCase() === workUser.email) return true;
        if (r.createdByEmail && r.createdByEmail.toLowerCase() === workUser.email) return true;
        return isSupervisorInTaskScope(workUser, r);
      });
    return jsonResponse({ rules }, 200, corsHeaders);
  }

  // POST /api/work/recurring — 新增每月例行性重複工作規則
  if (request.method === 'POST' && path === '/api/work/recurring') {
    const body = await request.json();
    const projectGroup = String(body.projectGroup || '').trim().slice(0, 60);
    const specialty = String(body.specialty || '').trim().slice(0, 30);
    const subsystem = String(body.subsystem || '').trim().slice(0, 60);
    const titleTemplate = String(body.titleTemplate || body.title || '').trim().slice(0, 180);
    const progressNote = String(body.progressNote || '').trim().slice(0, 1000);
    const approvalLevel = VALID_APPROVAL_LEVELS.includes(body.approvalLevel) ? body.approvalLevel : 'pe';
    const rawDueDay = Number(body.dueDay ?? 25);
    const dueDay = rawDueDay >= 31 ? 31 : Math.max(1, Math.min(28, Math.round(rawDueDay) || 25));
    const leadDays = Math.max(0, Math.min(30, Math.round(Number(body.leadDays ?? 7) || 0)));
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.endDate || '').trim())
      ? String(body.endDate).trim()
      : '';
    if (!projectGroup || !specialty || !titleTemplate) {
      return jsonResponse({ error: '請完整填寫計畫、專業與例行工作名稱' }, 400, corsHeaders);
    }

    const canAssignOthers = workUser.isAdmin || workUser.orgLevel !== 'engineer';
    let assigneeEmail = '';
    let assigneeName = '';
    if (canAssignOthers && body.assigneeEmail) {
      assigneeEmail = String(body.assigneeEmail).trim().toLowerCase().slice(0, 100);
      assigneeName = String(body.assigneeName || '').trim().slice(0, 50);
    } else if (!canAssignOthers) {
      assigneeEmail = workUser.email;
      assigneeName = workUser.displayName;
    }
    const deputyEmail = String(body.deputyEmail || '').trim().toLowerCase().slice(0, 100);
    const deputyName = String(body.deputyName || '').trim().slice(0, 50);
    const now = new Date().toISOString();

    const ins = await env.DB.prepare(
      `INSERT INTO work_recurring_rules (
        project_group, specialty, subsystem, title_template,
        assignee_email, assignee_name, deputy_email, deputy_name,
        approval_level, progress_note, due_day, lead_days, end_date,
        is_active, created_by_email, created_by_name, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
    )
      .bind(
        projectGroup,
        specialty,
        subsystem,
        titleTemplate,
        assigneeEmail,
        assigneeName,
        deputyEmail,
        deputyName,
        approvalLevel,
        progressNote,
        dueDay,
        leadDays,
        endDate,
        workUser.email,
        workUser.displayName,
        now,
        now
      )
      .run();

    const ruleId = ins?.meta?.last_row_id || 0;
    const savedRow = await env.DB.prepare('SELECT * FROM work_recurring_rules WHERE id = ?').bind(ruleId).first();
    const rule = mapRecurringRuleRow(savedRow);

    let generated = { createdCount: 0, createdTasks: [] };
    if (body.createCurrentNow) {
      const nextPeriod = getNextUpcomingPeriodForRule(rule);
      if (nextPeriod) {
        generated = await materializeRecurringWorkTasks(env, {
          ruleId,
          forcePeriod: nextPeriod,
          actor: workUser,
          ctx
        });
      }
    }

    return jsonResponse({ rule, generated }, 201, corsHeaders);
  }

  // POST /api/work/recurring/:id/trigger — 手動立即補建本期例行工作（防重複）
  const recTriggerMatch = path.match(/^\/api\/work\/recurring\/(\d+)\/trigger$/);
  if (request.method === 'POST' && recTriggerMatch) {
    const ruleId = Number(recTriggerMatch[1]);
    const existing = await env.DB.prepare('SELECT * FROM work_recurring_rules WHERE id = ?').bind(ruleId).first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的例行排程規則' }, 404, corsHeaders);
    }
    const rule = mapRecurringRuleRow(existing);
    const canManage =
      workUser.isAdmin ||
      workUser.orgLevel === 'manager' ||
      rule.assigneeEmail.toLowerCase() === workUser.email ||
      rule.createdByEmail.toLowerCase() === workUser.email ||
      isSupervisorInTaskScope(workUser, rule);
    if (!canManage) {
      return jsonResponse({ error: 'Forbidden: 您無權手動觸發此例行排程' }, 403, corsHeaders);
    }
    const period = getNextUpcomingPeriodForRule(rule);
    if (!period) {
      return jsonResponse({ error: '此排程已超過自動終止日，無可用期別' }, 400, corsHeaders);
    }
    const result = await materializeRecurringWorkTasks(env, {
      ruleId,
      forcePeriod: period,
      actor: workUser,
      ctx
    });
    if (result.createdCount === 0) {
      return jsonResponse({ error: `期別 ${period.rocTag} 已建立過工作事項，無須重複建立` }, 409, corsHeaders);
    }
    return jsonResponse({ ok: true, period, ...result }, 201, corsHeaders);
  }

  // PUT / DELETE /api/work/recurring/:id
  const recIdMatch = path.match(/^\/api\/work\/recurring\/(\d+)$/);
  if ((request.method === 'PUT' || request.method === 'DELETE') && recIdMatch) {
    const ruleId = Number(recIdMatch[1]);
    const existing = await env.DB.prepare('SELECT * FROM work_recurring_rules WHERE id = ?').bind(ruleId).first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的例行排程規則' }, 404, corsHeaders);
    }
    const rule = mapRecurringRuleRow(existing);
    const canManage =
      workUser.isAdmin ||
      workUser.orgLevel === 'manager' ||
      rule.assigneeEmail.toLowerCase() === workUser.email ||
      rule.createdByEmail.toLowerCase() === workUser.email ||
      isSupervisorInTaskScope(workUser, rule);
    if (!canManage) {
      return jsonResponse({ error: 'Forbidden: 您無權修改或刪除此例行排程' }, 403, corsHeaders);
    }

    if (request.method === 'DELETE') {
      await env.DB.prepare('DELETE FROM work_recurring_rules WHERE id = ?').bind(ruleId).run();
      return jsonResponse({ deleted: true, id: ruleId }, 200, corsHeaders);
    }

    const body = await request.json();
    const canAssignOthers = workUser.isAdmin || workUser.orgLevel !== 'engineer';
    const nextProject = body.projectGroup !== undefined ? String(body.projectGroup).trim().slice(0, 60) : existing.project_group;
    const nextSpecialty = body.specialty !== undefined ? String(body.specialty).trim().slice(0, 30) : existing.specialty;
    const nextSubsystem = body.subsystem !== undefined ? String(body.subsystem).trim().slice(0, 60) : existing.subsystem;
    const nextTitle = body.titleTemplate !== undefined ? String(body.titleTemplate).trim().slice(0, 180) : existing.title_template;
    const nextProgress = body.progressNote !== undefined ? String(body.progressNote).trim().slice(0, 1000) : existing.progress_note;
    const nextAssigneeEmail = canAssignOthers && body.assigneeEmail !== undefined
      ? String(body.assigneeEmail).trim().toLowerCase().slice(0, 100)
      : existing.assignee_email;
    const nextAssigneeName = canAssignOthers && body.assigneeName !== undefined
      ? String(body.assigneeName).trim().slice(0, 50)
      : existing.assignee_name;
    const nextDeputyEmail = body.deputyEmail !== undefined
      ? String(body.deputyEmail).trim().toLowerCase().slice(0, 100)
      : existing.deputy_email;
    const nextDeputyName = body.deputyName !== undefined
      ? String(body.deputyName).trim().slice(0, 50)
      : existing.deputy_name;
    const nextApprovalLevel = canAssignOthers && body.approvalLevel && VALID_APPROVAL_LEVELS.includes(body.approvalLevel)
      ? body.approvalLevel
      : existing.approval_level;
    const rawDueDay = body.dueDay !== undefined ? Number(body.dueDay) : Number(existing.due_day);
    const nextDueDay = rawDueDay >= 31 ? 31 : Math.max(1, Math.min(28, Math.round(rawDueDay) || 25));
    const nextLeadDays = body.leadDays !== undefined
      ? Math.max(0, Math.min(30, Math.round(Number(body.leadDays) || 0)))
      : Number(existing.lead_days);
    const nextEndDate = body.endDate !== undefined
      ? (/^\d{4}-\d{2}-\d{2}$/.test(String(body.endDate || '').trim()) ? String(body.endDate).trim() : '')
      : existing.end_date;
    const nextActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : Number(existing.is_active);
    const now = new Date().toISOString();

    await env.DB.prepare(
      `UPDATE work_recurring_rules SET
         project_group = ?, specialty = ?, subsystem = ?, title_template = ?,
         assignee_email = ?, assignee_name = ?, deputy_email = ?, deputy_name = ?,
         approval_level = ?, progress_note = ?, due_day = ?, lead_days = ?, end_date = ?,
         is_active = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        nextProject,
        nextSpecialty,
        nextSubsystem,
        nextTitle,
        nextAssigneeEmail,
        nextAssigneeName,
        nextDeputyEmail,
        nextDeputyName,
        nextApprovalLevel,
        nextProgress,
        nextDueDay,
        nextLeadDays,
        nextEndDate,
        nextActive,
        now,
        ruleId
      )
      .run();

    const updated = await env.DB.prepare('SELECT * FROM work_recurring_rules WHERE id = ?').bind(ruleId).first();
    return jsonResponse({ rule: mapRecurringRuleRow(updated) }, 200, corsHeaders);
  }

  // POST /api/work/subsystems — 主管或獲指派負責專業之同仁可新增該專業子系統
  if (request.method === 'POST' && path === '/api/work/subsystems') {
    const allowedSpecs = getManageableSubsystemSpecialties(workUser);
    if (allowedSpecs.length === 0) {
      return jsonResponse({ error: 'Forbidden: 您沒有子系統管理權限（需主管職階或被指派負責專業）' }, 403, corsHeaders);
    }
    const body = await request.json();
    const specialty = String(body.specialty || '').trim().slice(0, 30);
    const name = String(body.name || '').trim().slice(0, 60);
    if (!specialty || !name) {
      return jsonResponse({ error: '請選擇專業並輸入子系統名稱' }, 400, corsHeaders);
    }
    if (!allowedSpecs.includes(specialty)) {
      return jsonResponse(
        { error: `Forbidden: 您僅能管理負責專業（${allowedSpecs.join('、')}）之子系統` },
        403,
        corsHeaders
      );
    }
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT OR IGNORE INTO work_subsystems (specialty, name, created_by, created_at) VALUES (?, ?, ?, ?)'
    )
      .bind(specialty, name, workUser.email, now)
      .run();
    const { results } = await env.DB.prepare(
      'SELECT id, specialty, name FROM work_subsystems ORDER BY specialty ASC, id ASC'
    ).all();
    return jsonResponse({ subsystems: results || [] }, 201, corsHeaders);
  }

  // DELETE /api/work/subsystems/:id — 主管或獲指派負責專業之同仁可移除該專業子系統
  const subDelMatch = path.match(/^\/api\/work\/subsystems\/(\d+)$/);
  if (request.method === 'DELETE' && subDelMatch) {
    const allowedSpecs = getManageableSubsystemSpecialties(workUser);
    if (allowedSpecs.length === 0) {
      return jsonResponse({ error: 'Forbidden: 您沒有子系統管理權限' }, 403, corsHeaders);
    }
    const targetSub = await env.DB.prepare('SELECT id, specialty FROM work_subsystems WHERE id = ?')
      .bind(Number(subDelMatch[1]))
      .first();
    if (!targetSub) {
      return jsonResponse({ error: '找不到指定的子系統' }, 404, corsHeaders);
    }
    if (!allowedSpecs.includes(targetSub.specialty)) {
      return jsonResponse(
        { error: `Forbidden: 您僅能刪除負責專業（${allowedSpecs.join('、')}）之子系統` },
        403,
        corsHeaders
      );
    }
    await env.DB.prepare('DELETE FROM work_subsystems WHERE id = ?').bind(Number(subDelMatch[1])).run();
    const { results } = await env.DB.prepare(
      'SELECT id, specialty, name FROM work_subsystems ORDER BY specialty ASC, id ASC'
    ).all();
    return jsonResponse({ subsystems: results || [] }, 200, corsHeaders);
  }

  // PUT /api/work/settings — 僅管理員可設定三階段預警天數、待指派升級天數、Teams Webhook 與通知模式
  if (request.method === 'PUT' && path === '/api/work/settings') {
    if (!workUser.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅管理員可修改工作控管參數' }, 403, corsHeaders);
    }
    const body = await request.json();
    const now = new Date().toISOString();

    let nextS3 = body.stage3Days !== undefined ? Math.max(0, Math.min(60, Math.round(Number(body.stage3Days)))) : settings.stage3Days;
    let nextS2 = body.stage2Days !== undefined
      ? Math.max(1, Math.min(60, Math.round(Number(body.stage2Days) || 3)))
      : body.dueSoonDays !== undefined
        ? Math.max(1, Math.min(60, Math.round(Number(body.dueSoonDays) || 3)))
        : settings.stage2Days;
    let nextS1 = body.stage1Days !== undefined ? Math.max(1, Math.min(60, Math.round(Number(body.stage1Days) || 7))) : settings.stage1Days;

    if (Number.isNaN(nextS3)) nextS3 = settings.stage3Days;
    if (nextS2 < nextS3) nextS2 = nextS3;
    if (nextS1 < nextS2) nextS1 = nextS2;

    if (body.stage1Days !== undefined || body.stage2Days !== undefined || body.stage3Days !== undefined || body.dueSoonDays !== undefined) {
      await upsertSetting(env.DB, 'work_stage1_days', nextS1, now);
      await upsertSetting(env.DB, 'work_stage2_days', nextS2, now);
      await upsertSetting(env.DB, 'work_stage3_days', nextS3, now);
      await upsertSetting(env.DB, 'work_due_soon_days', nextS2, now);
    }
    if (body.unassignedEscalateDays !== undefined) {
      const esc = Math.max(1, Math.min(14, Math.round(Number(body.unassignedEscalateDays) || 1)));
      await upsertSetting(env.DB, 'work_unassigned_escalate_days', esc, now);
    }
    if (body.teamsMode !== undefined) {
      const mode = String(body.teamsMode).toLowerCase() === 'channel' ? 'channel' : 'dm';
      await upsertSetting(env.DB, 'work_teams_mode', mode, now);
    }
    if (body.instantNotify !== undefined) {
      await upsertSetting(env.DB, 'work_instant_notify', body.instantNotify ? 'true' : 'false', now);
    }
    if (body.allowExternalEmail !== undefined) {
      await upsertSetting(env.DB, 'work_teams_allow_external', body.allowExternalEmail ? 'true' : 'false', now);
    }
    if (body.teamsWebhookUrl !== undefined) {
      const webhook = String(body.teamsWebhookUrl || '').trim();
      if (webhook && !TEAMS_WEBHOOK_REGEX.test(webhook)) {
        return jsonResponse({ error: 'Teams Webhook 網址格式不正確，須為 Microsoft Teams / Power Automate HTTPS 網址' }, 400, corsHeaders);
      }
      await upsertSetting(env.DB, 'work_teams_webhook_url', webhook, now);
    }
    const updated = await getWorkSettings(env.DB);
    return jsonResponse({ settings: serializePublicSettings(updated) }, 200, corsHeaders);
  }

  // POST /api/work/notify-teams — 立即推播至 Teams（測試僅寄給操作者本人）
  if (request.method === 'POST' && path === '/api/work/notify-teams') {
    if (!workUser.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅管理員可觸發 Teams 推播' }, 403, corsHeaders);
    }
    const body = await request.json().catch(() => ({}));
    const result = await sendTeamsDueReminder(env, {
      isTest: Boolean(body.isTest),
      testRecipientEmail: workUser.email
    });
    return jsonResponse(result, result.ok ? 200 : 400, corsHeaders);
  }

  // POST /api/work — 登錄、指派或從內網公文匯入待指派工作
  if (request.method === 'POST' && path === '/api/work') {
    const body = await request.json();
    const projectGroup = String(body.projectGroup || '').trim().slice(0, 60);
    const specialty = String(body.specialty || '').trim().slice(0, 30);
    const subsystem = String(body.subsystem || '').trim().slice(0, 60);
    const title = String(body.title || '').trim().slice(0, 200);
    const progressNote = String(body.progressNote || '').trim().slice(0, 1000);
    const dueDate = String(body.dueDate || '').trim().slice(0, 20);
    const approvalLevel = VALID_APPROVAL_LEVELS.includes(body.approvalLevel) ? body.approvalLevel : 'pe';

    const sourceFormType = String(body.sourceFormType || '').trim().slice(0, 30);
    const sourceSheetNo = String(body.sourceSheetNo || '').trim().slice(0, 60);
    const sourceDocNo = String(body.sourceDocNo || '').trim().slice(0, 80);
    const rawSourceUrl = String(body.sourceUrl || '').trim().slice(0, 500);
    const sourceUrl = rawSourceUrl && rawSourceUrl.startsWith('https://ona.ceci.com.tw/') ? rawSourceUrl : '';
    const allowUnassigned = Boolean(body.allowUnassigned) || Boolean(sourceSheetNo);
    const forceDuplicateSource = Boolean(body.forceDuplicateSource);

    if (!projectGroup || !specialty || !title) {
      return jsonResponse({ error: '請完整填寫計畫、專業與工作事項' }, 400, corsHeaders);
    }

    if (sourceSheetNo && !forceDuplicateSource) {
      const dup = await env.DB.prepare('SELECT * FROM work_tasks WHERE source_sheet_no = ? ORDER BY id DESC LIMIT 1')
        .bind(sourceSheetNo)
        .first();
      if (dup) {
        const isArchivedExempt = dup.status === 'cancelled' && dup.cancel_reason === '免列管歸檔';
        const msg = isArchivedExempt
          ? `來源單號「${sourceSheetNo}」先前已判定「免列管歸檔」（工作 #${dup.id}），無須重複建立。`
          : `來源單號「${sourceSheetNo}」先前已匯入為工作 #${dup.id}，請確認是否仍要重複建立。`;
        return jsonResponse(
          {
            error: msg,
            existingTask: mapTaskRow(dup)
          },
          409,
          corsHeaders
        );
      }
    }

    // 承辦工程師僅能幫自己登錄（或透過內網來文／紀要書籤匯入待指派）；計畫工程師以上可指派他人或手動建立待指派
    const canAssignOthers = workUser.isAdmin || workUser.orgLevel !== 'engineer';
    const canCreateUnassigned = canAssignOthers ? allowUnassigned : Boolean(sourceSheetNo);
    let assigneeEmail = '';
    let assigneeName = '';
    if (canCreateUnassigned && !String(body.assigneeEmail || '').trim()) {
      assigneeEmail = '';
      assigneeName = '';
    } else if (canAssignOthers && body.assigneeEmail) {
      assigneeEmail = String(body.assigneeEmail).trim().toLowerCase().slice(0, 100);
      assigneeName = String(body.assigneeName || '').trim().slice(0, 50);
    } else {
      assigneeEmail = workUser.email;
      assigneeName = workUser.displayName;
    }
    const deputyEmail = String(body.deputyEmail || '').trim().toLowerCase().slice(0, 100);
    const deputyName = String(body.deputyName || '').trim().slice(0, 50);
    const isUnassigned = !assigneeEmail;

    if (!isUnassigned && !dueDate) {
      return jsonResponse({ error: '已指派承辦人時，請填寫預計完成時間' }, 400, corsHeaders);
    }

    const now = new Date().toISOString();
    const res = await env.DB.prepare(
      `INSERT INTO work_tasks (
        project_group, specialty, subsystem, title, progress_note,
        assignee_email, assignee_name, deputy_email, deputy_name,
        created_by_email, created_by_name,
        approval_level, status, due_date,
        source_form_type, source_sheet_no, source_doc_no, source_url,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        projectGroup,
        specialty,
        subsystem,
        title,
        progressNote,
        assigneeEmail,
        assigneeName,
        deputyEmail,
        deputyName,
        workUser.email,
        workUser.displayName,
        approvalLevel,
        dueDate,
        sourceFormType,
        sourceSheetNo,
        sourceDocNo,
        sourceUrl,
        now,
        now
      )
      .run();

    const taskId = res?.meta?.last_row_id || 0;
    const logAction = isUnassigned
      ? '匯入待指派工作'
      : assigneeEmail !== workUser.email
        ? '指派工作'
        : '登錄工作';
    const srcNote = sourceSheetNo ? `（來源：${sourceFormType || '內網表單'} ${sourceSheetNo}）` : '';
    await insertLog(
      env.DB,
      taskId,
      logAction,
      workUser,
      `${isUnassigned ? '尚未指派承辦人，已通知計畫工程師分派' : `承辦：${assigneeName}${deputyName ? `（代理：${deputyName}）` : ''}`}，預計完成：${dueDate ? formatRocDate(dueDate) : '待分派設定'}，結案層級：${approvalLevel}${srcNote}`,
      now
    );

    const saved = await env.DB.prepare('SELECT * FROM work_tasks WHERE id = ?').bind(taskId).first();
    const taskObj = mapTaskRow(saved);

    // 即時事件 Teams 1 對 1 私訊（含依剩餘天數三階段門檻急件立即分層通知）
    if (isUnassigned) {
      const members = await loadWorkMembersForNotify(env.DB);
      const sups = resolveSupervisorsForTask(members, taskObj, adminList);
      const peEmails = sups.pes.length > 0 ? sups.pes.map(p => p.email) : sups.pms.map(p => p.email);
      await dispatchInstantNotice(env, ctx, peEmails, `🔔【待指派工作】${taskId} ${projectGroup}`, [
        `來源：${sourceFormType || '系統登錄'}${sourceSheetNo ? `（單號：${sourceSheetNo}）` : ''}`,
        `專業／子系統：${specialty}${subsystem ? ` / ${subsystem}` : ''}`,
        `工作事項：${title}`,
        `預計完成日：${dueDate ? formatRocDate(dueDate) : '尚未設定（請於分派承辦人時一併填寫）'}`,
        `建立人：${workUser.displayName}（請進系統指派承辦人並設定預計完成時間，逾 ${settings.unassignedEscalateDays} 個工作天將自動通知上一層主管）`
      ]);
    } else {
      const members = await loadWorkMembersForNotify(env.DB);
      const urgent = resolveUrgentTierRecipients(taskObj, settings, members, adminList);
      if (urgent.stage >= 1) {
        const dueTxt =
          urgent.diffDays < 0
            ? `已逾期 ${Math.abs(urgent.diffDays)} 天`
            : urgent.diffDays === 0
              ? '今日到期'
              : `剩 ${urgent.diffDays} 天`;
        const subject =
          urgent.stage === 3
            ? `🚨【極急件通知】${taskId} ${projectGroup}`
            : urgent.stage === 2
              ? `⚠️【急件通知】${taskId} ${projectGroup}`
              : `📌【近到期工作】${taskId} ${projectGroup}`;
        await dispatchInstantNotice(env, ctx, urgent.recipients, subject, [
          `工作事項：${title}`,
          `專業／子系統：${specialty}${subsystem ? ` / ${subsystem}` : ''}`,
          `承辦人：${assigneeName}${deputyName ? `（代理：${deputyName}）` : ''}`,
          `預計完成日：${formatRocDate(dueDate)}（${dueTxt}，已達階段 ${urgent.stage} 預警門檻）`,
          `建立／指派人：${workUser.displayName}`
        ]);
      } else if (assigneeEmail !== workUser.email) {
        const targets = [assigneeEmail, deputyEmail].filter(Boolean);
        await dispatchInstantNotice(env, ctx, targets, `📌【新工作指派】${taskId} ${projectGroup}`, [
          `工作事項：${title}`,
          `專業／子系統：${specialty}${subsystem ? ` / ${subsystem}` : ''}`,
          `承辦人：${assigneeName}${deputyName ? `（代理：${deputyName}）` : ''}`,
          `預計完成日：${formatRocDate(dueDate)}`,
          `指派人：${workUser.displayName}`
        ]);
      }
    }

    return jsonResponse({ task: taskObj }, 201, corsHeaders);
  }

  // GET /api/work/:id/logs
  const logsMatch = path.match(/^\/api\/work\/(\d+)\/logs$/);
  if (request.method === 'GET' && logsMatch) {
    const taskId = Number(logsMatch[1]);
    const { results } = await env.DB.prepare(
      'SELECT * FROM work_task_logs WHERE task_id = ? ORDER BY created_at DESC LIMIT 50'
    )
      .bind(taskId)
      .all();
    return jsonResponse({ logs: results || [] }, 200, corsHeaders);
  }

  // POST /api/work/:id/action — 提交審查／核准／退回／展延審核
  const actionMatch = path.match(/^\/api\/work\/(\d+)\/action$/);
  if (request.method === 'POST' && actionMatch) {
    const taskId = Number(actionMatch[1]);
    const existing = await env.DB.prepare('SELECT * FROM work_tasks WHERE id = ?').bind(taskId).first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的工作事項' }, 404, corsHeaders);
    }

    const body = await request.json().catch(() => ({}));
    const action = String(body.action || '').trim();
    const note = String(body.note || '').trim().slice(0, 400);
    const now = new Date().toISOString();
    const members = await loadWorkMembersForNotify(env.DB);
    const sups = resolveSupervisorsForTask(members, mapTaskRow(existing), adminList);
    const ownerTargets = [existing.assignee_email, existing.deputy_email].filter(Boolean);
    const assigneeMember = (members || []).find(
      m => String(m.email || '').trim().toLowerCase() === String(existing.assignee_email || '').trim().toLowerCase()
    );
    const assigneeOrgLevel = VALID_ORG_LEVELS.includes(assigneeMember?.org_level)
      ? assigneeMember.org_level
      : 'engineer';

    if (action === 'submit') {
      if (existing.status !== 'in_progress') {
        return jsonResponse({ error: '目前狀態無法提交審查' }, 400, corsHeaders);
      }
      if (!canEditTask(workUser, existing)) {
        return jsonResponse({ error: 'Forbidden: 僅承辦人、代理人或負責主管可提交審查' }, 403, corsHeaders);
      }
      if (!existing.assignee_email || !existing.due_date) {
        return jsonResponse({ error: '尚未指派承辦人或未設定預計完成時間，無法提交審查' }, 400, corsHeaders);
      }
      const isDeputySubmit =
        existing.deputy_email &&
        workUser.email &&
        existing.deputy_email.toLowerCase() === workUser.email &&
        (existing.assignee_email || '').toLowerCase() !== workUser.email;
      const nextStatus = 'review_pe';
      await env.DB.prepare(
        'UPDATE work_tasks SET status = ?, submitted_at = ?, last_review_note = ?, updated_at = ? WHERE id = ?'
      )
        .bind(nextStatus, now, note || existing.last_review_note, now, taskId)
        .run();
      await insertLog(
        env.DB,
        taskId,
        isDeputySubmit ? '代理人提交審查' : '提交審查',
        workUser,
        note || (isDeputySubmit ? '由代理人代為提交主管審查' : '承辦已完成辦理，提交主管審查'),
        now
      );
      await dispatchInstantNotice(env, ctx, sups.pes.map(p => p.email), `🔵【待審查結案】#${taskId} ${existing.project_group}`, [
        `工作事項：${existing.title}`,
        `提交人：${workUser.displayName}`,
        note ? `備註：${note}` : '請進系統審查核定。'
      ]);
    } else if (action === 'approve') {
      if (!['review_pe', 'review_pm', 'review_manager'].includes(existing.status)) {
        return jsonResponse({ error: '此案件目前不在待審核狀態' }, 400, corsHeaders);
      }
      if (!canSupervisorAct(workUser, existing.status, existing)) {
        const msg = isTaskSelf(workUser, existing)
          ? 'Forbidden: 不可自行核准本人的工作'
          : 'Forbidden: 您的職階或負責範圍無權審核此案件';
        return jsonResponse({ error: msg }, 403, corsHeaders);
      }

      let nextStatus = 'closed';
      if (existing.status === 'review_pe' && existing.approval_level !== 'pe') {
        nextStatus = 'review_pm';
      } else if (existing.status === 'review_pm' && existing.approval_level === 'manager') {
        nextStatus = 'review_manager';
      }

      await env.DB.prepare(
        'UPDATE work_tasks SET status = ?, closed_at = ?, last_review_note = ?, updated_at = ? WHERE id = ?'
      )
        .bind(nextStatus, nextStatus === 'closed' ? now : existing.closed_at, note, now, taskId)
        .run();
      await insertLog(
        env.DB,
        taskId,
        nextStatus === 'closed' ? '核定結案' : '審查通過（續送上一層）',
        workUser,
        note || (nextStatus === 'closed' ? '同意結案' : `送至下一階段：${nextStatus}`),
        now
      );

      if (nextStatus === 'review_pm') {
        await dispatchInstantNotice(env, ctx, sups.pms.map(p => p.email), `🔵【待計畫經理審查】#${taskId} ${existing.project_group}`, [
          `工作事項：${existing.title}`,
          `前關審查：${workUser.displayName} 已通過`,
          note ? `意見：${note}` : '請進系統續審。'
        ]);
      } else if (nextStatus === 'review_manager') {
        await dispatchInstantNotice(env, ctx, sups.managers.map(p => p.email), `🔵【待副理核定結案】#${taskId} ${existing.project_group}`, [
          `工作事項：${existing.title}`,
          `前關審查：${workUser.displayName} 已通過`,
          note ? `意見：${note}` : '請進系統核定結案。'
        ]);
      } else {
        await dispatchInstantNotice(env, ctx, ownerTargets, `✅【已核定結案】#${taskId} ${existing.project_group}`, [
          `工作事項：${existing.title}`,
          `核定主管：${workUser.displayName}`,
          note ? `意見：${note}` : '恭喜完成，案件已結案！'
        ]);
      }
    } else if (action === 'reject') {
      if (!['review_pe', 'review_pm', 'review_manager'].includes(existing.status)) {
        return jsonResponse({ error: '此案件目前不在待審核狀態' }, 400, corsHeaders);
      }
      if (!canSupervisorAct(workUser, existing.status, existing)) {
        const msg = isTaskSelf(workUser, existing)
          ? 'Forbidden: 不可自行退回本人的工作'
          : 'Forbidden: 您的職階或負責範圍無權退回此案件';
        return jsonResponse({ error: msg }, 403, corsHeaders);
      }
      await env.DB.prepare(
        "UPDATE work_tasks SET status = 'in_progress', last_review_note = ?, updated_at = ? WHERE id = ?"
      )
        .bind(note || '請依主管意見修正後重新提交', now, taskId)
        .run();
      await insertLog(env.DB, taskId, '退回修正', workUser, note || '退回承辦修正', now);
      await dispatchInstantNotice(env, ctx, ownerTargets, `↩️【審查退回修正】#${taskId} ${existing.project_group}`, [
        `工作事項：${existing.title}`,
        `退回主管：${workUser.displayName}`,
        `意見：${note || '請依主管意見修正後重新提交'}`
      ]);
    } else if (action === 'approve_due') {
      if (existing.due_change_status !== 'pending' || !existing.pending_due_date) {
        return jsonResponse({ error: '此案件目前無待審核的期限變更申請' }, 400, corsHeaders);
      }
      if (!canSupervisorAct(workUser, 'due', existing, assigneeOrgLevel)) {
        const msg = isTaskSelf(workUser, existing)
          ? 'Forbidden: 不可自行核准本人的展延申請'
          : 'Forbidden: 僅負責此案的上一層主管可核准預計完成時間變更';
        return jsonResponse({ error: msg }, 403, corsHeaders);
      }
      const nextExtCount = Number(existing.extension_count || 0) + 1;
      await env.DB.prepare(
        "UPDATE work_tasks SET due_date = ?, pending_due_date = '', due_change_reason = '', due_change_status = '', extension_count = ?, updated_at = ? WHERE id = ?"
      )
        .bind(existing.pending_due_date, nextExtCount, now, taskId)
        .run();
      await insertLog(
        env.DB,
        taskId,
        '核准展延',
        workUser,
        `核准預計完成日由 ${formatRocDate(existing.due_date)} 展延至 ${formatRocDate(existing.pending_due_date)}（累計第 ${nextExtCount} 次）`,
        now
      );
      await dispatchInstantNotice(env, ctx, ownerTargets, `✅【展延申請已核准】#${taskId} ${existing.project_group}`, [
        `工作事項：${existing.title}`,
        `新預計完成日：${formatRocDate(existing.pending_due_date)}（原 ${formatRocDate(existing.due_date)}）`,
        `核准主管：${workUser.displayName}`
      ]);
    } else if (action === 'reject_due') {
      if (existing.due_change_status !== 'pending') {
        return jsonResponse({ error: '此案件目前無待審核的期限變更申請' }, 400, corsHeaders);
      }
      if (!canSupervisorAct(workUser, 'due', existing, assigneeOrgLevel)) {
        const msg = isTaskSelf(workUser, existing)
          ? 'Forbidden: 不可自行退回本人的展延申請'
          : 'Forbidden: 僅負責此案的上一層主管可退回展延申請';
        return jsonResponse({ error: msg }, 403, corsHeaders);
      }
      await env.DB.prepare(
        "UPDATE work_tasks SET pending_due_date = '', due_change_reason = '', due_change_status = '', last_review_note = ?, updated_at = ? WHERE id = ?"
      )
        .bind(note || '展延申請未核准，維持原預計完成時間', now, taskId)
        .run();
      await insertLog(env.DB, taskId, '退回展延', workUser, note || '維持原期限', now);
      await dispatchInstantNotice(env, ctx, ownerTargets, `↩️【展延申請未核准】#${taskId} ${existing.project_group}`, [
        `工作事項：${existing.title}`,
        `維持原期限：${formatRocDate(existing.due_date)}`,
        `審核主管：${workUser.displayName}`,
        note ? `意見：${note}` : ''
      ].filter(Boolean));
    } else {
      return jsonResponse({ error: '不支援的操作類型' }, 400, corsHeaders);
    }

    const updated = await env.DB.prepare('SELECT * FROM work_tasks WHERE id = ?').bind(taskId).first();
    return jsonResponse({ task: mapTaskRow(updated) }, 200, corsHeaders);
  }

  // PUT /api/work/:id — 修改工作內容（修改預計完成時間時自動走上一層主管核准）
  const idMatch = path.match(/^\/api\/work\/(\d+)$/);
  if (request.method === 'PUT' && idMatch) {
    const taskId = Number(idMatch[1]);
    const existing = await env.DB.prepare('SELECT * FROM work_tasks WHERE id = ?').bind(taskId).first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的工作事項' }, 404, corsHeaders);
    }
    if (!canEditTask(workUser, existing)) {
      return jsonResponse({ error: 'Forbidden: 僅承辦人、代理人或負責主管可修改此工作' }, 403, corsHeaders);
    }

    const body = await request.json();
    const canAssignOthers = workUser.isAdmin || workUser.orgLevel !== 'engineer';
    if (
      !canAssignOthers &&
      body.approvalLevel !== undefined &&
      VALID_APPROVAL_LEVELS.includes(body.approvalLevel) &&
      body.approvalLevel !== existing.approval_level
    ) {
      return jsonResponse({ error: 'Forbidden: 僅主管或管理員可調整結案審核層級' }, 403, corsHeaders);
    }

    const now = new Date().toISOString();
    const nextProject = body.projectGroup !== undefined ? String(body.projectGroup).trim().slice(0, 60) : existing.project_group;
    const nextSpecialty = body.specialty !== undefined ? String(body.specialty).trim().slice(0, 30) : existing.specialty;
    const nextSubsystem = body.subsystem !== undefined ? String(body.subsystem).trim().slice(0, 60) : existing.subsystem;
    const nextTitle = body.title !== undefined ? String(body.title).trim().slice(0, 200) : existing.title;
    const nextProgress = body.progressNote !== undefined ? String(body.progressNote).trim().slice(0, 1000) : existing.progress_note;
    const nextApprovalLevel =
      canAssignOthers && body.approvalLevel && VALID_APPROVAL_LEVELS.includes(body.approvalLevel)
        ? body.approvalLevel
        : existing.approval_level;

    const nextAssigneeEmail =
      canAssignOthers && body.assigneeEmail !== undefined
        ? String(body.assigneeEmail).trim().toLowerCase().slice(0, 100)
        : existing.assignee_email;
    const nextAssigneeName =
      canAssignOthers && body.assigneeName !== undefined
        ? String(body.assigneeName).trim().slice(0, 50)
        : existing.assignee_name;
    const nextDeputyEmail =
      body.deputyEmail !== undefined
        ? String(body.deputyEmail).trim().toLowerCase().slice(0, 100)
        : existing.deputy_email || '';
    const nextDeputyName =
      body.deputyName !== undefined
        ? String(body.deputyName).trim().slice(0, 50)
        : existing.deputy_name || '';

    let nextDueDate = existing.due_date;
    let nextPendingDue = existing.pending_due_date || '';
    let nextDueReason = existing.due_change_reason || '';
    let nextDueStatus = existing.due_change_status || '';
    let dueApprovalRequested = false;

    const requestedDue = body.dueDate !== undefined ? String(body.dueDate).trim().slice(0, 20) : existing.due_date;
    if (!existing.due_date && requestedDue) {
      // 尚未設定預計完成時間（如秘書先匯入待指派來文）：首次填寫直接生效，不須走展延簽核
      nextDueDate = requestedDue;
    } else if (existing.due_date && requestedDue && requestedDue !== existing.due_date) {
      if (workUser.isAdmin && body.forceDirectDueUpdate === true) {
        nextDueDate = requestedDue;
      } else {
        nextPendingDue = requestedDue;
        nextDueReason = String(body.dueChangeReason || '申請調整預計完成時間').trim().slice(0, 200);
        nextDueStatus = 'pending';
        dueApprovalRequested = true;
      }
    }

    if (nextAssigneeEmail && !nextDueDate) {
      return jsonResponse({ error: '指派承辦人時，請一併填寫預計完成時間' }, 400, corsHeaders);
    }

    await env.DB.prepare(
      `UPDATE work_tasks SET
        project_group = ?, specialty = ?, subsystem = ?, title = ?, progress_note = ?,
        assignee_email = ?, assignee_name = ?, deputy_email = ?, deputy_name = ?, approval_level = ?,
        due_date = ?, pending_due_date = ?, due_change_reason = ?, due_change_status = ?,
        updated_at = ?
      WHERE id = ?`
    )
      .bind(
        nextProject,
        nextSpecialty,
        nextSubsystem,
        nextTitle,
        nextProgress,
        nextAssigneeEmail,
        nextAssigneeName,
        nextDeputyEmail,
        nextDeputyName,
        nextApprovalLevel,
        nextDueDate,
        nextPendingDue,
        nextDueReason,
        nextDueStatus,
        now,
        taskId
      )
      .run();

    const isDeputyEdit =
      existing.deputy_email &&
      workUser.email &&
      existing.deputy_email.toLowerCase() === workUser.email &&
      (existing.assignee_email || '').toLowerCase() !== workUser.email;

    const changes = [];
    if (nextProgress !== (existing.progress_note || '')) {
      changes.push(`辦理情形：「${existing.progress_note || '（空白）'}」→「${nextProgress || '（空白）'}」`);
    }
    if (nextTitle !== (existing.title || '')) {
      changes.push(`工作事項：「${existing.title}」→「${nextTitle}」`);
    }
    if (nextProject !== (existing.project_group || '')) {
      changes.push(`計畫：${existing.project_group} → ${nextProject}`);
    }
    if (nextSpecialty !== (existing.specialty || '')) {
      changes.push(`專業：${existing.specialty} → ${nextSpecialty}`);
    }
    if (nextSubsystem !== (existing.subsystem || '')) {
      changes.push(`子系統：${existing.subsystem || '無'} → ${nextSubsystem || '無'}`);
    }
    if (nextAssigneeName !== (existing.assignee_name || '')) {
      changes.push(`承辦：${existing.assignee_name || '無'} → ${nextAssigneeName || '無'}`);
    }
    if (nextDeputyName !== (existing.deputy_name || '')) {
      changes.push(`代理人：${existing.deputy_name || '無'} → ${nextDeputyName || '無'}`);
    }
    if (nextApprovalLevel !== (existing.approval_level || '')) {
      const lvName = { pe: '計畫工程師', pm: '計畫經理', manager: '副理' };
      changes.push(`結案層級：${lvName[existing.approval_level] || existing.approval_level} → ${lvName[nextApprovalLevel] || nextApprovalLevel}`);
    }
    if (nextDueDate !== existing.due_date) {
      changes.push(existing.due_date ? `預計完成時間：${formatRocDate(existing.due_date)} → ${formatRocDate(nextDueDate)}` : `設定預計完成時間：${formatRocDate(nextDueDate)}`);
    }

    if (dueApprovalRequested) {
      const extra = changes.length > 0 ? `；同步更新：${changes.join('、')}` : '';
      await insertLog(
        env.DB,
        taskId,
        '申請展延期限',
        workUser,
        `申請將預計完成日由 ${formatRocDate(existing.due_date)} 改為 ${formatRocDate(requestedDue)}（原因：${nextDueReason}）${extra}`,
        now
      );
    } else {
      await insertLog(
        env.DB,
        taskId,
        isDeputyEdit ? '代理人更新辦理情形' : '更新工作內容',
        workUser,
        changes.length > 0 ? changes.join('；') : '儲存無異動',
        now
      );
    }

    const updated = await env.DB.prepare('SELECT * FROM work_tasks WHERE id = ?').bind(taskId).first();
    const updatedTask = mapTaskRow(updated);

    // 即時通知：改派承辦人／首次補填期限（依急件三階段分層通知） / 申請展延
    const assigneeChanged =
      nextAssigneeEmail &&
      nextAssigneeEmail !== String(existing.assignee_email || '').toLowerCase() &&
      nextAssigneeEmail !== workUser.email;
    const initialDueSet = !existing.due_date && Boolean(nextDueDate);
    if (nextAssigneeEmail && nextDueDate && (assigneeChanged || initialDueSet)) {
      const members = await loadWorkMembersForNotify(env.DB);
      const urgent = resolveUrgentTierRecipients(updatedTask, settings, members, adminList);
      if (urgent.stage >= 1) {
        const dueTxt =
          urgent.diffDays < 0
            ? `已逾期 ${Math.abs(urgent.diffDays)} 天`
            : urgent.diffDays === 0
              ? '今日到期'
              : `剩 ${urgent.diffDays} 天`;
        const subject =
          urgent.stage === 3
            ? `🚨【極急件通知】${taskId} ${nextProject}`
            : urgent.stage === 2
              ? `⚠️【急件通知】${taskId} ${nextProject}`
              : `📌【近到期工作】${taskId} ${nextProject}`;
        await dispatchInstantNotice(env, ctx, urgent.recipients, subject, [
          `工作事項：${nextTitle}`,
          `承辦人：${nextAssigneeName}${nextDeputyName ? `（代理：${nextDeputyName}）` : ''}`,
          `預計完成日：${formatRocDate(nextDueDate)}（${dueTxt}，已達階段 ${urgent.stage} 預警門檻）`,
          `指派／設定人：${workUser.displayName}`
        ]);
      } else if (assigneeChanged) {
        await dispatchInstantNotice(env, ctx, [nextAssigneeEmail, nextDeputyEmail].filter(Boolean), `📌【工作指派通知】${taskId} ${nextProject}`, [
          `工作事項：${nextTitle}`,
          `承辦人：${nextAssigneeName}${nextDeputyName ? `（代理：${nextDeputyName}）` : ''}`,
          `預計完成日：${formatRocDate(nextDueDate)}`,
          `指派主管：${workUser.displayName}`
        ]);
      }
    }
    if (dueApprovalRequested) {
      const members = await loadWorkMembersForNotify(env.DB);
      const sups = resolveSupervisorsForTask(members, updatedTask, adminList);
      let dueTargets = sups.pes.map(p => p.email);
      if (workUser.orgLevel === 'pe') dueTargets = sups.pms.map(p => p.email);
      else if (workUser.orgLevel === 'pm') dueTargets = sups.managers.map(p => p.email);
      if (dueTargets.length === 0) dueTargets = adminList;
      await dispatchInstantNotice(env, ctx, dueTargets, `⏱【待核准展延申請】#${taskId} ${nextProject}`, [
        `工作事項：${nextTitle}`,
        `原期限：${formatRocDate(existing.due_date)} → 申請改為：${formatRocDate(requestedDue)}`,
        `原因：${nextDueReason}`,
        `申請人：${workUser.displayName}`
      ]);
    }

    return jsonResponse({ task: updatedTask, dueApprovalRequested }, 200, corsHeaders);
  }

  // DELETE /api/work/:id — 負責此案之主管（計畫工程師以上）須填寫移除原因軟刪除歸檔；僅管理員加 ?permanent=true 可徹底永久刪除
  if (request.method === 'DELETE' && idMatch) {
    const taskId = Number(idMatch[1]);
    const existing = await env.DB.prepare('SELECT * FROM work_tasks WHERE id = ?').bind(taskId).first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的工作事項' }, 404, corsHeaders);
    }
    const isPermanent = url.searchParams.get('permanent') === 'true';
    if (isPermanent) {
      if (!workUser.isAdmin) {
        return jsonResponse({ error: 'Forbidden: 僅總控管理員可徹底永久刪除工作紀錄' }, 403, corsHeaders);
      }
      await env.DB.prepare('DELETE FROM work_task_logs WHERE task_id = ?').bind(taskId).run();
      await env.DB.prepare('DELETE FROM work_tasks WHERE id = ?').bind(taskId).run();
      return jsonResponse({ deleted: true, permanent: true, id: taskId }, 200, corsHeaders);
    }

    if (!workUser.isAdmin && !isSupervisorInTaskScope(workUser, existing)) {
      return jsonResponse(
        { error: 'Forbidden: 僅負責此案之計畫工程師以上主管或管理員可移除工作事項' },
        403,
        corsHeaders
      );
    }
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const reason = String(body.reason || '').trim();
    if (!VALID_CANCEL_REASONS.includes(reason)) {
      return jsonResponse({ error: '請選擇移除原因（免列管歸檔、誤繕或測試）' }, 400, corsHeaders);
    }
    const note = String(body.note || '').trim().slice(0, 300);
    const keepSource = reason === '免列管歸檔';
    const nextSourceSheetNo = keepSource ? (existing.source_sheet_no || '') : '';
    const nextSourceDocNo = keepSource ? (existing.source_doc_no || '') : '';
    const now = new Date().toISOString();
    const reviewNote = note ? `【${reason}】${note}` : `【${reason}】`;

    await env.DB.prepare(
      `UPDATE work_tasks
       SET status = 'cancelled', cancel_reason = ?, closed_at = ?,
           source_sheet_no = ?, source_doc_no = ?, last_review_note = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(reason, now, nextSourceSheetNo, nextSourceDocNo, reviewNote, now, taskId)
      .run();

    await insertLog(env.DB, taskId, 'cancel', workUser, reviewNote, now);
    const updated = await env.DB.prepare('SELECT * FROM work_tasks WHERE id = ?').bind(taskId).first();
    return jsonResponse(
      { deleted: true, cancelled: true, id: taskId, task: updated ? mapTaskRow(updated) : null },
      200,
      corsHeaders
    );
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
