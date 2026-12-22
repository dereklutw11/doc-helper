import { describe, it, expect } from 'vitest';
import {
  extractGeminiUsage,
  getTaipeiDateParts,
  loadTokenUsageSummaries,
  recordTokenUsage
} from './usage.js';

function createMockDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (sql.includes('INSERT INTO ai_token_usage_daily')) {
                const [email, usageDate, keyTier, prompt, output, total, reqCount, updatedAt] = args;
                const key = `${email}|${usageDate}|${keyTier}`;
                const existing = rows.get(key);
                if (existing) {
                  existing.prompt_tokens += prompt;
                  existing.output_tokens += output;
                  existing.total_tokens += total;
                  existing.request_count += reqCount;
                  existing.updated_at = updatedAt;
                } else {
                  rows.set(key, {
                    email,
                    usage_date: usageDate,
                    key_tier: keyTier,
                    prompt_tokens: prompt,
                    output_tokens: output,
                    total_tokens: total,
                    request_count: reqCount,
                    updated_at: updatedAt
                  });
                }
              }
              return { success: true };
            },
            async all() {
              if (sql.includes('FROM ai_token_usage_daily')) {
                const [yearStart] = args;
                const matched = [...rows.values()].filter(r => r.usage_date >= yearStart);
                return { results: matched };
              }
              return { results: [] };
            }
          };
        }
      };
    }
  };
}

describe('AI Token Usage Tracking Module', () => {
  it('computes Taipei UTC+8 date boundaries accurately across UTC midnight', () => {
    // 2026-03-31 16:30 UTC is 2026-04-01 00:30 UTC+8 (start of Q2 in Taiwan)
    const parts = getTaipeiDateParts(new Date('2026-03-31T16:30:00.000Z'));
    expect(parts.dateStr).toBe('2026-04-01');
    expect(parts.monthStart).toBe('2026-04-01');
    expect(parts.quarterStart).toBe('2026-04-01');
    expect(parts.yearStart).toBe('2026-01-01');
    expect(parts.labelMonth).toBe('2026/04');
    expect(parts.labelQuarter).toBe('2026 Q2');
    expect(parts.labelYear).toBe('2026 年');
  });

  it('extracts usageMetadata and Interactions API usage with safe clamping', () => {
    expect(
      extractGeminiUsage({
        usageMetadata: {
          promptTokenCount: 1200,
          candidatesTokenCount: 350,
          totalTokenCount: 1550
        }
      })
    ).toEqual({ promptTokens: 1200, outputTokens: 350, totalTokens: 1550 });

    expect(
      extractGeminiUsage({
        usage: {
          total_input_tokens: 4000,
          total_output_tokens: 800
        }
      })
    ).toEqual({ promptTokens: 4000, outputTokens: 800, totalTokens: 4800 });

    expect(
      extractGeminiUsage({
        usageMetadata: {
          promptTokenCount: -50,
          candidatesTokenCount: 'invalid',
          totalTokenCount: 999_999_999
        }
      })
    ).toEqual({ promptTokens: 0, outputTokens: 0, totalTokens: 50_000_000 });
  });

  it('accumulates daily usage and rolls up MTD/QTD/YTD while keeping custom tier separate', async () => {
    const db = createMockDb();
    const now = new Date('2026-12-22T08:00:00.000Z'); // 2026-12-22 16:00 UTC+8 (Q4)

    // Same-day accumulation on free tier
    await recordTokenUsage(db, {
      email: 'Alice@Example.com',
      keyTier: 'free',
      promptTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      now
    });
    await recordTokenUsage(db, {
      email: 'alice@example.com',
      keyTier: 'free',
      promptTokens: 2000,
      outputTokens: 1000,
      totalTokens: 3000,
      now
    });
    // Paid tier in same month
    await recordTokenUsage(db, {
      email: 'alice@example.com',
      keyTier: 'paid',
      promptTokens: 3000,
      outputTokens: 1500,
      totalTokens: 4500,
      now
    });
    // Custom key in same month (must NOT mix into company totals)
    await recordTokenUsage(db, {
      email: 'alice@example.com',
      keyTier: 'custom',
      promptTokens: 700,
      outputTokens: 300,
      totalTokens: 1000,
      now
    });
    // Earlier in Q4 (October 15) -> counts in quarter + year, NOT month
    await recordTokenUsage(db, {
      email: 'alice@example.com',
      keyTier: 'free',
      promptTokens: 5000,
      outputTokens: 2000,
      totalTokens: 7000,
      now: new Date('2026-10-15T04:00:00.000Z')
    });
    // Earlier in year (June 10, Q2) -> counts in year only
    await recordTokenUsage(db, {
      email: 'bob@example.com',
      keyTier: 'paid',
      promptTokens: 8000,
      outputTokens: 2000,
      totalTokens: 10000,
      now: new Date('2026-06-10T04:00:00.000Z')
    });
    // Previous year (must be excluded)
    await recordTokenUsage(db, {
      email: 'bob@example.com',
      keyTier: 'free',
      promptTokens: 9000,
      outputTokens: 1000,
      totalTokens: 10000,
      now: new Date('2025-12-31T04:00:00.000Z')
    });

    const summary = await loadTokenUsageSummaries(db, now);
    const alice = summary.byEmail['alice@example.com'];
    const bob = summary.byEmail['bob@example.com'];

    expect(alice.month).toEqual({
      companyTotal: 9000,
      companyPrompt: 6000,
      companyOutput: 3000,
      companyRequests: 3,
      freeTotal: 4500,
      freeRequests: 2,
      paidTotal: 4500,
      paidRequests: 1,
      customTotal: 1000,
      customPrompt: 700,
      customOutput: 300,
      customRequests: 1
    });

    expect(alice.quarter.companyTotal).toBe(16000);
    expect(alice.quarter.freeTotal).toBe(11500);
    expect(alice.quarter.paidTotal).toBe(4500);
    expect(alice.quarter.customTotal).toBe(1000);

    expect(bob.month.companyTotal).toBe(0);
    expect(bob.quarter.companyTotal).toBe(0);
    expect(bob.year.companyTotal).toBe(10000);
    expect(bob.year.paidTotal).toBe(10000);

    expect(summary.teamTotals.month.companyTotal).toBe(9000);
    expect(summary.teamTotals.month.customTotal).toBe(1000);
    expect(summary.teamTotals.quarter.companyTotal).toBe(16000);
    expect(summary.teamTotals.year.companyTotal).toBe(26000);
  });

  it('skips recording when email or db is missing', async () => {
    const db = createMockDb();
    expect(await recordTokenUsage(null, { email: 'a@b.com' })).toBe(false);
    expect(await recordTokenUsage(db, { email: '' })).toBe(false);
  });
});
