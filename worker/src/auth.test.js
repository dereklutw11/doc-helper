import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { authenticateRequest, resetJwksCacheForTest } from './auth.js';

function toBase64Url(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function generateRsaPair(kid) {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = kid;
  pubJwk.alg = 'RS256';
  pubJwk.use = 'sig';
  return { privateKey: pair.privateKey, pubJwk };
}

async function signJwt(privateKey, kid, payload) {
  const headerB64 = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data);
  return `${headerB64}.${payloadB64}.${toBase64Url(sig)}`;
}

describe('Cloudflare Access RS256 JWT Verification', () => {
  const teamDomain = 'ceci-doc.cloudflareaccess.com';
  const issuer = `https://${teamDomain}`;
  const baseEnv = {
    CF_ACCESS_TEAM_DOMAIN: teamDomain,
    CF_ACCESS_JWT_REQUIRED: 'true'
  };

  beforeEach(() => {
    resetJwksCacheForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts a valid signed RS256 JWT and verifies email', async () => {
    const key1 = await generateRsaPair('kid-1');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ keys: [key1.pubJwk] }), { status: 200 }))
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(key1.privateKey, 'kid-1', {
      email: 'Alice@ceci.com.tw',
      iss: issuer,
      iat: nowSec - 10,
      exp: nowSec + 3600
    });

    const req = new Request('https://api.example/api/work', {
      headers: { 'Cf-Access-Jwt-Assertion': jwt }
    });
    const res = await authenticateRequest(req, baseEnv);
    expect(res.ok).toBe(true);
    expect(res.user.email).toBe('alice@ceci.com.tw');
    expect(res.user.provider).toBe('cloudflare-access-jwt');
  });

  it('rejects tampered payload, expired JWT, wrong issuer, and missing JWT even with spoofed headers', async () => {
    const key1 = await generateRsaPair('kid-1');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ keys: [key1.pubJwk] }), { status: 200 }))
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const validJwt = await signJwt(key1.privateKey, 'kid-1', {
      email: 'alice@ceci.com.tw',
      iss: issuer,
      exp: nowSec + 3600
    });

    // Tampered payload
    const [h, , s] = validJwt.split('.');
    const tamperedPayload = toBase64Url(JSON.stringify({ email: 'admin@ceci.com.tw', iss: issuer, exp: nowSec + 3600 }));
    const tamperedRes = await authenticateRequest(
      new Request('https://api.example/api/work', { headers: { 'Cf-Access-Jwt-Assertion': `${h}.${tamperedPayload}.${s}` } }),
      baseEnv
    );
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.status).toBe(401);

    // Expired JWT
    const expiredJwt = await signJwt(key1.privateKey, 'kid-1', {
      email: 'alice@ceci.com.tw',
      iss: issuer,
      exp: nowSec - 10
    });
    const expiredRes = await authenticateRequest(
      new Request('https://api.example/api/work', { headers: { 'Cf-Access-Jwt-Assertion': expiredJwt } }),
      baseEnv
    );
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.status).toBe(401);

    // Wrong issuer
    const wrongIssJwt = await signJwt(key1.privateKey, 'kid-1', {
      email: 'alice@ceci.com.tw',
      iss: 'https://evil.cloudflareaccess.com',
      exp: nowSec + 3600
    });
    const wrongIssRes = await authenticateRequest(
      new Request('https://api.example/api/work', { headers: { 'Cf-Access-Jwt-Assertion': wrongIssJwt } }),
      baseEnv
    );
    expect(wrongIssRes.ok).toBe(false);
    expect(wrongIssRes.status).toBe(401);

    // Missing JWT with spoofed X-User-Email & Cf-Access-Authenticated-User-Email
    const spoofedRes = await authenticateRequest(
      new Request('https://api.example/api/work', {
        headers: {
          'X-User-Email': 'derek.lu@ceci.com.tw',
          'Cf-Access-Authenticated-User-Email': 'derek.lu@ceci.com.tw'
        }
      }),
      baseEnv
    );
    expect(spoofedRes.ok).toBe(false);
    expect(spoofedRes.status).toBe(401);
  });

  it('refreshes JWKS cache when encountering a rotated kid', async () => {
    const key1 = await generateRsaPair('kid-old');
    const key2 = await generateRsaPair('kid-new');
    let fetchCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetchCount += 1;
        const keys = fetchCount === 1 ? [key1.pubJwk] : [key1.pubJwk, key2.pubJwk];
        return new Response(JSON.stringify({ keys }), { status: 200 });
      })
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = await signJwt(key2.privateKey, 'kid-new', {
      email: 'bob@ceci.com.tw',
      iss: issuer,
      exp: nowSec + 3600
    });

    const res = await authenticateRequest(
      new Request('https://api.example/api/work', { headers: { 'Cf-Access-Jwt-Assertion': jwt } }),
      baseEnv
    );
    expect(res.ok).toBe(true);
    expect(res.user.email).toBe('bob@ceci.com.tw');
    expect(fetchCount).toBe(2);
  });

  it('blocks users marked is_on_leave = 1 with 403 while allowing active users and configured admins', async () => {
    const key1 = await generateRsaPair('kid-leave');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ keys: [key1.pubJwk] }), { status: 200 }))
    );

    const mockUsers = new Map([
      ['leave@ceci.com.tw', { is_on_leave: 1 }],
      ['active@ceci.com.tw', { is_on_leave: 0 }],
      ['derek.lu@ceci.com.tw', { is_on_leave: 1 }]
    ]);
    const envWithDb = {
      ...baseEnv,
      ADMIN_EMAILS: 'derek.lu@ceci.com.tw',
      DB: {
        prepare() {
          let emailArg = '';
          return {
            bind(arg) {
              emailArg = arg;
              return this;
            },
            async first() {
              return mockUsers.get(emailArg) || null;
            }
          };
        }
      }
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const makeReq = async email =>
      authenticateRequest(
        new Request('https://api.example/api/work', {
          headers: {
            'Cf-Access-Jwt-Assertion': await signJwt(key1.privateKey, 'kid-leave', {
              email,
              iss: issuer,
              exp: nowSec + 3600
            })
          }
        }),
        envWithDb
      );

    const leaveRes = await makeReq('leave@ceci.com.tw');
    expect(leaveRes.ok).toBe(false);
    expect(leaveRes.status).toBe(403);
    expect(leaveRes.error).toContain('留職停薪');

    const activeRes = await makeReq('active@ceci.com.tw');
    expect(activeRes.ok).toBe(true);

    const adminRes = await makeReq('derek.lu@ceci.com.tw');
    expect(adminRes.ok).toBe(true);
  });
});
