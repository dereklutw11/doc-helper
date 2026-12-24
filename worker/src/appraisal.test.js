import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  APPRAISAL_START_QUARTER,
  APPRAISAL_START_YEAR,
  computeMidpointPercentile,
  computeQuarterActiveMonths,
  computeQuarterlyWindow,
  evaluateCycleEditState,
  getMostRecentCompletedQuarter,
  handleAppraisalRequest,
  isBeforeAppraisalStart,
  isFullMonthOnLeave,
  resolveAppraisalAccess,
  runAppraisalDailyCron
} from './appraisal.js';
import { classifyEmpEmploymentType } from './projects.js';
import {
  ANNUAL_COMMENT_MAX_CHARS,
  computeAnnualCalibrationRow,
  enforceCommentCharLimit,
  sortCalibratedRoster
} from './appraisal-annual.js';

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

  it('sends open notice on week 2 Monday and deadline reminder within N days via Cron (starting 115 Q4)', async () => {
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

    // 2026-04-06 (115 Q1) is BEFORE start baseline (115 Q4) -> MUST be skipped
    const preStartRun = await runAppraisalDailyCron(env, new Date('2026-04-06T00:30:00.000Z'));
    expect(preStartRun.skipped).toBe(true);
    expect(preStartRun.openedSent).toBe(0);
    expect(sent.length).toBe(0);

    // 2027-01-04 (115 Q4 week 2 Monday) -> sends open notice to PM + Deputy
    const openRun = await runAppraisalDailyCron(env, new Date('2027-01-04T00:30:00.000Z'));
    expect(openRun.year).toBe(2026);
    expect(openRun.quarter).toBe(4);
    expect(openRun.openedSent).toBe(2);
    expect(sent.every(m => m.subject.includes('季度考核已開放'))).toBe(true);

    // Same day re-run -> idempotent (0 sent)
    const openDup = await runAppraisalDailyCron(env, new Date('2027-01-04T02:00:00.000Z'));
    expect(openDup.openedSent).toBe(0);

    // 2027-01-08 (3 days before 1/11 close) -> sends deadline reminder
    const remRun = await runAppraisalDailyCron(env, new Date('2027-01-08T00:30:00.000Z'));
    expect(remRun.remindedSent).toBe(2);
    expect(sent.some(m => m.subject.includes('截止提醒'))).toBe(true);
  });

  it('clamps appraisal start baseline to 115 Q4 and marks pre-2026-10 evidence months as not_started', async () => {
    expect(APPRAISAL_START_YEAR).toBe(2026);
    expect(APPRAISAL_START_QUARTER).toBe(4);
    expect(isBeforeAppraisalStart(2026, 3)).toBe(true);
    expect(isBeforeAppraisalStart(2026, 4)).toBe(false);
    expect(isBeforeAppraisalStart(2027, 1)).toBe(false);
    expect(getMostRecentCompletedQuarter(new Date('2026-12-24T04:00:00.000Z'))).toEqual({ year: 2026, quarter: 4 });
    expect(getMostRecentCompletedQuarter(new Date('2027-04-10T04:00:00.000Z'))).toEqual({ year: 2027, quarter: 1 });

    const db = createMockAppraisalDB({ members: sampleMembers });
    const env = { DB: db, ADMIN_EMAILS: 'admin@ceci.com.tw' };
    const evRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/evidence?year=2026'),
      env,
      {},
      { email: 'admin@ceci.com.tw' }
    );
    const evBody = await evRes.json();
    expect(evBody.matrix.length).toBeGreaterThan(0);
    const row = evBody.matrix[0];
    expect(row.months.slice(0, 9).every(s => s === 'not_started')).toBe(true);
    expect(row.months.slice(9).every(s => s === 'missing')).toBe(true);
  });

  it('requires performance and improvement comments on rank 1 and last rank upon submit while keeping draft save permissive', async () => {
    const db = createMockAppraisalDB({ members: sampleMembers });
    const env = { DB: db, ADMIN_EMAILS: 'admin@ceci.com.tw' };
    const incompleteEntries = [
      { employeeEmail: 'a@ceci.com.tw', employeeName: '甲', rankOrder: 1, isExempt: false, commentPerformance: '佳', commentImprovement: '' },
      { employeeEmail: 'b@ceci.com.tw', employeeName: '乙', rankOrder: 2, isExempt: false, commentPerformance: '', commentImprovement: '' },
      { employeeEmail: 'c@ceci.com.tw', employeeName: '丙', rankOrder: 3, isExempt: false, commentPerformance: '', commentImprovement: '加強追蹤' }
    ];

    // Draft save stays permissive
    const draftRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/quarterly/save', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: 2026, quarter: 4, projectNo: '14124', entries: incompleteEntries })
      }),
      env,
      {},
      { email: 'admin@ceci.com.tw' }
    );
    expect(draftRes.status).toBe(200);

    // Submit rejects missing comments on 1st and last rank
    const badSubmitRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/quarterly/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: 2026, quarter: 4, projectNo: '14124', entries: incompleteEntries })
      }),
      env,
      {},
      { email: 'admin@ceci.com.tw' }
    );
    expect(badSubmitRes.status).toBe(400);
    const badBody = await badSubmitRes.json();
    expect(badBody.error).toContain('第 1 名');
    expect(badBody.error).toContain('最後一名');

    // Submit succeeds when 1st and last are filled (middle stays optional)
    const validEntries = [
      { employeeEmail: 'a@ceci.com.tw', employeeName: '甲', rankOrder: 1, isExempt: false, commentPerformance: '準時交付', commentImprovement: '可加強文件摘要' },
      { employeeEmail: 'b@ceci.com.tw', employeeName: '乙', rankOrder: 2, isExempt: false, commentPerformance: '', commentImprovement: '' },
      { employeeEmail: 'c@ceci.com.tw', employeeName: '丙', rankOrder: 3, isExempt: false, commentPerformance: '例行完成', commentImprovement: '須強化逾期預警' }
    ];
    const okSubmitRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/quarterly/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: 2026, quarter: 4, projectNo: '14124', entries: validEntries })
      }),
      env,
      {},
      { email: 'admin@ceci.com.tw' }
    );
    expect(okSubmitRes.status).toBe(200);
  });

  it('classifies employee number into fullTime, temp, or other accurately', () => {
    expect(classifyEmpEmploymentType('60001')).toBe('fullTime');
    expect(classifyEmpEmploymentType('012345')).toBe('fullTime');
    expect(classifyEmpEmploymentType('TM001')).toBe('temp');
    expect(classifyEmpEmploymentType('ab123')).toBe('temp');
    expect(classifyEmpEmploymentType('A1')).toBe('other');
    expect(classifyEmpEmploymentType('')).toBe('other');
  });
});

describe('Phase 2 Annual Calibration, Anti-Bias Guardrails & RBAC', () => {
  it('enforces hard 200-char limit preferring sentence boundary', () => {
    const short = '準時交付交控系統 FAT 報告，無逾期。';
    expect(enforceCommentCharLimit(short)).toBe(short);

    const longSentence = `${'甲'.repeat(160)}。${'乙'.repeat(80)}。`;
    const clamped = enforceCommentCharLimit(longSentence, ANNUAL_COMMENT_MAX_CHARS);
    expect(Array.from(clamped).length).toBeLessThanOrEqual(200);
    expect(clamped.endsWith('。')).toBe(true);

    const longNoPunct = '丙'.repeat(250);
    expect(Array.from(enforceCommentCharLimit(longNoPunct, ANNUAL_COMMENT_MAX_CHARS)).length).toBe(200);
  });

  it('computes midpoint PR, complexity/hardship adj, award cap, leave months, and 14124 tie-break', () => {
    const mSh = { email: 'sh@ceci.com.tw', empNo: '60001', displayName: '蘇花員', primaryProject: '14124', orgLevel: 'engineer', leavePeriods: [] };
    const mNh = { email: 'nh@ceci.com.tw', empNo: '60002', displayName: '南迴員', primaryProject: '13120', orgLevel: 'engineer', leavePeriods: [{ start_date: '2026-01-01', end_date: '2026-03-31' }] };

    const weights = { '14124': { complexity: 4, hardship: 0 }, '13120': { complexity: 0, hardship: 1 }, awardCap: 12 };
    const rowSh = computeAnnualCalibrationRow({
      member: mSh,
      quarterlyByQ: { 4: { rankOrder: 1, isExempt: false } },
      quarterlyTotalsByQ: { 4: 2 }, // PR = 100*(2-1+0.5)/2 = 75
      approvedAwards: [{ effectivePoints: 10 }, { effectivePoints: 5 }], // raw 15 -> capped 12
      weights,
      year: 2026,
      computeMidpointPercentile,
      computeQuarterActiveMonths
    });
    expect(rowSh.basePrScore).toBe(75);
    expect(rowSh.complexityAdj).toBe(4);
    expect(rowSh.awardBonus).toBe(12);
    expect(rowSh.rawAwardPoints).toBe(15);
    expect(rowSh.calibratedScore).toBe(91);
    expect(rowSh.activeMonthsYear).toBe(12);

    const rowNh = computeAnnualCalibrationRow({
      member: mNh,
      quarterlyByQ: { 4: { rankOrder: 1, isExempt: false } },
      quarterlyTotalsByQ: { 4: 2 }, // PR = 75
      approvedAwards: [{ effectivePoints: 15 }], // capped 12
      weights,
      year: 2026,
      computeMidpointPercentile,
      computeQuarterActiveMonths
    });
    expect(rowNh.activeMonthsYear).toBe(9);
    expect(rowNh.hardshipAdj).toBe(1);
    expect(rowNh.calibratedScore).toBe(88);

    // Exact tie -> 14124 ranks ahead of 13120
    const tiedNh = { ...rowNh, calibratedScore: 91 };
    const sorted = sortCalibratedRoster([tiedNh, rowSh]);
    expect(sorted[0].employeeEmail).toBe('sh@ceci.com.tw');
    expect(sorted[0].finalRank).toBe(1);
    expect(sorted[1].employeeEmail).toBe('nh@ceci.com.tw');
    expect(sorted[1].finalRank).toBe(2);
  });

  it('strictly blocks PM and PM deputy (403) from all /api/appraisal/annual* endpoints', async () => {
    const members = [
      { email: 'pm14124@ceci.com.tw', emp_no: '60001', display_name: '蘇花經理', is_in_unit: 1, role: 'pm', org_level: 'pm', primary_project: '14124', work_project_scope: '["14124 蘇花"]', default_deputy_email: 'dep14124@ceci.com.tw', is_on_leave: 0 },
      { email: 'dep14124@ceci.com.tw', emp_no: '60002', display_name: '蘇花代理', is_in_unit: 1, role: 'user', org_level: 'pe', primary_project: '14124', work_project_scope: '["14124 蘇花"]', default_deputy_email: '', is_on_leave: 0 }
    ];
    const db = createMockAppraisalDB({ members });
    const env = { DB: db, ADMIN_EMAILS: 'admin@ceci.com.tw' };

    for (const [method, url] of [
      ['GET', 'https://api.example/api/appraisal/annual?year=2026'],
      ['PUT', 'https://api.example/api/appraisal/annual/calibration'],
      ['PUT', 'https://api.example/api/appraisal/annual/baselines'],
      ['PUT', 'https://api.example/api/appraisal/annual/self-reviews'],
      ['POST', 'https://api.example/api/appraisal/annual/generate'],
      ['PUT', 'https://api.example/api/appraisal/annual/review/a@ceci.com.tw'],
      ['POST', 'https://api.example/api/appraisal/annual/refine-field']
    ]) {
      const pmRes = await handleAppraisalRequest(new Request(url, { method }), env, {}, { email: 'pm14124@ceci.com.tw' });
      expect(pmRes.status).toBe(403);
      const depRes = await handleAppraisalRequest(new Request(url, { method }), env, {}, { email: 'dep14124@ceci.com.tw' });
      expect(depRes.status).toBe(403);
    }
  });

  it('skips manually edited annual reviews during /generate unless overwriteManual=true and clamps >200 chars', async () => {
    const annualRowsStore = [
      {
        year: 2026,
        employee_email: 'locked@ceci.com.tw',
        employee_name: '已手改',
        emp_no: '60011',
        primary_project: '14124',
        is_manual_edited: 1,
        major_contributions: '副理親修定稿內容',
        improvement_areas: '維持',
        personal_strengths: '穩健',
        development_behaviors: '持續'
      }
    ];
    const baseDb = createMockAppraisalDB({
      members: [
        { email: 'locked@ceci.com.tw', emp_no: '60011', display_name: '已手改', is_in_unit: 1, role: 'user', org_level: 'engineer', primary_project: '14124', is_on_leave: 0 },
        { email: 'fresh@ceci.com.tw', emp_no: '60012', display_name: '待產生', is_in_unit: 1, role: 'user', org_level: 'engineer', primary_project: '13120', is_on_leave: 0 }
      ]
    });
    const origPrepare = baseDb.prepare;
    baseDb.prepare = sql => {
      if (sql.includes('FROM appraisal_annual_reviews')) {
        return { bind: () => ({ all: async () => ({ results: annualRowsStore }), first: async () => annualRowsStore[0] }) };
      }
      if (sql.includes('FROM appraisal_job_baselines') || sql.includes('FROM appraisal_monthly_evidence') || sql.includes('FROM work_tasks')) {
        return { all: async () => ({ results: [] }), bind: () => ({ all: async () => ({ results: [] }) }) };
      }
      if (sql.includes('FROM appraisal_annual_calibration_reports')) {
        return { bind: () => ({ first: async () => null }) };
      }
      if (sql.includes('INSERT INTO appraisal_annual_reviews')) {
        return {
          bind: (...args) => ({
            run: async () => {
              const existingIdx = annualRowsStore.findIndex(r => r.employee_email === args[1]);
              const rec = {
                year: args[0],
                employee_email: args[1],
                employee_name: args[2],
                major_contributions: args[22],
                improvement_areas: args[23],
                personal_strengths: args[24],
                development_behaviors: args[25],
                is_manual_edited: 0
              };
              if (existingIdx >= 0) annualRowsStore[existingIdx] = rec;
              else annualRowsStore.push(rec);
              return { meta: { changes: 1 } };
            }
          })
        };
      }
      if (sql.includes('INSERT INTO appraisal_annual_calibration_reports')) {
        return { bind: () => ({ run: async () => ({ meta: { changes: 1 } }) }) };
      }
      return origPrepare(sql);
    };

    const geminiFetch = vi.fn(async (_url, init) => {
      const bodyStr = String(init?.body || '');
      const isCal = bodyStr.includes('horizontalComparisonMd');
      const replyText = isCal
        ? JSON.stringify({ horizontalComparisonMd: '橫向校準摘要', boundaryCases: [] })
        : JSON.stringify([
            {
              employeeEmail: 'fresh@ceci.com.tw',
              majorContributions: '工'.repeat(240),
              improvementAreas: '持續追蹤進度。',
              personalStrengths: '跨組協調順暢。',
              developmentBehaviors: '深化系統架構能力。',
              evidenceCitations: ['115年12月組務會議']
            }
          ]);
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: replyText }] } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });
    vi.stubGlobal('fetch', geminiFetch);

    const env = { DB: baseDb, ADMIN_EMAILS: 'admin@ceci.com.tw', GEMINI_API_KEY: 'test-key-mock' };
    const genRes = await handleAppraisalRequest(
      new Request('https://api.example/api/appraisal/annual/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: 2026, overwriteManual: false })
      }),
      env,
      {},
      { email: 'admin@ceci.com.tw' }
    );
    const genBody = await genRes.json();
    expect(genRes.status).toBe(200);
    expect(genBody.skippedManualCount).toBe(1);
    expect(genBody.generatedCount).toBe(1);

    const lockedRow = annualRowsStore.find(r => r.employee_email === 'locked@ceci.com.tw');
    expect(lockedRow.major_contributions).toBe('副理親修定稿內容');
    const freshRow = annualRowsStore.find(r => r.employee_email === 'fresh@ceci.com.tw');
    expect(Array.from(freshRow.major_contributions).length).toBeLessThanOrEqual(200);
  });
});
