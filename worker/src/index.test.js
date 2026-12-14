import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker, { resetKeyCooldownsForTest } from './index.js';

const ALLOWED_ORIGIN = 'https://doc-checker.pages.dev';

function createEnv(overrides = {}) {
  return {
    GEMINI_API_KEY: 'free-key-1,paid-key-2',
    ALLOWED_ORIGINS: `${ALLOWED_ORIGIN},http://localhost:3000`,
    AUTH_REQUIRED: 'false',
    ...overrides
  };
}

describe('Cloudflare Worker Security & Failover', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetKeyCooldownsForTest();
  });

  it('rejects unauthorized Origin with 403 Forbidden', async () => {
    const req = new Request('https://doc-ai-proxy.example.workers.dev/', {
      method: 'POST',
      headers: { Origin: 'https://evil-site.example.com' },
      body: JSON.stringify({ contents: [] })
    });

    const res = await worker.fetch(req, createEnv());
    expect(res.status).toBe(403);
  });

  it('rejects non-POST methods on root proxy with 405', async () => {
    const req = new Request('https://doc-ai-proxy.example.workers.dev/', {
      method: 'GET',
      headers: { Origin: ALLOWED_ORIGIN }
    });

    const res = await worker.fetch(req, createEnv());
    expect(res.status).toBe(405);
  });

  it('rejects payloads larger than 20MB with 413', async () => {
    const req = new Request('https://doc-ai-proxy.example.workers.dev/', {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Content-Length': String(21 * 1024 * 1024)
      },
      body: '{}'
    });

    const res = await worker.fetch(req, createEnv());
    expect(res.status).toBe(413);
  });

  it('strips temperature, topP, and topK for gemini-3.5-flash-lite', async () => {
    let capturedBody = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ candidates: [] }), { status: 200 });
      })
    );

    const req = new Request('https://doc-ai-proxy.example.workers.dev/', {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-3.5-flash-lite',
        contents: [],
        generationConfig: { temperature: 0.5, topP: 0.9, topK: 40, responseMimeType: 'application/json' }
      })
    });

    const res = await worker.fetch(req, createEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Key-Tier')).toBe('Free-Tier');
    expect(capturedBody.generationConfig.temperature).toBeUndefined();
    expect(capturedBody.generationConfig.topP).toBeUndefined();
    expect(capturedBody.generationConfig.topK).toBeUndefined();
    expect(capturedBody.generationConfig.responseMimeType).toBe('application/json');
  });

  it('falls back to paid key when free key returns 429 and sets medium thinkingLevel for gemini-4-hydrogen', async () => {
    const calledUrls = [];
    let capturedBody = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        calledUrls.push(url);
        capturedBody = JSON.parse(init.body);
        if (url.includes('free-key-1')) {
          return new Response(JSON.stringify({ error: { code: 429 } }), { status: 429 });
        }
        return new Response(JSON.stringify({ candidates: [{ ok: true }] }), { status: 200 });
      })
    );

    const req = new Request('https://doc-ai-proxy.example.workers.dev/', {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-hydrogen', contents: [] })
    });

    const res = await worker.fetch(req, createEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Key-Tier')).toBe('Paid-Tier');
    expect(res.headers.get('X-Model-Used')).toBe('gemini-4-hydrogen');
    expect(capturedBody.generationConfig.thinkingConfig.thinkingLevel).toBe('medium');
    expect(calledUrls.length).toBe(2);
    expect(calledUrls[0]).toContain('free-key-1');
    expect(calledUrls[1]).toContain('paid-key-2');
  });

  it('retries alternate US endpoint on 400 User location is not supported without switching to paid key', async () => {
    const calledUrls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async url => {
        calledUrls.push(url);
        if (calledUrls.length === 1) {
          return new Response('User location is not supported for the API use.', { status: 400 });
        }
        return new Response(JSON.stringify({ candidates: [] }), { status: 200 });
      })
    );

    const req = new Request('https://doc-ai-proxy.example.workers.dev/', {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.5-flash-lite', contents: [] })
    });

    const res = await worker.fetch(req, createEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Key-Tier')).toBe('Free-Tier');
    expect(calledUrls[1]).toContain('us-generativelanguage.googleapis.com');
  });

  it('enforces Google/Cloudflare Access allowlist when AUTH_REQUIRED is true', async () => {
    const env = createEnv({
      AUTH_REQUIRED: 'true',
      ALLOWED_EMAILS: 'alice@agency.gov.tw,@trusted.gov.tw'
    });

    const unauthReq = new Request('https://doc-ai-proxy.example.workers.dev/api/me', {
      method: 'GET',
      headers: { Origin: ALLOWED_ORIGIN }
    });
    expect((await worker.fetch(unauthReq, env)).status).toBe(401);

    const deniedReq = new Request('https://doc-ai-proxy.example.workers.dev/api/me', {
      method: 'GET',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Cf-Access-Authenticated-User-Email': 'outsider@gmail.com'
      }
    });
    expect((await worker.fetch(deniedReq, env)).status).toBe(403);

    const allowedReq = new Request('https://doc-ai-proxy.example.workers.dev/api/me', {
      method: 'GET',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Cf-Access-Authenticated-User-Email': 'bob@trusted.gov.tw'
      }
    });
    const okRes = await worker.fetch(allowedReq, env);
    expect(okRes.status).toBe(200);
  });

  it('retries free key once on 503 spike and succeeds on Free-Tier without using paid key', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async url => {
        calls += 1;
        expect(url).toContain('free-key-1');
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { code: 503 } }), { status: 503 });
        }
        return new Response(JSON.stringify({ candidates: [{ ok: true }] }), { status: 200 });
      })
    );

    const req = new Request('https://doc-ai-proxy.example.workers.dev/', {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.5-flash-lite', contents: [] })
    });

    const res = await worker.fetch(req, createEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Key-Tier')).toBe('Free-Tier');
    expect(calls).toBe(2);
  });

  it('cools down a 429 free key so the next request skips directly to paid key', async () => {
    const calledUrls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async url => {
        calledUrls.push(url);
        if (url.includes('free-key-1')) {
          return new Response(JSON.stringify({ error: { code: 429 } }), { status: 429 });
        }
        return new Response(JSON.stringify({ candidates: [{ ok: true }] }), { status: 200 });
      })
    );

    const makeReq = () =>
      new Request('https://doc-ai-proxy.example.workers.dev/', {
        method: 'POST',
        headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-3.5-flash-lite', contents: [] })
      });

    // First request hits free-key-1 (429) -> falls back to paid-key-2
    const res1 = await worker.fetch(makeReq(), createEnv());
    expect(res1.status).toBe(200);
    expect(res1.headers.get('X-Key-Tier')).toBe('Paid-Tier');
    expect(calledUrls.length).toBe(2);

    // Second request immediately skips cooled-down free-key-1 -> goes straight to paid-key-2
    const res2 = await worker.fetch(makeReq(), createEnv());
    expect(res2.status).toBe(200);
    expect(res2.headers.get('X-Key-Tier')).toBe('Paid-Tier');
    expect(calledUrls.length).toBe(3);
    expect(calledUrls[2]).toContain('paid-key-2');
  });

  it('enforces 200MB limit on /api/audio/init and blocks SSRF on /api/audio/chunk', async () => {
    const oversizedReq = new Request('https://doc-ai-proxy.example.workers.dev/api/audio/init', {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'huge.wav', mimeType: 'audio/wav', fileSize: 205 * 1024 * 1024 })
    });
    expect((await worker.fetch(oversizedReq, createEnv())).status).toBe(413);

    const ssrfReq = new Request('https://doc-ai-proxy.example.workers.dev/api/audio/chunk', {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'X-Upload-Url': 'https://evil.example.com/steal',
        'X-Upload-Offset': '0',
        'X-Upload-Command': 'upload'
      },
      body: new Uint8Array([1, 2, 3])
    });
    expect((await worker.fetch(ssrfReq, createEnv())).status).toBe(403);
  });

  it('returns 503 with D1_NOT_CONFIGURED on /api/history when DB binding is absent', async () => {
    const req = new Request('https://doc-ai-proxy.example.workers.dev/api/history', {
      method: 'GET',
      headers: { Origin: ALLOWED_ORIGIN }
    });

    const res = await worker.fetch(req, createEnv());
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe('D1_NOT_CONFIGURED');
  });
});
