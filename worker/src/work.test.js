import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  computeTaskAlertStage,
  countBusinessDaysBetween,
  handleWorkRequest,
  resolveSupervisorsForTask,
  sendTeamsDueReminder
} from './work.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function createMockWorkDB({ tasks = [], members = [], settings = {} } = {}) {
  let nextTaskId = tasks.length + 1;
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
        if (sql.includes("FROM work_tasks WHERE status != 'closed'")) {
          return { results: tasks.filter(t => t.status !== 'closed') };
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
          return tasks.find(t => t.source_sheet_no === args[0]) || null;
        }
        if (sql.includes('FROM work_tasks WHERE id = ?')) {
          return tasks.find(t => t.id === args[0]) || null;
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

  return { prepare, _tasks: tasks, _logs: logs };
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
});
