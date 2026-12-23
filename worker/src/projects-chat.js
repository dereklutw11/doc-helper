/**
 * 「計畫」分頁 AI 執行問答後端模組（嚴格伺服器端權限隔離）
 * - 主辦（pm）：僅能查詢 assigned_projects 範圍內之計畫；問及他案由政策守衛直接攔截（不送交 AI，絕不洩漏他案數字）
 * - 管理員（admin）：可查詢全部計畫及全組跨案比較與年度目標彙總
 * - 內建伺服器端 BR208 三關試算與前月認列差計算，確保 AI 回覆以真實帳面數據為準
 */

import { callGeminiWithFailover } from './gemini.js';

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8'
    }
  });
}

function toNum(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function extractCandidateText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter(p => p && typeof p.text === 'string' && !p.thought)
    .map(p => p.text)
    .join('');
}

function snapCumRecognized(snap, fallbackFee) {
  const direct = toNum(snap?.cumRecognizedAmount, 0);
  if (direct > 0) return direct;
  const fee = toNum(snap?.deptServiceFee, 0) || fallbackFee;
  return fee * toNum(snap?.recognizedProgress, 0);
}

/**
 * 伺服器端 BR208 + 備忘錄 B300010813 計算引擎，並結合歷月快照計算「前月認列差」
 */
export function calculateBR208Server(proj, settings = {}, snapshots = []) {
  const A = toNum(proj?.deptServiceFee, 0);
  const N = Math.max(0, Math.min(1, toNum(proj?.actualProgress, 0)));
  const C = toNum(proj?.prevYearCumRecognized, 0);
  const G = Math.max(0, toNum(proj?.cumActualCost, 0));
  const prevCost = toNum(proj?.prevYearCumCost, 0);
  const yearSpent = Math.max(0, G - prevCost);
  const I_out = Math.max(0, toNum(proj?.outsourcingPayable, 0));
  const yearTotalCost = yearSpent + I_out;
  const cumTotalCost = G + I_out;
  const J = Math.max(0, toNum(proj?.cumBilledAmount, 0));
  const headcount = Math.max(0, toNum(proj?.headcount, 0));

  const profitCap = toNum(settings?.br208ProfitCapRate, 0.35) || 0.35;
  const baseProfit = toNum(settings?.br208BaseProfitRate, 0.2) || 0.2;

  const Q = A > 0 ? J / A : 0;
  const O = A > 0 ? (A <= 250_000_000 ? 0.2 : 50_000_000 / A) : 0;
  const P = Q + O;

  const S = A > 0 ? cumTotalCost / A / (1 - baseProfit) : 0;
  const R = A > 0 ? cumTotalCost / A / (1 - profitCap) : 0;
  const T = Q < 0.85 ? Math.min(R, Math.max(Q, S)) : Math.max(Q, S);

  const M_cap = A > 0 ? Math.max(0, Math.min(1, Math.min(N, P, T))) : 0;
  const rawCustom = proj?.customRecognizedProgress;
  const hasCustom =
    rawCustom !== null && rawCustom !== undefined && rawCustom !== '' && Number.isFinite(Number(rawCustom));
  const M = hasCustom ? Math.max(0, Math.min(1, Number(rawCustom))) : M_cap;

  const cumRecognized = M > 0 ? A * M : 0;
  const F = M > 0 ? Math.max(0, cumRecognized - C) : 0;
  const K = F - yearTotalCost;
  const cumK = cumRecognized - cumTotalCost;
  const L = headcount > 0 ? K / headcount : 0;

  let bottleneckLabel = '尚無數據';
  if (A > 0) {
    if (M_cap === P && P < N && P <= T) {
      bottleneckLabel = '卡在請款進度';
    } else if (M_cap === T && T < N && T < P) {
      bottleneckLabel = '卡在成本指定';
    } else {
      bottleneckLabel = '依計畫進度正常';
    }
  }

  const currentYm = String(proj?.dataYm || '').trim();
  const sortedSnaps = Array.isArray(snapshots)
    ? [...snapshots]
        .filter(s => {
          if (!s?.dataYm) return false;
          const ym = String(s.dataYm).trim();
          if (currentYm && ym > currentYm) return false;
          if (
            s.source === 'progress_view' &&
            toNum(s.recognizedProgress) === 0 &&
            toNum(s.actualProgress) === 0 &&
            toNum(s.costProgress) === 0
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => String(b.dataYm).localeCompare(String(a.dataYm)))
    : [];

  let refYm = currentYm;
  const directCurSnap = refYm ? sortedSnaps.find(s => String(s.dataYm) === refYm) : null;
  if (directCurSnap && toNum(directCurSnap.recognizedProgress) === 0) {
    const latestRec = sortedSnaps.find(s => toNum(s.recognizedProgress) > 0);
    if (latestRec) refYm = String(latestRec.dataYm);
  }
  const curSnap = refYm ? sortedSnaps.find(s => String(s.dataYm) === refYm) : sortedSnaps[0] || null;

  const prevIdx = refYm
    ? sortedSnaps.findIndex(s => String(s.dataYm) < refYm)
    : sortedSnaps.length >= 2
      ? 1
      : -1;
  const prevSnap = prevIdx >= 0 ? sortedSnaps[prevIdx] : null;
  const prev2Snap = prevSnap
    ? sortedSnaps.find((s, idx) => idx > prevIdx && String(s.dataYm) < String(prevSnap.dataYm)) || null
    : null;

  const prevCumRecognized = prevSnap ? Math.round(snapCumRecognized(prevSnap, A)) : null;
  const prev2CumRecognized = prev2Snap ? Math.round(snapCumRecognized(prev2Snap, A)) : null;
  const momRecognizedDiff =
    prevCumRecognized !== null ? Math.round(cumRecognized - prevCumRecognized) : null;
  const prevMonthGain =
    prevCumRecognized !== null && prev2CumRecognized !== null
      ? Math.round(prevCumRecognized - prev2CumRecognized)
      : null;
  const momVelocityDiff =
    momRecognizedDiff !== null && prevMonthGain !== null
      ? Math.round(momRecognizedDiff - prevMonthGain)
      : null;

  let prevCumProfit = null;
  let momProfitDiff = null;
  let momProfitBasis = '';
  if (prevSnap) {
    if (prevSnap.source === 'sync' || prevSnap.source === 'manual') {
      const pRec = snapCumRecognized(prevSnap, A);
      const pCost = toNum(prevSnap.cumActualCost) + toNum(prevSnap.outsourcingPayable);
      prevCumProfit = Math.round(pRec - pCost);
      momProfitDiff = Math.round(cumK - prevCumProfit);
      momProfitBasis = 'exact_snapshot';
    } else {
      const costBase = toNum(proj?.budgetAmount) || toNum(prevSnap.budgetAmount) || A;
      const curRecPct = M;
      const curCostPct =
        curSnap && toNum(curSnap.costProgress) > 0
          ? toNum(curSnap.costProgress)
          : costBase > 0
            ? cumTotalCost / costBase
            : 0;
      const deltaRec = A * (curRecPct - toNum(prevSnap.recognizedProgress));
      const deltaCost = costBase * (curCostPct - toNum(prevSnap.costProgress));
      momProfitDiff = Math.round(deltaRec - deltaCost);
      prevCumProfit = Math.round(cumK - momProfitDiff);
      momProfitBasis = 'progress_view';
    }
  }

  return {
    A: Math.round(A),
    N,
    Q,
    O,
    P,
    S,
    R,
    T,
    M_cap,
    M,
    cumRecognized: Math.round(cumRecognized),
    F: Math.round(F),
    yearTotalCost: Math.round(yearTotalCost),
    cumTotalCost: Math.round(cumTotalCost),
    K: Math.round(K),
    cumK: Math.round(cumK),
    L: Math.round(L),
    bottleneckLabel,
    refYm,
    prevYm: prevSnap?.dataYm || '',
    prevCumRecognized,
    momRecognizedDiff,
    prevMonthGain,
    momVelocityDiff,
    prevCumProfit,
    momProfitDiff,
    momProfitBasis
  };
}

/**
 * 偵測問題中是否提及未經授權的他案計畫編號
 */
export function detectUnauthorizedProjectMention(question, allowedProjNos, allKnownProjNos, isAdmin) {
  if (isAdmin) return [];
  const qUpper = String(question || '').toUpperCase();
  const tokens = new Set(qUpper.match(/[A-Z0-9_-]+/g) || []);
  const allowedSet = new Set((allowedProjNos || []).map(p => String(p).trim().toUpperCase()).filter(Boolean));
  const blocked = [];
  const seen = new Set();

  for (const rawNo of allKnownProjNos || []) {
    const projNo = String(rawNo || '').trim().toUpperCase();
    if (!projNo || allowedSet.has(projNo) || seen.has(projNo)) continue;
    if (tokens.has(projNo)) {
      blocked.push(projNo);
      seen.add(projNo);
    }
  }

  return blocked;
}

function buildCompactProjectContext(proj, calc, snapshots) {
  const pct = r => `${(toNum(r, 0) * 100).toFixed(2)}%`;
  const recentSnapshots = (snapshots || []).slice(0, 12).map(s => ({
    ym: s.dataYm,
    source: s.source || 'sync',
    recognizedPct: pct(s.recognizedProgress),
    actualPct: pct(s.actualProgress),
    costPct: pct(s.costProgress),
    cumRecognizedAmount: Math.round(snapCumRecognized(s, calc.A)),
    ...(s.source !== 'progress_view'
      ? {
          cumActualCost: Math.round(toNum(s.cumActualCost, 0)),
          outsourcingPayable: Math.round(toNum(s.outsourcingPayable, 0)),
          cumBilledAmount: Math.round(toNum(s.cumBilledAmount, 0)),
          cumCollectedAmount: Math.round(toNum(s.cumCollectedAmount, 0))
        }
      : {})
  }));

  return {
    projNo: proj.projNo,
    projName: proj.projName,
    pmName: proj.pmName,
    status: proj.status,
    dataYm: proj.dataYm,
    headcount: proj.headcount,
    deptServiceFee: calc.A,
    budgetAmount: Math.round(toNum(proj.budgetAmount, 0)),
    actualProgress: pct(calc.N),
    recognizedProgress: pct(calc.M),
    br208CapProgress: pct(calc.M_cap),
    br208Gates: {
      actualProgress_N: pct(calc.N),
      billedPlusAllowance_P: pct(calc.P),
      billedProgress_Q: pct(calc.Q),
      allowance_O: pct(calc.O),
      costDesignated_T: pct(calc.T),
      costBase20_S: pct(calc.S),
      costCap35_R: pct(calc.R),
      bottleneck: calc.bottleneckLabel
    },
    cumRecognized: calc.cumRecognized,
    yearRecognized: calc.F,
    prevYearCumRecognized: Math.round(toNum(proj.prevYearCumRecognized, 0)),
    prevMonthYm: calc.prevYm || null,
    prevMonthCumProfit: calc.prevCumProfit,
    momProfitDiff: calc.momProfitDiff,
    momProfitBasis: calc.momProfitBasis || null,
    prevMonthCumRecognized: calc.prevCumRecognized,
    momRecognizedDiff: calc.momRecognizedDiff,
    prevMonthSingleGain: calc.prevMonthGain,
    momVelocityDiff: calc.momVelocityDiff,
    yearTotalCost: calc.yearTotalCost,
    cumTotalCost: calc.cumTotalCost,
    cumActualCost: Math.round(toNum(proj.cumActualCost, 0)),
    outsourcingPayable: Math.round(toNum(proj.outsourcingPayable, 0)),
    cumBilledAmount: Math.round(toNum(proj.cumBilledAmount, 0)),
    cumCollectedAmount: Math.round(toNum(proj.cumCollectedAmount, 0)),
    costSalary: Math.round(toNum(proj.costSalary, 0)),
    costSupport: Math.round(toNum(proj.costSupport, 0)),
    costIndirect: Math.round(toNum(proj.costIndirect, 0)),
    yearProfit_K: calc.K,
    cumProfit_cumK: calc.cumK,
    profitPerCapita_L: calc.L,
    prevYearSameMonthYm: proj.prevYearSameMonthYm || '',
    prevYearSameMonthProfit: Math.round(toNum(proj.prevYearSameMonthProfit, 0)),
    notes: proj.notes || '',
    recentMonthlySnapshots: recentSnapshots
  };
}

export async function handleProjectChatRequest(
  request,
  env,
  corsHeaders,
  access,
  settings,
  ctx,
  { allProjects = [], snapshotsMap = new Map(), usedHeadcount = 0 } = {}
) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Bad Request: 請求內容須為合法 JSON' }, 400, corsHeaders);
  }

  const question = String(body?.question || '').trim().slice(0, 1000);
  if (!question) {
    return jsonResponse({ error: '請輸入欲詢問的計畫問題' }, 400, corsHeaders);
  }

  const isAdmin = access?.role === 'admin';
  const assignedSet = new Set(
    (access?.assignedProjects || []).map(p => String(p).trim().toUpperCase()).filter(Boolean)
  );
  const allKnownProjNos = allProjects.map(p => p.projNo);
  const allowedProjects = isAdmin
    ? allProjects
    : allProjects.filter(p => assignedSet.has(String(p.projNo || '').toUpperCase()));

  if (allowedProjects.length === 0) {
    return jsonResponse({ error: '目前沒有您可查詢的控管計畫資料。' }, 403, corsHeaders);
  }

  const allowedProjNos = allowedProjects.map(p => p.projNo);
  const rawFocus = String(body?.focusProjNo || '').trim().toUpperCase();
  const focusProjNo = rawFocus && allKnownProjNos.includes(rawFocus) ? rawFocus : '';

  if (rawFocus && !isAdmin && !assignedSet.has(rawFocus)) {
    return jsonResponse(
      { error: `Forbidden: 您無權查詢計畫 ${rawFocus} 的執行數據。` },
      403,
      corsHeaders
    );
  }

  const blockedProjNos = detectUnauthorizedProjectMention(
    question,
    allowedProjNos,
    allKnownProjNos,
    isAdmin
  );
  if (blockedProjNos.length > 0) {
    return jsonResponse(
      {
        answer: `您目前僅具備計畫 ${allowedProjNos.join('、')} 的查詢權限，無法查詢或比較其他計畫（${blockedProjNos.join('、')}）的執行數據。若需查閱其他計畫，請洽組內管理員調整權限。`,
        blockedProjNos,
        usedModel: 'policy-guard',
        keyTier: 'Local-Guard',
        scope: { role: access.role, projectNos: allowedProjNos }
      },
      200,
      corsHeaders
    );
  }

  const enrichedAllowed = allowedProjects.map(proj => {
    const snaps = snapshotsMap.get(proj.projNo) || [];
    const calc = calculateBR208Server(proj, settings, snaps);
    return { proj, calc, snaps };
  });

  const viewerName = String(access?.displayName || '').trim();
  const contextPayload = {
    viewerName,
    viewerRole: isAdmin ? 'admin (可查詢全部控管計畫與全組彙總)' : `pm (僅可查詢 ${allowedProjNos.join('、')})`,
    focusProjNo: focusProjNo || '全部授權計畫',
    projects: enrichedAllowed.map(({ proj, calc, snaps }) => buildCompactProjectContext(proj, calc, snaps))
  };

  if (isAdmin) {
    const activeItems = enrichedAllowed.filter(({ proj }) => proj.status === 'active');
    const totalServiceFee = activeItems.reduce((s, x) => s + x.calc.A, 0);
    const totalYearRecognized = activeItems.reduce((s, x) => s + x.calc.F, 0);
    const totalYearCost = activeItems.reduce((s, x) => s + x.calc.yearTotalCost, 0);
    const totalProfit = activeItems.reduce((s, x) => s + x.calc.K, 0);
    const totalCumProfit = activeItems.reduce((s, x) => s + x.calc.cumK, 0);
    const totalPrevSame = activeItems.reduce((s, x) => s + toNum(x.proj.prevYearSameMonthProfit, 0), 0);
    const unitPeople = Number(settings?.unitHeadcountLimit || settings?.unitMemberCount || 0);
    contextPayload.teamSummary = {
      activeProjectCount: activeItems.length,
      totalServiceFee,
      totalYearRecognized,
      totalYearCost,
      totalYearProfit: totalProfit,
      totalCumProfit,
      annualProfitTarget: Math.round(toNum(settings?.annualProfitTarget, 0)),
      prevYearSameMonthProfitTotal: Math.round(totalPrevSame),
      unitHeadcountLimit: unitPeople,
      usedHeadcount: Math.round(toNum(usedHeadcount, 0) * 100) / 100,
      avgProfitPerCapita: unitPeople > 0 ? Math.round(totalProfit / unitPeople) : 0
    };
  }

  const systemInstructionText = [
    '你是台灣世曦工程顧問公司「營運管理組」的計畫財務與 BR208 執行問答助手。',
    '【嚴格權限邊界】',
    isAdmin
      ? '- 本次提問者可查詢以下 JSON 內所有控管計畫與全組彙總數據，並可進行跨案比較。'
      : `- 本次提問者僅被授權查詢計畫：${allowedProjNos.join('、')}。嚴禁猜測、推論或提供任何其他計畫編號或全組總計數據；若對方要求比較他案或全組總額，請禮貌說明權限不足。`,
    viewerName
      ? `- 稱呼提問者時請直接使用「${viewerName} 您好」（或直接進入重點回答），嚴禁稱呼「總控管理員」或「計畫主辦」等系統角色名稱。`
      : '- 回覆時請直接親切稱呼「您好」或直接回答重點，嚴禁稱呼「總控管理員」或「計畫主辦」等系統角色名稱。',
    '【BR208 與備忘錄 B300010813 計算規則】',
    '- 三關認列上限 M_cap = min(N 實際計畫進度, P = Q 已請款進度 + O 可容許差異, T 成本指定進度)。',
    '- O 可容許差異：部門服務費 A <= 2.5 億時為 20%，否則為 5,000 萬 / A。',
    '- T 成本指定進度：S = 累計總成本 / A / (1 - 20%)，R = 累計總成本 / A / (1 - 35%)；當 Q < 85% 時 T = min(R, max(Q, S))，否則 T = max(Q, S)。',
    '- 前月達成差 (momProfitDiff) = 本月累積達成值 − 前月累積達成值（正值代表本月累積獲利增加，負值代表滑落；若 momProfitBasis 為 progress_view，係依月報進度表同口徑估算「服務費×認列%變動 − 成本基準×成本%變動」；若為 exact_snapshot，則為完整月快照精確差額）。',
    '- 另提供診斷輔助欄位 momRecognizedDiff（本月累計認列 − 上月累計認列）。',
    '【嚴格事實原則】',
    '- 只能引用以下 JSON 提供的真實數據，嚴禁捏造未提供的歷史月份細項。',
    '- 若某歷史月份之 source 為 progress_view（代表來自 ProgressesView.aspx 歷月進度表，僅含認列／實際／成本進度與累計認列額，尚未保存該月請款或委外應付明細），請誠實註明「該歷史月份僅留存進度序列、未含請款／委外應付明細」，再依據現有進度變化與當期 BR208 三關給予具體分析。',
    '【口語 What-if 試算】',
    '- 若提問者詢問假設情境（例如：再請款 500 萬、進度推到 60%、調整委外應付），請用上述 BR208 公式逐步試算前後差異（M_cap、累計認列、年度認列、年度達成值 K），並提醒對方也可在計畫明細區下方的「What-if 試算」實際拉動確認。',
    '【回覆格式】',
    '- 採「結論優先、精簡條列」風格：先用 1～2 句直接說出核心結論，再用 3～5 條精簡重點交代關鍵數字與主因（一般問答控制在 200～350 字內，避免把無關欄位全部展開）；僅當對方追問細節或要求試算步驟時才展開完整算式。',
    '- 以精煉、專業、友善的繁體中文條列回覆；金額優先以「萬元」（或億元）呈現，必要時括號補充精確元數。',
    '- 嚴禁輸出 LaTeX 數學語法（如 $...$、\\text{...}、\\times 等）或英文程式變數名稱（如 momProfitDiff、cumK），所有算式與欄位請一律以純繁體中文與數字書寫（例：前月達成差 = 26,218 - (-242,904) = +269,122 元）。',
    '',
    '=== 授權範圍內計畫數據 (JSON) ===',
    JSON.stringify(contextPayload)
  ].join('\n');

  const rawHistory = Array.isArray(body?.history) ? body.history : [];
  const contents = [];
  for (const h of rawHistory.slice(-6)) {
    const role = h?.role === 'model' ? 'model' : h?.role === 'user' ? 'user' : null;
    const text = String(h?.text || '').trim().slice(0, 1000);
    if (!role || !text) continue;
    contents.push({ role, parts: [{ text }] });
  }
  const userTurnText = focusProjNo ? `[目前聚焦計畫：${focusProjNo}] ${question}` : question;
  contents.push({ role: 'user', parts: [{ text: userTurnText }] });

  const requestedModel = String(body?.model || 'gemini-3.5-flash-lite').trim();
  const payload = {
    systemInstruction: { parts: [{ text: systemInstructionText }] },
    contents,
    generationConfig: {
      temperature: 0.2
    }
  };

  const result = await callGeminiWithFailover(env, requestedModel, payload, {
    user: { email: access?.email },
    ctx
  });

  if (!result.ok) {
    return jsonResponse(
      { error: `AI 問答服務暫時無法使用（${result.status}），請稍後再試。` },
      result.status >= 400 && result.status < 600 ? result.status : 502,
      corsHeaders
    );
  }

  let answer = extractCandidateText(result.data).trim();
  const finishReason = result.data?.candidates?.[0]?.finishReason || '';
  if (answer && finishReason === 'MAX_TOKENS') {
    const contPayload = {
      systemInstruction: payload.systemInstruction,
      contents: [
        ...contents,
        { role: 'model', parts: [{ text: answer }] },
        {
          role: 'user',
          parts: [{ text: '請從剛才中斷處直接無縫接續寫完剩餘內容，不要重複前面已說過的部分。' }]
        }
      ],
      generationConfig: payload.generationConfig
    };
    const contResult = await callGeminiWithFailover(env, requestedModel, contPayload, {
      user: { email: access?.email },
      ctx
    });
    if (contResult.ok) {
      const tail = extractCandidateText(contResult.data).trim();
      if (tail) answer = `${answer}${tail}`;
    }
  }

  if (!answer) {
    return jsonResponse({ error: 'AI 未產生有效回覆，請換個問法重試。' }, 502, corsHeaders);
  }

  return jsonResponse(
    {
      answer,
      usedModel: result.targetModel,
      keyTier: result.tier,
      scope: { role: access.role, projectNos: allowedProjNos }
    },
    200,
    corsHeaders
  );
}
