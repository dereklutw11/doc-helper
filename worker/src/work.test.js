import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  computeRecurringScheduleForDate,
  computeTaskAlertStage,
  countBusinessDaysBetween,
  handleWorkRequest,
  isTeamsEligibleEmail,
  materializeRecurringWorkTasks,
  resolveSupervisorsForTask,
  resolveUrgentTierRecipients,
  sendTeamsDueReminder
} from './work.js';
import { formatProjectShortName, formatRocDate, formatRocDateTime, formatRocPeriodTag } from './roc-date.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function createMockWorkDB({ tasks = [], members = [], subsystems = [], settings = {} } = {}) {
  let nextTaskId = tasks.length + 1;
  let nextSubId = subsystems.length + 1;
  const logs = [];
  const settingsMap = new Map([
    ['work_teams_mode', 'dm'],
    ['work_teams_webhook_url', 'https://prod-01.logic.azure.com/workflows/test'],
    ['work_stage1_days', '7'],
    ['work_stage2_days', '3'],
    ['work_stage3_days', '1'],
    ['work_unassigned_escalate_days', '1'],
    ['work_instant_notify', 'true'],
    ...Object.entries(settings)
  ]);

  const prepare = sql => {
    let args = [];
    const stmt = {
      bind(...params) {
        args = params;
        return stmt;
      },
      async all() {
        if (sql.includes('FROM unit_settings')) {
          return {
            results: Array.from(settingsMap.entries()).map(([key, value]) => ({ key, value }))
          };
        }
        if (sql.includes('FROM user_permissions')) {
          return { results: members };
        }
        if (sql.includes("FROM work_tasks WHERE status NOT IN ('closed', 'cancelled')") || sql.includes("FROM work_tasks WHERE status != 'closed'")) {
          return { results: tasks.filter(t => t.status !== 'closed' && t.status !== 'cancelled') };
        }
        if (sql.includes('FROM work_subsystems')) {
          return { results: [...subsystems] };
        }
        if (sql.includes('FROM work_tasks')) {
          return { results: [...tasks] };
        }
        return { results: [] };
      },
      async first() {
        if (sql.includes('FROM user_permissions WHERE email = ?')) {
          return members.find(m => m.email === args[0]) || null;
        }
        if (sql.includes('FROM work_tasks WHERE source_sheet_no = ?')) {
          const found = tasks.find(t => t.source_sheet_no === args[0]);
          return found ? { ...found } : null;
        }
        if (sql.includes('FROM work_tasks WHERE id = ?')) {
          const found = tasks.find(t => t.id === args[0]);
          return found ? { ...found } : null;
        }
        if (sql.includes('FROM work_subsystems WHERE id = ?')) {
          const found = subsystems.find(s => s.id === args[0]);
          return found ? { ...found } : null;
        }
        return null;
      },
      async run() {
        if (sql.includes('INSERT INTO work_tasks')) {
          const id = nextTaskId++;
          tasks.push({
            id,
            project_group: args[0],
            specialty: args[1],
            subsystem: args[2],
            title: args[3],
            progress_note: args[4],
            assignee_email: args[5],
            assignee_name: args[6],
            deputy_email: args[7],
            deputy_name: args[8],
            created_by_email: args[9],
            created_by_name: args[10],
            approval_level: args[11],
            status: 'in_progress',
            due_date: args[12],
            source_form_type: args[13],
            source_sheet_no: args[14],
            source_doc_no: args[15],
            source_url: args[16],
            unassigned_escalated_at: '',
            created_at: args[17],
            updated_at: args[18]
          });
          return { meta: { last_row_id: id } };
        }
        if (sql.includes('UPDATE work_tasks SET unassigned_escalated_at')) {
          const row = tasks.find(t => t.id === args[1]);
          if (row) row.unassigned_escalated_at = args[0];
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes("UPDATE work_tasks SET status = 'in_progress'")) {
          const row = tasks.find(t => t.id === args[2]);
          if (row) {
            row.status = 'in_progress';
            row.last_review_note = args[0];
            row.updated_at = args[1];
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes('UPDATE work_tasks SET status = ?, submitted_at = ?')) {
          const row = tasks.find(t => t.id === args[4]);
          if (row) {
            row.status = args[0];
            row.submitted_at = args[1];
            row.last_review_note = args[2];
            row.updated_at = args[3];
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes('UPDATE work_tasks SET status = ?, closed_at = ?')) {
          const row = tasks.find(t => t.id === args[4]);
          if (row) {
            row.status = args[0];
            row.closed_at = args[1];
            row.last_review_note = args[2];
            row.updated_at = args[3];
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes('UPDATE work_tasks SET due_date = ?') && sql.includes('extension_count = ?')) {
          const row = tasks.find(t => t.id === args[3]);
          if (row) {
            row.due_date = args[0];
            row.pending_due_date = '';
            row.due_change_reason = '';
            row.due_change_status = '';
            row.extension_count = args[1];
            row.updated_at = args[2];
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes("UPDATE work_tasks SET pending_due_date = ''")) {
          const row = tasks.find(t => t.id === args[2]);
          if (row) {
            row.pending_due_date = '';
            row.due_change_reason = '';
            row.due_change_status = '';
            row.last_review_note = args[0];
            row.updated_at = args[1];
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes('UPDATE work_tasks SET') && sql.includes('pending_due_date = ?')) {
          const row = tasks.find(t => t.id === args[15]);
          if (row) {
            row.project_group = args[0];
            row.specialty = args[1];
            row.subsystem = args[2];
            row.title = args[3];
            row.progress_note = args[4];
            row.assignee_email = args[5];
            row.assignee_name = args[6];
            row.deputy_email = args[7];
            row.deputy_name = args[8];
            row.approval_level = args[9];
            row.due_date = args[10];
            row.pending_due_date = args[11];
            row.due_change_reason = args[12];
            row.due_change_status = args[13];
            row.updated_at = args[14];
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes('INSERT OR IGNORE INTO work_subsystems')) {
          const exists = subsystems.some(s => s.specialty === args[0] && s.name === args[1]);
          if (!exists) {
            subsystems.push({ id: nextSubId++, specialty: args[0], name: args[1] });
          }
          return { meta: { changes: exists ? 0 : 1 } };
        }
        if (sql.includes('DELETE FROM work_subsystems WHERE id = ?')) {
          const idx = subsystems.findIndex(s => s.id === args[0]);
          if (idx >= 0) subsystems.splice(idx, 1);
          return { meta: { changes: idx >= 0 ? 1 : 0 } };
        }
        if (sql.includes("SET status = 'cancelled', cancel_reason = ?")) {
          const row = tasks.find(t => t.id === args[6]);
          if (row) {
            row.status = 'cancelled';
            row.cancel_reason = args[0];
            row.closed_at = args[1];
            row.source_sheet_no = args[2];
            row.source_doc_no = args[3];
            row.last_review_note = args[4];
            row.updated_at = args[5];
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes('DELETE FROM work_task_logs WHERE task_id = ?')) {
          return { meta: { changes: 0 } };
        }
        if (sql.includes('DELETE FROM work_tasks WHERE id = ?')) {
          const idx = tasks.findIndex(t => t.id === args[0]);
          if (idx >= 0) tasks.splice(idx, 1);
          return { meta: { changes: idx >= 0 ? 1 : 0 } };
        }
        if (sql.includes('INSERT INTO unit_settings')) {
          settingsMap.set(args[0], args[1]);
          return { meta: { changes: 1 } };
        }
        if (sql.includes('INSERT INTO work_task_logs')) {
          logs.push({ task_id: args[0], action: args[1], detail: args[4] });
          return { meta: { last_row_id: logs.length } };
        }
        return { meta: {} };
      }
    };
    return stmt;
  };

  return { prepare, _tasks: tasks, _logs: logs, _settingsMap: settingsMap };
}

describe('Work Teams 1-on-1 DM, 3-Stage Alerts & Intranet Source Tracking', () => {
  const sampleMembers = [
    { email: 'eng@ceci.com.tw', display_name: '工程師甲', is_in_unit: 1, org_level: 'engineer', work_project_scope: '["14124"]', work_specialty: '["機電"]' },
    { email: 'dep@ceci.com.tw', display_name: '代理人乙', is_in_unit: 1, org_level: 'engineer', work_project_scope: '["14124"]', work_specialty: '["機電"]' },
    { email: 'pe@ceci.com.tw', display_name: '計畫工程師丙', is_in_unit: 1, org_level: 'pe', work_project_scope: '["14124"]', work_specialty: '["機電"]' },
    { email: 'pm@ceci.com.tw', display_name: '計畫經理丁', is_in_unit: 1, org_level: 'pm', work_project_scope: '["14124"]', work_specialty: '[]' },
    { email: 'mgr@ceci.com.tw', display_name: '副理戊', is_in_unit: 1, org_level: 'manager', work_project_scope: '[]', work_specialty: '[]' }
  ];

  it('computes 3-stage alert tiers and skips weekends when counting business days', () => {
    const cfg = { stage1Days: 7, stage2Days: 3, stage3Days: 1 };
    expect(computeTaskAlertStage(10, cfg)).toBe(0);
    expect(computeTaskAlertStage(6, cfg)).toBe(1);
    expect(computeTaskAlertStage(3, cfg)).toBe(2);
    expect(computeTaskAlertStage(1, cfg)).toBe(3);
    expect(computeTaskAlertStage(-2, cfg)).toBe(3);

    // Friday 2026-12-18 -> Monday 2026-12-21 = 1 business day (skips Sat/Sun)
    expect(countBusinessDaysBetween('2026-12-18T02:00:00.000Z', new Date('2026-12-21T00:30:00.000Z'))).toBe(1);
  });

  it('routes 1-on-1 DMs by alert stage and escalates stale unassigned tasks', async () => {
    const sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response('ok', { status: 200 });
      })
    );

    const db = createMockWorkDB({
      members: sampleMembers,
      tasks: [
        // Stage 1: due in 6 days (2026-12-27) -> eng + dep ONLY
        {
          id: 1,
          project_group: '14124 蘇花',
          specialty: '機電',
          title: '照明檢修',
          assignee_email: 'eng@ceci.com.tw',
          assignee_name: '工程師甲',
          deputy_email: 'dep@ceci.com.tw',
          deputy_name: '代理人乙',
          status: 'in_progress',
          due_date: '2026-12-27',
          created_at: '2026-12-15T00:00:00.000Z'
        },
        // Unassigned for 1 business day (created Friday -> Monday) -> PE + escalate to PM & Manager
        {
          id: 2,
          project_group: '14124 蘇花',
          specialty: '機電',
          title: '峻工前確認會議來文',
          assignee_email: '',
          assignee_name: '',
          status: 'in_progress',
          due_date: '2026-12-30',
          created_at: '2026-12-18T02:00:00.000Z',
          unassigned_escalated_at: ''
        }
      ]
    });

    const res = await sendTeamsDueReminder({ DB: db }, { isTest: false, nowDate: new Date('2026-12-21T00:30:00.000Z') });
    expect(res.ok).toBe(true);
    expect(res.escalatedCount).toBe(1);

    const byEmail = new Map(sent.map(p => [p.recipientEmail, p.text]));
    expect(byEmail.has('eng@ceci.com.tw')).toBe(true);
    expect(byEmail.has('dep@ceci.com.tw')).toBe(true);
    expect(byEmail.get('eng@ceci.com.tw')).toContain('照明檢修');
    expect(byEmail.get('pe@ceci.com.tw')).toContain('待指派新工作');
    expect(byEmail.get('pe@ceci.com.tw')).not.toContain('照明檢修');
    expect(byEmail.get('pm@ceci.com.tw')).toContain('待指派逾時升級');
    expect(byEmail.get('mgr@ceci.com.tw')).toContain('待指派逾時升級');
    expect(db._tasks[1].unassigned_escalated_at).not.toBe('');
  });

  it('prevents duplicate intranet sheetNo import with 409 and sends PE notice on unassigned creation', async () => {
    const sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response('ok', { status: 200 });
      })
    );

    const db = createMockWorkDB({ members: sampleMembers });
    const env = { DB: db };
    const secretary = { email: 'eng@ceci.com.tw' };

    const r1 = await handleWorkRequest(
      new Request('https://api.example/api/work', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectGroup: '14124 蘇花',
          specialty: '機電',
          title: '來文主旨測試',
          dueDate: '2026-12-28',
          allowUnassigned: true,
          sourceFormType: '來文單',
          sourceSheetNo: 'B500330294',
          sourceUrl: 'https://ona.ceci.com.tw/SheetLayout/InDocument/DisplayLayout.aspx?SheetNo=B500330294'
        })
      }),
      env,
      {},
      secretary
    );
    expect(r1.status).toBe(201);
    const j1 = await r1.json();
    expect(j1.task.assigneeEmail).toBe('');
    expect(j1.task.sourceSheetNo).toBe('B500330294');
    expect(sent.length).toBe(1);
    expect(sent[0].recipientEmail).toBe('pe@ceci.com.tw');

    // Duplicate SheetNo -> 409
    const rDup = await handleWorkRequest(
      new Request('https://api.example/api/work', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectGroup: '14124 蘇花',
          specialty: '機電',
          title: '重複匯入',
          dueDate: '2026-12-28',
          sourceSheetNo: 'B500330294'
        })
      }),
      env,
      {},
      secretary
    );
    expect(rDup.status).toBe(409);

    const sups = resolveSupervisorsForTask(sampleMembers, { projectGroup: '14124 蘇花', specialty: '機電' }, []);
    expect(sups.pes[0].email).toBe('pe@ceci.com.tw');
    expect(sups.pms[0].email).toBe('pm@ceci.com.tw');
    expect(sups.managers[0].email).toBe('mgr@ceci.com.tw');
  });

  it('accepts Power Platform webhook URLs with explicit :443 port in PUT /api/work/settings', async () => {
    const db = createMockWorkDB({ members: sampleMembers });
    const env = { DB: db, ADMIN_EMAILS: 'mgr@ceci.com.tw' };
    const webhookUrl = 'https://defaultxxxx.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/test';

    const res = await handleWorkRequest(
      new Request('https://api.example/api/work/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamsWebhookUrl: webhookUrl })
      }),
      env,
      {},
      { email: 'mgr@ceci.com.tw' }
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.settings.teamsWebhookConfigured).toBe(true);
  });

  it('allows optional dueDate when unassigned, requires it on assignment, and sets initial dueDate without extension approval', async () => {
    const sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response('ok', { status: 200 });
      })
    );

    const db = createMockWorkDB({ members: sampleMembers });
    const env = { DB: db };
    const secretary = { email: 'eng@ceci.com.tw' };
    const pe = { email: 'pe@ceci.com.tw' };

    // 1. Unassigned POST without dueDate succeeds
    const rUnassigned = await handleWorkRequest(
      new Request('https://api.example/api/work', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectGroup: '14124 蘇花',
          specialty: '機電',
          title: '秘書匯入待分派來文',
          dueDate: '',
          allowUnassigned: true,
          sourceFormType: '來文單',
          sourceSheetNo: 'B500339999'
        })
      }),
      env,
      {},
      secretary
    );
    expect(rUnassigned.status).toBe(201);
    const created = await rUnassigned.json();
    expect(created.task.dueDate).toBe('');
    expect(sent[0].recipientEmail).toBe('pe@ceci.com.tw');
    expect(sent[0].text).toContain('尚未設定');

    // 2. Assigned POST without dueDate fails with 400
    const rAssignedNoDue = await handleWorkRequest(
      new Request('https://api.example/api/work', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectGroup: '14124 蘇花',
          specialty: '機電',
          title: '直接指派缺期限',
          assigneeEmail: 'eng@ceci.com.tw',
          assigneeName: '工程師甲',
          dueDate: ''
        })
      }),
      env,
      {},
      pe
    );
    expect(rAssignedNoDue.status).toBe(400);

    // 3. PE assigns engineer without dueDate -> 400
    const rAssignNoDue = await handleWorkRequest(
      new Request(`https://api.example/api/work/${created.task.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assigneeEmail: 'eng@ceci.com.tw',
          assigneeName: '工程師甲',
          dueDate: ''
        })
      }),
      env,
      {},
      pe
    );
    expect(rAssignNoDue.status).toBe(400);

    // 4. PE assigns engineer WITH dueDate -> 200, direct set (no extension approval)
    sent.length = 0;
    const rAssignWithDue = await handleWorkRequest(
      new Request(`https://api.example/api/work/${created.task.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assigneeEmail: 'eng@ceci.com.tw',
          assigneeName: '工程師甲',
          dueDate: '2026-12-30'
        })
      }),
      env,
      {},
      pe
    );
    expect(rAssignWithDue.status).toBe(200);
    const assigned = await rAssignWithDue.json();
    expect(assigned.dueApprovalRequested).toBe(false);
    expect(assigned.task.dueDate).toBe('2026-12-30');
    expect(assigned.task.dueChangeStatus).toBe('');
    expect(sent.some(m => m.recipientEmail === 'eng@ceci.com.tw' && m.text.includes('115/12/30'))).toBe(true);

    // 5. Subsequent dueDate change triggers extension approval
    const rExtend = await handleWorkRequest(
      new Request(`https://api.example/api/work/${created.task.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assigneeEmail: 'eng@ceci.com.tw',
          assigneeName: '工程師甲',
          dueDate: '2027-01-05',
          dueChangeReason: '配合機關期程'
        })
      }),
      env,
      {},
      pe
    );
    expect(rExtend.status).toBe(200);
    const extended = await rExtend.json();
    expect(extended.dueApprovalRequested).toBe(true);
    expect(extended.task.pendingDueDate).toBe('2027-01-05');

    // 6. Daily Teams digest formats undated unassigned task cleanly
    const digestDb = createMockWorkDB({
      members: sampleMembers,
      tasks: [
        {
          id: 99,
          project_group: '14124 蘇花',
          specialty: '機電',
          subsystem: '',
          title: '未填期限來文',
          assignee_email: '',
          assignee_name: '',
          deputy_email: '',
          deputy_name: '',
          status: 'in_progress',
          due_date: '',
          unassigned_escalated_at: '',
          created_at: '2026-12-20T01:00:00.000Z'
        }
      ]
    });
    sent.length = 0;
    const digestRes = await sendTeamsDueReminder({ DB: digestDb }, { now: new Date('2026-12-21T00:30:00.000Z') });
    expect(digestRes.ok).toBe(true);
    const peMsg = sent.find(m => m.recipientEmail === 'pe@ceci.com.tw')?.text || '';
    expect(peMsg).toContain('預計完成時間待分派設定');
    expect(peMsg).not.toContain('999 天');
  });

  it('enforces Work tab permissions on manual creation, editing, approval level, submission, scope, and self-approval', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));

    const extendedMembers = [
      ...sampleMembers,
      { email: 'other@ceci.com.tw', display_name: '工程師己', is_in_unit: 1, org_level: 'engineer', work_project_scope: '["14124"]', work_specialty: '["機電"]' },
      { email: 'pe_other@ceci.com.tw', display_name: '南迴計畫工程師', is_in_unit: 1, org_level: 'pe', work_project_scope: '["13120"]', work_specialty: '["交控"]' }
    ];
    const db = createMockWorkDB({
      members: extendedMembers,
      tasks: [
        {
          id: 1,
          project_group: '14124 蘇花',
          specialty: '機電',
          subsystem: '',
          title: '甲的工作',
          progress_note: '',
          assignee_email: 'eng@ceci.com.tw',
          assignee_name: '工程師甲',
          deputy_email: 'dep@ceci.com.tw',
          deputy_name: '代理人乙',
          created_by_email: 'eng@ceci.com.tw',
          created_by_name: '工程師甲',
          approval_level: 'manager',
          status: 'in_progress',
          due_date: '2026-12-30',
          pending_due_date: '',
          due_change_reason: '',
          due_change_status: '',
          extension_count: 0,
          created_at: '2026-12-20T00:00:00.000Z',
          updated_at: '2026-12-20T00:00:00.000Z'
        },
        {
          id: 2,
          project_group: '14124 蘇花',
          specialty: '機電',
          subsystem: '',
          title: '待指派無期限',
          progress_note: '',
          assignee_email: '',
          assignee_name: '',
          deputy_email: '',
          deputy_name: '',
          created_by_email: 'eng@ceci.com.tw',
          created_by_name: '工程師甲',
          approval_level: 'pe',
          status: 'in_progress',
          due_date: '',
          pending_due_date: '',
          due_change_reason: '',
          due_change_status: '',
          extension_count: 0,
          created_at: '2026-12-20T00:00:00.000Z',
          updated_at: '2026-12-20T00:00:00.000Z'
        },
        {
          id: 3,
          project_group: '14124 蘇花',
          specialty: '機電',
          subsystem: '',
          title: 'PE 自己的工作',
          progress_note: '',
          assignee_email: 'pe@ceci.com.tw',
          assignee_name: '計畫工程師丙',
          deputy_email: '',
          deputy_name: '',
          created_by_email: 'pe@ceci.com.tw',
          created_by_name: '計畫工程師丙',
          approval_level: 'pe',
          status: 'review_pe',
          due_date: '2026-12-30',
          pending_due_date: '2027-01-10',
          due_change_reason: '測試展延',
          due_change_status: 'pending',
          extension_count: 0,
          created_at: '2026-12-20T00:00:00.000Z',
          updated_at: '2026-12-20T00:00:00.000Z'
        }
      ]
    });
    const env = { DB: db };
    const req = (path, method, body) =>
      new Request(`https://api.example${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });

    // 1. Non-supervisor manual POST cannot create unassigned task or assign someone else
    const rManualUnassigned = await handleWorkRequest(
      req('/api/work', 'POST', {
        projectGroup: '14124 蘇花',
        specialty: '機電',
        title: '手動嘗試待指派',
        dueDate: '2026-12-30',
        allowUnassigned: true
      }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rManualUnassigned.status).toBe(201);
    expect((await rManualUnassigned.json()).task.assigneeEmail).toBe('eng@ceci.com.tw');

    const rAssignOther = await handleWorkRequest(
      req('/api/work', 'POST', {
        projectGroup: '14124 蘇花',
        specialty: '機電',
        title: '嘗試指派別人',
        dueDate: '2026-12-30',
        assigneeEmail: 'other@ceci.com.tw',
        assigneeName: '工程師己'
      }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rAssignOther.status).toBe(201);
    expect((await rAssignOther.json()).task.assigneeEmail).toBe('eng@ceci.com.tw');

    // 2. Unrelated engineer cannot PUT or submit another colleague's task
    const rOtherPut = await handleWorkRequest(
      req('/api/work/1', 'PUT', { title: '偷改標題' }),
      env,
      {},
      { email: 'other@ceci.com.tw' }
    );
    expect(rOtherPut.status).toBe(403);

    const rOtherSubmit = await handleWorkRequest(
      req('/api/work/1/action', 'POST', { action: 'submit' }),
      env,
      {},
      { email: 'other@ceci.com.tw' }
    );
    expect(rOtherSubmit.status).toBe(403);

    // 3. Assignee cannot lower approvalLevel, but can update progressNote
    const rLowerLevel = await handleWorkRequest(
      req('/api/work/1', 'PUT', { approvalLevel: 'pe' }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rLowerLevel.status).toBe(403);

    const rSelfNote = await handleWorkRequest(
      req('/api/work/1', 'PUT', { progressNote: '已完成初稿' }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rSelfNote.status).toBe(200);

    // 4. Cannot submit unassigned/undated task
    const rSubmitUnassigned = await handleWorkRequest(
      req('/api/work/2/action', 'POST', { action: 'submit' }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rSubmitUnassigned.status).toBe(400);

    // 5. Out-of-scope PE cannot edit or approve task in another project
    const rOutScopePut = await handleWorkRequest(
      req('/api/work/1', 'PUT', { progressNote: '跨案修改' }),
      env,
      {},
      { email: 'pe_other@ceci.com.tw' }
    );
    expect(rOutScopePut.status).toBe(403);

    // Submit task 1 legitimately via assignee, then test out-of-scope PE approve
    const rValidSubmit = await handleWorkRequest(
      req('/api/work/1/action', 'POST', { action: 'submit' }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rValidSubmit.status).toBe(200);

    const rOutScopeApprove = await handleWorkRequest(
      req('/api/work/1/action', 'POST', { action: 'approve' }),
      env,
      {},
      { email: 'pe_other@ceci.com.tw' }
    );
    expect(rOutScopeApprove.status).toBe(403);

    // 6. Supervisor cannot self-approve own task or own extension; PM in scope can approve PE extension
    const rSelfApprove = await handleWorkRequest(
      req('/api/work/3/action', 'POST', { action: 'approve' }),
      env,
      {},
      { email: 'pe@ceci.com.tw' }
    );
    expect(rSelfApprove.status).toBe(403);

    const rSelfDue = await handleWorkRequest(
      req('/api/work/3/action', 'POST', { action: 'approve_due' }),
      env,
      {},
      { email: 'pe@ceci.com.tw' }
    );
    expect(rSelfDue.status).toBe(403);

    // Out-of-scope/same-tier PE cannot approve PE's extension; add in-scope peer PE to test tier check
    extendedMembers.push({
      email: 'pe_peer@ceci.com.tw',
      display_name: '同階計畫工程師',
      is_in_unit: 1,
      org_level: 'pe',
      work_project_scope: '["14124"]',
      work_specialty: '["機電"]'
    });
    const rPeerPeDue = await handleWorkRequest(
      req('/api/work/3/action', 'POST', { action: 'approve_due' }),
      env,
      {},
      { email: 'pe_peer@ceci.com.tw' }
    );
    expect(rPeerPeDue.status).toBe(403);

    const rPmDue = await handleWorkRequest(
      req('/api/work/3/action', 'POST', { action: 'approve_due' }),
      env,
      {},
      { email: 'pm@ceci.com.tw' }
    );
    expect(rPmDue.status).toBe(200);
    expect((await rPmDue.json()).task.dueDate).toBe('2027-01-10');

    // 7. Deletion: regular engineer & out-of-scope PE get 403; in-scope PE soft-cancels with required reason
    const rEngDel = await handleWorkRequest(
      req('/api/work/2', 'DELETE', { reason: '免列管歸檔' }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rEngDel.status).toBe(403);

    const rOutScopeDel = await handleWorkRequest(
      req('/api/work/2', 'DELETE', { reason: '免列管歸檔' }),
      env,
      {},
      { email: 'pe_other@ceci.com.tw' }
    );
    expect(rOutScopeDel.status).toBe(403);

    const rNoReasonDel = await handleWorkRequest(
      req('/api/work/2', 'DELETE'),
      env,
      {},
      { email: 'pe@ceci.com.tw' }
    );
    expect(rNoReasonDel.status).toBe(400);

    const rPeDel = await handleWorkRequest(
      req('/api/work/2', 'DELETE', { reason: '免列管歸檔', note: '無須列管' }),
      env,
      {},
      { email: 'pe@ceci.com.tw' }
    );
    expect(rPeDel.status).toBe(200);
    const delJson = await rPeDel.json();
    expect(delJson.cancelled).toBe(true);
    expect(delJson.task.status).toBe('cancelled');
    expect(delJson.task.cancelReason).toBe('免列管歸檔');
    expect(db._tasks.some(t => t.id === 2 && t.status === 'cancelled')).toBe(true);
  });

  it('enforces cancel reason source lock rules and admin-only permanent delete', async () => {
    const db = createMockWorkDB({
      members: sampleMembers,
      tasks: [
        {
          id: 10,
          project_group: '14124 蘇花',
          specialty: '機電',
          title: '免列管來文',
          assignee_email: '',
          assignee_name: '',
          status: 'in_progress',
          due_date: '',
          source_sheet_no: 'S100',
          source_doc_no: 'D100'
        },
        {
          id: 11,
          project_group: '14124 蘇花',
          specialty: '機電',
          title: '誤繕來文',
          assignee_email: '',
          assignee_name: '',
          status: 'in_progress',
          due_date: '',
          source_sheet_no: 'S101',
          source_doc_no: 'D101'
        }
      ]
    });
    const env = { DB: db, ADMIN_EMAILS: 'mgr@ceci.com.tw' };
    const req = (path, method, body) =>
      new Request(`https://api.example${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });

    // 1. 免列管歸檔 retains source_sheet_no -> re-import returns 409
    const rExempt = await handleWorkRequest(
      req('/api/work/10', 'DELETE', { reason: '免列管歸檔', note: '例行備查' }),
      env,
      {},
      { email: 'pe@ceci.com.tw' }
    );
    expect(rExempt.status).toBe(200);
    const rDupExempt = await handleWorkRequest(
      req('/api/work', 'POST', {
        projectGroup: '14124 蘇花',
        specialty: '機電',
        title: '重複來文',
        allowUnassigned: true,
        sourceSheetNo: 'S100'
      }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rDupExempt.status).toBe(409);

    // 2. 誤繕 clears source_sheet_no -> re-import allowed (201)
    const rTypo = await handleWorkRequest(
      req('/api/work/11', 'DELETE', { reason: '誤繕' }),
      env,
      {},
      { email: 'pe@ceci.com.tw' }
    );
    expect(rTypo.status).toBe(200);
    expect(db._tasks.find(t => t.id === 11)?.source_sheet_no).toBe('');
    const rReimport = await handleWorkRequest(
      req('/api/work', 'POST', {
        projectGroup: '14124 蘇花',
        specialty: '機電',
        title: '重匯正確來文',
        allowUnassigned: true,
        sourceSheetNo: 'S101'
      }),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(rReimport.status).toBe(201);

    // 3. ?permanent=true forbidden for non-admin PE, allowed for admin
    const rPermPe = await handleWorkRequest(
      req('/api/work/11?permanent=true', 'DELETE'),
      env,
      {},
      { email: 'pe@ceci.com.tw' }
    );
    expect(rPermPe.status).toBe(403);
    const rPermAdmin = await handleWorkRequest(
      req('/api/work/11?permanent=true', 'DELETE'),
      env,
      {},
      { email: 'mgr@ceci.com.tw' }
    );
    expect(rPermAdmin.status).toBe(200);
    expect(db._tasks.some(t => t.id === 11)).toBe(false);
  });

  it('allows engineers with assigned specialty to manage only that specialty subsystems', async () => {
    const db = createMockWorkDB({
      members: [
        ...sampleMembers,
        {
          email: 'admin_spec@ceci.com.tw',
          display_name: '行政專員',
          is_in_unit: 1,
          org_level: 'engineer',
          work_project_scope: '[]',
          work_specialty: '["行政"]'
        },
        {
          email: 'plain_eng@ceci.com.tw',
          display_name: '一般工程師',
          is_in_unit: 1,
          org_level: 'engineer',
          work_project_scope: '[]',
          work_specialty: '[]'
        }
      ],
      subsystems: [{ id: 1, specialty: '機電', name: '照明系統' }]
    });
    const env = { DB: db, ADMIN_EMAILS: 'mgr@ceci.com.tw' };
    const req = (path, method, body) =>
      new Request(`https://api.example${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });

    // Engineer without specialty cannot manage
    const rPlain = await handleWorkRequest(
      req('/api/work/subsystems', 'POST', { specialty: '行政', name: '考勤' }),
      env,
      {},
      { email: 'plain_eng@ceci.com.tw' }
    );
    expect(rPlain.status).toBe(403);

    // Engineer with 行政 can add 行政 subsystem, blocked on 機電
    const rAddAdmin = await handleWorkRequest(
      req('/api/work/subsystems', 'POST', { specialty: '行政', name: '公文管考' }),
      env,
      {},
      { email: 'admin_spec@ceci.com.tw' }
    );
    expect(rAddAdmin.status).toBe(201);
    const added = (await rAddAdmin.json()).subsystems.find(s => s.name === '公文管考');
    expect(added).toBeTruthy();

    const rAddCross = await handleWorkRequest(
      req('/api/work/subsystems', 'POST', { specialty: '機電', name: '越權系統' }),
      env,
      {},
      { email: 'admin_spec@ceci.com.tw' }
    );
    expect(rAddCross.status).toBe(403);

    const rDelCross = await handleWorkRequest(
      req('/api/work/subsystems/1', 'DELETE'),
      env,
      {},
      { email: 'admin_spec@ceci.com.tw' }
    );
    expect(rDelCross.status).toBe(403);

    const rDelOwn = await handleWorkRequest(
      req(`/api/work/subsystems/${added.id}`, 'DELETE'),
      env,
      {},
      { email: 'admin_spec@ceci.com.tw' }
    );
    expect(rDelOwn.status).toBe(200);

    // PE with 機電 cannot add 行政 subsystem
    const rPeCross = await handleWorkRequest(
      req('/api/work/subsystems', 'POST', { specialty: '行政', name: '越權行政' }),
      env,
      {},
      { email: 'pe@ceci.com.tw' }
    );
    expect(rPeCross.status).toBe(403);

    // Manager/admin can manage all
    const rMgrAdd = await handleWorkRequest(
      req('/api/work/subsystems', 'POST', { specialty: '行政', name: '資產盤點' }),
      env,
      {},
      { email: 'mgr@ceci.com.tw' }
    );
    expect(rMgrAdd.status).toBe(201);
  });

  it('filters non-CECI emails from Teams 1-on-1 DM and records cron lastRun summary', async () => {
    expect(isTeamsEligibleEmail('alice@ceci.com.tw')).toBe(true);
    expect(isTeamsEligibleEmail('lizi14024@gmail.com')).toBe(false);
    expect(isTeamsEligibleEmail('invalid-email')).toBe(false);

    const sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response('ok', { status: 200 });
      })
    );

    const now = new Date('2026-12-23T00:30:00.000Z'); // 08:30 UTC+8
    const db = createMockWorkDB({
      members: [
        ...sampleMembers,
        { email: 'ext@gmail.com', display_name: '外部帳號', is_in_unit: 1, org_level: 'engineer', work_project_scope: '["14124"]', work_specialty: '["機電"]' }
      ],
      tasks: [
        {
          id: 32,
          project_group: '14124 蘇花',
          specialty: '機電',
          subsystem: '照明',
          title: '急件測試',
          assignee_email: 'ext@gmail.com',
          assignee_name: '外部帳號',
          deputy_email: 'dep@ceci.com.tw',
          deputy_name: '代理人乙',
          status: 'in_progress',
          due_date: '2026-12-24',
          created_at: '2026-12-22T01:00:00.000Z',
          updated_at: '2026-12-22T01:00:00.000Z'
        }
      ],
      settings: {
        work_stage1_days: '5',
        work_stage2_days: '3',
        work_stage3_days: '1'
      }
    });

    const result = await sendTeamsDueReminder(
      { DB: db, ADMIN_EMAILS: 'admin_extra@ceci.com.tw' },
      { isTest: false, nowDate: now, triggerSource: 'cron' }
    );

    expect(result.ok).toBe(true);
    expect(result.skippedExternalCount).toBe(1);
    expect(sent.some(m => m.recipientEmail === 'ext@gmail.com')).toBe(false);
    expect(sent.some(m => m.recipientEmail === 'dep@ceci.com.tw')).toBe(true);
    expect(sent.some(m => m.recipientEmail === 'pe@ceci.com.tw')).toBe(true);
    expect(sent.some(m => m.recipientEmail === 'pm@ceci.com.tw')).toBe(true);
    expect(sent.some(m => m.recipientEmail === 'mgr@ceci.com.tw')).toBe(true);
    expect(sent.some(m => m.recipientEmail === 'admin_extra@ceci.com.tw')).toBe(true);

    const lastRun = JSON.parse(db._settingsMap.get('work_teams_last_run') || '{}');
    expect(lastRun.source).toBe('cron');
    expect(lastRun.skippedExternalCount).toBe(1);
    expect(lastRun.sentCount).toBe(5);
  });

  it('resolves urgent tiered recipients on create/assign based on remaining days', () => {
    const now = new Date('2026-12-23T01:00:00.000Z'); // 2026-12-23 09:00 UTC+8
    const settings = { stage1Days: 5, stage2Days: 3, stage3Days: 1 };
    const baseTask = {
      projectGroup: '14124 蘇花',
      specialty: '機電',
      assigneeEmail: 'eng@ceci.com.tw',
      deputyEmail: 'dep@ceci.com.tw'
    };

    // 1 day left -> stage 3 -> ALL (eng, dep, pe, pm, mgr, admin)
    const s3 = resolveUrgentTierRecipients(
      { ...baseTask, dueDate: '2026-12-24' },
      settings,
      sampleMembers,
      ['admin@ceci.com.tw'],
      now
    );
    expect(s3.stage).toBe(3);
    expect(s3.recipients).toEqual(
      expect.arrayContaining([
        'eng@ceci.com.tw',
        'dep@ceci.com.tw',
        'pe@ceci.com.tw',
        'pm@ceci.com.tw',
        'mgr@ceci.com.tw',
        'admin@ceci.com.tw'
      ])
    );

    // 2 days left -> stage 2 -> eng, dep, pe only
    const s2 = resolveUrgentTierRecipients(
      { ...baseTask, dueDate: '2026-12-25' },
      settings,
      sampleMembers,
      ['admin@ceci.com.tw'],
      now
    );
    expect(s2.stage).toBe(2);
    expect(s2.recipients).toEqual(expect.arrayContaining(['eng@ceci.com.tw', 'dep@ceci.com.tw', 'pe@ceci.com.tw']));
    expect(s2.recipients).not.toContain('pm@ceci.com.tw');
    expect(s2.recipients).not.toContain('mgr@ceci.com.tw');

    // 5 days left -> stage 1 -> eng, dep only
    const s1 = resolveUrgentTierRecipients(
      { ...baseTask, dueDate: '2026-12-28' },
      settings,
      sampleMembers,
      ['admin@ceci.com.tw'],
      now
    );
    expect(s1.stage).toBe(1);
    expect(s1.recipients).toEqual(expect.arrayContaining(['eng@ceci.com.tw', 'dep@ceci.com.tw']));
    expect(s1.recipients).not.toContain('pe@ceci.com.tw');
  });

  it('forwards external email with isExternal flag when allowExternalEmail is enabled', async () => {
    const sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response('ok', { status: 200 });
      })
    );

    const now = new Date('2026-12-23T00:30:00.000Z');
    const db = createMockWorkDB({
      members: [
        ...sampleMembers,
        { email: 'ext@gmail.com', display_name: '外部帳號', is_in_unit: 1, org_level: 'engineer', work_project_scope: '["14124"]', work_specialty: '["機電"]' }
      ],
      tasks: [
        {
          id: 33,
          project_group: '14124 蘇花',
          specialty: '機電',
          subsystem: '照明',
          title: '分流測試',
          assignee_email: 'ext@gmail.com',
          assignee_name: '外部帳號',
          deputy_email: 'dep@ceci.com.tw',
          deputy_name: '代理人乙',
          status: 'in_progress',
          due_date: '2026-12-24',
          created_at: '2026-12-22T01:00:00.000Z',
          updated_at: '2026-12-22T01:00:00.000Z'
        }
      ],
      settings: {
        work_teams_allow_external: 'true',
        work_stage1_days: '5',
        work_stage2_days: '3',
        work_stage3_days: '1'
      }
    });

    const result = await sendTeamsDueReminder({ DB: db }, { isTest: false, nowDate: now, triggerSource: 'cron' });
    expect(result.ok).toBe(true);
    expect(result.skippedExternalCount).toBe(0);

    const extMsg = sent.find(m => m.recipientEmail === 'ext@gmail.com');
    const ceciMsg = sent.find(m => m.recipientEmail === 'dep@ceci.com.tw');
    expect(extMsg?.isExternal).toBe(true);
    expect(ceciMsg?.isExternal).toBe(false);
  });
});

describe('ROC date helpers, canonical project abbreviations & monthly recurring work', () => {
  it('formats ROC dates, timestamps, period tags, and canonical project short names', () => {
    expect(formatRocDate('2026-12-24')).toBe('115/12/24');
    expect(formatRocDateTime('2026-12-24T12:30:00.000Z')).toBe('115/12/24 20:30');
    expect(formatRocPeriodTag(2027, 1)).toBe('[116/01]');
    expect(formatProjectShortName('14124', '蘇花路廊')).toBe('14124 蘇花');
    expect(formatProjectShortName('13120', '113年「台9線南迴公路」')).toBe('13120 南迴');
    expect(formatProjectShortName('16937', 'AI智慧交控監測系統')).toBe('16937 AI智慧');
    expect(formatProjectShortName('', '')).toBe('組務／跨案');
  });

  it('computes month-end clamping, cross-month lead days, and endDate cutoffs', () => {
    // 2027-02 has 28 days; dueDay=31, leadDays=5 -> generates on 2027-02-23
    const febPeriods = computeRecurringScheduleForDate(
      { dueDay: 31, leadDays: 5, endDate: '' },
      new Date('2027-02-23T01:00:00.000Z')
    );
    expect(febPeriods).toHaveLength(1);
    expect(febPeriods[0].dueDate).toBe('2027-02-28');
    expect(febPeriods[0].rocTag).toBe('[116/02]');

    // Cross-month: dueDay=5, leadDays=7 checked on 2026-12-29 -> triggers 2027-01-05
    const crossPeriods = computeRecurringScheduleForDate(
      { dueDay: 5, leadDays: 7, endDate: '' },
      new Date('2026-12-29T01:00:00.000Z')
    );
    expect(crossPeriods).toHaveLength(1);
    expect(crossPeriods[0].period).toBe('2027-01');
    expect(crossPeriods[0].dueDate).toBe('2027-01-05');
    expect(crossPeriods[0].rocTag).toBe('[116/01]');

    // Respects endDate cutoff
    const ended = computeRecurringScheduleForDate(
      { dueDay: 5, leadDays: 7, endDate: '2026-12-31' },
      new Date('2026-12-29T01:00:00.000Z')
    );
    expect(ended).toHaveLength(0);
  });

  it('materializes recurring work idempotently and auto-reroutes on-leave assignee to deputy', async () => {
    const tasks = [];
    const logs = [];
    const rules = [
      {
        id: 7,
        project_group: '14124 蘇花',
        specialty: '行政',
        subsystem: '',
        title_template: '月報彙整陳核',
        assignee_email: 'eng@ceci.com.tw',
        assignee_name: '王小明',
        deputy_email: '',
        deputy_name: '',
        approval_level: 'pe',
        progress_note: '每月固定提報',
        due_day: 25,
        lead_days: 7,
        end_date: '',
        is_active: 1,
        last_generated_period: '',
        created_by_email: 'admin@ceci.com.tw',
        created_by_name: '副理'
      }
    ];
    const members = [
      {
        email: 'eng@ceci.com.tw',
        display_name: '王小明',
        org_level: 'engineer',
        is_on_leave: 1,
        default_deputy_email: 'dep@ceci.com.tw',
        work_project_scope: '["14124"]',
        work_specialty: '["行政"]'
      },
      {
        email: 'dep@ceci.com.tw',
        display_name: '陳代理人',
        org_level: 'engineer',
        is_on_leave: 0,
        default_deputy_email: '',
        work_project_scope: '["14124"]',
        work_specialty: '["行政"]'
      }
    ];

    const db = {
      prepare(sql) {
        let args = [];
        return {
          bind(...p) {
            args = p;
            return this;
          },
          async all() {
            if (sql.includes('FROM work_recurring_rules')) return { results: rules.filter(r => r.is_active === 1) };
            if (sql.includes('FROM user_permissions')) return { results: members };
            return { results: [] };
          },
          async first() {
            if (sql.includes('FROM work_tasks WHERE recurring_rule_id = ? AND recurring_period = ?')) {
              return tasks.find(t => t.recurring_rule_id === args[0] && t.recurring_period === args[1]) || null;
            }
            if (sql.includes('FROM work_recurring_rules WHERE id = ?')) {
              return rules.find(r => r.id === args[0]) || null;
            }
            return null;
          },
          async run() {
            if (sql.includes('INSERT INTO work_tasks')) {
              const id = tasks.length + 1;
              tasks.push({
                id,
                title: args[3],
                progress_note: args[4],
                assignee_email: args[5],
                assignee_name: args[6],
                due_date: args[12],
                recurring_rule_id: args[13],
                recurring_period: args[14]
              });
              return { meta: { last_row_id: id } };
            }
            if (sql.includes('INSERT INTO work_task_logs')) {
              logs.push({ task_id: args[0], action: args[1], detail: args[4] });
              return { meta: { changes: 1 } };
            }
            if (sql.includes('UPDATE work_recurring_rules SET last_generated_period')) {
              const r = rules.find(x => x.id === args[2]);
              if (r) r.last_generated_period = args[0];
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
        };
      }
    };

    // 1st run while eng is on leave -> routed to default deputy 陳代理人
    const r1 = await materializeRecurringWorkTasks({ DB: db }, { nowDate: new Date('2026-12-20T01:00:00.000Z') });
    expect(r1.createdCount).toBe(1);
    expect(tasks[0].title).toBe('[115/12] 月報彙整陳核');
    expect(tasks[0].assignee_email).toBe('dep@ceci.com.tw');
    expect(tasks[0].assignee_name).toBe('陳代理人');
    expect(tasks[0].progress_note).toContain('留職停薪');

    // 2nd run same day -> idempotent skip
    const r2 = await materializeRecurringWorkTasks({ DB: db }, { nowDate: new Date('2026-12-20T02:00:00.000Z') });
    expect(r2.createdCount).toBe(0);
    expect(r2.skippedCount).toBe(1);

    // Return from leave in next month -> auto-restores original assignee 王小明
    members[0].is_on_leave = 0;
    const r3 = await materializeRecurringWorkTasks({ DB: db }, { nowDate: new Date('2027-01-20T01:00:00.000Z') });
    expect(r3.createdCount).toBe(1);
    expect(tasks[1].title).toBe('[116/01] 月報彙整陳核');
    expect(tasks[1].assignee_email).toBe('eng@ceci.com.tw');
    expect(tasks[1].assignee_name).toBe('王小明');
    expect(logs).toHaveLength(2);
  });
});
