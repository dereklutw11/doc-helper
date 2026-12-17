/**
 * 控管計畫履約成本儀表板 (/api/projects) 與人員權限／組別管理 (/api/permissions)
 * - 角色權限隔離：
 *   * admin：檢視全部控管計畫＋全組加總、增刪計畫、同步 MIS 數據、管理人員權限與組別
 *   * pm   ：僅能檢視被指派的計畫、執行 What-if 試算、更新該計畫人數（受本組總人數上限檢核）與備註
 *   * user ：無法存取任何計畫或權限資料（403 Forbidden）
 */

const DEFAULT_ADMIN_EMAILS = ['derek.lu@ceci.com.tw'];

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
    br208_base_profit_rate: '0.20'
  };
  for (const row of results || []) {
    map[row.key] = row.value;
  }
  const unitCountRow = await db
    .prepare('SELECT COUNT(*) AS cnt FROM user_permissions WHERE is_in_unit = 1')
    .first();
  const unitMemberCount = Number(unitCountRow?.cnt || 0);

  return {
    unitName: map.unit_name,
    unitHeadcountLimit: Math.max(1, toNum(map.unit_headcount_limit, 52)),
    unitMemberCount,
    br208ProfitCapRate: toNum(map.br208_profit_cap_rate, 0.35),
    br208BaseProfitRate: toNum(map.br208_base_profit_rate, 0.2)
  };
}

async function resolveUserAccess(env, user) {
  const email = (user?.email || '').trim().toLowerCase();
  if (!email || email === 'anonymous') {
    return {
      email: '',
      role: 'user',
      isInUnit: false,
      assignedProjects: [],
      canViewProjects: false,
      canManagePermissions: false
    };
  }

  const envAdmins = getConfiguredAdmins(env);
  let row = null;
  if (env.DB) {
    row = await env.DB.prepare(
      'SELECT email, display_name, is_in_unit, role, assigned_projects FROM user_permissions WHERE email = ?'
    )
      .bind(email)
      .first();
  }

  const isEnvAdmin = envAdmins.has(email);
  const role = isEnvAdmin ? 'admin' : row?.role || 'user';
  const isInUnit = row ? Boolean(row.is_in_unit) : isEnvAdmin;
  const assignedProjects = Array.isArray(parseJsonSafe(row?.assigned_projects, []))
    ? parseJsonSafe(row?.assigned_projects, []).map(p => String(p).trim()).filter(Boolean)
    : [];

  return {
    email,
    displayName: row?.display_name || '',
    role,
    isInUnit,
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

export async function handleProjectsRequest(request, env, corsHeaders, user) {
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

  // GET /api/projects/me — 供前端判斷是否顯示「計畫」與「權限」分頁
  if (request.method === 'GET' && path === '/api/projects/me') {
    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse(
      {
        email: access.email,
        displayName: access.displayName,
        role: access.role,
        isInUnit: access.isInUnit,
        assignedProjects: access.assignedProjects,
        canViewProjects: access.canViewProjects,
        canManagePermissions: access.canManagePermissions,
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

  // GET /api/projects — 依角色回傳全部或僅指派計畫
  if (request.method === 'GET' && path === '/api/projects') {
    const includeArchived = url.searchParams.get('includeArchived') === 'true';
    const sql = includeArchived
      ? 'SELECT * FROM managed_projects ORDER BY status ASC, proj_no ASC'
      : "SELECT * FROM managed_projects WHERE status = 'active' ORDER BY proj_no ASC";
    const { results } = await env.DB.prepare(sql).all();
    let projects = (results || []).map(mapProjectRow);

    // 計算目前全組進行中計畫總填報人數（供檢核顯示）
    const activeRows = await env.DB.prepare(
      "SELECT proj_no, headcount FROM managed_projects WHERE status = 'active'"
    ).all();
    const usedHeadcount = (activeRows.results || []).reduce((acc, r) => acc + toNum(r.headcount), 0);

    if (access.role !== 'admin') {
      const allowedSet = new Set(access.assignedProjects);
      projects = projects.filter(p => allowedSet.has(p.projNo));
    }

    return jsonResponse(
      {
        role: access.role,
        projects,
        settings,
        usedHeadcount: Math.round(usedHeadcount * 100) / 100
      },
      200,
      corsHeaders
    );
  }

  // POST /api/projects — 新增控管計畫（僅限管理員）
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
    await env.DB.prepare(
      `INSERT INTO managed_projects
        (proj_no, proj_name, client_name, pm_name, pm_email, status, data_ym, headcount, dept_service_fee, notes, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(proj_no) DO UPDATE SET
         proj_name = excluded.proj_name,
         client_name = excluded.client_name,
         pm_name = excluded.pm_name,
         pm_email = excluded.pm_email,
         status = 'active',
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
      .bind(
        projNo,
        String(body.projName || '').trim().slice(0, 150),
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

  // POST /api/projects/sync — Chrome 書籤小工具批次同步 MIS 數據（僅限管理員）
  if (request.method === 'POST' && path === '/api/projects/sync') {
    if (access.role !== 'admin') {
      return jsonResponse({ error: 'Forbidden: 僅管理員可執行 MIS 批次同步' }, 403, corsHeaders);
    }
    const body = await request.json();
    const list = Array.isArray(body.projects) ? body.projects : [];
    if (list.length === 0) {
      return jsonResponse({ error: '未提供欲同步的計畫資料' }, 400, corsHeaders);
    }

    const now = new Date().toISOString();
    const synced = [];

    for (const item of list) {
      const projNo = String(item.projNo || '').trim().toUpperCase();
      if (!/^[A-Z0-9_-]{3,20}$/.test(projNo)) continue;

      const existing = await env.DB.prepare('SELECT * FROM managed_projects WHERE proj_no = ?')
        .bind(projNo)
        .first();

      const pickStr = (val, oldVal) => (val !== undefined && val !== null && String(val).trim() !== '' ? String(val).trim() : oldVal || '');
      const pickNum = (val, oldVal) => (val !== undefined && val !== null && Number.isFinite(Number(val)) ? Number(val) : toNum(oldVal));

      await env.DB.prepare(
        `INSERT INTO managed_projects (
          proj_no, proj_name, client_name, pm_name, pm_email, status, data_ym,
          headcount, dept_service_fee, budget_amount, actual_progress, planned_progress,
          prev_year_cum_recognized, cum_actual_cost, prev_year_cum_cost, outsourcing_payable,
          cum_billed_amount, cum_collected_amount, cost_salary, cost_support, cost_indirect,
          outsourcing_est_settlement, outsourcing_paid, notes, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(proj_no) DO UPDATE SET
          proj_name = excluded.proj_name,
          client_name = excluded.client_name,
          pm_name = excluded.pm_name,
          data_ym = excluded.data_ym,
          dept_service_fee = excluded.dept_service_fee,
          budget_amount = excluded.budget_amount,
          actual_progress = excluded.actual_progress,
          planned_progress = excluded.planned_progress,
          cum_actual_cost = excluded.cum_actual_cost,
          outsourcing_payable = excluded.outsourcing_payable,
          cum_billed_amount = excluded.cum_billed_amount,
          cum_collected_amount = excluded.cum_collected_amount,
          cost_salary = excluded.cost_salary,
          cost_support = excluded.cost_support,
          cost_indirect = excluded.cost_indirect,
          outsourcing_est_settlement = excluded.outsourcing_est_settlement,
          outsourcing_paid = excluded.outsourcing_paid,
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
          toNum(existing?.prev_year_cum_recognized, 0),
          pickNum(item.cumActualCost, existing?.cum_actual_cost),
          toNum(existing?.prev_year_cum_cost, 0),
          pickNum(item.outsourcingPayable, existing?.outsourcing_payable),
          pickNum(item.cumBilledAmount, existing?.cum_billed_amount),
          pickNum(item.cumCollectedAmount, existing?.cum_collected_amount),
          pickNum(item.costSalary, existing?.cost_salary),
          pickNum(item.costSupport, existing?.cost_support),
          pickNum(item.costIndirect, existing?.cost_indirect),
          pickNum(item.outsourcingEstSettlement, existing?.outsourcing_est_settlement),
          pickNum(item.outsourcingPaid, existing?.outsourcing_paid),
          existing?.notes || '',
          access.email,
          now
        )
        .run();

      synced.push(projNo);
    }

    return jsonResponse({ synced, count: synced.length, updatedAt: now }, 200, corsHeaders);
  }

  // PUT /api/projects/:projNo — 更新單一計畫（主辦僅能改人數與備註；管理員可改全部）
  const projMatch = path.match(/^\/api\/projects\/([A-Za-z0-9_-]{3,20})$/);
  if (request.method === 'PUT' && projMatch) {
    const projNo = projMatch[1].toUpperCase();
    const existing = await env.DB.prepare('SELECT * FROM managed_projects WHERE proj_no = ?')
      .bind(projNo)
      .first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的控管計畫' }, 404, corsHeaders);
    }

    const isAssignedPm = access.role === 'pm' && access.assignedProjects.includes(projNo);
    if (access.role !== 'admin' && !isAssignedPm) {
      return jsonResponse({ error: 'Forbidden: 您無權修改此計畫資料' }, 403, corsHeaders);
    }

    const body = await request.json();
    const nextHeadcount = body.headcount !== undefined ? toNum(body.headcount, existing.headcount) : toNum(existing.headcount);
    const nextStatus = access.role === 'admin' && (body.status === 'active' || body.status === 'archived')
      ? body.status
      : existing.status;

    if (nextStatus === 'active') {
      const capCheck = await checkHeadcountCap(env.DB, projNo, nextHeadcount, settings.unitHeadcountLimit);
      if (!capCheck.ok) {
        return jsonResponse({ error: capCheck.error }, 400, corsHeaders);
      }
    }

    const now = new Date().toISOString();

    if (access.role !== 'admin') {
      // 計畫主辦僅允許更新 headcount 與 notes
      await env.DB.prepare(
        'UPDATE managed_projects SET headcount = ?, notes = ?, updated_by = ?, updated_at = ? WHERE proj_no = ?'
      )
        .bind(
          nextHeadcount,
          body.notes !== undefined ? String(body.notes).trim().slice(0, 500) : existing.notes,
          access.email,
          now,
          projNo
        )
        .run();
    } else {
      await env.DB.prepare(
        `UPDATE managed_projects SET
          proj_name = ?, client_name = ?, pm_name = ?, pm_email = ?, status = ?, data_ym = ?,
          headcount = ?, dept_service_fee = ?, budget_amount = ?, actual_progress = ?, planned_progress = ?,
          prev_year_cum_recognized = ?, cum_actual_cost = ?, prev_year_cum_cost = ?, outsourcing_payable = ?,
          cum_billed_amount = ?, cum_collected_amount = ?, cost_salary = ?, cost_support = ?, cost_indirect = ?,
          outsourcing_est_settlement = ?, outsourcing_paid = ?, notes = ?, updated_by = ?, updated_at = ?
        WHERE proj_no = ?`
      )
        .bind(
          body.projName !== undefined ? String(body.projName).trim().slice(0, 150) : existing.proj_name,
          body.clientName !== undefined ? String(body.clientName).trim().slice(0, 100) : existing.client_name,
          body.pmName !== undefined ? String(body.pmName).trim().slice(0, 40) : existing.pm_name,
          body.pmEmail !== undefined ? String(body.pmEmail).trim().toLowerCase().slice(0, 100) : existing.pm_email,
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
          body.notes !== undefined ? String(body.notes).trim().slice(0, 500) : existing.notes,
          access.email,
          now,
          projNo
        )
        .run();
    }

    const updated = await env.DB.prepare('SELECT * FROM managed_projects WHERE proj_no = ?')
      .bind(projNo)
      .first();
    return jsonResponse({ project: mapProjectRow(updated) }, 200, corsHeaders);
  }

  // DELETE /api/projects/:projNo — 刪除控管計畫（僅限管理員）
  if (request.method === 'DELETE' && projMatch) {
    if (access.role !== 'admin') {
      return jsonResponse({ error: 'Forbidden: 僅管理員可刪除控管計畫' }, 403, corsHeaders);
    }
    const projNo = projMatch[1].toUpperCase();
    await env.DB.prepare('DELETE FROM managed_projects WHERE proj_no = ?').bind(projNo).run();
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

  // GET /api/permissions — 取得所有人員權限清單、組別人數與設定
  if (request.method === 'GET' && path === '/api/permissions') {
    const { results } = await env.DB.prepare(
      'SELECT email, display_name, is_in_unit, role, assigned_projects, updated_at FROM user_permissions ORDER BY is_in_unit DESC, role ASC, email ASC'
    ).all();
    const users = (results || []).map(r => ({
      email: r.email,
      displayName: r.display_name,
      isInUnit: Boolean(r.is_in_unit),
      role: r.role,
      assignedProjects: parseJsonSafe(r.assigned_projects, []),
      updatedAt: r.updated_at
    }));
    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse({ users, settings }, 200, corsHeaders);
  }

  // POST /api/permissions — 新增或更新單一人員權限與組別
  if (request.method === 'POST' && path === '/api/permissions') {
    const body = await request.json();
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: '請輸入有效的 Email 地址' }, 400, corsHeaders);
    }
    const role = ['admin', 'pm', 'user'].includes(body.role) ? body.role : 'user';
    const isInUnit = body.isInUnit === false ? 0 : 1;
    const displayName = String(body.displayName || '').trim().slice(0, 60);
    const assignedProjects = Array.isArray(body.assignedProjects)
      ? body.assignedProjects.map(p => String(p).trim().toUpperCase()).filter(Boolean)
      : [];
    const now = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO user_permissions (email, display_name, is_in_unit, role, assigned_projects, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         display_name = excluded.display_name,
         is_in_unit = excluded.is_in_unit,
         role = excluded.role,
         assigned_projects = excluded.assigned_projects,
         updated_at = excluded.updated_at`
    )
      .bind(email, displayName, isInUnit, role, JSON.stringify(assignedProjects), now)
      .run();

    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse(
      {
        user: { email, displayName, isInUnit: Boolean(isInUnit), role, assignedProjects, updatedAt: now },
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
        `INSERT INTO user_permissions (email, display_name, is_in_unit, role, assigned_projects, updated_at)
         VALUES (?, '', ?, 'user', '[]', ?)
         ON CONFLICT(email) DO UPDATE SET
           is_in_unit = excluded.is_in_unit,
           updated_at = excluded.updated_at`
      )
        .bind(email, isInUnit, now)
        .run();
      imported += 1;
    }

    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse({ imported, settings }, 200, corsHeaders);
  }

  // PUT /api/permissions/settings — 更新營運管理組人數上限與 BR208 參數
  if (request.method === 'PUT' && path === '/api/permissions/settings') {
    const body = await request.json();
    const now = new Date().toISOString();
    const pairs = [];

    if (body.unitName !== undefined) {
      pairs.push(['unit_name', String(body.unitName).trim().slice(0, 40) || '營運管理組']);
    }
    if (body.unitHeadcountLimit !== undefined) {
      const limit = Math.max(1, Math.min(500, Math.round(toNum(body.unitHeadcountLimit, 52))));
      pairs.push(['unit_headcount_limit', String(limit)]);
    }
    if (body.br208ProfitCapRate !== undefined) {
      const rate = Math.max(0.1, Math.min(0.4, toNum(body.br208ProfitCapRate, 0.35)));
      pairs.push(['br208_profit_cap_rate', String(rate)]);
    }

    for (const [k, v] of pairs) {
      await env.DB.prepare(
        `INSERT INTO unit_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
        .bind(k, v, now)
        .run();
    }

    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse({ settings }, 200, corsHeaders);
  }

  // DELETE /api/permissions/:email — 刪除人員權限
  const delMatch = path.match(/^\/api\/permissions\/(.+)$/);
  if (request.method === 'DELETE' && delMatch) {
    const email = decodeURIComponent(delMatch[1]).trim().toLowerCase();
    await env.DB.prepare('DELETE FROM user_permissions WHERE email = ?').bind(email).run();
    const settings = await getUnitSettingsMap(env.DB);
    return jsonResponse({ deleted: true, email, settings }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
