import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  calculateBR208Server,
  detectUnauthorizedProjectMention,
  handleProjectChatRequest
} from './projects-chat.js';

const MOCK_PROJECTS = [
  {
    projNo: '13120',
    projName: '南迴安朔交控維運案',
    pmName: '鄭子玔',
    status: 'active',
    dataYm: '115/12',
    headcount: 17,
    deptServiceFee: 100_000_000,
    budgetAmount: 80_000_000,
    actualProgress: 0.5,
    prevYearCumRecognized: 30_000_000,
    cumActualCost: 32_000_000,
    prevYearCumCost: 20_000_000,
    outsourcingPayable: 2_000_000,
    cumBilledAmount: 45_000_000,
    cumCollectedAmount: 40_000_000,
    customRecognizedProgress: 0.45
  },
  {
    projNo: '14124',
    projName: '蘇花路廊交控維運案',
    pmName: '吳心琪',
    status: 'active',
    dataYm: '115/12',
    headcount: 35,
    deptServiceFee: 200_000_000,
    budgetAmount: 150_000_000,
    actualProgress: 0.3,
    prevYearCumRecognized: 20_000_000,
    cumActualCost: 40_000_000,
    prevYearCumCost: 15_000_000,
    outsourcingPayable: 5_000_000,
    cumBilledAmount: 50_000_000,
    cumCollectedAmount: 45_000_000,
    customRecognizedProgress: 0.25
  }
];

function createSnapshotsMap() {
  const map = new Map();
  map.set('13120', [
    { dataYm: '115/12', deptServiceFee: 100_000_000, budgetAmount: 80_000_000, recognizedProgress: 0.45, costProgress: 0.425, cumRecognizedAmount: 45_000_000, cumActualCost: 32_000_000, outsourcingPayable: 2_000_000, source: 'sync' },
    { dataYm: '115/11', deptServiceFee: 100_000_000, budgetAmount: 80_000_000, recognizedProgress: 0.46, costProgress: 0.41, cumRecognizedAmount: 46_000_000, source: 'progress_view' },
    { dataYm: '115/10', deptServiceFee: 100_000_000, budgetAmount: 80_000_000, recognizedProgress: 0.42, costProgress: 0.39, cumRecognizedAmount: 42_000_000, source: 'progress_view' },
    { dataYm: '116/06', deptServiceFee: 100_000_000, budgetAmount: 80_000_000, recognizedProgress: 0, actualProgress: 0, costProgress: 0, source: 'progress_view' }
  ]);
  map.set('14124', [
    { dataYm: '115/12', deptServiceFee: 200_000_000, recognizedProgress: 0.25, cumRecognizedAmount: 50_000_000, source: 'sync' },
    { dataYm: '115/11', deptServiceFee: 200_000_000, recognizedProgress: 0.22, cumRecognizedAmount: 44_000_000, source: 'progress_view' }
  ]);
  return map;
}

describe('Projects BR208 Server & RBAC AI Chat', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('computes BR208 metrics and MoM profit delta accurately while ignoring future empty snapshots', () => {
    const snaps = createSnapshotsMap().get('13120');
    const calc = calculateBR208Server(MOCK_PROJECTS[0], { br208ProfitCapRate: 0.35, br208BaseProfitRate: 0.2 }, snaps);

    expect(calc.cumRecognized).toBe(45_000_000);
    expect(calc.prevYm).toBe('115/11');
    expect(calc.prevCumRecognized).toBe(46_000_000);
    expect(calc.momRecognizedDiff).toBe(-1_000_000); // 4500萬 - 4600萬 = -100萬
    expect(calc.prevMonthGain).toBe(4_000_000);      // 4600萬 - 4200萬 = +400萬
    expect(calc.momVelocityDiff).toBe(-5_000_000);   // -100萬 - 400萬 = -500萬
    // progress_view apples-to-apples: 100M*(0.45-0.46) - 80M*(0.425-0.41) = -1M - 1.2M = -2.2M
    expect(calc.momProfitBasis).toBe('progress_view');
    expect(calc.momProfitDiff).toBe(-2_200_000);

    // exact_snapshot comparison when previous month is full sync
    const exactCalc = calculateBR208Server(MOCK_PROJECTS[0], { br208ProfitCapRate: 0.35, br208BaseProfitRate: 0.2 }, [
      { dataYm: '115/12', deptServiceFee: 100_000_000, recognizedProgress: 0.45, cumRecognizedAmount: 45_000_000, cumActualCost: 32_000_000, outsourcingPayable: 2_000_000, source: 'sync' },
      { dataYm: '115/11', deptServiceFee: 100_000_000, recognizedProgress: 0.42, cumRecognizedAmount: 42_000_000, cumActualCost: 30_000_000, outsourcingPayable: 2_000_000, source: 'sync' }
    ]);
    expect(exactCalc.momProfitBasis).toBe('exact_snapshot');
    // cumK = 45M - 34M = 11M; prevCumK = 42M - 32M = 10M; diff = +1M
    expect(exactCalc.momProfitDiff).toBe(1_000_000);
  });

  it('detects unauthorized project numbers for PMs but allows Admin', () => {
    expect(detectUnauthorizedProjectMention('請問 13120 為何少一百萬？', ['14124'], ['13120', '14124'], false)).toEqual(['13120']);
    expect(detectUnauthorizedProjectMention('請問 14124 的認列瓶頸？', ['14124'], ['13120', '14124'], false)).toEqual([]);
    expect(detectUnauthorizedProjectMention('比較 13120 與 14124', ['13120', '14124'], ['13120', '14124'], true)).toEqual([]);
  });

  it('blocks PM asking about another PM project without calling Gemini', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const req = new Request('https://worker.example/api/projects/chat', {
      method: 'POST',
      body: JSON.stringify({ question: '請問 13120 為什麼這個月比上月少一百萬？' })
    });

    const res = await handleProjectChatRequest(
      req,
      { GEMINI_API_KEY: 'free-key-1' },
      {},
      { email: 'wu@example.com', role: 'pm', assignedProjects: ['14124'] },
      { unitHeadcountLimit: 52 },
      null,
      { allProjects: MOCK_PROJECTS, snapshotsMap: createSnapshotsMap(), usedHeadcount: 52 }
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.usedModel).toBe('policy-guard');
    expect(data.blockedProjNos).toEqual(['13120']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('strips unauthorized projects from Gemini prompt for PM valid queries', async () => {
    let capturedPrompt = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        capturedPrompt = String(init.body || '');
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '14124 本月新增認列 600 萬。' }] } }],
            usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 80, totalTokenCount: 580 }
          }),
          { status: 200 }
        );
      })
    );

    const req = new Request('https://worker.example/api/projects/chat', {
      method: 'POST',
      body: JSON.stringify({ question: '請問我的計畫本月認列差多少？' })
    });

    const res = await handleProjectChatRequest(
      req,
      { GEMINI_API_KEY: 'free-key-1' },
      {},
      { email: 'wu@example.com', role: 'pm', assignedProjects: ['14124'] },
      { unitHeadcountLimit: 52 },
      null,
      { allProjects: MOCK_PROJECTS, snapshotsMap: createSnapshotsMap(), usedHeadcount: 52 }
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.answer).toContain('14124');
    expect(capturedPrompt).toContain('14124');
    expect(capturedPrompt).not.toContain('13120');
    expect(capturedPrompt).not.toContain('鄭子玔');
    expect(capturedPrompt).not.toContain('teamSummary');
  });

  it('gives Admin full project list and teamSummary and logs token usage', async () => {
    let capturedPrompt = '';
    const logged = [];
    const mockDb = {
      prepare() {
        return {
          bind(...args) {
            return {
              async run() {
                logged.push(args);
                return { success: true };
              }
            };
          }
        };
      }
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        capturedPrompt = String(init.body || '');
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '全組共有 2 案。' }] } }],
            usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 100, totalTokenCount: 1000 }
          }),
          { status: 200 }
        );
      })
    );

    const req = new Request('https://worker.example/api/projects/chat', {
      method: 'POST',
      body: JSON.stringify({ question: '比較 13120 與 14124 本月認列差異' })
    });

    const res = await handleProjectChatRequest(
      req,
      { GEMINI_API_KEY: 'free-key-1', DB: mockDb },
      {},
      { email: 'admin@example.com', displayName: '測試主管', role: 'admin', assignedProjects: [] },
      { unitHeadcountLimit: 52, annualProfitTarget: 50_000_000 },
      null,
      { allProjects: MOCK_PROJECTS, snapshotsMap: createSnapshotsMap(), usedHeadcount: 52 }
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.answer).toContain('2 案');
    expect(capturedPrompt).toContain('13120');
    expect(capturedPrompt).toContain('14124');
    expect(capturedPrompt).toContain('teamSummary');
    expect(capturedPrompt).toContain('測試主管');
    expect(capturedPrompt).not.toContain('maxOutputTokens');
    expect(logged.length).toBe(1);
    expect(logged[0][0]).toBe('admin@example.com');
    expect(logged[0][5]).toBe(1000);
  });

  it('merges multi-part non-thought text and auto-continues on MAX_TOKENS', async () => {
    let callCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  finishReason: 'MAX_TOKENS',
                  content: {
                    parts: [
                      { thought: true, text: '內部思考不應出現' },
                      { text: '前半段重點，' },
                      { text: '但整體仍處於' }
                    ]
                  }
                }
              ]
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [{ text: '穩健獲利狀態。' }]
                }
              }
            ]
          }),
          { status: 200 }
        );
      })
    );

    const req = new Request('https://worker.example/api/projects/chat', {
      method: 'POST',
      body: JSON.stringify({ question: '簡述 13120 執行情形' })
    });

    const res = await handleProjectChatRequest(
      req,
      { GEMINI_API_KEY: 'free-key-1' },
      {},
      { email: 'admin@example.com', displayName: '測試主管', role: 'admin', assignedProjects: [] },
      { unitHeadcountLimit: 52 },
      null,
      { allProjects: MOCK_PROJECTS, snapshotsMap: createSnapshotsMap(), usedHeadcount: 52 }
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(callCount).toBe(2);
    expect(data.answer).not.toContain('內部思考不應出現');
    expect(data.answer).toBe('前半段重點，但整體仍處於穩健獲利狀態。');
  });
});
