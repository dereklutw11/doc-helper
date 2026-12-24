/**
 * 批次 3：「考核」分頁 Phase 2 後端模組（副理專用）
 * - 嚴格僅 admin（副理）可存取所有 /api/appraisal/annual* 端點；非 admin 一律回傳 403 Forbidden
 * - 跨案共用考績合併校正總表（中點百分位基礎分 + 負荷/偏遠雙參數 + 獎項加分與上限）
 * - 職務基準線管理與同仁年度自評獨立匯入（預留開放開關）
 * - 四大反偏見 AI 引擎（預設 gemini-helium）：
 *   1. 只記客觀事實與行為，杜絕篇幅偏差與情緒標籤
 *   2. 主管客觀紀錄與同仁自評雙軌隔離，防止文筆紅利
 *   3. 綁定職務基準線與評分規準，留停月份嚴禁視為缺席或低產出
 *   4. 強制證據溯源與同組橫向校準／邊界對照表
 * - 年度 4 欄評語硬性 <= 200 字，絕不覆蓋已手改欄位（除非明確覆寫）
 */

import { callGeminiWithFailover } from './gemini.js';
import { formatProjectShortName, formatRocDate } from './roc-date.js';

export const ANNUAL_COMMENT_MAX_CHARS = 200;
const ANNUAL_FIELD_MAP = {
  majorContributions: 'major_contributions',
  improvementAreas: 'improvement_areas',
  personalStrengths: 'personal_strengths',
  developmentBehaviors: 'development_behaviors'
};
const ANNUAL_FIELD_LABELS = {
  majorContributions: '主要貢獻（工作目標）',
  improvementAreas: '待改善事項（工作目標）',
  personalStrengths: '個人優勢（工作／領導行為）',
  developmentBehaviors: '待發展行為（工作／領導行為）'
};
const DEFAULT_WEIGHTS = {
  '14124': { complexity: 4, hardship: 0 },
  '13120': { complexity: 0, hardship: 1 },
  awardCap: 12
};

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

function stripJsonFence(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return s;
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

function round1(val) {
  return Math.round((Number(val) || 0) * 10) / 10;
}

function round2(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

/**
 * 強制限制評語字數不超過 maxChars（預設 200 字，以 Unicode 字元計算）
 * 若超長，優先截於最後一個句號或分號邊界以保持語意完整。
 */
export function enforceCommentCharLimit(text, maxChars = ANNUAL_COMMENT_MAX_CHARS) {
  const cleaned = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  const sliced = chars.slice(0, maxChars).join('');
  const lastPeriod = Math.max(sliced.lastIndexOf('。'), sliced.lastIndexOf('；'));
  if (lastPeriod >= Math.floor(maxChars * 0.6)) {
    return sliced.slice(0, lastPeriod + 1).trim();
  }
  return sliced.trim();
}

function normalizeWeights(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const w14124 = base['14124'] && typeof base['14124'] === 'object' ? base['14124'] : {};
  const w13120 = base['13120'] && typeof base['13120'] === 'object' ? base['13120'] : {};
  const capNum = Number(base.awardCap);
  return {
    '14124': {
      complexity: Number.isFinite(Number(w14124.complexity)) ? Number(w14124.complexity) : DEFAULT_WEIGHTS['14124'].complexity,
      hardship: Number.isFinite(Number(w14124.hardship)) ? Number(w14124.hardship) : DEFAULT_WEIGHTS['14124'].hardship
    },
    '13120': {
      complexity: Number.isFinite(Number(w13120.complexity)) ? Number(w13120.complexity) : DEFAULT_WEIGHTS['13120'].complexity,
      hardship: Number.isFinite(Number(w13120.hardship)) ? Number(w13120.hardship) : DEFAULT_WEIGHTS['13120'].hardship
    },
    awardCap: Number.isFinite(capNum) ? Math.max(0, Math.min(30, capNum)) : DEFAULT_WEIGHTS.awardCap
  };
}

/**
 * 計算單一同仁年度跨案合併校正分數
 */
export function computeAnnualCalibrationRow({
  member,
  quarterlyByQ = {},
  quarterlyTotalsByQ = {},
  approvedAwards = [],
  weights = DEFAULT_WEIGHTS,
  savedAnnual = null,
  baseline = null,
  year,
  computeMidpointPercentile,
  computeQuarterActiveMonths
}) {
  const normW = normalizeWeights(weights);
  const projNo = String(member.primaryProject || '').trim().toUpperCase();
  const prList = [];
  const quarterStats = {};
  let activeMonthsYear = 0;

  for (let q = 1; q <= 4; q++) {
    const activeM = computeQuarterActiveMonths(member.leavePeriods || [], year, q);
    activeMonthsYear += activeM;
    const entry = quarterlyByQ[q] || null;
    const total = Number(quarterlyTotalsByQ[q] || 0);
    const rank = entry && !entry.isExempt && Number(entry.rankOrder) > 0 ? Number(entry.rankOrder) : null;
    let pr = null;
    if (rank !== null && total > 0) {
      const calc = computeMidpointPercentile(rank, total);
      pr = calc.baseScore;
      if (pr !== null) prList.push(pr);
    }
    quarterStats[`q${q}Rank`] = rank;
    quarterStats[`q${q}Total`] = rank !== null ? total : null;
    quarterStats[`q${q}Pr`] = pr;
  }

  const basePrScore = prList.length > 0 ? round1(prList.reduce((a, b) => a + b, 0) / prList.length) : 0;
  const projWeights = normW[projNo] || { complexity: 0, hardship: 0 };
  const complexityAdj = round1(projWeights.complexity || 0);
  const hardshipAdj = round1(projWeights.hardship || 0);
  const rawAwardPoints = round1(approvedAwards.reduce((acc, a) => acc + (Number(a.effectivePoints) || 0), 0));
  const awardCap = Number(normW.awardCap ?? 12);
  const awardBonus = round1(Math.min(awardCap, rawAwardPoints));
  const calibratedScore = round1(basePrScore + complexityAdj + hardshipAdj + awardBonus);

  const citationsRaw = parseJsonSafe(savedAnnual?.ai_evidence_citations_json, []);
  const citations = Array.isArray(citationsRaw) ? citationsRaw : [];

  return {
    employeeEmail: member.email,
    employeeName: member.displayName,
    empNo: member.empNo || '',
    primaryProject: projNo,
    projectShortName: formatProjectShortName(projNo),
    orgLevel: member.orgLevel || 'engineer',
    activeMonthsYear: round1(activeMonthsYear),
    rankedQuarterCount: prList.length,
    ...quarterStats,
    basePrScore,
    complexityAdj,
    hardshipAdj,
    rawAwardPoints,
    awardBonus,
    awardCount: approvedAwards.length,
    calibratedScore,
    finalRank: Number(savedAnnual?.final_rank || 0),
    isFinalRankManual: Number(savedAnnual?.is_final_rank_manual || 0) === 1,
    selfReviewText: savedAnnual?.self_review_text || '',
    selfReviewSource: savedAnnual?.self_review_source || '',
    majorContributions: savedAnnual?.major_contributions || '',
    improvementAreas: savedAnnual?.improvement_areas || '',
    personalStrengths: savedAnnual?.personal_strengths || '',
    developmentBehaviors: savedAnnual?.development_behaviors || '',
    aiEvidenceCitations: citations,
    isManualEdited: Number(savedAnnual?.is_manual_edited || 0) === 1,
    aiGeneratedAt: savedAnnual?.ai_generated_at || '',
    updatedAt: savedAnnual?.updated_at || '',
    baseline: baseline
      ? {
          jobGrade: baseline.job_grade || '',
          roleDuties: baseline.role_duties || '',
          difficultyLevel: baseline.difficulty_level || 'standard',
          expectedStandard: baseline.expected_standard || ''
        }
      : { jobGrade: '', roleDuties: '', difficultyLevel: 'standard', expectedStandard: '' }
  };
}

/**
 * 依定案手動排序或校正總分排序（同分時 14124 蘇花 優先於 13120 南迴）
 */
export function sortCalibratedRoster(rows) {
  const list = [...rows];
  list.sort((a, b) => {
    const aManual = a.isFinalRankManual && a.finalRank > 0;
    const bManual = b.isFinalRankManual && b.finalRank > 0;
    if (aManual && bManual && a.finalRank !== b.finalRank) return a.finalRank - b.finalRank;
    if (aManual && !bManual) return -1;
    if (!aManual && bManual) return 1;
    if (b.calibratedScore !== a.calibratedScore) return b.calibratedScore - a.calibratedScore;
    if (a.primaryProject !== b.primaryProject) {
      if (a.primaryProject === '14124') return -1;
      if (b.primaryProject === '14124') return 1;
    }
    if (b.basePrScore !== a.basePrScore) return b.basePrScore - a.basePrScore;
    return String(a.empNo || a.employeeName).localeCompare(String(b.empNo || b.employeeName), 'zh-Hant', { numeric: true });
  });
  return list.map((r, idx) => ({
    ...r,
    displayRank: idx + 1,
    finalRank: r.isFinalRankManual && r.finalRank > 0 ? r.finalRank : idx + 1
  }));
}

/**
 * 建構四大反偏見年度評核 AI 提示詞
 */
export function buildAntiBiasAnnualPrompt({ year, rubric, candidates, mode = 'comments' }) {
  const rocYear = Number(year) - 1911;
  const antiBiasRules = [
    `【四大反偏見評核原則（嚴格遵守）】`,
    `1. 只記客觀事實與行為，杜絕篇幅偏差與情緒標籤：禁止寫「表現積極、態度良好、認真負責」等主觀形容詞；嚴禁因字數多、月報寫得多就給予較高評價；資料量少但穩定無逾期者仍須維持中性基準評價。`,
    `2. 雙軌隔離，防止文筆紅利：supervisorObjectiveFacts（主管紀錄、工單指標、組務會議、獎項、季評）為主依據；employeeSelfReview（同仁自評）僅供背景補充與語氣理解，絕不得蓋過主管客觀紀錄。`,
    `3. 職務基準線與留停保護：對照每位同仁之 jobBaseline（職級／難度／職責標準）與評分規準「${rubric}」；留職停薪月份（activeMonthsYear < 12）絕不得視為缺席或低產出。`,
    `4. 強制證據溯源：每條結論必須附具體依據出處（如「115年12月組務會議」、「115 Q4 季評」、「工作單 #XX」或核定獎項名稱）；查無資料時誠實註明「目前僅有例行紀錄，尚無重大異常或特殊加分事蹟」，嚴禁捏造或產生幻覺。`,
    `5. 禁止輸出任何 LaTeX 語法或英文變數名稱，一律使用繁體中文專業管理語氣。`
  ].join('\n');

  if (mode === 'calibration') {
    return [
      `你是公共工程顧問公司副理的年度考績橫向校準顧問。請針對以下民國 ${rocYear} 年跨案（14124 蘇花／13120 南迴）全體受評同仁，進行同組橫向比對與邊界案例檢視。`,
      antiBiasRules,
      `請嚴格只回傳 JSON 物件：`,
      `{"horizontalComparisonMd":"（以簡潔純文字條列全組相同指標下的橫向對照摘要，含高貢獻代表、穩定基準與須輔導關注面向，約300～600字，不捏造數據）","boundaryCases":[{"title":"邊界對照標題（例：名次相近跨案對照）","employees":["姓名A（計畫）","姓名B（計畫）"],"comparison":"具體客觀事蹟差異、任務難度與留停背景對照（<=160字）","recommendation":"排序核定建議（<=60字）"}]}`,
      `候選人客觀資料：\n${JSON.stringify(candidates)}`
    ].join('\n\n');
  }

  return [
    `你是公共工程顧問公司副理的年度考核評語撰寫顧問。請針對以下民國 ${rocYear} 年受評同仁清單，分別產出可直接貼入公司績效系統的 4 欄評語。`,
    antiBiasRules,
    `【硬性字數與欄位規定】`,
    `- majorContributions（工作目標－主要貢獻）：≤ 200 字，條列或精煉句陳述具體成果與影響。`,
    `- improvementAreas（工作目標－待改善事項）：≤ 200 字，指出客觀可改進環節與具體作法；表現穩定者提供前瞻精進方向。`,
    `- personalStrengths（工作／領導行為－個人優勢）：≤ 200 字，以可觀察行為描述跨組協作、風險處理或介面整合能力。`,
    `- developmentBehaviors（工作／領導行為－待發展行為）：≤ 200 字，聚焦下一階段應強化之管理／溝通／專業深度行為。`,
    `- evidenceCitations：陣列，每項一句，明確標註「月份／季別／單號／獎項」來源。`,
    `嚴格只回傳 JSON 陣列（每位同仁一筆，不可遺漏）：`,
    `[{"employeeEmail":"...","majorContributions":"...","improvementAreas":"...","personalStrengths":"...","developmentBehaviors":"...","evidenceCitations":["..."]}]`,
    `受評同仁資料：\n${JSON.stringify(candidates)}`
  ].join('\n\n');
}

async function loadAnnualContextData(db, year, targetProjects, members, adminSet, helpers) {
  const { computeMidpointPercentile, computeQuarterActiveMonths } = helpers;
  const targetSet = new Set(targetProjects.map(p => String(p).toUpperCase()));
  const roster = members.filter(
    m => m.isInUnit && targetSet.has(m.primaryProject) && m.orgLevel !== 'pm' && m.orgLevel !== 'manager' && !adminSet.has(m.email)
  );
  const rosterEmailSet = new Set(roster.map(m => m.email));

  const [cyclesRes, entriesRes, awardsRes, baselinesRes, annualRes, reportRes, evRes, taskRes, selfOpenRes] = await Promise.all([
    db.prepare('SELECT * FROM appraisal_quarterly_cycles WHERE year = ?').bind(year).all(),
    db.prepare('SELECT * FROM appraisal_quarterly_entries WHERE year = ?').bind(year).all(),
    db.prepare('SELECT * FROM appraisal_awards WHERE year = ?').bind(year).all(),
    db.prepare('SELECT * FROM appraisal_job_baselines').all(),
    db.prepare('SELECT * FROM appraisal_annual_reviews WHERE year = ?').bind(year).all(),
    db.prepare('SELECT * FROM appraisal_annual_calibration_reports WHERE year = ?').bind(year).first(),
    db.prepare('SELECT employee_email, year_month, main_duties, prev_month_work, curr_month_work, supervisor_assignments_status, highlights, issues_to_improve, cross_team_collab FROM appraisal_monthly_evidence WHERE substr(year_month, 1, 4) = ? ORDER BY year_month DESC').bind(String(year)).all(),
    db.prepare('SELECT id, assignee_email, project_group, title, status, cancel_reason, due_date, closed_at, extension_count FROM work_tasks WHERE substr(due_date, 1, 4) = ? OR substr(created_at, 1, 4) = ?').bind(String(year), String(year)).all(),
    db.prepare("SELECT value FROM unit_settings WHERE key = 'appraisal_self_review_open'").first()
  ]);

  const cycles = cyclesRes?.results || [];
  const entries = entriesRes?.results || [];
  const awards = awardsRes?.results || [];
  const baselinesMap = new Map((baselinesRes?.results || []).map(b => [String(b.employee_email || '').toLowerCase(), b]));
  const annualMap = new Map((annualRes?.results || []).map(r => [String(r.employee_email || '').toLowerCase(), r]));

  // 各案各季排名人數（供中點百分位換算）
  const qTotals = new Map();
  const entriesByEmailQ = new Map();
  for (const e of entries) {
    const em = String(e.employee_email || '').toLowerCase();
    const q = Number(e.quarter);
    const pNo = String(e.project_no || '').toUpperCase();
    const mapped = {
      rankOrder: Number(e.rank_order || 0),
      isExempt: Number(e.is_exempt || 0) === 1,
      exemptReason: e.exempt_reason || '',
      commentPerformance: e.comment_performance || '',
      commentImprovement: e.comment_improvement || '',
      aiWorkDescription: e.ai_work_description || '',
      aiWorkExecution: e.ai_work_execution || ''
    };
    if (!entriesByEmailQ.has(em)) entriesByEmailQ.set(em, {});
    entriesByEmailQ.get(em)[q] = mapped;
    if (!mapped.isExempt && mapped.rankOrder > 0) {
      const k = `${pNo}|${q}`;
      qTotals.set(k, (qTotals.get(k) || 0) + 1);
    }
  }

  const approvedAwardsByEmail = new Map();
  let pendingAwardsCount = 0;
  for (const a of awards) {
    if (a.status === 'pending') {
      pendingAwardsCount += 1;
      continue;
    }
    if (a.status !== 'approved') continue;
    const em = String(a.employee_email || '').toLowerCase();
    if (!approvedAwardsByEmail.has(em)) approvedAwardsByEmail.set(em, []);
    approvedAwardsByEmail.get(em).push({
      title: a.award_title,
      tier: a.tier,
      roleType: a.role_type,
      effectivePoints: Number(a.effective_points || 0),
      awardDate: a.award_date || ''
    });
  }

  const evByEmail = new Map();
  for (const ev of evRes?.results || []) {
    const em = String(ev.employee_email || '').toLowerCase();
    if (!rosterEmailSet.has(em)) continue;
    if (!evByEmail.has(em)) evByEmail.set(em, []);
    evByEmail.get(em).push({
      ym: ev.year_month,
      mainDuties: ev.main_duties,
      prevWork: ev.prev_month_work,
      currWork: ev.curr_month_work,
      assignments: ev.supervisor_assignments_status,
      highlights: ev.highlights,
      issues: ev.issues_to_improve,
      collab: ev.cross_team_collab
    });
  }

  const taskStatsByEmail = new Map();
  for (const t of taskRes?.results || []) {
    if (t.status === 'cancelled' && (t.cancel_reason === '誤繕' || t.cancel_reason === '測試')) continue;
    const em = String(t.assignee_email || '').toLowerCase();
    if (!rosterEmailSet.has(em)) continue;
    if (!taskStatsByEmail.has(em)) {
      taskStatsByEmail.set(em, { total: 0, closed: 0, overdue: 0, extensions: 0, notableTasks: [] });
    }
    const st = taskStatsByEmail.get(em);
    st.total += 1;
    if (t.status === 'closed') {
      st.closed += 1;
      if (t.closed_at && t.due_date && String(t.closed_at).slice(0, 10) > t.due_date) st.overdue += 1;
    }
    st.extensions += Number(t.extension_count || 0);
    if (st.notableTasks.length < 8) {
      st.notableTasks.push({ id: t.id, title: t.title, status: t.status, dueDate: formatRocDate(t.due_date) });
    }
  }

  const reportWeights = parseJsonSafe(reportRes?.weights_json, null);
  return {
    roster,
    cycles,
    entriesByEmailQ,
    qTotals,
    approvedAwardsByEmail,
    pendingAwardsCount,
    baselinesMap,
    annualMap,
    evByEmail,
    taskStatsByEmail,
    reportRes,
    reportWeights,
    selfReviewPortalOpen: String(selfOpenRes?.value || '0') === '1',
    computeMidpointPercentile,
    computeQuarterActiveMonths
  };
}

function buildRowsFromData(ctxData, year, weights) {
  const rows = ctxData.roster.map(m => {
    const qByQ = ctxData.entriesByEmailQ.get(m.email) || {};
    const qTotalsByQ = {};
    for (let q = 1; q <= 4; q++) {
      qTotalsByQ[q] = ctxData.qTotals.get(`${m.primaryProject}|${q}`) || 0;
    }
    return computeAnnualCalibrationRow({
      member: m,
      quarterlyByQ: qByQ,
      quarterlyTotalsByQ: qTotalsByQ,
      approvedAwards: ctxData.approvedAwardsByEmail.get(m.email) || [],
      weights,
      savedAnnual: ctxData.annualMap.get(m.email) || null,
      baseline: ctxData.baselinesMap.get(m.email) || null,
      year,
      computeMidpointPercentile: ctxData.computeMidpointPercentile,
      computeQuarterActiveMonths: ctxData.computeQuarterActiveMonths
    });
  });
  return sortCalibratedRoster(rows);
}

/**
 * 處理所有 /api/appraisal/annual* 請求（僅副理 admin 可存取）
 */
export async function handleAppraisalAnnualRequest(request, env, corsHeaders, user, ctx) {
  const { access, settings, members, adminSet, recentQ, computeMidpointPercentile, computeQuarterActiveMonths } = ctx;
  if (!access.isAdmin) {
    return jsonResponse({ error: 'Forbidden: 年度考核總表與 4 欄評語僅限副理（管理員）存取' }, 403, corsHeaders);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const now = new Date().toISOString();
  const actor = String(user?.email || '').trim().toLowerCase();

  // ── GET /api/appraisal/annual?year=YYYY ──
  if (request.method === 'GET' && path === '/api/appraisal/annual') {
    const year = Number(url.searchParams.get('year')) || recentQ.year;
    const data = await loadAnnualContextData(env.DB, year, settings.targetProjects, members, adminSet, {
      computeMidpointPercentile,
      computeQuarterActiveMonths
    });
    const activeWeights = normalizeWeights(data.reportWeights || settings.calibrationWeights);
    const rows = buildRowsFromData(data, year, activeWeights);

    const expectedQuarters = year <= 2026 ? [4] : [1, 2, 3, 4];
    const quarterStatus = [];
    let submittedCount = 0;
    for (const pNo of settings.targetProjects) {
      for (const q of expectedQuarters) {
        const cyc = data.cycles.find(c => String(c.project_no).toUpperCase() === pNo && Number(c.quarter) === q);
        const submitted = cyc?.status === 'submitted';
        if (submitted) submittedCount += 1;
        quarterStatus.push({ projectNo: pNo, projectShortName: formatProjectShortName(pNo), quarter: q, submitted });
      }
    }

    const readiness = {
      expectedQuarterCount: settings.targetProjects.length * expectedQuarters.length,
      submittedQuarterCount: submittedCount,
      quarterStatus,
      pendingAwardsCount: data.pendingAwardsCount,
      selfReviewCount: rows.filter(r => r.selfReviewText.trim().length > 0).length,
      baselineCount: rows.filter(r => r.baseline.roleDuties.trim().length > 0 || r.baseline.jobGrade.trim().length > 0).length,
      totalEmployees: rows.length,
      generatedCount: rows.filter(r => r.majorContributions || r.improvementAreas || r.personalStrengths || r.developmentBehaviors).length,
      manualEditedCount: rows.filter(r => r.isManualEdited).length
    };

    const report = data.reportRes
      ? {
          horizontalComparisonMd: data.reportRes.horizontal_comparison_md || '',
          boundaryCases: parseJsonSafe(data.reportRes.boundary_cases_json, []),
          generatedAt: data.reportRes.generated_at || '',
          updatedAt: data.reportRes.updated_at || ''
        }
      : { horizontalComparisonMd: '', boundaryCases: [], generatedAt: '', updatedAt: '' };

    return jsonResponse(
      {
        year,
        weights: activeWeights,
        selfReviewPortalOpen: data.selfReviewPortalOpen,
        rubric: settings.scoringRubric,
        aiModel: settings.aiModel,
        readiness,
        rows,
        calibrationReport: report
      },
      200,
      corsHeaders
    );
  }

  // ── PUT /api/appraisal/annual/calibration ──
  if (request.method === 'PUT' && path === '/api/appraisal/annual/calibration') {
    const body = await request.json();
    const year = Number(body.year) || recentQ.year;
    const weights = normalizeWeights(body.weights || settings.calibrationWeights);

    if (body.saveAsDefault) {
      await env.DB.prepare(
        `INSERT INTO unit_settings (key, value, updated_at) VALUES ('appraisal_calibration_weights', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
        .bind(JSON.stringify(weights), now)
        .run();
    }

    await env.DB.prepare(
      `INSERT INTO appraisal_annual_calibration_reports (year, weights_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(year) DO UPDATE SET weights_json = excluded.weights_json, updated_at = excluded.updated_at`
    )
      .bind(year, JSON.stringify(weights), now)
      .run();

    const data = await loadAnnualContextData(env.DB, year, settings.targetProjects, members, adminSet, {
      computeMidpointPercentile,
      computeQuarterActiveMonths
    });
    const autoRows = buildRowsFromData(data, year, weights);
    const manualRankMap = new Map();
    if (!body.resetManualRanks && Array.isArray(body.finalRanks)) {
      for (const fr of body.finalRanks) {
        const em = String(fr.employeeEmail || '').trim().toLowerCase();
        if (em) {
          manualRankMap.set(em, {
            finalRank: Math.max(1, Math.round(Number(fr.finalRank) || 1)),
            isManual: body.resetManualRanks ? 0 : (fr.isFinalRankManual ? 1 : 0)
          });
        }
      }
    }

    for (const r of autoRows) {
      const mInfo = manualRankMap.get(r.employeeEmail);
      const nextRank = body.resetManualRanks ? r.displayRank : (mInfo ? mInfo.finalRank : r.finalRank);
      const nextManual = body.resetManualRanks ? 0 : (mInfo ? mInfo.isManual : (r.isFinalRankManual ? 1 : 0));
      await env.DB.prepare(
        `INSERT INTO appraisal_annual_reviews (
           year, employee_email, employee_name, emp_no, primary_project, org_level, active_months_year,
           q1_rank, q1_total, q2_rank, q2_total, q3_rank, q3_total, q4_rank, q4_total,
           base_pr_score, complexity_adj, hardship_adj, award_bonus, calibrated_score,
           final_rank, is_final_rank_manual, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(year, employee_email) DO UPDATE SET
           employee_name = excluded.employee_name,
           emp_no = excluded.emp_no,
           primary_project = excluded.primary_project,
           org_level = excluded.org_level,
           active_months_year = excluded.active_months_year,
           q1_rank = excluded.q1_rank, q1_total = excluded.q1_total,
           q2_rank = excluded.q2_rank, q2_total = excluded.q2_total,
           q3_rank = excluded.q3_rank, q3_total = excluded.q3_total,
           q4_rank = excluded.q4_rank, q4_total = excluded.q4_total,
           base_pr_score = excluded.base_pr_score,
           complexity_adj = excluded.complexity_adj,
           hardship_adj = excluded.hardship_adj,
           award_bonus = excluded.award_bonus,
           calibrated_score = excluded.calibrated_score,
           final_rank = excluded.final_rank,
           is_final_rank_manual = excluded.is_final_rank_manual,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
        .bind(
          year,
          r.employeeEmail,
          r.employeeName,
          r.empNo,
          r.primaryProject,
          r.orgLevel,
          r.activeMonthsYear,
          r.q1Rank, r.q1Total, r.q2Rank, r.q2Total, r.q3Rank, r.q3Total, r.q4Rank, r.q4Total,
          r.basePrScore,
          r.complexityAdj,
          r.hardshipAdj,
          r.awardBonus,
          r.calibratedScore,
          nextRank,
          nextManual,
          actor,
          now
        )
        .run();
    }

    return jsonResponse({ ok: true, year, weights, updatedCount: autoRows.length }, 200, corsHeaders);
  }

  // ── PUT /api/appraisal/annual/baselines ──
  if (request.method === 'PUT' && path === '/api/appraisal/annual/baselines') {
    const body = await request.json();
    const items = Array.isArray(body.items) ? body.items : (body.employeeEmail ? [body] : []);
    let saved = 0;
    for (const it of items) {
      const em = String(it.employeeEmail || '').trim().toLowerCase();
      if (!em) continue;
      await env.DB.prepare(
        `INSERT INTO appraisal_job_baselines (employee_email, job_grade, role_duties, difficulty_level, expected_standard, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(employee_email) DO UPDATE SET
           job_grade = excluded.job_grade,
           role_duties = excluded.role_duties,
           difficulty_level = excluded.difficulty_level,
           expected_standard = excluded.expected_standard,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
        .bind(
          em,
          String(it.jobGrade || '').trim().slice(0, 40),
          String(it.roleDuties || '').trim().slice(0, 600),
          ['high', 'standard', 'foundation'].includes(it.difficultyLevel) ? it.difficultyLevel : 'standard',
          String(it.expectedStandard || '').trim().slice(0, 600),
          actor,
          now
        )
        .run();
      saved += 1;
    }
    return jsonResponse({ ok: true, saved }, 200, corsHeaders);
  }

  // ── PUT /api/appraisal/annual/self-reviews ──
  if (request.method === 'PUT' && path === '/api/appraisal/annual/self-reviews') {
    const body = await request.json();
    const year = Number(body.year) || recentQ.year;
    const items = Array.isArray(body.items) ? body.items : [];
    const byEmail = new Map(members.map(m => [m.email, m]));
    const byEmpNo = new Map(members.filter(m => m.empNo).map(m => [String(m.empNo).trim(), m]));
    const byName = new Map(members.filter(m => m.displayName).map(m => [m.displayName.replace(/\s+/g, ''), m]));

    let saved = 0;
    const unmatched = [];
    for (const it of items) {
      let target = byEmail.get(String(it.employeeEmail || '').trim().toLowerCase());
      if (!target && it.empNo) target = byEmpNo.get(String(it.empNo).trim());
      if (!target && it.employeeName) target = byName.get(String(it.employeeName).replace(/\s+/g, ''));
      if (!target) {
        unmatched.push(String(it.employeeName || it.empNo || it.employeeEmail || '未知'));
        continue;
      }
      const txt = String(it.selfReviewText || '').trim().slice(0, 2000);
      const src = String(it.source || 'manual_import').trim().slice(0, 40);
      await env.DB.prepare(
        `INSERT INTO appraisal_annual_reviews (
           year, employee_email, employee_name, emp_no, primary_project, org_level,
           self_review_text, self_review_source, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(year, employee_email) DO UPDATE SET
           self_review_text = excluded.self_review_text,
           self_review_source = excluded.self_review_source,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
        .bind(year, target.email, target.displayName, target.empNo, target.primaryProject, target.orgLevel, txt, src, actor, now)
        .run();
      saved += 1;
    }
    return jsonResponse({ ok: true, saved, unmatched }, 200, corsHeaders);
  }

  // ── POST /api/appraisal/annual/generate (手動啟動四大反偏見 AI 引擎) ──
  if (request.method === 'POST' && path === '/api/appraisal/annual/generate') {
    const body = await request.json().catch(() => ({}));
    const year = Number(body.year) || recentQ.year;
    const overwriteManual = Boolean(body.overwriteManual);
    const targetEmailsSet = Array.isArray(body.targetEmails) && body.targetEmails.length > 0
      ? new Set(body.targetEmails.map(e => String(e || '').trim().toLowerCase()).filter(Boolean))
      : null;

    const data = await loadAnnualContextData(env.DB, year, settings.targetProjects, members, adminSet, {
      computeMidpointPercentile,
      computeQuarterActiveMonths
    });
    const activeWeights = normalizeWeights(body.weights || data.reportWeights || settings.calibrationWeights);
    const rows = buildRowsFromData(data, year, activeWeights);

    const buildCandidatePayload = r => ({
      employeeEmail: r.employeeEmail,
      employeeName: r.employeeName,
      project: r.projectShortName,
      finalRank: r.finalRank,
      calibratedScore: r.calibratedScore,
      basePrScore: r.basePrScore,
      activeMonthsYear: r.activeMonthsYear,
      jobBaseline: r.baseline,
      supervisorObjectiveFacts: {
        quarterlyEntries: data.entriesByEmailQ.get(r.employeeEmail) || {},
        awards: data.approvedAwardsByEmail.get(r.employeeEmail) || [],
        monthlyEvidence: (data.evByEmail.get(r.employeeEmail) || []).slice(0, 12),
        workTaskMetrics: data.taskStatsByEmail.get(r.employeeEmail) || { total: 0, closed: 0, overdue: 0, extensions: 0 }
      },
      employeeSelfReview: r.selfReviewText || '（尚未匯入自評，僅依主管客觀紀錄分析）'
    });

    // 1. 全組橫向校準與邊界對照表（僅在全組產生時執行）
    let calibrationReport = data.reportRes
      ? {
          horizontalComparisonMd: data.reportRes.horizontal_comparison_md || '',
          boundaryCases: parseJsonSafe(data.reportRes.boundary_cases_json, []),
          generatedAt: data.reportRes.generated_at || ''
        }
      : { horizontalComparisonMd: '', boundaryCases: [], generatedAt: '' };
    let usedModel = settings.aiModel;

    if (!targetEmailsSet && rows.length > 0) {
      const calPrompt = buildAntiBiasAnnualPrompt({
        year,
        rubric: settings.scoringRubric,
        candidates: rows.map(r => ({
          name: r.employeeName,
          project: r.projectShortName,
          rank: r.finalRank,
          calibratedScore: r.calibratedScore,
          basePr: r.basePrScore,
          activeMonths: r.activeMonthsYear,
          awardPoints: r.awardBonus,
          jobGrade: r.baseline.jobGrade,
          difficulty: r.baseline.difficultyLevel,
          tasks: data.taskStatsByEmail.get(r.employeeEmail) || { total: 0, closed: 0, overdue: 0, extensions: 0 },
          evidenceCount: (data.evByEmail.get(r.employeeEmail) || []).length,
          awards: (data.approvedAwardsByEmail.get(r.employeeEmail) || []).map(a => a.title)
        })),
        mode: 'calibration'
      });
      const calRes = await callGeminiWithFailover(
        env,
        settings.aiModel,
        {
          contents: [{ role: 'user', parts: [{ text: calPrompt }] }],
          generationConfig: { responseMimeType: 'application/json' }
        },
        { user }
      );
      if (!calRes.ok) {
        return jsonResponse({ error: calRes.error || 'AI 橫向校準分析失敗' }, calRes.status || 502, corsHeaders);
      }
      usedModel = calRes.targetModel || usedModel;
      const calParsed = parseJsonSafe(stripJsonFence(extractReplyPartsText(calRes.data).text), {});
      calibrationReport = {
        horizontalComparisonMd: String(calParsed.horizontalComparisonMd || '').trim(),
        boundaryCases: Array.isArray(calParsed.boundaryCases) ? calParsed.boundaryCases : [],
        generatedAt: now
      };
      await env.DB.prepare(
        `INSERT INTO appraisal_annual_calibration_reports (year, weights_json, horizontal_comparison_md, boundary_cases_json, generated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(year) DO UPDATE SET
           weights_json = excluded.weights_json,
           horizontal_comparison_md = excluded.horizontal_comparison_md,
           boundary_cases_json = excluded.boundary_cases_json,
           generated_at = excluded.generated_at,
           updated_at = excluded.updated_at`
      )
        .bind(year, JSON.stringify(activeWeights), calibrationReport.horizontalComparisonMd, JSON.stringify(calibrationReport.boundaryCases), now, now)
        .run();
    }

    // 2. 分批產出年度 4 欄評語（預設跳過 is_manual_edited = 1 之同仁，絕不覆蓋手改）
    let skippedManualCount = 0;
    const toGenerate = rows.filter(r => {
      if (targetEmailsSet && !targetEmailsSet.has(r.employeeEmail)) return false;
      if (r.isManualEdited && !overwriteManual) {
        skippedManualCount += 1;
        return false;
      }
      return true;
    });

    const BATCH_SIZE = 15;
    let generatedCount = 0;
    for (let i = 0; i < toGenerate.length; i += BATCH_SIZE) {
      const batch = toGenerate.slice(i, i + BATCH_SIZE);
      const commentPrompt = buildAntiBiasAnnualPrompt({
        year,
        rubric: settings.scoringRubric,
        candidates: batch.map(buildCandidatePayload),
        mode: 'comments'
      });
      const aiRes = await callGeminiWithFailover(
        env,
        settings.aiModel,
        {
          contents: [{ role: 'user', parts: [{ text: commentPrompt }] }],
          generationConfig: { responseMimeType: 'application/json' }
        },
        { user }
      );
      if (!aiRes.ok) {
        return jsonResponse({ error: aiRes.error || 'AI 產出年度 4 欄評語失敗' }, aiRes.status || 502, corsHeaders);
      }
      usedModel = aiRes.targetModel || usedModel;
      const parsedArr = parseJsonSafe(stripJsonFence(extractReplyPartsText(aiRes.data).text), []);
      const rowByEmail = new Map(batch.map(r => [r.employeeEmail, r]));

      for (const item of Array.isArray(parsedArr) ? parsedArr : []) {
        const em = String(item.employeeEmail || '').trim().toLowerCase();
        const r = rowByEmail.get(em);
        if (!r) continue;
        const maj = enforceCommentCharLimit(item.majorContributions, ANNUAL_COMMENT_MAX_CHARS);
        const imp = enforceCommentCharLimit(item.improvementAreas, ANNUAL_COMMENT_MAX_CHARS);
        const str = enforceCommentCharLimit(item.personalStrengths, ANNUAL_COMMENT_MAX_CHARS);
        const dev = enforceCommentCharLimit(item.developmentBehaviors, ANNUAL_COMMENT_MAX_CHARS);
        const citations = Array.isArray(item.evidenceCitations)
          ? item.evidenceCitations.map(c => String(c || '').trim()).filter(Boolean).slice(0, 12)
          : [];

        await env.DB.prepare(
          `INSERT INTO appraisal_annual_reviews (
             year, employee_email, employee_name, emp_no, primary_project, org_level, active_months_year,
             q1_rank, q1_total, q2_rank, q2_total, q3_rank, q3_total, q4_rank, q4_total,
             base_pr_score, complexity_adj, hardship_adj, award_bonus, calibrated_score, final_rank, is_final_rank_manual,
             major_contributions, improvement_areas, personal_strengths, development_behaviors,
             ai_evidence_citations_json, is_manual_edited, ai_generated_at, updated_by, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
           ON CONFLICT(year, employee_email) DO UPDATE SET
             employee_name = excluded.employee_name,
             emp_no = excluded.emp_no,
             primary_project = excluded.primary_project,
             active_months_year = excluded.active_months_year,
             base_pr_score = excluded.base_pr_score,
             complexity_adj = excluded.complexity_adj,
             hardship_adj = excluded.hardship_adj,
             award_bonus = excluded.award_bonus,
             calibrated_score = excluded.calibrated_score,
             major_contributions = excluded.major_contributions,
             improvement_areas = excluded.improvement_areas,
             personal_strengths = excluded.personal_strengths,
             development_behaviors = excluded.development_behaviors,
             ai_evidence_citations_json = excluded.ai_evidence_citations_json,
             is_manual_edited = 0,
             ai_generated_at = excluded.ai_generated_at,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        )
          .bind(
            year, r.employeeEmail, r.employeeName, r.empNo, r.primaryProject, r.orgLevel, r.activeMonthsYear,
            r.q1Rank, r.q1Total, r.q2Rank, r.q2Total, r.q3Rank, r.q3Total, r.q4Rank, r.q4Total,
            r.basePrScore, r.complexityAdj, r.hardshipAdj, r.awardBonus, r.calibratedScore,
            r.finalRank, r.isFinalRankManual ? 1 : 0,
            maj, imp, str, dev, JSON.stringify(citations), now, actor, now
          )
          .run();
        generatedCount += 1;
      }
    }

    return jsonResponse(
      { ok: true, generatedCount, skippedManualCount, modelUsed: usedModel, calibrationReport },
      200,
      corsHeaders
    );
  }

  // ── PUT /api/appraisal/annual/review/:email (手動編輯並上鎖保護不被 AI 覆蓋) ──
  const revMatch = path.match(/^\/api\/appraisal\/annual\/review\/(.+)$/);
  if (request.method === 'PUT' && revMatch) {
    const email = decodeURIComponent(revMatch[1]).trim().toLowerCase();
    const body = await request.json();
    const year = Number(body.year) || recentQ.year;
    const member = members.find(m => m.email === email);
    const maj = enforceCommentCharLimit(body.majorContributions, ANNUAL_COMMENT_MAX_CHARS);
    const imp = enforceCommentCharLimit(body.improvementAreas, ANNUAL_COMMENT_MAX_CHARS);
    const str = enforceCommentCharLimit(body.personalStrengths, ANNUAL_COMMENT_MAX_CHARS);
    const dev = enforceCommentCharLimit(body.developmentBehaviors, ANNUAL_COMMENT_MAX_CHARS);

    await env.DB.prepare(
      `INSERT INTO appraisal_annual_reviews (
         year, employee_email, employee_name, emp_no, primary_project, org_level,
         major_contributions, improvement_areas, personal_strengths, development_behaviors,
         is_manual_edited, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(year, employee_email) DO UPDATE SET
         major_contributions = excluded.major_contributions,
         improvement_areas = excluded.improvement_areas,
         personal_strengths = excluded.personal_strengths,
         development_behaviors = excluded.development_behaviors,
         is_manual_edited = 1,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
      .bind(year, email, member?.displayName || email.split('@')[0], member?.empNo || '', member?.primaryProject || '', member?.orgLevel || 'engineer', maj, imp, str, dev, actor, now)
      .run();

    return jsonResponse(
      {
        ok: true,
        email,
        isManualEdited: true,
        majorContributions: maj,
        improvementAreas: imp,
        personalStrengths: str,
        developmentBehaviors: dev,
        updatedAt: now
      },
      200,
      corsHeaders
    );
  }

  // ── POST /api/appraisal/annual/refine-field (單欄 AI 精簡修潤 ≤ 200 字) ──
  if (request.method === 'POST' && path === '/api/appraisal/annual/refine-field') {
    const body = await request.json();
    const year = Number(body.year) || recentQ.year;
    const email = String(body.employeeEmail || '').trim().toLowerCase();
    const fieldKey = String(body.fieldKey || '').trim();
    const dbCol = ANNUAL_FIELD_MAP[fieldKey];
    if (!email || !dbCol) {
      return jsonResponse({ error: '請指定正確的同仁與評語欄位' }, 400, corsHeaders);
    }
    const currentText = String(body.currentText || '').trim();
    const instruction = String(body.instruction || '請精簡為客觀事實導向、去情緒字眼且不超過 200 字之正式考核評語').trim().slice(0, 400);
    const label = ANNUAL_FIELD_LABELS[fieldKey] || fieldKey;

    const prompt = [
      `你是公共工程顧問公司副理的年度考核評語修潤顧問。`,
      `欄位：「${label}」`,
      `原文：${currentText || '（空白）'}`,
      `修潤指示：${instruction}`,
      `嚴格規定：僅保留客觀事實與行為、禁止主觀情緒標籤、禁止捏造未提及事蹟、字數硬性不超過 ${ANNUAL_COMMENT_MAX_CHARS} 字。只回傳修潤後的純文字段落，不要引號或額外說明。`
    ].join('\n');

    const aiRes = await callGeminiWithFailover(
      env,
      settings.aiModel,
      { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
      { user }
    );
    if (!aiRes.ok) {
      return jsonResponse({ error: aiRes.error || 'AI 單欄修潤失敗' }, aiRes.status || 502, corsHeaders);
    }
    const refinedText = enforceCommentCharLimit(extractReplyPartsText(aiRes.data).text, ANNUAL_COMMENT_MAX_CHARS);
    const member = members.find(m => m.email === email);

    await env.DB.prepare(
      `INSERT INTO appraisal_annual_reviews (
         year, employee_email, employee_name, emp_no, primary_project, org_level,
         ${dbCol}, is_manual_edited, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(year, employee_email) DO UPDATE SET
         ${dbCol} = excluded.${dbCol},
         is_manual_edited = 1,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
      .bind(year, email, member?.displayName || email.split('@')[0], member?.empNo || '', member?.primaryProject || '', member?.orgLevel || 'engineer', refinedText, actor, now)
      .run();

    return jsonResponse(
      {
        ok: true,
        fieldKey,
        previousText: currentText,
        refinedText,
        charCount: Array.from(refinedText).length,
        isManualEdited: true
      },
      200,
      corsHeaders
    );
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}

/**
 * 供「AI 考核小幫手」完整版讀取副理專用年度上下文（僅限 admin）
 */
export async function loadAnnualContextForChat(db, year) {
  try {
    const [revRes, baseRes, repRes] = await Promise.all([
      db.prepare('SELECT employee_name, primary_project, final_rank, calibrated_score, base_pr_score, award_bonus, active_months_year, major_contributions, improvement_areas, personal_strengths, development_behaviors, ai_evidence_citations_json, is_manual_edited FROM appraisal_annual_reviews WHERE year = ? ORDER BY final_rank ASC').bind(year).all(),
      db.prepare('SELECT employee_email, job_grade, role_duties, difficulty_level, expected_standard FROM appraisal_job_baselines').all(),
      db.prepare('SELECT weights_json, horizontal_comparison_md, boundary_cases_json FROM appraisal_annual_calibration_reports WHERE year = ?').bind(year).first()
    ]);
    return {
      annualReviews: (revRes?.results || []).map(r => ({
        name: r.employee_name,
        project: r.primary_project,
        finalRank: r.final_rank,
        calibratedScore: round2(r.calibrated_score),
        basePr: round1(r.base_pr_score),
        awardBonus: round1(r.award_bonus),
        activeMonthsYear: round1(r.active_months_year),
        majorContributions: r.major_contributions,
        improvementAreas: r.improvement_areas,
        personalStrengths: r.personal_strengths,
        developmentBehaviors: r.development_behaviors,
        citations: parseJsonSafe(r.ai_evidence_citations_json, []),
        manualEdited: Boolean(r.is_manual_edited)
      })),
      jobBaselines: baseRes?.results || [],
      calibrationReport: repRes
        ? {
            weights: parseJsonSafe(repRes.weights_json, {}),
            horizontalComparisonMd: repRes.horizontal_comparison_md || '',
            boundaryCases: parseJsonSafe(repRes.boundary_cases_json, [])
          }
        : null
    };
  } catch {
    return null;
  }
}
