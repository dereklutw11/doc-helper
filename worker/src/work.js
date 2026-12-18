/**
 * 營運管理組「工作」控管、多層級簽核、展延審核與 Teams 逾期推播 API (/api/work)
 * - 權限保護：預設 work_public_to_unit = 'false'（暫時僅管理員可見與測試），開放後限營運管理組 (is_in_unit = 1) 使用
 * - 多層級結案簽核：pe（承辦→計畫工程師）、pm（→計畫經理）、manager（→副理）
 * - 預計完成日展延保護：承辦修改期限會進入待上一層主管核准狀態，核准後才生效並計入展延次數
 * - Teams Webhook 推播：支援管理員手動測試／立即推播，及 Cloudflare Cron Trigger 每日自動提醒
 */

const DEFAULT_ADMIN_EMAILS = ['derek.lu@ceci.com.tw'];
const VALID_APPROVAL_LEVELS = ['pe', 'pm', 'manager'];
const VALID_ORG_LEVELS = ['engineer', 'pe', 'pm', 'manager'];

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

function isAdminEmail(env, email) {
  const em = (email || '').trim().toLowerCase();
  const raw = env?.ADMIN_EMAILS || '';
  const list = raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  const admins = new Set(list.length > 0 ? list : DEFAULT_ADMIN_EMAILS);
  return admins.has(em);
}

async function getWorkSettings(db) {
  const { results } = await db
    .prepare(
      "SELECT key, value FROM unit_settings WHERE key IN ('work_due_soon_days', 'work_teams_webhook_url', 'work_public_to_unit')"
    )
    .all();
  const map = {
    work_due_soon_days: '3',
    work_teams_webhook_url: '',
    work_public_to_unit: 'false'
  };
  for (const r of results || []) {
    map[r.key] = r.value;
  }
  return {
    dueSoonDays: Math.max(1, Math.min(30, Number(map.work_due_soon_days) || 3)),
    teamsWebhookUrl: (map.work_teams_webhook_url || '').trim(),
    teamsWebhookConfigured: Boolean((map.work_teams_webhook_url || '').trim()),
    publicToUnit: String(map.work_public_to_unit || 'false').toLowerCase() === 'true'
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
    submittedAt: r.submitted_at || '',
    closedAt: r.closed_at || '',
    createdAt: r.created_at || '',
    updatedAt: r.updated_at || ''
  };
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

function canSupervisorAct(workUser, requiredStage) {
  if (workUser.isAdmin || workUser.orgLevel === 'manager') return true;
  if (requiredStage === 'review_pe') return workUser.orgLevel === 'pe' || workUser.orgLevel === 'pm';
  if (requiredStage === 'review_pm') return workUser.orgLevel === 'pm';
  if (requiredStage === 'review_manager') return false;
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

function daysUntilDate(dueDateStr) {
  if (!dueDateStr) return 999;
  const now = new Date();
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const parts = String(dueDateStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return 999;
  const dueUtc = Date.UTC(parts[0], parts[1] - 1, parts[2]);
  return Math.round((dueUtc - todayUtc) / 86400000);
}

/**
 * 傳送即將逾期與已逾期工作清單至 Microsoft Teams（支援 Incoming Webhook 與 Power Automate Workflows URL）
 */
export async function sendTeamsDueReminder(env, { isTest = false } = {}) {
  if (!env.DB) return { ok: false, error: 'D1 未設定' };
  const settings = await getWorkSettings(env.DB);
  if (!settings.teamsWebhookUrl) {
    return { ok: false, error: '尚未設定 Microsoft Teams Webhook 網址' };
  }
  if (!/^https:\/\/[a-z0-9.-]+\.(office\.com|logic\.azure\.com|powerplatform\.com)\//i.test(settings.teamsWebhookUrl)) {
    return { ok: false, error: 'Teams Webhook 網址必須為合法的 Microsoft Teams / Power Automate HTTPS 端點' };
  }

  const { results } = await env.DB.prepare(
    "SELECT * FROM work_tasks WHERE status != 'closed' ORDER BY due_date ASC"
  ).all();
  const tasks = (results || []).map(mapTaskRow);
  const overdue = [];
  const dueSoon = [];
  for (const t of tasks) {
    const d = daysUntilDate(t.dueDate);
    if (d < 0) overdue.push({ ...t, diffDays: d });
    else if (d <= settings.dueSoonDays) dueSoon.push({ ...t, diffDays: d });
  }

  if (!isTest && overdue.length === 0 && dueSoon.length === 0) {
    return { ok: true, skipped: true, reason: '今日無即將逾期或已逾期工作' };
  }

  const lines = [];
  lines.push(`**【營運管理組工作控管 — ${isTest ? '連線測試' : '每日逾期預警'}】**`);
  lines.push(`紅燈已逾期：${overdue.length} 件 ｜ 橘燈 ${settings.dueSoonDays} 天內到期：${dueSoon.length} 件`);
  if (overdue.length > 0) {
    lines.push('\n🔴 **已逾期工作**：');
    overdue.slice(0, 15).forEach(t => {
      const people = t.deputyName ? `${t.assigneeName || '未指派'}／代理：${t.deputyName}` : t.assigneeName || '未指派';
      lines.push(`- [#${t.id}] ${t.projectGroup}｜${t.specialty}｜${t.title}（承辦：${people}，逾期 ${Math.abs(t.diffDays)} 天，期限 ${t.dueDate}）`);
    });
  }
  if (dueSoon.length > 0) {
    lines.push(`\n🟠 **即將逾期（${settings.dueSoonDays} 天內）**：`);
    dueSoon.slice(0, 15).forEach(t => {
      const people = t.deputyName ? `${t.assigneeName || '未指派'}／代理：${t.deputyName}` : t.assigneeName || '未指派';
      lines.push(`- [#${t.id}] ${t.projectGroup}｜${t.specialty}｜${t.title}（承辦：${people}，${t.diffDays === 0 ? '今日到期' : `剩 ${t.diffDays} 天`}，期限 ${t.dueDate}）`);
    });
  }
  if (isTest && overdue.length === 0 && dueSoon.length === 0) {
    lines.push('\n✅ 測試連線成功！目前所有進行中工作皆未逾期。');
  }
  lines.push('\n👉 前往系統檢視：https://doc-checker-7el.pages.dev');

  const textBody = lines.join('\n');
  // 同時相容 Legacy Teams Incoming Webhook 與新版 Power Automate Workflows Adaptive Card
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
  return { ok: true, overdueCount: overdue.length, dueSoonCount: dueSoon.length };
}

export async function handleWorkRequest(request, env, corsHeaders, user) {
  if (!env.DB) {
    return jsonResponse({ error: 'D1 database not configured' }, 503, corsHeaders);
  }

  const workUser = await resolveWorkUser(env, user);
  const settings = await getWorkSettings(env.DB);

  // 開放後限營運管理組（is_in_unit = 1）或經管理員個別授權（can_access_work = 1）之其他組別同仁使用
  if (!workUser.isAdmin && (!settings.publicToUnit || (!workUser.isInUnit && !workUser.canAccessWork))) {
    return jsonResponse({ error: 'Forbidden: 「工作」分頁目前僅開放營運管理組及經授權同仁使用' }, 403, corsHeaders);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');

  // GET /api/work
  if (request.method === 'GET' && path === '/api/work') {
    const { results: taskRows } = await env.DB.prepare(
      'SELECT * FROM work_tasks ORDER BY id DESC LIMIT 1000'
    ).all();
    const { results: memberRows } = await env.DB.prepare(
      'SELECT emp_no, display_name, email, org_level, work_project_scope, work_specialty FROM user_permissions WHERE is_in_unit = 1 OR can_access_work = 1 ORDER BY is_in_unit DESC, emp_no ASC, display_name ASC'
    ).all();
    const { results: projRows } = await env.DB.prepare(
      "SELECT proj_no, proj_name FROM managed_projects WHERE status = 'active' ORDER BY proj_no ASC"
    ).all();
    const { results: subRows } = await env.DB.prepare(
      'SELECT id, specialty, name FROM work_subsystems ORDER BY specialty ASC, id ASC'
    ).all();

    // 組合計畫編號選項（優先呈現 14124 蘇花、13120 南迴，並動態帶入其餘進行中控管計畫）
    const projectOptions = [];
    const seenProj = new Set();
    const shortLabel = (no, name) => {
      if (no === '14124') return '14124 蘇花';
      if (no === '13120') return '13120 南迴';
      const cleanName = String(name || '').replace(/^[「『]/, '').slice(0, 8);
      return cleanName ? `${no} ${cleanName}` : no;
    };
    for (const p of projRows || []) {
      const lbl = shortLabel(p.proj_no, p.proj_name);
      if (!seenProj.has(lbl)) {
        seenProj.add(lbl);
        projectOptions.push(lbl);
      }
    }
    if (!seenProj.has('14124 蘇花')) projectOptions.unshift('14124 蘇花');
    if (!seenProj.has('13120 南迴')) projectOptions.splice(1, 0, '13120 南迴');
    projectOptions.push('組務／其他');

    return jsonResponse(
      {
        tasks: (taskRows || []).map(mapTaskRow),
        settings: {
          dueSoonDays: settings.dueSoonDays,
          teamsWebhookConfigured: settings.teamsWebhookConfigured,
          publicToUnit: settings.publicToUnit
        },
        currentUser: workUser,
        unitMembers: (memberRows || []).map(m => ({
          empNo: m.emp_no || '',
          displayName: m.display_name || '',
          email: m.email || '',
          orgLevel: m.org_level || 'engineer',
          workProjectScope: parseJsonArr(m.work_project_scope),
          workSpecialty: parseJsonArr(m.work_specialty)
        })),
        projectOptions,
        subsystems: (subRows || []).map(s => ({ id: s.id, specialty: s.specialty, name: s.name }))
      },
      200,
      corsHeaders
    );
  }

  // POST /api/work/subsystems — 僅計畫工程師以上主管可新增子系統
  if (request.method === 'POST' && path === '/api/work/subsystems') {
    if (!workUser.isAdmin && workUser.orgLevel === 'engineer') {
      return jsonResponse({ error: 'Forbidden: 僅計畫工程師以上主管可建構子系統' }, 403, corsHeaders);
    }
    const body = await request.json();
    const specialty = String(body.specialty || '').trim().slice(0, 30);
    const name = String(body.name || '').trim().slice(0, 60);
    if (!specialty || !name) {
      return jsonResponse({ error: '請選擇專業並輸入子系統名稱' }, 400, corsHeaders);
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

  // DELETE /api/work/subsystems/:id — 僅計畫工程師以上主管可移除子系統
  const subDelMatch = path.match(/^\/api\/work\/subsystems\/(\d+)$/);
  if (request.method === 'DELETE' && subDelMatch) {
    if (!workUser.isAdmin && workUser.orgLevel === 'engineer') {
      return jsonResponse({ error: 'Forbidden: 僅計畫工程師以上主管可刪除子系統' }, 403, corsHeaders);
    }
    await env.DB.prepare('DELETE FROM work_subsystems WHERE id = ?').bind(Number(subDelMatch[1])).run();
    const { results } = await env.DB.prepare(
      'SELECT id, specialty, name FROM work_subsystems ORDER BY specialty ASC, id ASC'
    ).all();
    return jsonResponse({ subsystems: results || [] }, 200, corsHeaders);
  }

  // PUT /api/work/settings — 僅管理員可設定即將逾期天數、Teams Webhook 與開放狀態
  if (request.method === 'PUT' && path === '/api/work/settings') {
    if (!workUser.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅管理員可修改工作控管參數' }, 403, corsHeaders);
    }
    const body = await request.json();
    const now = new Date().toISOString();
    if (body.dueSoonDays !== undefined) {
      const days = Math.max(1, Math.min(30, Math.round(Number(body.dueSoonDays) || 3)));
      await upsertSetting(env.DB, 'work_due_soon_days', days, now);
    }
    if (body.teamsWebhookUrl !== undefined) {
      const webhook = String(body.teamsWebhookUrl || '').trim();
      if (webhook && !/^https:\/\/[a-z0-9.-]+\.(office\.com|logic\.azure\.com|powerplatform\.com)\//i.test(webhook)) {
        return jsonResponse({ error: 'Teams Webhook 網址格式不正確，須為 Microsoft Teams / Power Automate HTTPS 網址' }, 400, corsHeaders);
      }
      await upsertSetting(env.DB, 'work_teams_webhook_url', webhook, now);
    }
    if (body.publicToUnit !== undefined) {
      await upsertSetting(env.DB, 'work_public_to_unit', body.publicToUnit ? 'true' : 'false', now);
    }
    const updated = await getWorkSettings(env.DB);
    return jsonResponse(
      {
        settings: {
          dueSoonDays: updated.dueSoonDays,
          teamsWebhookConfigured: updated.teamsWebhookConfigured,
          publicToUnit: updated.publicToUnit
        }
      },
      200,
      corsHeaders
    );
  }

  // POST /api/work/notify-teams — 立即推播至 Teams（測試或今日預警）
  if (request.method === 'POST' && path === '/api/work/notify-teams') {
    if (!workUser.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅管理員可觸發 Teams 推播' }, 403, corsHeaders);
    }
    const body = await request.json().catch(() => ({}));
    const result = await sendTeamsDueReminder(env, { isTest: Boolean(body.isTest) });
    return jsonResponse(result, result.ok ? 200 : 400, corsHeaders);
  }

  // POST /api/work — 登錄或指派新工作
  if (request.method === 'POST' && path === '/api/work') {
    const body = await request.json();
    const projectGroup = String(body.projectGroup || '').trim().slice(0, 60);
    const specialty = String(body.specialty || '').trim().slice(0, 30);
    const subsystem = String(body.subsystem || '').trim().slice(0, 60);
    const title = String(body.title || '').trim().slice(0, 200);
    const progressNote = String(body.progressNote || '').trim().slice(0, 1000);
    const dueDate = String(body.dueDate || '').trim().slice(0, 20);
    const approvalLevel = VALID_APPROVAL_LEVELS.includes(body.approvalLevel) ? body.approvalLevel : 'pe';

    if (!projectGroup || !specialty || !title || !dueDate) {
      return jsonResponse({ error: '請完整填寫計畫、專業、工作事項與預計完成時間' }, 400, corsHeaders);
    }

    // 承辦工程師僅能幫自己登錄；計畫工程師／計畫經理／副理可指派他人
    const canAssignOthers = workUser.isAdmin || workUser.orgLevel !== 'engineer';
    const assigneeEmail =
      canAssignOthers && body.assigneeEmail
        ? String(body.assigneeEmail).trim().toLowerCase().slice(0, 100)
        : workUser.email;
    const assigneeName =
      canAssignOthers && body.assigneeName
        ? String(body.assigneeName).trim().slice(0, 50)
        : workUser.displayName;
    const deputyEmail = String(body.deputyEmail || '').trim().toLowerCase().slice(0, 100);
    const deputyName = String(body.deputyName || '').trim().slice(0, 50);

    const now = new Date().toISOString();
    const res = await env.DB.prepare(
      `INSERT INTO work_tasks (
        project_group, specialty, subsystem, title, progress_note,
        assignee_email, assignee_name, deputy_email, deputy_name,
        created_by_email, created_by_name,
        approval_level, status, due_date, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?)`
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
        now,
        now
      )
      .run();

    const taskId = res?.meta?.last_row_id || 0;
    await insertLog(
      env.DB,
      taskId,
      assigneeEmail !== workUser.email ? '指派工作' : '登錄工作',
      workUser,
      `承辦：${assigneeName}${deputyName ? `（代理：${deputyName}）` : ''}，預計完成：${dueDate}，結案層級：${approvalLevel}`,
      now
    );

    const saved = await env.DB.prepare('SELECT * FROM work_tasks WHERE id = ?').bind(taskId).first();
    return jsonResponse({ task: mapTaskRow(saved) }, 201, corsHeaders);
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

    if (action === 'submit') {
      if (existing.status !== 'in_progress') {
        return jsonResponse({ error: '目前狀態無法提交審查' }, 400, corsHeaders);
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
    } else if (action === 'approve') {
      if (!['review_pe', 'review_pm', 'review_manager'].includes(existing.status)) {
        return jsonResponse({ error: '此案件目前不在待審核狀態' }, 400, corsHeaders);
      }
      if (!canSupervisorAct(workUser, existing.status)) {
        return jsonResponse({ error: 'Forbidden: 您的職階無權審核此階段' }, 403, corsHeaders);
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
    } else if (action === 'reject') {
      if (!['review_pe', 'review_pm', 'review_manager'].includes(existing.status)) {
        return jsonResponse({ error: '此案件目前不在待審核狀態' }, 400, corsHeaders);
      }
      if (!canSupervisorAct(workUser, existing.status)) {
        return jsonResponse({ error: 'Forbidden: 您的職階無權退回此階段' }, 403, corsHeaders);
      }
      await env.DB.prepare(
        "UPDATE work_tasks SET status = 'in_progress', last_review_note = ?, updated_at = ? WHERE id = ?"
      )
        .bind(note || '請依主管意見修正後重新提交', now, taskId)
        .run();
      await insertLog(env.DB, taskId, '退回修正', workUser, note || '退回承辦修正', now);
    } else if (action === 'approve_due') {
      if (existing.due_change_status !== 'pending' || !existing.pending_due_date) {
        return jsonResponse({ error: '此案件目前無待審核的期限變更申請' }, 400, corsHeaders);
      }
      if (!canSupervisorAct(workUser, 'due')) {
        return jsonResponse({ error: 'Forbidden: 僅上一層主管可核准預計完成時間變更' }, 403, corsHeaders);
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
        `核准預計完成日由 ${existing.due_date} 展延至 ${existing.pending_due_date}（累計第 ${nextExtCount} 次）`,
        now
      );
    } else if (action === 'reject_due') {
      if (existing.due_change_status !== 'pending') {
        return jsonResponse({ error: '此案件目前無待審核的期限變更申請' }, 400, corsHeaders);
      }
      if (!canSupervisorAct(workUser, 'due')) {
        return jsonResponse({ error: 'Forbidden: 僅上一層主管可退回展延申請' }, 403, corsHeaders);
      }
      await env.DB.prepare(
        "UPDATE work_tasks SET pending_due_date = '', due_change_reason = '', due_change_status = '', last_review_note = ?, updated_at = ? WHERE id = ?"
      )
        .bind(note || '展延申請未核准，維持原預計完成時間', now, taskId)
        .run();
      await insertLog(env.DB, taskId, '退回展延', workUser, note || '維持原期限', now);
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

    const body = await request.json();
    const now = new Date().toISOString();
    const nextProject = body.projectGroup !== undefined ? String(body.projectGroup).trim().slice(0, 60) : existing.project_group;
    const nextSpecialty = body.specialty !== undefined ? String(body.specialty).trim().slice(0, 30) : existing.specialty;
    const nextSubsystem = body.subsystem !== undefined ? String(body.subsystem).trim().slice(0, 60) : existing.subsystem;
    const nextTitle = body.title !== undefined ? String(body.title).trim().slice(0, 200) : existing.title;
    const nextProgress = body.progressNote !== undefined ? String(body.progressNote).trim().slice(0, 1000) : existing.progress_note;
    const nextApprovalLevel =
      body.approvalLevel && VALID_APPROVAL_LEVELS.includes(body.approvalLevel)
        ? body.approvalLevel
        : existing.approval_level;

    const canAssignOthers = workUser.isAdmin || workUser.orgLevel !== 'engineer';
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
    if (requestedDue && requestedDue !== existing.due_date) {
      if (workUser.isAdmin && body.forceDirectDueUpdate === true) {
        nextDueDate = requestedDue;
      } else {
        // 依規定：修改預計完成時間須經上一層主管同意
        nextPendingDue = requestedDue;
        nextDueReason = String(body.dueChangeReason || '申請調整預計完成時間').trim().slice(0, 200);
        nextDueStatus = 'pending';
        dueApprovalRequested = true;
      }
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
      changes.push(`預計完成時間：${existing.due_date} → ${nextDueDate}`);
    }

    if (dueApprovalRequested) {
      const extra = changes.length > 0 ? `；同步更新：${changes.join('、')}` : '';
      await insertLog(
        env.DB,
        taskId,
        '申請展延期限',
        workUser,
        `申請將預計完成日由 ${existing.due_date} 改為 ${requestedDue}（原因：${nextDueReason}）${extra}`,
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
    return jsonResponse({ task: mapTaskRow(updated), dueApprovalRequested }, 200, corsHeaders);
  }

  // DELETE /api/work/:id
  if (request.method === 'DELETE' && idMatch) {
    if (!workUser.isAdmin) {
      return jsonResponse({ error: 'Forbidden: 僅管理員可刪除工作事項' }, 403, corsHeaders);
    }
    const taskId = Number(idMatch[1]);
    await env.DB.prepare('DELETE FROM work_task_logs WHERE task_id = ?').bind(taskId).run();
    await env.DB.prepare('DELETE FROM work_tasks WHERE id = ?').bind(taskId).run();
    return jsonResponse({ deleted: true, id: taskId }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
