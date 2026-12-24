/**
 * 控管計畫履約成本儀表板 (/api/projects) 與人員權限／組別管理 (/api/permissions)
 * - 角色權限隔離：
 *   * admin：檢視全部控管計畫＋全組加總、增刪計畫、同步 MIS 數據、管理人員權限與組別、同步通訊錄與 Zero Trust 大門名單
 *   * pm   ：僅能檢視與更新自己被指派的計畫（含書籤同步與手動更新，人數受本組總人數上限檢核）
 *   * user ：無法存取任何計畫或權限資料（403 Forbidden）
 */

import { handleProjectChatRequest } from './projects-chat.js';
import { resolveAppraisalAccess } from './appraisal.js';
import { todayIsoTw } from './roc-date.js';
import { createEmptyUserUsage, loadTokenUsageSummaries } from './usage.js';

const DEFAULT_ADMIN_EMAILS = ['derek.lu@ceci.com.tw'];
const DEFAULT_ACCESS_POLICY_NAME = '公文小老師允許名單';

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
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function toNum(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function getConfiguredAdmins(env) {
  const raw = env?.ADMIN_EMAILS || '';
  const list = raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  return new Set(list.length > 0 ? list : DEFAULT_ADMIN_EMAILS);
}

async function getUnitSettingsMap(db) {
  const { results } = await db.prepare('SELECT key, value FROM unit_settings').all();
  const map = {
    unit_name: '營運管理組',
    unit_headcount_limit: '52',
    br208_profit_cap_rate: '0.35',
    br208_base_profit_rate: '0.20',
    annual_profit_target: '0',
    directory_last_synced_at: '',
    projects_last_synced_at: ''
  };
  for (const row of results || []) {
    map[row.key] = row.value;
  }
  let unitMemberCount = 0;
  let onLeaveMemberCount = 0;
  let otherUnitMemberCount = 0;
  try {
    const countsRow = await db
      .prepare(
        `SELECT
           SUM(CASE WHEN is_in_unit = 1 AND COALESCE(is_on_leave, 0) = 0 THEN 1 ELSE 0 END) AS active_unit,
           SUM(CASE WHEN is_in_unit = 1 AND COALESCE(is_on_leave, 0) = 1 THEN 1 ELSE 0 END) AS leave_unit,
           SUM(CASE WHEN is_in_unit = 0 THEN 1 ELSE 0 END) AS other_unit
         FROM user_permissions`
      )
      .first();
    unitMemberCount = Number(countsRow?.active_unit || 0);
    onLeaveMemberCount = Number(countsRow?.leave_unit || 0);
    otherUnitMemberCount = Number(countsRow?.other_unit || 0);
  } catch {
    const unitCountRow = await db
      .prepare('SELECT COUNT(*) AS cnt FROM user_permissions WHERE is_in_unit = 1')
      .first();
    unitMemberCount = Number(unitCountRow?.cnt || 0);
  }

  return {
    unitName: map.unit_name,
    unitHeadcountLimit: Math.max(1, toNum(map.unit_headcount_limit, 52)),
    unitMemberCount,
    onLeaveMemberCount,
    otherUnitMemberCount,
    br208ProfitCapRate: 0.35,
    br208BaseProfitRate: 0.2,
    annualProfitTarget: Math.max(0, toNum(map.annual_profit_target, 0)),
    directoryLastSyncedAt: map.directory_last_synced_at || '',
    projectsLastSyncedAt: map.projects_last_synced_at || ''
  };
}

export function classifyEmpEmploymentType(empNo) {
  const s = String(empNo || '').trim();
  if (/^\d+$/.test(s)) return 'fullTime';
  if (/^[A-Za-z]{2}/.test(s)) return 'temp';
  return 'other';
}

async function getRosterEmploymentBreakdown(db) {
  const byProject = {};
  const total = { fullTime: 0, temp: 0, other: 0, total: 0 };
  const unassigned = { fullTime: 0, temp: 0, other: 0, total: 0 };
  try {
    const { results } = await db
      .prepare(
        'SELECT emp_no, primary_project FROM user_permissions WHERE is_in_unit = 1 AND COALESCE(is_on_leave, 0) = 0'
      )
      .all();
    for (const r of results || []) {
      const type = classifyEmpEmploymentType(r.emp_no);
      const projNo = String(r.primary_project || '').trim().toUpperCase();
      total[type] += 1;
      total.total += 1;
      if (!projNo) {
        unassigned[type] += 1;
        unassigned.total += 1;
      } else {
        if (!byProject[projNo]) {
          byProject[projNo] = { fullTime: 0, temp: 0, other: 0, total: 0 };
        }
        byProject[projNo][type] += 1;
        byProject[projNo].total += 1;
      }
    }
  } catch {
    // 忽略尚未執行 migration 0018/0019 之情況
  }
  return { byProject, unassigned, total };
}

async function getRosterHeadcountsByProject(db) {
  const counts = {};
  try {
    const { results } = await db
      .prepare(
        "SELECT primary_project, COUNT(*) AS cnt FROM user_permissions WHERE is_in_unit = 1 AND COALESCE(is_on_leave, 0) = 0 AND primary_project != '' GROUP BY primary_project"
      )
      .all();
    for (const r of results || []) {
      const no = String(r.primary_project || '').trim().toUpperCase();
      if (no) counts[no] = Number(r.cnt || 0);
    }
  } catch {
    // 忽略尚未執行 migration 0018/0019 之情況
  }
  return counts;
}

async function upsertUnitSetting(db, key, value, nowIso) {
  await db
    .prepare(
      `INSERT INTO unit_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, String(value), nowIso)
    .run();
}

/**
 * 自動將系統權限表中的所有信箱（加上管理員）同步至 Cloudflare Zero Trust Access Policy，
 * 讓網頁「權限」頁直接取代本機 allowed-emails.txt。
 */
async function syncCloudflareAccessAllowlist(env, db) {
  const token = (env?.CF_ACCESS_SYNC_TOKEN || '').trim();
  const accountId = (env?.CF_ACCOUNT_ID || '').trim();
  if (!token || !accountId) {
    return { synced: false, configured: false, reason: '尚未於 Worker Secrets 設定 CF_ACCESS_SYNC_TOKEN / CF_ACCOUNT_ID' };
  }

  try {
    let results = [];
    try {
      const q = await db.prepare('SELECT email FROM user_permissions WHERE COALESCE(is_on_leave, 0) = 0').all();
      results = q.results || [];
    } catch {
      const q = await db.prepare('SELECT email FROM user_permissions').all();
      results = q.results || [];
    }
    const emailSet = new Set(getConfiguredAdmins(env));
    for (const r of results) {
      const em = String(r.email || '').trim().toLowerCase();
      if (em) emailSet.add(em);
    }
    const allEmails = Array.from(emailSet).sort();
    if (allEmails.length === 0) {
      return { synced: false, configured: true, reason: '名單為空，略過同步' };
    }

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    let policyId = (env?.CF_ACCESS_POLICY_ID || '').trim();
    const policyName = (env?.CF_ACCESS_POLICY_NAME || DEFAULT_ACCESS_POLICY_NAME).trim();

    if (!policyId) {
      const listRes = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/access/policies`,
        { method: 'GET', headers }
      );
      if (!listRes.ok) {
        return { synced: false, configured: true, reason: `無法讀取 Access Policies (${listRes.status})` };
      }
      const listJson = await listRes.json();
      const matched = (listJson.result || []).find(p => p.name === policyName);
      if (!matched?.id) {
        return { synced: false, configured: true, reason: `找不到名稱為「${policyName}」的 Access Policy` };
      }
      policyId = matched.id;
    }

    const putRes = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/access/policies/${policyId}`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          name: policyName,
          decision: 'allow',
          include: allEmails.map(email => ({ email: { email } }))
        })
      }
    );

    if (!putRes.ok) {
      return { synced: false, configured: true, reason: `Zero Trust 更新失敗 (${putRes.status})` };
    }
    return { synced: true, configured: true, count: allEmails.length };
  } catch (err) {
    return { synced: false, configured: true, reason: err?.message || '同步異常' };
  }
}

async function resolveUserAccess(env, user) {
  const email = (user?.email || '').trim().toLowerCase();
  if (!email || email === 'anonymous') {
    return {
      email: '',
      role: 'user',
      isInUnit: false,
      canAccessWork: false,
      assignedProjects: [],
      canViewProjects: false,
      canManagePermissions: false
    };
  }

  const envAdmins = getConfiguredAdmins(env);
  let row = null;
  if (env.DB) {
    row = await env.DB.prepare(
      'SELECT email, emp_no, display_name, is_in_unit, can_access_work, role, assigned_projects FROM user_permissions WHERE email = ?'
    )
      .bind(email)
      .first();
  }

  const isEnvAdmin = envAdmins.has(email);
  const role = isEnvAdmin ? 'admin' : row?.role || 'user';
  const isInUnit = row ? Boolean(row.is_in_unit) : isEnvAdmin;
  const canAccessWork = Boolean(row?.can_access_work);
  const assignedProjects = Array.isArray(parseJsonSafe(row?.assigned_projects, []))
    ? parseJsonSafe(row?.assigned_projects, []).map(p => String(p).trim().toUpperCase()).filter(Boolean)
    : [];

  return {
    email,
    empNo: row?.emp_no || '',
    displayName: row?.display_name || '',
    role,
    isInUnit,
    canAccessWork,
    assignedProjects,
    canViewProjects: role === 'admin' || (role === 'pm' && assignedProjects.length > 0),
    canManagePermissions: role === 'admin'
  };
}

function mapProjectRow(row) {
  return {
    projNo: row.proj_no,
    projName: row.proj_name,
    clientName: row.client_name,
    pmName: row.pm_name,
    pmEmail: row.pm_email,
    status: row.status,
    dataYm: row.data_ym,
    headcount: toNum(row.headcount),
    deptServiceFee: toNum(row.dept_service_fee),
    budgetAmount: toNum(row.budget_amount),
    actualProgress: toNum(row.actual_progress),
    plannedProgress: toNum(row.planned_progress),
    prevYearCumRecognized: toNum(row.prev_year_cum_recognized),
    cumActualCost: toNum(row.cum_actual_cost),
    prevYearCumCost: toNum(row.prev_year_cum_cost),
    outsourcingPayable: toNum(row.outsourcing_payable),
    cumBilledAmount: toNum(row.cum_billed_amount),
    cumCollectedAmount: toNum(row.cum_collected_amount),
    costSalary: toNum(row.cost_salary),
    costSupport: toNum(row.cost_support),
    costIndirect: toNum(row.cost_indirect),
    outsourcingEstSettlement: toNum(row.outsourcing_est_settlement),
    outsourcingPaid: toNum(row.outsourcing_paid),
    outsourcingEst03: toNum(row.outsourcing_est_03),
    outsourcingPaid03: toNum(row.outsourcing_paid_03),
    outsourcingEst08: toNum(row.outsourcing_est_08),
    outsourcingPaid08: toNum(row.outsourcing_paid_08),
    prevYearSameMonthProfit: toNum(row.prev_year_same_month_profit),
    prevYearSameMonthYm: row.prev_year_same_month_ym || '',
    customRecognizedProgress:
      row.custom_recognized_progress !== null && row.custom_recognized_progress !== undefined
        ? toNum(row.custom_recognized_progress)
        : null,
    notes: row.notes || '',
    updatedBy: row.updated_by || '',
    updatedAt: row.updated_at || ''
  };
}

async function checkHeadcountCap(db, targetProjNo, newHeadcount, unitLimit) {
  if (newHeadcount < 0) {
    return { ok: false, error: '計畫人數不可小於 0' };
  }
  const { results } = await db
    .prepare("SELECT proj_no, headcount FROM managed_projects WHERE status = 'active'")
    .all();

  let otherSum = 0;
  for (const r of results || []) {
    if (r.proj_no !== targetProjNo) {
      otherSum += toNum(r.headcount);
    }
  }
  const projectedTotal = Math.round((otherSum + newHeadcount) * 100) / 100;
  if (projectedTotal > unitLimit) {
    return {
      ok: false,
      error: `填報人數超出本組（營運管理組）總人數上限！本組上限為 ${unitLimit} 人，其他進行中計畫已佔 ${otherSum} 人，本次填報後總計將達 ${projectedTotal} 人。`
    };
  }
  return { ok: true, projectedTotal };
}

const ROC_YM_REGEX = /^\d{3}\/\d{2}$/;

function mapSnapshotRow(row) {
  return {
    projNo: row.proj_no,
    dataYm: row.data_ym,
    deptServiceFee: toNum(row.dept_service_fee),
    budgetAmount: toNum(row.budget_amount),
    actualProgress: toNum(row.actual_progress),
    recognizedProgress: toNum(row.recognized_progress),
    costProgress: toNum(row.cost_progress),
    cumRecognizedAmount: toNum(row.cum_recognized_amount),
    cumActualCost: toNum(row.cum_actual_cost),
    outsourcingPayable: toNum(row.outsourcing_payable),
    cumBilledAmount: toNum(row.cum_billed_amount),
    cumCollectedAmount: toNum(row.cum_collected_amount),
    costSalary: toNum(row.cost_salary),
    costSupport: toNum(row.cost_support),
    costIndirect: toNum(row.cost_indirect),
    source: row.source || 'sync',
    updatedAt: row.updated_at || ''
  };
}

async function loadProjectSnapshotsMap(db, projNos) {
  const map = new Map();
  if (!db || !Array.isArray(projNos) || projNos.length === 0) return map;

  try {
    const placeholders = projNos.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `SELECT * FROM project_monthly_snapshots
         WHERE proj_no IN (${placeholders})
         ORDER BY proj_no ASC, data_ym DESC`
      )
      .bind(...projNos)
      .all();

    for (const row of results || []) {
      const snap = mapSnapshotRow(row);
      if (
        snap.source === 'progress_view' &&
        snap.actualProgress === 0 &&
        snap.recognizedProgress === 0 &&
        snap.costProgress === 0
      ) {
        continue;
      }
      const no = String(row.proj_no || '').toUpperCase();
      if (!map.has(no)) map.set(no, []);
      const list = map.get(no);
      if (list.length < 24) list.push(snap);
    }
  } catch {
    return map;
  }

  return map;
}

async function upsertProjectMonthlySnapshot(db, snap) {
  const dataYm = String(snap?.dataYm || '').trim();
  if (!db || !snap?.projNo || !ROC_YM_REGEX.test(dataYm)) return;

  const isPartial = snap.source === 'progress_view';
  const now = snap.updatedAt || new Date().toISOString();

  try {
    if (isPartial) {
      await db
        .prepare(
          `INSERT INTO project_monthly_snapshots (
            proj_no, data_ym, dept_service_fee, budget_amount,
            actual_progress, recognized_progress, cost_progress, cum_recognized_amount,
            source, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'progress_view', ?)
          ON CONFLICT(proj_no, data_ym) DO UPDATE SET
            dept_service_fee = CASE WHEN excluded.dept_service_fee > 0 THEN excluded.dept_service_fee ELSE project_monthly_snapshots.dept_service_fee END,
            budget_amount = CASE WHEN excluded.budget_amount > 0 THEN excluded.budget_amount ELSE project_monthly_snapshots.budget_amount END,
            actual_progress = excluded.actual_progress,
            recognized_progress = excluded.recognized_progress,
            cost_progress = excluded.cost_progress,
            cum_recognized_amount = excluded.cum_recognized_amount,
            updated_at = excluded.updated_at`
        )
        .bind(
          snap.projNo,
          dataYm,
          toNum(snap.deptServiceFee),
          toNum(snap.budgetAmount),
          toNum(snap.actualProgress),
          toNum(snap.recognizedProgress),
          toNum(snap.costProgress),
          toNum(snap.cumRecognizedAmount),
          now
        )
        .run();
      return;
    }

    await db
      .prepare(
        `INSERT INTO project_monthly_snapshots (
          proj_no, data_ym, dept_service_fee, budget_amount,
          actual_progress, recognized_progress, cost_progress, cum_recognized_amount,
          cum_actual_cost, outsourcing_payable, cum_billed_amount, cum_collected_amount,
          cost_salary, cost_support, cost_indirect, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(proj_no, data_ym) DO UPDATE SET
          dept_service_fee = excluded.dept_service_fee,
          budget_amount = excluded.budget_amount,
          actual_progress = excluded.actual_progress,
          recognized_progress = excluded.recognized_progress,
          cost_progress = excluded.cost_progress,
          cum_recognized_amount = excluded.cum_recognized_amount,
          cum_actual_cost = excluded.cum_actual_cost,
          outsourcing_payable = excluded.outsourcing_payable,
          cum_billed_amount = excluded.cum_billed_amount,
          cum_collected_amount = excluded.cum_collected_amount,
          cost_salary = excluded.cost_salary,
          cost_support = excluded.cost_support,
          cost_indirect = excluded.cost_indirect,
          source = excluded.source,
          updated_at = excluded.updated_at`
      )
      .bind(
        snap.projNo,
        dataYm,
        toNum(snap.deptServiceFee),
        toNum(snap.budgetAmount),
        toNum(snap.actualProgress),
        toNum(snap.recognizedProgress),
        toNum(snap.costProgress),
        toNum(snap.cumRecognizedAmount),
        toNum(snap.cumActualCost),
        toNum(snap.outsourcingPayable),
        toNum(snap.cumBilledAmount),
        toNum(snap.cumCollectedAmount),
        toNum(snap.costSalary),
        toNum(snap.costSupport),
        toNum(snap.costIndirect),
        snap.source || 'sync',
        now
      )
      .run();
  } catch {
    // 遷移尚未套用或單筆失敗時不中斷主同步流程
  }
}

export async function handleProjectsRequest(request, env, corsHeaders, user, ctx = null) {
  if (!env.DB) {
    return jsonResponse(
      { error: 'D1 database not configured', code: 'D1_NOT_CONFIGURED' },
      503,
      corsHeaders
    );
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const access = await resolveUserAccess(env, user);

  // GET /api/projects/me — 供前端判斷是否顯示「工作」、「計畫」、「考核」與「權限」分頁
  if (request.method === 'GET' && path === '/api/projects/me') {
    const [settings, appraisalAccess] = await Promise.all([
      getUnitSettingsMap(env.DB),
      resolveAppraisalAccess(env, user)
    ]);
    const canViewWork = access.role === 'admin' || access.isInUnit || access.canAccessWork;
    return jsonResponse(
      {
        email: access.email,
        displayName: access.displayName,
        role: access.role,
        isInUnit: access.isInUnit,
        assignedProjects: access.assignedProjects,
        canViewProjects: access.canViewProjects,
        canManagePermissions: access.canManagePermissions,
        canViewWork,
        canViewAppraisal: Boolean(appraisalAccess?.canViewAppraisal),
        appraisalRole: appraisalAccess?.role || 'none',
        appraisalProjects: appraisalAccess?.scopedProjects || [],
        settings
      },
      200,
      corsHeaders
    );
  }

  if (!access.canViewProjects) {
    return jsonResponse(
      { error: 'Forbidden: 您尚未獲得「計畫」履約控管頁面存取權限。' },
      403,
      corsHeaders
    );
  }

  const settings = await getUnitSettingsMap(env.DB);

  // GET /api/projects/targets — 供 Chrome 書籤動態查詢最新欲同步的計畫編號清單（新增計畫免重裝書籤）
  if (request.method === 'GET' && path === '/api/projects/targets') {
    const { results } = await env.DB.prepare(
      "SELECT proj_no FROM managed_projects WHERE status = 'active' ORDER BY proj_no ASC"
    ).all();
    let targets = (results || []).map(r => r.proj_no);
    if (access.role !== 'admin') {
      const allowedSet = new Set(access.assignedProjects);
      targets = targets.filter(no => allowedSet.has(no));
    }
    return jsonResponse({ targets, role: access.role }, 200, corsHeaders);
  }

  // GET /api/projects — 依角色回傳全部或僅指派計畫
  if (request.method === 'GET' && path === '/api/projects') {
    const includeArchived = url.searchParams.get('includeArchived') === 'true';
    const sql = includeArchived
      ? 'SELECT * FROM managed_projects ORDER BY status ASC, proj_no ASC'
      : "SELECT * FROM managed_projects WHERE status = 'active' ORDER BY proj_no ASC";
    const { results } = await env.DB.prepare(sql).all();
    let projects = (results || []).map(mapProjectRow);

    const activeRows = await env.DB.prepare(
      "SELECT proj_no, headcount FROM managed_projects WHERE status = 'active'"
    ).all();
    const usedHeadcount = (activeRows.results || []).reduce((acc, r) => acc + toNum(r.headcount), 0);

    if (access.role !== 'admin') {
      const allowedSet = new Set(access.assignedProjects);
      projects = projects.filter(p => allowedSet.has(p.projNo));
    }

    const snapshotsMap = await loadProjectSnapshotsMap(
      env.DB,
      projects.map(p => p.projNo)
    );
    projects = projects.map(p => ({
      ...p,
      monthlySnapshots: snapshotsMap.get(String(p.projNo || '').toUpperCase()) || []
    }));

    const unitMembersRes = await env.DB.prepare(
      'SELECT emp_no, display_name, email FROM user_permissions WHERE is_in_unit = 1 AND COALESCE(is_on_leave, 0) = 0 ORDER BY emp_no ASC, display_name ASC'
    ).all();
    const unitMembers = (unitMembersRes.results || []).map(m => ({
      empNo: m.emp_no || '',
      displayName: m.display_name || '',
      email: m.email || ''
    }));
    const rosterHeadcounts = await getRosterHeadcountsByProject(env.DB);
    const rosterEmploymentBreakdown = await getRosterEmploymentBreakdown(env.DB);

    return jsonResponse(
      {
        role: access.role,
        projects,
        settings,
        usedHeadcount: Math.round(usedHeadcount * 100) / 100,
        unitMembers,
        rosterHeadcounts,
        rosterEmploymentBreakdown
      },
      200,
      corsHeaders
    );
  }

  // POST /api/projects/apply-roster-headcounts — 依「權限」名單主要歸屬計畫人數一鍵帶入計畫人數（僅限管理員）
  if (request.method === 'POST' && path === '/api/projects/apply-roster-headcounts') {
    if (access.role !== 'admin') {
      return jsonResponse({ error: 'Forbidden: 僅管理員可批次帶入計畫人數' }, 403, corsHeaders);
    }
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const targetProjNo = body.projNo ? String(body.projNo).trim().toUpperCase() : '';
    const rosterHeadcounts = await getRosterHeadcountsByProject(env.DB);
    const { results: activeProjRows } = await env.DB.prepare(
      "SELECT proj_no, headcount FROM managed_projects WHERE status = 'active' ORDER BY proj_no ASC"
    ).all();
    const activeProjs = activeProjRows || [];
    const nextHeadcounts = new Map();
    const updatedProjects = [];

    for (const p of activeProjs) {
      const no = String(p.proj_no || '').toUpperCase();
      const cur = toNum(p.headcount);
      const rosterCnt = toNum(rosterHeadcounts[no], 0);
      if (targetProjNo) {
        if (no === targetProjNo) {
          nextHeadcounts.set(no, rosterCnt);
          updatedProjects.push({ projNo: no, headcount: rosterCnt });
        } else {
          nextHeadcounts.set(no, cur);
        }
      } else if (rosterCnt > 0) {
        nextHeadcounts.set(no, rosterCnt);
        updatedProjects.push({ projNo: no, headcount: rosterCnt });
      } else {
        nextHeadcounts.set(no, cur);
      }
    }

    if (targetProjNo && !nextHeadcounts.has(targetProjNo)) {
      return jsonResponse({ error: `找不到進行中計畫 ${targetProjNo}` }, 404, corsHeaders);
    }

    let projectedTotal = 0;
    for (const v of nextHeadcounts.values()) projectedTotal += v;
    projectedTotal = Math.round(projectedTotal * 100) / 100;
    if (projectedTotal > settings.unitHeadcountLimit) {
      return jsonResponse(
        {
          error: `帶入後進行中計畫總人數（${projectedTotal} 人）超過本組總人數上限（${settings.unitHeadcountLimit} 人），請先調整重複或兼辦計畫人數`
        },
        400,
        corsHeaders
      );
    }

    const now = new Date().toISOString();
    for (const item of updatedProjects) {
      await env.DB.prepare(
        'UPDATE managed_projects SET headcount = ?, updated_by = ?, updated_at = ? WHERE proj_no = ?'
      )
        .bind(item.headcount, access.email, now, item.projNo)
        .run();
    }

    return jsonResponse(
      {
        updatedCount: updatedProjects.length,
        updatedProjects,
        rosterHeadcounts,
        usedHeadcount: projectedTotal
      },
      200,
      corsHeaders
    );
  }

  // POST /api/projects — 新增控管計畫（只需輸入計畫編號即可建立，其餘待 MIS 書籤自動帶出）
  if (request.method === 'POST' && path === '/api/projects') {
    if (access.role !== 'admin') {
      return jsonResponse({ error: 'Forbidden: 僅管理員可新增控管計畫' }, 403, corsHeaders);
    }
    const body = await request.json();
    const projNo = String(body.projNo || '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,20}$/.test(projNo)) {
      return jsonResponse({ error: '計畫編號格式不正確（請輸入 3~20 碼英數字，例：14124）' }, 400, corsHeaders);
    }

    const headcount = toNum(body.headcount, 0);
    const capCheck = await checkHeadcountCap(env.DB, projNo, headcount, settings.unitHeadcountLimit);
    if (!capCheck.ok) {
      return jsonResponse({ error: capCheck.error }, 400, corsHeaders);
    }

    const now = new Date().toISOString();
    const projName = String(body.projName || '').trim().slice(0, 150) || `待 MIS 同步（${projNo}）`;

    await env.DB.prepare(
      `INSERT INTO managed_projects
        (proj_no, proj_name, client_name, pm_name, pm_email, status, data_ym, headcount, dept_service_fee, notes, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(proj_no) DO UPDATE SET
         proj_name = CASE WHEN excluded.proj_name LIKE '待 MIS 同步%' AND managed_projects.proj_name != '' THEN managed_projects.proj_name ELSE excluded.proj_name END,
         status = 'active',
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
      .bind(
        projNo,
        projName,
        String(body.clientName || '').trim().slice(0, 100),
        String(body.pmName || '').trim().slice(0, 40),
        String(body.pmEmail || '').trim().toLowerCase().slice(0, 100),
        String(body.dataYm || '').trim().slice(0, 20),
        headcount,
        toNum(body.deptServiceFee, 0),
        String(body.notes || '').trim().slice(0, 500),
        access.email,
        now
      )
      .run();

    const saved = await env.DB.prepare('SELECT * FROM managed_projects WHERE proj_no = ?')
      .bind(projNo)
      .first();
    return jsonResponse({ project: mapProjectRow(saved) }, 201, corsHeaders);
  }

  // POST /api/projects/chat — 權限隔離之計畫執行 AI 問答端點
  if (request.method === 'POST' && path === '/api/projects/chat') {
    const { results: allRows } = await env.DB.prepare(
      'SELECT * FROM managed_projects ORDER BY status ASC, proj_no ASC'
    ).all();
    const allProjects = (allRows || []).map(mapProjectRow);
    const activeHeadcount = allProjects
      .filter(p => p.status === 'active')
      .reduce((acc, p) => acc + toNum(p.headcount), 0);
    const allowedNos =
      access.role === 'admin'
        ? allProjects.map(p => p.projNo)
        : allProjects
            .filter(p => access.assignedProjects.includes(String(p.projNo || '').toUpperCase()))
            .map(p => p.projNo);
    const snapshotsMap = await loadProjectSnapshotsMap(env.DB, allowedNos);

    return await handleProjectChatRequest(request, env, corsHeaders, access, settings, ctx, {
      allProjects,
      snapshotsMap,
      usedHeadcount: activeHeadcount
    });
  }

  // PUT /api/projects/target — 僅管理員可設定全組年度達成值總目標
  if (request.method === 'PUT' && path === '/api/projects/target') {
    if (access.role !== 'admin') {
      return jsonResponse({ error: 'Forbidden: 僅管理員可設定年度達成值目標' }, 403, corsHeaders);
    }
    const body = await request.json();
    const targetVal = Math.max(0, Math.round(toNum(body.annualProfitTarget, 0)));
    const now = new Date().toISOString();
    await upsertUnitSetting(env.DB, 'annual_profit_target', targetVal, now);
    const updatedSettings = await getUnitSettingsMap(env.DB);
    return jsonResponse({ settings: updatedSettings }, 200, corsHeaders);
  }

  // POST /api/projects/sync — Chrome 書籤批次同步 MIS 數據（管理員可同步全部；計畫主辦僅同步其負責計畫）
  if (request.method === 'POST' && path === '/api/projects/sync') {
    const body = await request.json();
    const list = Array.isArray(body.projects) ? body.projects : [];
    if (list.length === 0) {
      return jsonResponse({ error: '未提供欲同步的計畫資料' }, 400, corsHeaders);
    }

    const allowedSet = access.role === 'admin' ? null : new Set(access.assignedProjects);
    const now = new Date().toISOString();
    const synced = [];

    for (const item of list) {
      const projNo = String(item.projNo || '').trim().toUpperCase();
      if (!/^[A-Z0-9_-]{3,20}$/.test(projNo)) continue;
      if (allowedSet && !allowedSet.has(projNo)) continue;

      const existing = await env.DB.prepare('SELECT * FROM managed_projects WHERE proj_no = ?')
        .bind(projNo)
        .first();

      const pickStr = (val, oldVal) =>
        val !== undefined && val !== null && String(val).trim() !== '' ? String(val).trim() : oldVal || '';
      const pickNum = (val, oldVal) =>
        val !== undefined && val !== null && Number.isFinite(Number(val)) ? Number(val) : toNum(oldVal);

      const pickPosNum = (val, oldVal) =>
        val !== undefined && val !== null && Number.isFinite(Number(val)) && Number(val) > 0
          ? Number(val)
          : toNum(oldVal);

      await env.DB.prepare(
        `INSERT INTO managed_projects (
          proj_no, proj_name, client_name, pm_name, pm_email, status, data_ym,
          headcount, dept_service_fee, budget_amount, actual_progress, planned_progress,
          prev_year_cum_recognized, cum_actual_cost, prev_year_cum_cost, outsourcing_payable,
          cum_billed_amount, cum_collected_amount, cost_salary, cost_support, cost_indirect,
          outsourcing_est_settlement, outsourcing_paid,
          outsourcing_est_03, outsourcing_paid_03, outsourcing_est_08, outsourcing_paid_08,
          prev_year_same_month_profit, prev_year_same_month_ym,
          custom_recognized_progress, notes, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(proj_no) DO UPDATE SET
          proj_name = excluded.proj_name,
          client_name = excluded.client_name,
          pm_name = excluded.pm_name,
          data_ym = excluded.data_ym,
          dept_service_fee = excluded.dept_service_fee,
          budget_amount = excluded.budget_amount,
          actual_progress = excluded.actual_progress,
          planned_progress = excluded.planned_progress,
          prev_year_cum_recognized = excluded.prev_year_cum_recognized,
          cum_actual_cost = excluded.cum_actual_cost,
          prev_year_cum_cost = excluded.prev_year_cum_cost,
          outsourcing_payable = excluded.outsourcing_payable,
          cum_billed_amount = excluded.cum_billed_amount,
          cum_collected_amount = excluded.cum_collected_amount,
          cost_salary = excluded.cost_salary,
          cost_support = excluded.cost_support,
          cost_indirect = excluded.cost_indirect,
          outsourcing_est_settlement = excluded.outsourcing_est_settlement,
          outsourcing_paid = excluded.outsourcing_paid,
          outsourcing_est_03 = excluded.outsourcing_est_03,
          outsourcing_paid_03 = excluded.outsourcing_paid_03,
          outsourcing_est_08 = excluded.outsourcing_est_08,
          outsourcing_paid_08 = excluded.outsourcing_paid_08,
          prev_year_same_month_profit = excluded.prev_year_same_month_profit,
          prev_year_same_month_ym = excluded.prev_year_same_month_ym,
          custom_recognized_progress = COALESCE(excluded.custom_recognized_progress, managed_projects.custom_recognized_progress),
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`
      )
        .bind(
          projNo,
          pickStr(item.projName, existing?.proj_name).slice(0, 150),
          pickStr(item.clientName, existing?.client_name).slice(0, 100),
          pickStr(item.pmName, existing?.pm_name).slice(0, 40),
          pickStr(item.pmEmail, existing?.pm_email).slice(0, 100),
          existing?.status || 'active',
          pickStr(item.dataYm, existing?.data_ym).slice(0, 20),
          toNum(existing?.headcount, 0),
          pickNum(item.deptServiceFee, existing?.dept_service_fee),
          pickNum(item.budgetAmount, existing?.budget_amount),
          pickNum(item.actualProgress, existing?.actual_progress),
          pickNum(item.plannedProgress, existing?.planned_progress),
          pickPosNum(item.prevYearCumRecognized, existing?.prev_year_cum_recognized),
          pickNum(item.cumActualCost, existing?.cum_actual_cost),
          pickPosNum(item.prevYearCumCost, existing?.prev_year_cum_cost),
          pickNum(item.outsourcingPayable, existing?.outsourcing_payable),
          pickNum(item.cumBilledAmount, existing?.cum_billed_amount),
          pickNum(item.cumCollectedAmount, existing?.cum_collected_amount),
          pickNum(item.costSalary, existing?.cost_salary),
          pickNum(item.costSupport, existing?.cost_support),
          pickNum(item.costIndirect, existing?.cost_indirect),
          pickNum(item.outsourcingEstSettlement, existing?.outsourcing_est_settlement),
          pickNum(item.outsourcingPaid, existing?.outsourcing_paid),
          pickNum(item.outsourcingEst03, existing?.outsourcing_est_03),
          pickNum(item.outsourcingPaid03, existing?.outsourcing_paid_03),
          pickNum(item.outsourcingEst08, existing?.outsourcing_est_08),
          pickNum(item.outsourcingPaid08, existing?.outsourcing_paid_08),
          pickNum(item.prevYearSameMonthProfit, existing?.prev_year_same_month_profit),
          pickStr(item.prevYearSameMonthYm, existing?.prev_year_same_month_ym).slice(0, 20),
          item.customRecognizedProgress !== undefined &&
            item.customRecognizedProgress !== null &&
            Number.isFinite(Number(item.customRecognizedProgress)) &&
            Number(item.customRecognizedProgress) > 0
            ? Math.max(0, Math.min(1, Number(item.customRecognizedProgress)))
            : existing?.custom_recognized_progress ?? null,
          existing?.notes || '',
          access.email,
          now
        )
        .run();

      const mergedProj = await env.DB.prepare('SELECT * FROM managed_projects WHERE proj_no = ?')
        .bind(projNo)
        .first();
      const mergedFee = toNum(mergedProj?.dept_service_fee);
      const mergedBudget = toNum(mergedProj?.budget_amount) || mergedFee;
      const maxActualYm = ROC_YM_REGEX.test(String(mergedProj?.data_ym || '').trim())
        ? String(mergedProj.data_ym).trim()
        : '';

      // 清理先前誤存之未來空白月份（progress_view）
      try {
        if (maxActualYm) {
          await env.DB.prepare(
            "DELETE FROM project_monthly_snapshots WHERE proj_no = ? AND source = 'progress_view' AND data_ym > ?"
          )
            .bind(projNo, maxActualYm)
            .run();
        } else {
          await env.DB.prepare(
            "DELETE FROM project_monthly_snapshots WHERE proj_no = ? AND source = 'progress_view'"
          )
            .bind(projNo)
            .run();
        }
      } catch {
        // 忽略尚未建立快照表之情況
      }

      let curHistoryEntry = null;
      if (Array.isArray(item.monthlyHistory)) {
        const validHistory = item.monthlyHistory
          .filter(h => {
            if (!h) return false;
            const ym = String(h.ym || '').trim();
            if (!ROC_YM_REGEX.test(ym)) return false;
            if (maxActualYm && ym > maxActualYm) return false;
            return toNum(h.recPct) > 0 || toNum(h.actPct) > 0 || toNum(h.costPct) > 0;
          })
          .sort((a, b) => String(b.ym).localeCompare(String(a.ym)))
          .slice(0, 24);
        curHistoryEntry = validHistory.find(h => String(h.ym).trim() === maxActualYm) || null;
        for (const h of validHistory) {
          const recPct = Math.max(0, Math.min(1, toNum(h.recPct) / 100));
          const actPct = Math.max(0, Math.min(1, toNum(h.actPct) / 100));
          const costPct = Math.max(0, Math.min(1, toNum(h.costPct) / 100));
          const feeRef = toNum(h.fee) > 0 ? toNum(h.fee) : mergedFee;
          await upsertProjectMonthlySnapshot(env.DB, {
            projNo,
            dataYm: String(h.ym).trim(),
            deptServiceFee: feeRef,
            budgetAmount: mergedBudget,
            actualProgress: actPct,
            recognizedProgress: recPct,
            costProgress: costPct,
            cumRecognizedAmount: Math.round(feeRef * recPct),
            source: 'progress_view',
            updatedAt: now
          });
        }
      }
      if (mergedProj && maxActualYm) {
        const recProg =
          mergedProj.custom_recognized_progress !== null && mergedProj.custom_recognized_progress !== undefined
            ? toNum(mergedProj.custom_recognized_progress)
            : toNum(mergedProj.actual_progress);
        const cumCostTotal = toNum(mergedProj.cum_actual_cost) + toNum(mergedProj.outsourcing_payable);
        const curCostProg =
          curHistoryEntry && toNum(curHistoryEntry.costPct) > 0
            ? Math.max(0, Math.min(1, toNum(curHistoryEntry.costPct) / 100))
            : mergedBudget > 0
              ? cumCostTotal / mergedBudget
              : 0;
        await upsertProjectMonthlySnapshot(env.DB, {
          projNo,
          dataYm: maxActualYm,
          deptServiceFee: mergedFee,
          budgetAmount: mergedBudget,
          actualProgress: toNum(mergedProj.actual_progress),
          recognizedProgress: recProg,
          costProgress: curCostProg,
          cumRecognizedAmount: Math.round(mergedFee * recProg),
          cumActualCost: toNum(mergedProj.cum_actual_cost),
          outsourcingPayable: toNum(mergedProj.outsourcing_payable),
          cumBilledAmount: toNum(mergedProj.cum_billed_amount),
          cumCollectedAmount: toNum(mergedProj.cum_collected_amount),
          costSalary: toNum(mergedProj.cost_salary),
          costSupport: toNum(mergedProj.cost_support),
          costIndirect: toNum(mergedProj.cost_indirect),
          source: 'sync',
          updatedAt: now
        });
      }

      synced.push(projNo);
    }

    if (synced.length > 0) {
      await upsertUnitSetting(env.DB, 'projects_last_synced_at', now, now);
    }

    return jsonResponse({ synced, count: synced.length, updatedAt: now }, 200, corsHeaders);
  }

  // PUT /api/projects/:projNo — 更新單一計畫（僅限管理員手動修改）
  const projMatch = path.match(/^\/api\/projects\/([A-Za-z0-9_-]{3,20})$/);
  if (request.method === 'PUT' && projMatch) {
    if (access.role !== 'admin') {
      return jsonResponse({ error: 'Forbidden: 僅管理員可修改計畫數據' }, 403, corsHeaders);
    }
    const projNo = projMatch[1].toUpperCase();
    const existing = await env.DB.prepare('SELECT * FROM managed_projects WHERE proj_no = ?')
      .bind(projNo)
      .first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的控管計畫' }, 404, corsHeaders);
    }

    const body = await request.json();
    const nextHeadcount =
      body.headcount !== undefined ? toNum(body.headcount, existing.headcount) : toNum(existing.headcount);
    const nextStatus =
      access.role === 'admin' && (body.status === 'active' || body.status === 'archived')
        ? body.status
        : existing.status;

    if (nextStatus === 'active') {
      const capCheck = await checkHeadcountCap(env.DB, projNo, nextHeadcount, settings.unitHeadcountLimit);
      if (!capCheck.ok) {
        return jsonResponse({ error: capCheck.error }, 400, corsHeaders);
      }
    }

    const now = new Date().toISOString();

    const nextCustomProg =
      body.customRecognizedProgress === null || body.customRecognizedProgress === ''
        ? null
        : body.customRecognizedProgress !== undefined
          ? Math.max(0, Math.min(1, toNum(body.customRecognizedProgress)))
          : existing.custom_recognized_progress;

    const nextPmEmail =
      body.pmEmail !== undefined ? String(body.pmEmail).trim().toLowerCase().slice(0, 100) : existing.pm_email;

    await env.DB.prepare(
      `UPDATE managed_projects SET
        proj_name = ?, client_name = ?, pm_name = ?, pm_email = ?, status = ?, data_ym = ?,
        headcount = ?, dept_service_fee = ?, budget_amount = ?, actual_progress = ?, planned_progress = ?,
        prev_year_cum_recognized = ?, cum_actual_cost = ?, prev_year_cum_cost = ?, outsourcing_payable = ?,
        cum_billed_amount = ?, cum_collected_amount = ?, cost_salary = ?, cost_support = ?, cost_indirect = ?,
        outsourcing_est_settlement = ?, outsourcing_paid = ?, custom_recognized_progress = ?, notes = ?, updated_by = ?, updated_at = ?
      WHERE proj_no = ?`
    )
      .bind(
        body.projName !== undefined ? String(body.projName).trim().slice(0, 150) : existing.proj_name,
        body.clientName !== undefined ? String(body.clientName).trim().slice(0, 100) : existing.client_name,
        body.pmName !== undefined ? String(body.pmName).trim().slice(0, 40) : existing.pm_name,
        nextPmEmail,
        nextStatus,
        body.dataYm !== undefined ? String(body.dataYm).trim().slice(0, 20) : existing.data_ym,
        nextHeadcount,
        body.deptServiceFee !== undefined ? toNum(body.deptServiceFee) : existing.dept_service_fee,
        body.budgetAmount !== undefined ? toNum(body.budgetAmount) : existing.budget_amount,
        body.actualProgress !== undefined ? toNum(body.actualProgress) : existing.actual_progress,
        body.plannedProgress !== undefined ? toNum(body.plannedProgress) : existing.planned_progress,
        body.prevYearCumRecognized !== undefined ? toNum(body.prevYearCumRecognized) : existing.prev_year_cum_recognized,
        body.cumActualCost !== undefined ? toNum(body.cumActualCost) : existing.cum_actual_cost,
        body.prevYearCumCost !== undefined ? toNum(body.prevYearCumCost) : existing.prev_year_cum_cost,
        body.outsourcingPayable !== undefined ? toNum(body.outsourcingPayable) : existing.outsourcing_payable,
        body.cumBilledAmount !== undefined ? toNum(body.cumBilledAmount) : existing.cum_billed_amount,
        body.cumCollectedAmount !== undefined ? toNum(body.cumCollectedAmount) : existing.cum_collected_amount,
        body.costSalary !== undefined ? toNum(body.costSalary) : existing.cost_salary,
        body.costSupport !== undefined ? toNum(body.costSupport) : existing.cost_support,
        body.costIndirect !== undefined ? toNum(body.costIndirect) : existing.cost_indirect,
        body.outsourcingEstSettlement !== undefined ? toNum(body.outsourcingEstSettlement) : existing.outsourcing_est_settlement,
        body.outsourcingPaid !== undefined ? toNum(body.outsourcingPaid) : existing.outsourcing_paid,
        nextCustomProg,
        body.notes !== undefined ? String(body.notes).trim().slice(0, 500) : existing.notes,
        access.email,
        now,
        projNo
      )
      .run();

    // 連動把該計畫的檢視權限（Email）指派給新主辦（不更動管理員角色）
    let pmPermissionSynced = false;
    if (nextPmEmail && nextPmEmail.includes('@')) {
      const pmUser = await env.DB.prepare(
        'SELECT email, role, assigned_projects FROM user_permissions WHERE email = ?'
      )
        .bind(nextPmEmail)
        .first();
      if (pmUser && pmUser.role !== 'admin') {
        const parsed = parseJsonSafe(pmUser.assigned_projects, []);
        const assigned = Array.isArray(parsed) ? parsed : [];
        if (!assigned.includes(projNo) || pmUser.role !== 'pm') {
          if (!assigned.includes(projNo)) assigned.push(projNo);
          await env.DB.prepare(
            "UPDATE user_permissions SET role = 'pm', assigned_projects = ?, updated_at = ? WHERE email = ?"
          )
            .bind(JSON.stringify(assigned), now, nextPmEmail)
            .run();
          pmPermissionSynced = true;
        }
      }
    }

    const updated = await env.DB.prepare('SELECT * FROM managed_projects WHERE proj_no = ?')
      .bind(projNo)
      .first();
    if (updated && ROC_YM_REGEX.test(String(updated.data_ym || '').trim())) {
      const fee = toNum(updated.dept_service_fee);
      const budget = toNum(updated.budget_amount) || fee;
      const recProg =
        updated.custom_recognized_progress !== null && updated.custom_recognized_progress !== undefined
          ? toNum(updated.custom_recognized_progress)
          : toNum(updated.actual_progress);
      const cumCostTotal = toNum(updated.cum_actual_cost) + toNum(updated.outsourcing_payable);
      await upsertProjectMonthlySnapshot(env.DB, {
        projNo,
        dataYm: String(updated.data_ym).trim(),
        deptServiceFee: fee,
        budgetAmount: budget,
        actualProgress: toNum(updated.actual_progress),
        recognizedProgress: recProg,
        costProgress: budget > 0 ? cumCostTotal / budget : 0,
        cumRecognizedAmount: Math.round(fee * recProg),
        cumActualCost: toNum(updated.cum_actual_cost),
        outsourcingPayable: toNum(updated.outsourcing_payable),
        cumBilledAmount: toNum(updated.cum_billed_amount),
        cumCollectedAmount: toNum(updated.cum_collected_amount),
        costSalary: toNum(updated.cost_salary),
        costSupport: toNum(updated.cost_support),
        costIndirect: toNum(updated.cost_indirect),
        source: 'manual',
        updatedAt: now
      });
    }
    return jsonResponse({ project: mapProjectRow(updated), pmPermissionSynced }, 200, corsHeaders);
  }

  // DELETE /api/projects/:projNo — 刪除控管計畫（僅限管理員）
  if (request.method === 'DELETE' && projMatch) {
    if (access.role !== 'admin') {
      return jsonResponse({ error: 'Forbidden: 僅管理員可刪除控管計畫' }, 403, corsHeaders);
    }
    const projNo = projMatch[1].toUpperCase();
    await env.DB.prepare('DELETE FROM managed_projects WHERE proj_no = ?').bind(projNo).run();
    try {
      await env.DB.prepare('DELETE FROM project_monthly_snapshots WHERE proj_no = ?').bind(projNo).run();
    } catch {
      // 忽略尚未建立快照表之情況
    }
    return jsonResponse({ deleted: true, projNo }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}

export async function handlePermissionsRequest(request, env, corsHeaders, user) {
  if (!env.DB) {
    return jsonResponse(
      { error: 'D1 database not configured', code: 'D1_NOT_CONFIGURED' },
      503,
      corsHeaders
    );
  }

  const access = await resolveUserAccess(env, user);
  if (!access.canManagePermissions) {
    return jsonResponse({ error: 'Forbidden: 僅系統管理員可管理人員權限' }, 403, corsHeaders);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');

  // GET /api/permissions — 取得所有人員權限清單、組別人數、留停區間歷史、設定與 AI Token 用量彙整
  if (request.method === 'GET' && path === '/api/permissions') {
    const [{ results }, settings, usageSummary] = await Promise.all([
      env.DB.prepare(
        `SELECT email, emp_no, display_name, is_in_unit, can_access_work, role, assigned_projects,
                primary_project, org_level, work_project_scope, work_specialty,
                COALESCE(is_on_leave, 0) AS is_on_leave, COALESCE(default_deputy_email, '') AS default_deputy_email,
                updated_at
         FROM user_permissions
         ORDER BY is_in_unit DESC, is_on_leave ASC, emp_no ASC, email ASC`
      ).all(),
      getUnitSettingsMap(env.DB),
      loadTokenUsageSummaries(env.DB)
    ]);
    const leavePeriodsByEmail = new Map();
    try {
      const lpRes = await env.DB.prepare(
        'SELECT id, email, start_date, end_date, note, created_at, updated_at FROM user_leave_periods ORDER BY start_date DESC, id DESC'
      ).all();
      for (const lp of lpRes.results || []) {
        const em = String(lp.email || '').trim().toLowerCase();
        if (!em) continue;
        if (!leavePeriodsByEmail.has(em)) leavePeriodsByEmail.set(em, []);
        leavePeriodsByEmail.get(em).push({
          id: lp.id,
          email: em,
          startDate: lp.start_date || '',
          endDate: lp.end_date || '',
          note: lp.note || '',
          createdAt: lp.created_at || '',
          updatedAt: lp.updated_at || ''
        });
      }
    } catch {
      // 相容尚未建立 user_leave_periods 表之情況
    }

    const users = (results || []).map(r => {
      const normalizedEmail = String(r.email || '').trim().toLowerCase();
      return {
        email: r.email,
        empNo: r.emp_no || '',
        displayName: r.display_name,
        isInUnit: Boolean(r.is_in_unit),
        canAccessWork: Boolean(r.can_access_work),
        isOnLeave: Boolean(r.is_on_leave),
        defaultDeputyEmail: String(r.default_deputy_email || '').trim().toLowerCase(),
        leavePeriods: leavePeriodsByEmail.get(normalizedEmail) || [],
        role: r.role,
        assignedProjects: parseJsonSafe(r.assigned_projects, []),
        primaryProject: r.primary_project || '',
        orgLevel: r.org_level || 'engineer',
        workProjectScope: parseJsonSafe(r.work_project_scope, []),
        workSpecialty: parseJsonSafe(r.work_specialty, []),
        updatedAt: r.updated_at,
        tokenUsage: usageSummary.byEmail[normalizedEmail] || createEmptyUserUsage()
      };
    });
    const zeroTrustConfigured = Boolean((env?.CF_ACCESS_SYNC_TOKEN || '').trim() && (env?.CF_ACCOUNT_ID || '').trim());
    return jsonResponse(
      {
        users,
        settings,
        zeroTrustConfigured,
        tokenUsageSummary: {
          periods: usageSummary.periods,
          teamTotals: usageSummary.teamTotals
        }
      },
      200,
      corsHeaders
    );
  }

  // POST /api/permissions/leave-periods — 新增／補登留職停薪起迄區間紀錄
  if (request.method === 'POST' && path === '/api/permissions/leave-periods') {
    const body = await request.json();
    const email = String(body.email || '').trim().toLowerCase();
    const startDate = String(body.startDate || '').trim().slice(0, 10);
    const endDate = String(body.endDate || '').trim().slice(0, 10);
    const note = String(body.note || '').trim().slice(0, 120);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: '請提供有效的同仁 Email' }, 400, corsHeaders);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      return jsonResponse({ error: '請填寫正確的留職停薪起日' }, 400, corsHeaders);
    }
    if (endDate && (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate)) {
      return jsonResponse({ error: '復職日格式不正確或早於留停起日' }, 400, corsHeaders);
    }
    const now = new Date().toISOString();
    const res = await env.DB.prepare(
      'INSERT INTO user_leave_periods (email, start_date, end_date, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(email, startDate, endDate, note || '留職停薪', now, now)
      .run();
    const id = res?.meta?.last_row_id || 0;
    return jsonResponse(
      { leavePeriod: { id, email, startDate, endDate, note: note || '留職停薪', createdAt: now, updatedAt: now } },
      201,
      corsHeaders
    );
  }

  // PUT /api/permissions/leave-periods/:id — 編輯留職停薪區間紀錄
  const lpMatch = path.match(/^\/api\/permissions\/leave-periods\/(\d+)$/);
  if (request.method === 'PUT' && lpMatch) {
    const id = Number(lpMatch[1]);
    const existing = await env.DB.prepare('SELECT * FROM user_leave_periods WHERE id = ?').bind(id).first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的留停區間紀錄' }, 404, corsHeaders);
    }
    const body = await request.json();
    const startDate = body.startDate !== undefined ? String(body.startDate || '').trim().slice(0, 10) : existing.start_date;
    const endDate = body.endDate !== undefined ? String(body.endDate || '').trim().slice(0, 10) : existing.end_date;
    const note = body.note !== undefined ? String(body.note || '').trim().slice(0, 120) : existing.note;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      return jsonResponse({ error: '請填寫正確的留職停薪起日' }, 400, corsHeaders);
    }
    if (endDate && (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate)) {
      return jsonResponse({ error: '復職日格式不正確或早於留停起日' }, 400, corsHeaders);
    }
    const now = new Date().toISOString();
    await env.DB.prepare('UPDATE user_leave_periods SET start_date = ?, end_date = ?, note = ?, updated_at = ? WHERE id = ?')
      .bind(startDate, endDate, note, now, id)
      .run();
    return jsonResponse(
      { leavePeriod: { id, email: existing.email, startDate, endDate, note, updatedAt: now } },
      200,
      corsHeaders
    );
  }

  // DELETE /api/permissions/leave-periods/:id — 刪除留職停薪區間紀錄
  if (request.method === 'DELETE' && lpMatch) {
    const id = Number(lpMatch[1]);
    await env.DB.prepare('DELETE FROM user_leave_periods WHERE id = ?').bind(id).run();
    return jsonResponse({ deleted: true, id }, 200, corsHeaders);
  }

  // POST /api/permissions/sync-directory — Chrome 書籤一鍵同步公司通訊錄（營運管理組全員，保護並自動解除復職留停）
  if (request.method === 'POST' && path === '/api/permissions/sync-directory') {
    const body = await request.json();
    const members = Array.isArray(body.members) ? body.members : [];
    if (members.length === 0) {
      return jsonResponse({ error: '通訊錄名單為空，請確認是否已開啟智慧系統部通訊錄頁面' }, 400, corsHeaders);
    }

    const now = new Date().toISOString();
    const todayIso = todayIsoTw(new Date(now));
    const envAdmins = getConfiguredAdmins(env);
    const incomingEmails = new Set();

    // 先讀取既有本組同仁狀態，辨識「已留停但本次復職重現」者
    const existingUnitRows = await env.DB.prepare(
      'SELECT email, COALESCE(is_on_leave, 0) AS is_on_leave FROM user_permissions WHERE is_in_unit = 1'
    ).all();
    const existingLeaveMap = new Map();
    for (const row of existingUnitRows.results || []) {
      existingLeaveMap.set(String(row.email || '').trim().toLowerCase(), Boolean(row.is_on_leave));
    }

    let upserted = 0;
    let autoReturnedCount = 0;

    for (const m of members) {
      const email = String(m.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      incomingEmails.add(email);
      const empNo = String(m.empNo || '').trim().slice(0, 20);
      const displayName = String(m.displayName || '').trim().slice(0, 60);
      const defaultRole = envAdmins.has(email) ? 'admin' : 'user';
      const wasOnLeave = existingLeaveMap.get(email) === true;

      await env.DB.prepare(
        `INSERT INTO user_permissions (email, emp_no, display_name, is_in_unit, is_on_leave, role, assigned_projects, updated_at)
         VALUES (?, ?, ?, 1, 0, ?, '[]', ?)
         ON CONFLICT(email) DO UPDATE SET
           emp_no = CASE WHEN excluded.emp_no != '' THEN excluded.emp_no ELSE user_permissions.emp_no END,
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE user_permissions.display_name END,
           is_in_unit = 1,
           is_on_leave = 0,
           updated_at = excluded.updated_at`
      )
        .bind(email, empNo, displayName, defaultRole, now)
        .run();

      if (wasOnLeave) {
        autoReturnedCount += 1;
        try {
          await env.DB.prepare(
            `UPDATE user_leave_periods
             SET end_date = ?, updated_at = ?
             WHERE id = (
               SELECT id FROM user_leave_periods
               WHERE email = ? AND end_date = ''
               ORDER BY start_date DESC, id DESC LIMIT 1
             )`
          )
            .bind(todayIso, now, email)
            .run();
        } catch {
          // 忽略舊庫無留停紀錄表
        }
      }
      upserted += 1;
    }

    // 自動移出不在最新通訊錄中的原營運管理組同仁（保留管理員、其他組別及「留職停薪」保護對象）
    let removed = 0;
    let preservedOnLeaveCount = 0;
    for (const row of existingUnitRows.results || []) {
      const em = String(row.email || '').trim().toLowerCase();
      if (incomingEmails.has(em) || envAdmins.has(em)) continue;
      if (row.is_on_leave) {
        preservedOnLeaveCount += 1;
        continue;
      }
      await env.DB.prepare('DELETE FROM user_permissions WHERE email = ?').bind(em).run();
      removed += 1;
    }

    // 自動更新營運管理組「在職」人數上限與通訊錄最後同步時間
    const unitCountRow = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM user_permissions WHERE is_in_unit = 1 AND COALESCE(is_on_leave, 0) = 0'
    ).first();
    const newUnitCount = Math.max(1, Number(unitCountRow?.cnt || upserted));
    await upsertUnitSetting(env.DB, 'unit_headcount_limit', newUnitCount, now);
    await upsertUnitSetting(env.DB, 'directory_last_synced_at', now, now);

    const zeroTrust = await syncCloudflareAccessAllowlist(env, env.DB);
    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse(
      {
        upserted,
        removed,
        autoReturnedCount,
        preservedOnLeaveCount,
        unitCount: newUnitCount,
        updatedAt: now,
        zeroTrust,
        settings
      },
      200,
      corsHeaders
    );
  }

  // POST /api/permissions — 新增或更新單一人員權限、組別、留職停薪與預設代理人
  if (request.method === 'POST' && path === '/api/permissions') {
    const body = await request.json();
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: '請輸入有效的 Email 地址' }, 400, corsHeaders);
    }
    const envAdmins = getConfiguredAdmins(env);
    const existingRow = await env.DB.prepare(
      'SELECT COALESCE(is_on_leave, 0) AS is_on_leave FROM user_permissions WHERE email = ?'
    )
      .bind(email)
      .first();
    const prevOnLeave = Boolean(existingRow?.is_on_leave);
    const empNo = String(body.empNo || '').trim().slice(0, 20);
    const role = ['admin', 'pm', 'user'].includes(body.role) ? body.role : 'user';
    const isInUnit = body.isInUnit === false ? 0 : 1;
    const canAccessWork = body.canAccessWork === true ? 1 : 0;
    const isOnLeave = body.isOnLeave === true && !envAdmins.has(email) ? 1 : 0;
    if (body.isOnLeave === true && envAdmins.has(email)) {
      return jsonResponse({ error: '系統管理員帳號無法設為留職停薪' }, 400, corsHeaders);
    }
    const rawDefaultDeputy = String(body.defaultDeputyEmail || '').trim().toLowerCase().slice(0, 100);
    const defaultDeputyEmail =
      rawDefaultDeputy && rawDefaultDeputy !== email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawDefaultDeputy)
        ? rawDefaultDeputy
        : '';
    const displayName = String(body.displayName || '').trim().slice(0, 60);
    const assignedProjects = Array.isArray(body.assignedProjects)
      ? body.assignedProjects.map(p => String(p).trim().toUpperCase()).filter(Boolean)
      : [];
    const primaryProject = String(body.primaryProject || '').trim().toUpperCase().slice(0, 30);
    const orgLevel = ['engineer', 'pe', 'pm', 'manager'].includes(body.orgLevel) ? body.orgLevel : 'engineer';
    const workProjectScope = Array.isArray(body.workProjectScope)
      ? body.workProjectScope.map(s => String(s).trim()).filter(Boolean)
      : [];
    const workSpecialty = Array.isArray(body.workSpecialty)
      ? body.workSpecialty.map(s => String(s).trim()).filter(Boolean)
      : [];
    const now = new Date().toISOString();
    const todayIso = todayIsoTw(new Date(now));

    await env.DB.prepare(
      `INSERT INTO user_permissions (
         email, emp_no, display_name, is_in_unit, can_access_work, is_on_leave, default_deputy_email,
         role, assigned_projects, primary_project, org_level, work_project_scope, work_specialty, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         emp_no = excluded.emp_no,
         display_name = excluded.display_name,
         is_in_unit = excluded.is_in_unit,
         can_access_work = excluded.can_access_work,
         is_on_leave = excluded.is_on_leave,
         default_deputy_email = excluded.default_deputy_email,
         role = excluded.role,
         assigned_projects = excluded.assigned_projects,
         primary_project = excluded.primary_project,
         org_level = excluded.org_level,
         work_project_scope = excluded.work_project_scope,
         work_specialty = excluded.work_specialty,
         updated_at = excluded.updated_at`
    )
      .bind(
        email,
        empNo,
        displayName,
        isInUnit,
        canAccessWork,
        isOnLeave,
        defaultDeputyEmail,
        role,
        JSON.stringify(assignedProjects),
        primaryProject,
        orgLevel,
        JSON.stringify(workProjectScope),
        JSON.stringify(workSpecialty),
        now
      )
      .run();

    // 自動維護留職停薪起迄歷史區間
    try {
      if (!prevOnLeave && isOnLeave === 1) {
        const leaveStart = /^\d{4}-\d{2}-\d{2}$/.test(String(body.leaveStartDate || '').trim())
          ? String(body.leaveStartDate).trim()
          : todayIso;
        const leaveNote = String(body.leaveNote || '').trim().slice(0, 120) || '留職停薪';
        await env.DB.prepare(
          'INSERT INTO user_leave_periods (email, start_date, end_date, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
          .bind(email, leaveStart, '', leaveNote, now, now)
          .run();
      } else if (prevOnLeave && isOnLeave === 0) {
        await env.DB.prepare(
          `UPDATE user_leave_periods
           SET end_date = ?, updated_at = ?
           WHERE id = (
             SELECT id FROM user_leave_periods
             WHERE email = ? AND end_date = ''
             ORDER BY start_date DESC, id DESC LIMIT 1
           )`
        )
          .bind(todayIso, now, email)
          .run();
      }
    } catch {
      // 忽略舊庫無留停紀錄表
    }

    // 留停狀態改變時自動同步在職人數上限
    if (prevOnLeave !== Boolean(isOnLeave)) {
      const cntRow = await env.DB.prepare(
        'SELECT COUNT(*) AS cnt FROM user_permissions WHERE is_in_unit = 1 AND COALESCE(is_on_leave, 0) = 0'
      ).first();
      const activeCnt = Number(cntRow?.cnt || 0);
      if (activeCnt > 0) {
        await upsertUnitSetting(env.DB, 'unit_headcount_limit', activeCnt, now);
      }
    }

    const zeroTrust = await syncCloudflareAccessAllowlist(env, env.DB);
    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse(
      {
        user: {
          email,
          empNo,
          displayName,
          isInUnit: Boolean(isInUnit),
          canAccessWork: Boolean(canAccessWork),
          isOnLeave: Boolean(isOnLeave),
          defaultDeputyEmail,
          role,
          assignedProjects,
          primaryProject,
          orgLevel,
          workProjectScope,
          workSpecialty,
          updatedAt: now
        },
        zeroTrust,
        settings
      },
      200,
      corsHeaders
    );
  }

  // POST /api/permissions/bulk — 批次匯入多名同仁（可指定是否為營運管理組）
  if (request.method === 'POST' && path === '/api/permissions/bulk') {
    const body = await request.json();
    const rawEmails = Array.isArray(body.emails) ? body.emails : [];
    const isInUnit = body.isInUnit === false ? 0 : 1;
    const now = new Date().toISOString();
    let imported = 0;

    for (const raw of rawEmails) {
      const email = String(raw || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      await env.DB.prepare(
        `INSERT INTO user_permissions (email, emp_no, display_name, is_in_unit, role, assigned_projects, updated_at)
         VALUES (?, '', '', ?, 'user', '[]', ?)
         ON CONFLICT(email) DO UPDATE SET
           is_in_unit = excluded.is_in_unit,
           updated_at = excluded.updated_at`
      )
        .bind(email, isInUnit, now)
        .run();
      imported += 1;
    }

    const zeroTrust = await syncCloudflareAccessAllowlist(env, env.DB);
    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse({ imported, zeroTrust, settings }, 200, corsHeaders);
  }

  // PUT /api/permissions/settings — 更新營運管理組人數上限
  if (request.method === 'PUT' && path === '/api/permissions/settings') {
    const body = await request.json();
    const now = new Date().toISOString();

    if (body.unitName !== undefined) {
      await upsertUnitSetting(env.DB, 'unit_name', String(body.unitName).trim().slice(0, 40) || '營運管理組', now);
    }
    if (body.unitHeadcountLimit !== undefined) {
      const limit = Math.max(1, Math.min(500, Math.round(toNum(body.unitHeadcountLimit, 52))));
      await upsertUnitSetting(env.DB, 'unit_headcount_limit', limit, now);
    }

    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse({ settings }, 200, corsHeaders);
  }

  // DELETE /api/permissions/:email — 刪除人員權限
  const delMatch = path.match(/^\/api\/permissions\/(.+)$/);
  if (request.method === 'DELETE' && delMatch) {
    const email = decodeURIComponent(delMatch[1]).trim().toLowerCase();
    await env.DB.prepare('DELETE FROM user_permissions WHERE email = ?').bind(email).run();
    const zeroTrust = await syncCloudflareAccessAllowlist(env, env.DB);
    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse({ deleted: true, email, zeroTrust, settings }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
