/**
 * AI Token 用量統計模組（依台灣時間 UTC+8 每日彙整，區分 free / paid / custom 金鑰層級）
 * - 供 Worker 代理、音檔轉錄、自備金鑰回報及「權限」分頁月／季／年統計使用
 */

const TAIPEI_OFFSET_MS = 8 * 3600 * 1000;
const MAX_SINGLE_TOKEN_VALUE = 50_000_000;
const ALLOWED_TIERS = new Set(['free', 'paid', 'custom']);

function clampTokenInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(MAX_SINGLE_TOKEN_VALUE, Math.floor(num));
}

function clampRequestCount(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(10000, Math.floor(num));
}

export function getTaipeiDateParts(now = new Date()) {
  const source = now instanceof Date ? now : new Date(now);
  const taipei = new Date(source.getTime() + TAIPEI_OFFSET_MS);
  const year = taipei.getUTCFullYear();
  const month = taipei.getUTCMonth() + 1;
  const day = taipei.getUTCDate();
  const quarter = Math.floor((month - 1) / 3) + 1;
  const quarterStartMonth = (quarter - 1) * 3 + 1;

  const pad = n => String(n).padStart(2, '0');
  const dateStr = `${year}-${pad(month)}-${pad(day)}`;
  const monthStart = `${year}-${pad(month)}-01`;
  const quarterStart = `${year}-${pad(quarterStartMonth)}-01`;
  const yearStart = `${year}-01-01`;

  return {
    dateStr,
    year,
    month,
    quarter,
    monthStart,
    quarterStart,
    yearStart,
    labelMonth: `${year}/${pad(month)}`,
    labelQuarter: `${year} Q${quarter}`,
    labelYear: `${year} 年`
  };
}

export function createEmptyPeriodBucket() {
  return {
    companyTotal: 0,
    companyPrompt: 0,
    companyOutput: 0,
    companyRequests: 0,
    freeTotal: 0,
    freeRequests: 0,
    paidTotal: 0,
    paidRequests: 0,
    customTotal: 0,
    customPrompt: 0,
    customOutput: 0,
    customRequests: 0
  };
}

export function createEmptyUserUsage() {
  return {
    month: createEmptyPeriodBucket(),
    quarter: createEmptyPeriodBucket(),
    year: createEmptyPeriodBucket()
  };
}

export function extractGeminiUsage(data) {
  const meta = data?.usageMetadata;
  const interactionUsage = data?.usage;

  let promptTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;

  if (meta && typeof meta === 'object') {
    promptTokens = clampTokenInt(meta.promptTokenCount);
    outputTokens = clampTokenInt(meta.candidatesTokenCount);
    totalTokens = clampTokenInt(meta.totalTokenCount);
  } else if (interactionUsage && typeof interactionUsage === 'object') {
    promptTokens = clampTokenInt(
      interactionUsage.total_input_tokens ?? interactionUsage.input_tokens
    );
    outputTokens = clampTokenInt(
      interactionUsage.total_output_tokens ?? interactionUsage.output_tokens
    );
    totalTokens = clampTokenInt(interactionUsage.total_tokens);
  }

  if (totalTokens === 0 && (promptTokens > 0 || outputTokens > 0)) {
    totalTokens = clampTokenInt(promptTokens + outputTokens);
  }

  return { promptTokens, outputTokens, totalTokens };
}

export async function recordTokenUsage(
  db,
  {
    email,
    keyTier = 'free',
    promptTokens = 0,
    outputTokens = 0,
    totalTokens = 0,
    requestCount = 1,
    now = new Date()
  } = {}
) {
  if (!db) return false;
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) return false;

  const tier = ALLOWED_TIERS.has(keyTier) ? keyTier : 'free';
  const prompt = clampTokenInt(promptTokens);
  const output = clampTokenInt(outputTokens);
  let total = clampTokenInt(totalTokens);
  if (total === 0 && (prompt > 0 || output > 0)) {
    total = clampTokenInt(prompt + output);
  }
  const reqCount = clampRequestCount(requestCount);
  const sourceDate = now instanceof Date ? now : new Date(now);
  const usageDate = getTaipeiDateParts(sourceDate).dateStr;
  const updatedAt = sourceDate.toISOString();

  try {
    await db
      .prepare(
        `INSERT INTO ai_token_usage_daily (email, usage_date, key_tier, prompt_tokens, output_tokens, total_tokens, request_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(email, usage_date, key_tier) DO UPDATE SET
           prompt_tokens = ai_token_usage_daily.prompt_tokens + excluded.prompt_tokens,
           output_tokens = ai_token_usage_daily.output_tokens + excluded.output_tokens,
           total_tokens = ai_token_usage_daily.total_tokens + excluded.total_tokens,
           request_count = ai_token_usage_daily.request_count + excluded.request_count,
           updated_at = excluded.updated_at`
      )
      .bind(normalizedEmail, usageDate, tier, prompt, output, total, reqCount, updatedAt)
      .run();
    return true;
  } catch {
    return false;
  }
}

function addRowToBucket(bucket, tier, prompt, output, total, reqCount) {
  if (tier === 'custom') {
    bucket.customTotal += total;
    bucket.customPrompt += prompt;
    bucket.customOutput += output;
    bucket.customRequests += reqCount;
    return;
  }
  bucket.companyTotal += total;
  bucket.companyPrompt += prompt;
  bucket.companyOutput += output;
  bucket.companyRequests += reqCount;
  if (tier === 'paid') {
    bucket.paidTotal += total;
    bucket.paidRequests += reqCount;
  } else {
    bucket.freeTotal += total;
    bucket.freeRequests += reqCount;
  }
}

export async function loadTokenUsageSummaries(db, now = new Date()) {
  const parts = getTaipeiDateParts(now);
  const summary = {
    periods: {
      monthStart: parts.monthStart,
      quarterStart: parts.quarterStart,
      yearStart: parts.yearStart,
      labelMonth: parts.labelMonth,
      labelQuarter: parts.labelQuarter,
      labelYear: parts.labelYear
    },
    byEmail: {},
    teamTotals: createEmptyUserUsage()
  };

  if (!db) return summary;

  let results = [];
  try {
    const queryRes = await db
      .prepare(
        `SELECT email, usage_date, key_tier, prompt_tokens, output_tokens, total_tokens, request_count
         FROM ai_token_usage_daily
         WHERE usage_date >= ?`
      )
      .bind(parts.yearStart)
      .all();
    results = Array.isArray(queryRes?.results) ? queryRes.results : [];
  } catch {
    return summary;
  }

  for (const row of results) {
    const email = String(row.email || '').trim().toLowerCase();
    const usageDate = String(row.usage_date || '');
    if (!email || !usageDate) continue;

    const tier = ALLOWED_TIERS.has(row.key_tier) ? row.key_tier : 'free';
    const prompt = clampTokenInt(row.prompt_tokens);
    const output = clampTokenInt(row.output_tokens);
    const total = clampTokenInt(row.total_tokens);
    const reqCount = clampRequestCount(row.request_count);

    if (!summary.byEmail[email]) {
      summary.byEmail[email] = createEmptyUserUsage();
    }
    const userUsage = summary.byEmail[email];

    const periods = ['year'];
    if (usageDate >= parts.quarterStart) periods.push('quarter');
    if (usageDate >= parts.monthStart) periods.push('month');

    for (const p of periods) {
      addRowToBucket(userUsage[p], tier, prompt, output, total, reqCount);
      addRowToBucket(summary.teamTotals[p], tier, prompt, output, total, reqCount);
    }
  }

  return summary;
}

export async function handleUsageReportRequest(request, env, corsHeaders, user) {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Bad Request' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  await recordTokenUsage(env.DB, {
    email: user?.email,
    keyTier: 'custom',
    promptTokens: body?.promptTokens,
    outputTokens: body?.outputTokens,
    totalTokens: body?.totalTokens,
    requestCount: 1
  });

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' }
  });
}
