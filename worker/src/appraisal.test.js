import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  computeMidpointPercentile,
  computeQuarterActiveMonths,
  computeQuarterlyWindow,
  evaluateCycleEditState,
  handleAppraisalRequest,
  isFullMonthOnLeave,
  resolveAppraisalAccess,
  runAppraisalDailyCron
} from './appraisal.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function createMockAppraisalDB({ members = [], leavePeriods = [], cycles = [], entries = [], awards = [], settings = {} } = {}) {
  const settingsMap = new Map([
    ['appraisal_target_projects', '["14124","13120"]'],
    ['appraisal_remind_days_before', '3'],
    ['appraisal_pm_deputies', '{}'],
    ['appraisal_ai_model', 'gemini-helium'],
    ['work_teams_mode', 'dm'],
    ['work_teams_webhook_url', 'https://prod-01.logic.azure.com/workflows/test'],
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
          return { results: Array.from(settingsMap.entries()).map(([key, value]) => ({ key, value })) };
        }
        if (sql.includes('FROM user_permissions')) {
          return { results: members };
        }
        if (sql.includes('FROM user_leave_periods')) {
          return { results: leavePeriods };
        }
        if (sql.includes('FROM managed_projects')) {
          return {
            results: [
              { proj_no: '14124', proj_name: '蘇花路廊交控中心暨交控機電系統委託民間營運管理服務' },
              { proj_no: '13120', proj_name: '113年「台9線南迴公路安朔交控中心」' }
            ]
          };
        }
        if (sql.includes('FROM appraisal_quarterly_cycles WHERE year = ? AND quarter = ?')) {
          return { results: cycles.filter(c => c.year === args[0] && c.quarter === args[1]) };
        }
        if (sql.includes('FROM appraisal_quarterly_entries')) {
          return { results: entries.filter(e => e.year === args[0] && e.quarter === args[1] && e.project_no === args[2]) };
        }
        if (sql.includes('FROM appraisal_awards')) {
          return { results: awards.filter(a => a.year === args[0]) };
        }
        return { results: [] };
      },
      async first() {
        if (sql.includes('FROM appraisal_quarterly_cycles WHERE year = ? AND quarter = ? AND project_no = ?')) {
          return cycles.find(c => c.year === args[0] && c.quarter === args[1] && c.project_no === args[2]) || null;
        }
        return null;
      },
      async run() {
        if (sql.includes('INSERT INTO unit_settings')) {
          settingsMap.set(args[0], String(args[1]));
          return { meta: { changes: 1 } };
        }
        if (sql.includes('INSERT INTO appraisal_quarterly_cycles')) {
          const [y, q, p] = args;
          let row = cycles.find(c => c.year === y && c.quarter === q && c.project_no === p);
          if (!row) {
            row = { year: y, quarter: q, project_no: p, status: 'draft', manual_open_override: 0, manual_open_until: '', last_opened_notified_date: '', last_reminded_date: '' };
            cycles.push(row);
          }
          if (sql.includes('last_opened_notified_date')) row.last_opened_notified_date = args[3];
          if (sql.includes('last_reminded_date')) row.last_reminded_date = args[3];
          if (sql.includes('manual_open_override = excluded.manual_open_override') && args.length >= 9) {
            row.status = args[3];
            row.manual_open_override = args[4];
            row.manual_open_until = args[5];
            row.custom_open_date = args[6];
            row.custom_close_date = args[7];
          }
          return { meta: { changes: 1 } };
        }
        if (sql.includes('INSERT INTO appraisal_quarterly_entries')) {
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      }
    };
    return stmt;
  };
  return { prepare };
}

describe('Quarterly Appraisal Window & Auto-Lock Logic', () => {
  it('computes week 2 Monday open and week 3 Monday close accurately across starting weekdays', () => {
    // 2026-04-01 is Wednesday (firstDow=3): week 2 Mon = 4/6, week 3 Mon = 4/13
    const q1 = computeQuarterlyWindow(2026, 1);
    expect(q1.openDate).toBe('2026-04-06');
    expect(q1.closeDate).toBe('2026-04-13');

    // 2026-10-01 is Thursday (firstDow=4): week 2 Mon = 10/5, week 3 Mon = 10/12
    const q3 = computeQuarterlyWindow(2026, 3);
    expect(q3.openDate).toBe('2026-10-05');
    expect(q3.closeDate).toBe('2026-10-12');

    // 2027-01-01 is Friday (firstDow=5): Q4 of 2026 opens 2027-01-04, closes 2027-01-11
    const q4 = computeQuarterlyWindow(2026, 4);
    expect(q4.openDate).toBe('2027-01-04');
    expect(q4.closeDate).toBe('2027-01-11');

    // Holiday override
    const custom = computeQuarterlyWindow(2026, 1, { customOpenDate: '2026-04-07', customCloseDate: '2026-04-14' });
    expect(custom.openDate).toBe('2026-04-07');
    expect(custom.closeDate).toBe('2026-04-14');
    expect(custom.hasCustomOverride).toBe(true);
  });

  it('locks before open and after deadline, and allows Admin manual reopen override', () => {
    const win = computeQuarterlyWindow(2026, 1); // 4/6 ~ 4/13
    expect(evaluateCycleEditState(null, win, new Date('2026-04-05T02:00:00.000Z')).state).toBe('before_open');
    expect(evaluateCycleEditState(null, win, new Date('2026-04-06T02:00:00.000Z')).canPmEdit).toBe(true);
    expect(evaluateCycleEditState(null, win, new Date('2026-04-13T10:00:00.000Z')).canPmEdit).toBe(true);

    const locked = evaluateCycleEditState(null, win, new Date('2026-04-14T02:00:00.000Z'));
    expect(locked.state).toBe('closed_locked');
    expect(locked.canPmEdit).toBe(false);

    // Admin manually reopens past deadline until 2026-04-20
    const reopened = evaluateCycleEditState(
      { status: 'draft', manual_open_override: 1, manual_open_until: '2026-04-20' },
      win,
      new Date('2026-04-16T02:00:00.000Z')
    );
    expect(reopened.state).toBe('open');
    expect(reopened.canPmEdit).toBe(true);
    expect(reopened.isManualReopened).toBe(true);
  });

  it('computes active months for leave periods and midpoint PR percentile accurately', () => {
    const periods = [{ start_date: '2025-02-01', end_date: '2025-07-31', note: '育嬰留停' }];
    expect(computeQuarterActiveMonths(periods, 2025, 1)).toBe(1); // Jan only
    expect(computeQuarterActiveMonths(periods, 2025, 2)).toBe(0); // Full Q2 leave
    expect(computeQuarterActiveMonths(periods, 2025, 3)).toBe(2); // Aug & Sep
    expect(isFullMonthOnLeave(periods, '2025-03')).toBe(true);
    expect(isFullMonthOnLeave(periods, '2025-08')).toBe(false);

    const sh = computeMidpointPercentile(5, 35);
    const nh = computeMidpointPercentile(5, 17);
    expect(sh.baseScore).toBeGreaterThan(nh.baseScore);
  });
});

describe('Appraisal RBAC Isolation, Inherited Deputy & Cron Notifications', () => {
  const sampleMembers = [
    {
      email: 'pm14124@ceci.com.tw',
      emp_no: '60001',
      display_name: '蘇花經理',
      is_in_unit: 1,
      role: 'pm',
      org_level: 'pm',
      primary_project: '14124',
      work_project_scope: '["14124 蘇花"]',
      default_deputy_email: 'dep14124@ceci.com.tw',
      is_on_leave: 0
    },
    {
      email: 'dep14124@ceci.com.tw',
      emp_no: '60002',
      display_name: '蘇花代理',
      is_in_unit: 1,
      role: 'user',
      org_level: 'pe',
      primary_project: '14124',
      work_project_scope: '["14124 蘇花"]',
      default_deputy_email: '',
      is_on_leave: 0
    },
    {
      email: 'eng@ceci.com.tw',
      emp_no: '60010',
      display_name: '一般工程師',
      is_in_unit: 1,
      role: 'user',
      org_level: 'engineer',
      primary_project: '14124',
      work_project_scope: '[]',
      default_deputy_email: '',
      is_on_leave: 0
    }
  ];

  it('grants inherited default deputy access and strictly isolates projects & admin endpoints', async () => {
    const db = createMockAppraisalDB({ members: sampleMembers });
    const env = { DB: db, ADMIN_EMAILS: 'admin@ceci.com.tw' };

    const engAccess = await resolveAppraisalAccess(env, { email: 'eng@ceci.com.tw' });
    expect(engAccess.canViewAppraisal).toBe(false);

    const depAccess = await resolveAppraisalAccess(env, { email: 'dep14124@ceci.com.tw' });
    expect(depAccess.canViewAppraisal).toBe(true);
    expect(depAccess.role).toBe('pm_deputy');
    expect(depAccess.scopedProjects).toEqual(['14124']);

    // Regular engineer -> 403
    const engRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/bootstrap'),
      env,
      {},
      { email: 'eng@ceci.com.tw' }
    );
    expect(engRes.status).toBe(403);

    // 14124 deputy accessing 13120 quarterly -> 403
    const crossRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/quarterly?year=2026&quarter=1&projectNo=13120'),
      env,
      {},
      { email: 'dep14124@ceci.com.tw' }
    );
    expect(crossRes.status).toBe(403);

    // 14124 PM trying to modify settings or reopen locked cycle -> 403
    const setRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remindDaysBefore: 5 })
      }),
      env,
      {},
      { email: 'pm14124@ceci.com.tw' }
    );
    expect(setRes.status).toBe(403);

    // 14124 PM asking AI Helper about 13120 -> blocked without calling Gemini
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const chatRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: '請問 13120 第一名是誰？' })
      }),
      env,
      {},
      { email: 'pm14124@ceci.com.tw' }
    );
    const chatBody = await chatRes.json();
    expect(chatBody.blocked).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends open notice on week 2 Monday and deadline reminder within N days via Cron', async () => {
    const sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response('ok', { status: 200 });
      })
    );
    const db = createMockAppraisalDB({ members: sampleMembers });
    const env = { DB: db, ADMIN_EMAILS: 'admin@ceci.com.tw' };

    // 2026-04-06 (Q1 week 2 Monday) -> sends open notice to PM + Deputy
    const openRun = await runAppraisalDailyCron(env, new Date('2026-04-06T00:30:00.000Z'));
    expect(openRun.openedSent).toBe(2);
    expect(sent.every(m => m.subject.includes('季度考核已開放'))).toBe(true);

    // Same day re-run -> idempotent (0 sent)
    const openDup = await runAppraisalDailyCron(env, new Date('2026-04-06T02:00:00.000Z'));
    expect(openDup.openedSent).toBe(0);

    // 2026-04-10 (3 days before 4/13 close) -> sends deadline reminder
    const remRun = await runAppraisalDailyCron(env, new Date('2026-04-10T00:30:00.000Z'));
    expect(remRun.remindedSent).toBe(2);
    expect(sent.some(m => m.subject.includes('截止提醒'))).toBe(true);
  });
});
