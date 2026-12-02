import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/db/schema.js';
import { createLoginLimiter } from '../../src/staff/ui/auth.js';
import {
  createOsOAuth, listOsConnectorSignIns, revokeOsConnectorSignIns, sendBearerRefusal,
} from '../../src/os/oauth-routes.js';
import { createOsConnectorHttp } from '../../src/os/connector-http.js';
import { setOsConnectorHttpHandler, startApiServer } from '../../src/api.js';

const HOST = 'https://mcs.example.test';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const CLIENT_ID = 'cos-7Qm2xVr9LpT4wZk8NbHd';
const CLIENT_SECRET = 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5';
const PASSWORD = 'correct horse battery';
const CHALLENGE_HEADER = `Bearer resource_metadata="${HOST}/.well-known/oauth-protected-resource/os/mcp", scope="os"`;
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

function baseEnv(): Record<string, string | undefined> {
  return {
    OS_CONNECTOR_BASE_URL: HOST, OS_CONNECTOR_CLIENT_ID: CLIENT_ID, OS_CONNECTOR_CLIENT_SECRET: CLIENT_SECRET,
    STAFF_UI_PASSWORD: PASSWORD, SPINE_ADMIN_TOKEN: 'spine-admin-token-0123456789',
  };
}

const VERIFIER = crypto.randomBytes(32).toString('base64url');
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');

describe('Company OS connector sign-in', () => {
  let db: Database.Database;
  let server: http.Server;
  let base: string;
  let env: Record<string, string | undefined>;
  const clock = { now: '2026-12-02T15:00:00.000Z' };
  const advance = (ms: number) => { clock.now = new Date(Date.parse(clock.now) + ms).toISOString(); };

  beforeEach(async () => {
    db = new Database(':memory:');
    initializeSchema(db);
    env = baseEnv();
    clock.now = '2026-12-02T15:00:00.000Z';
    const oauth = createOsOAuth({ db, env, now: () => clock.now, limiter: createLoginLimiter() });
    server = http.createServer(async (req, res) => {
      if (await oauth.handle(req, res)) return;
      if (new URL(req.url ?? '/', 'http://x').pathname === '/os/mcp') {
        const auth = oauth.checkBearer(req);
        if (!auth.ok) { req.resume(); sendBearerRefusal(res, auth); return; }
        req.resume();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    db.close();
  });

  // ── helpers ──
  const authorizeQuery = (over: Record<string, string | null> = {}): string => {
    const q: Record<string, string | null> = {
      response_type: 'code', client_id: CLIENT_ID, redirect_uri: CALLBACK, code_challenge: CHALLENGE,
      code_challenge_method: 'S256', state: 'st-123', scope: 'os', resource: `${HOST}/os/mcp`, ...over,
    };
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== null) p.set(k, v);
    return p.toString();
  };
  const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  async function pageFields(over: Record<string, string | null> = {}): Promise<Record<string, string>> {
    const r = await fetch(`${base}/os/oauth/authorize?${authorizeQuery(over)}`, { redirect: 'manual' });
    expect(r.status).toBe(200);
    const text = await r.text();
    const out: Record<string, string> = {};
    for (const m of text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) out[m[1]!] = unescape(m[2]!);
    return out;
  }
  const postSignIn = (fields: Record<string, string>, password: string, ip = '198.51.100.7') =>
    fetch(`${base}/os/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { ...FORM, 'x-forwarded-for': `10.0.0.1, ${ip}` },
      body: new URLSearchParams({ ...fields, password }).toString(),
    });
  async function signIn(ip?: string): Promise<string> {
    const r = await postSignIn(await pageFields(), PASSWORD, ip);
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.get('location')!);
    expect(`${loc.origin}${loc.pathname}`).toBe(CALLBACK);
    expect(loc.searchParams.get('state')).toBe('st-123');
    expect(loc.searchParams.get('iss')).toBe(HOST);
    return loc.searchParams.get('code')!;
  }
  const tokenReq = (params: Record<string, string>, opts: { basic?: string } = {}) =>
    fetch(`${base}/os/oauth/token`, {
      method: 'POST',
      headers: { ...FORM, ...(opts.basic ? { authorization: `Basic ${opts.basic}` } : {}) },
      body: new URLSearchParams(params).toString(),
    });
  const clientPost = { client_id: CLIENT_ID, client_secret: CLIENT_SECRET };
  const exchange = (code: string, over: Record<string, string> = {}) =>
    tokenReq({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: VERIFIER, resource: `${HOST}/os/mcp`, ...clientPost, ...over });
  const refresh = (refreshToken: string) => tokenReq({ grant_type: 'refresh_token', refresh_token: refreshToken, ...clientPost });
  async function tokens(): Promise<{ access_token: string; refresh_token: string }> {
    const r = await exchange(await signIn());
    expect(r.status).toBe(200);
    return (await r.json()) as { access_token: string; refresh_token: string };
  }
  const mcp = (token?: string) =>
    fetch(`${base}/os/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: '{}' });
  async function expect401(r: Response): Promise<void> {
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toBe(CHALLENGE_HEADER);
    expect(await r.json()).toEqual({ error: 'invalid_token' });
  }
  async function expectError(r: Response, status: number, error: string): Promise<void> {
    expect(r.status).toBe(status);
    expect(await r.json()).toEqual({ error });
  }

  // ── access checks ──
  describe('the /os/mcp bearer check', () => {
    it('answers 401 with the exact WWW-Authenticate for no header and for a wrong token; a good token passes', async () => {
      await expect401(await mcp());
      await expect401(await mcp(crypto.randomBytes(32).toString('base64url')));
      await expect401(await fetch(`${base}/os/mcp`, { method: 'POST', headers: { authorization: 'Basic abc' }, body: '{}' }));
      const t = await tokens();
      expect((await mcp(t.access_token)).status).toBe(200);
      // A refresh token is not an access token.
      await expect401(await mcp(t.refresh_token));
    });

    it('answers 401 for an expired access token (1 hour)', async () => {
      const t = await tokens();
      advance(60 * 60 * 1000 - 1000);
      expect((await mcp(t.access_token)).status).toBe(200);
      advance(1000);
      await expect401(await mcp(t.access_token));
    });

    it('answers 401 for a revoked token: "Sign Claude out" makes the next call fail', async () => {
      const t = await tokens();
      const listed = listOsConnectorSignIns(db, env, clock.now);
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ signed_in_at: '2026-12-02T15:00:00.000Z', ip: '198.51.100.7' });
      expect((await mcp(t.access_token)).status).toBe(200);
      expect(listOsConnectorSignIns(db, env, clock.now)[0]!.last_used_at).toBe(clock.now);

      expect(revokeOsConnectorSignIns(db, clock.now)).toEqual({ families: 1 });
      await expect401(await mcp(t.access_token));
      await expectError(await refresh(t.refresh_token), 400, 'invalid_grant');
      expect(listOsConnectorSignIns(db, env, clock.now)).toEqual([]);
    });

    it('answers 401 for a token issued for another resource (the base URL changed)', async () => {
      const t = await tokens();
      env.OS_CONNECTOR_BASE_URL = 'https://other.example.test';
      const r = await mcp(t.access_token);
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe('Bearer resource_metadata="https://other.example.test/.well-known/oauth-protected-resource/os/mcp", scope="os"');
      env.OS_CONNECTOR_BASE_URL = HOST;
      expect((await mcp(t.access_token)).status).toBe(200);
    });
  });

  // ── authorize ──
  describe('authorize', () => {
    it('a wrong client id or redirect gets a 400 page and never a Location', async () => {
      const pages = new Set<string>();
      for (const over of [
        { client_id: 'someone-else' }, { client_id: null }, { redirect_uri: 'https://evil.example/cb' },
        { redirect_uri: `${CALLBACK}/` }, { redirect_uri: null },
      ]) {
        const r = await fetch(`${base}/os/oauth/authorize?${authorizeQuery(over)}`, { redirect: 'manual' });
        expect(r.status).toBe(400);
        expect(r.headers.get('location')).toBeNull();
        pages.add(await r.text());
      }
      // A wrong client id gets the very page any other bad link gets: nothing to probe the id with.
      expect(pages.size).toBe(1);
      // The same on the POST, whatever the password.
      const fields = await pageFields();
      for (const over of [{ client_id: 'someone-else' }, { redirect_uri: 'https://evil.example/cb' }]) {
        const r = await postSignIn({ ...fields, ...over }, PASSWORD);
        expect(r.status).toBe(400);
        expect(r.headers.get('location')).toBeNull();
      }
      expect(db.prepare('SELECT COUNT(*) AS n FROM os_oauth_tokens').get()).toEqual({ n: 0 });
    });

    it('state and scope holding <script> and quotes come back escaped on the password page', async () => {
      const evil = `"><script>alert('x')</script>`;
      const r = await fetch(`${base}/os/oauth/authorize?${authorizeQuery({ state: evil, scope: `os ${evil}` })}`);
      expect(r.status).toBe(200);
      const text = await r.text();
      expect(text).not.toContain('<script');
      expect(text).toContain('&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;');
    });

    it('a refused sign-in POST that never reached the password writes no audit row', async () => {
      const fields = await pageFields();
      await fetch(`${base}/os/oauth/authorize`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
      await postSignIn({ ...fields, form_token: 'nope' }, PASSWORD, '198.51.100.8');
      await postSignIn({ ...fields, client_id: 'someone-else' }, PASSWORD, '198.51.100.9');
      expect(db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get()).toEqual({ n: 0 });
    });

    it('20 sign-in POSTs whose bodies never arrive do not pause sign-in for the right password', async () => {
      const port = Number(new URL(base).port);
      const stalled: http.ClientRequest[] = [];
      for (let i = 0; i < 20; i++) {
        const req = http.request({ host: '127.0.0.1', port, path: '/os/oauth/authorize', method: 'POST',
          headers: { ...FORM, 'content-length': '500', 'x-forwarded-for': `203.0.113.${100 + Math.floor(i / 5)}` } });
        req.on('error', () => {});
        req.flushHeaders();
        stalled.push(req);
      }
      await new Promise((r) => setTimeout(r, 50));
      expect((await postSignIn(await pageFields(), PASSWORD, '192.0.2.77')).status).toBe(302);
      for (const req of stalled) req.destroy();
    });

    it('missing PKCE, a method other than S256 or a wrong resource redirects with invalid_request', async () => {
      for (const over of [{ code_challenge: null }, { code_challenge_method: 'plain' }, { code_challenge_method: null }, { resource: 'https://evil.example/os/mcp' }]) {
        const r = await fetch(`${base}/os/oauth/authorize?${authorizeQuery(over)}`, { redirect: 'manual' });
        expect(r.status).toBe(302);
        const loc = new URL(r.headers.get('location')!);
        expect(`${loc.origin}${loc.pathname}`).toBe(CALLBACK);
        expect(Object.fromEntries(loc.searchParams)).toEqual({ error: 'invalid_request', state: 'st-123', iss: HOST });
      }
    });

    it('serves the password page unframeable, with no script, naming claude.ai', async () => {
      const r = await fetch(`${base}/os/oauth/authorize?${authorizeQuery()}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-security-policy')).toMatch(/^default-src 'none'; frame-ancestors 'none'/);
      expect(r.headers.get('x-frame-options')).toBe('DENY');
      const text = await r.text();
      expect(text).toContain('claude.ai');
      expect(text).not.toMatch(/<script/i);
    });

    it('a wrong password issues no code; the sixth try from one IP is 429 before the password is read', async () => {
      const fields = await pageFields();
      for (let i = 0; i < 5; i++) {
        const r = await postSignIn(fields, 'wrong password');
        expect(r.status).toBe(401);
        expect(r.headers.get('location')).toBeNull();
      }
      expect(db.prepare('SELECT COUNT(*) AS n FROM os_oauth_tokens').get()).toEqual({ n: 0 });
      const sixth = await postSignIn(fields, PASSWORD);
      expect(sixth.status).toBe(429);
      expect(sixth.headers.get('location')).toBeNull();
      expect(db.prepare('SELECT COUNT(*) AS n FROM os_oauth_tokens').get()).toEqual({ n: 0 });

      const audit = db.prepare("SELECT action, detail_json FROM admin_audit WHERE actor = 'os-connector'").all() as Array<{ action: string; detail_json: string }>;
      expect(audit.map((a) => a.action)).toEqual(Array(5).fill('signin_wrong_password'));
      for (const a of audit) expect(JSON.parse(a.detail_json)).toEqual({ ip: '198.51.100.7' });
    });

    it('a form token that is tampered with or older than 10 minutes is refused', async () => {
      const fields = await pageFields();
      const tampered = await postSignIn({ ...fields, code_challenge: crypto.createHash('sha256').update('x').digest('base64url') }, PASSWORD);
      expect(tampered.status).toBe(400);
      expect(tampered.headers.get('location')).toBeNull();
      advance(10 * 60 * 1000 + 1);
      const late = await postSignIn(fields, PASSWORD);
      expect(late.status).toBe(400);
      expect(late.headers.get('location')).toBeNull();
    });

    it('the global cap: 20 wrong passwords in an hour across IPs refuse every sign-in until they age out', async () => {
      const fields = await pageFields();
      for (let ipN = 1; ipN <= 4; ipN++) {
        for (let i = 0; i < 5; i++) expect((await postSignIn(fields, 'nope', `203.0.113.${ipN}`)).status).toBe(401);
      }
      const r = await postSignIn(fields, PASSWORD, '192.0.2.50');
      expect(r.status).toBe(429);
      expect(r.headers.get('location')).toBeNull();
      advance(60 * 60 * 1000);
      expect((await postSignIn(await pageFields(), PASSWORD, '192.0.2.50')).status).toBe(302);
    });

    it('records one audit row per sign-in with no password, code or token in it', async () => {
      const t = await tokens();
      const rows = db.prepare("SELECT action, detail_json FROM admin_audit WHERE actor = 'os-connector'").all() as Array<{ action: string; detail_json: string }>;
      expect(rows).toEqual([{ action: 'signin_ok', detail_json: JSON.stringify({ ip: '198.51.100.7' }) }]);
      const dump = JSON.stringify(db.prepare('SELECT * FROM admin_audit').all()) + JSON.stringify(db.prepare('SELECT * FROM os_oauth_tokens').all());
      for (const secret of [PASSWORD, t.access_token, t.refresh_token, CLIENT_SECRET]) expect(dump).not.toContain(secret);
    });
  });

  // ── mounted in src/api.ts: a mounting mistake is how this kind of code leaks ──
  describe('POST /os/mcp through the mounted API server', () => {
    let api: http.Server;
    let apiBase: string;
    beforeEach(async () => {
      const oauth = createOsOAuth({ db, env, now: () => clock.now, limiter: createLoginLimiter() });
      setOsConnectorHttpHandler(createOsConnectorHttp({ db, env, now: () => clock.now, oauth }));
      api = startApiServer(0);
      await new Promise<void>((r) => (api.listening ? r() : api.once('listening', () => r())));
      apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    });
    afterEach(async () => { await new Promise((r) => api.close(r)); });

    it('with no token answers 401 without reading the body', async () => {
      const r = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = http.request(`${apiBase}/os/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '100000' } });
        req.on('response', resolve);
        req.on('error', reject);
        req.write('{"jsonrpc":"2.0",'); // the rest never comes: only an answer that did not wait for the body arrives
      });
      expect(r.statusCode).toBe(401);
      expect(r.headers['www-authenticate']).toBe(CHALLENGE_HEADER);
      r.destroy();
    });

    it('GET and DELETE answer 405; a body over 64 KB answers 413', async () => {
      for (const method of ['GET', 'DELETE']) expect((await fetch(`${apiBase}/os/mcp`, { method })).status).toBe(405);
      const t = await tokens();
      const r = await fetch(`${apiBase}/os/mcp`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(65 * 1024) } }),
      }).catch(() => null);
      expect(r?.status).toBe(413);
    });

    it('a tools/call with a valid token reaches the tool, as that sign-in', async () => {
      const t = await tokens();
      const r = await fetch(`${apiBase}/os/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${t.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'os_fact', arguments: { text: 'Mounted check' } } }),
      });
      expect(r.status).toBe(200);
      const body = (await r.json()) as { id: number; result: { structuredContent: { queued: boolean } } };
      expect(body.id).toBe(7);
      expect(body.result.structuredContent.queued).toBe(true);
      const family = (db.prepare("SELECT family_id FROM os_oauth_tokens WHERE kind = 'code'").get() as { family_id: string }).family_id;
      expect(db.prepare('SELECT caller FROM os_command_callers').all()).toEqual([{ caller: family }]);
    });
  });

  // ── token ──
  describe('token', () => {
    it('a code works once; a second use revokes everything issued from it', async () => {
      const code = await signIn();
      const first = await exchange(code);
      expect(first.status).toBe(200);
      expect(first.headers.get('cache-control')).toBe('no-store');
      const body = (await first.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type']);
      expect(body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'os' });
      expect((await mcp(body.access_token as string)).status).toBe(200);

      await expectError(await exchange(code), 400, 'invalid_grant');
      await expect401(await mcp(body.access_token as string));
      await expectError(await refresh(body.refresh_token as string), 400, 'invalid_grant');
    });

    it('a code expires after 60 seconds', async () => {
      const code = await signIn();
      advance(60 * 1000);
      await expectError(await exchange(code), 400, 'invalid_grant');
    });

    it('a wrong code_verifier is invalid_grant, and spends the code', async () => {
      const code = await signIn();
      await expectError(await exchange(code, { code_verifier: crypto.randomBytes(32).toString('base64url') }), 400, 'invalid_grant');
      await expectError(await exchange(code), 400, 'invalid_grant');
    });

    it('a different redirect_uri or resource at the token endpoint is invalid_grant', async () => {
      await expectError(await exchange(await signIn(), { redirect_uri: 'https://evil.example/cb' }), 400, 'invalid_grant');
      await expectError(await exchange(await signIn(), { resource: 'https://evil.example/os/mcp' }), 400, 'invalid_grant');
    });

    it('a missing or wrong client secret is invalid_client, and the code is not spent', async () => {
      const code = await signIn();
      await expectError(await tokenReq({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: VERIFIER, client_id: CLIENT_ID }), 401, 'invalid_client');
      await expectError(await exchange(code, { client_secret: `${CLIENT_SECRET}x` }), 401, 'invalid_client');
      await expectError(await exchange(code, { client_id: 'someone-else' }), 401, 'invalid_client');
      const wrongBasic = Buffer.from(`${CLIENT_ID}:not-the-secret`).toString('base64');
      const r = await tokenReq({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: VERIFIER }, { basic: wrongBasic });
      expect(r.headers.get('www-authenticate')).toBe('Basic realm="company-os"');
      await expectError(r, 401, 'invalid_client');
      // client_secret_basic with the right secret works.
      const goodBasic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
      expect((await tokenReq({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: VERIFIER }, { basic: goodBasic })).status).toBe(200);
    });

    it('an unknown grant type is unsupported_grant_type', async () => {
      await expectError(await tokenReq({ grant_type: 'client_credentials', ...clientPost }), 400, 'unsupported_grant_type');
    });

    it('refresh rotates; a reused refresh token ends the family', async () => {
      const t1 = await tokens();
      advance(55 * 60 * 1000);
      const r2 = await refresh(t1.refresh_token);
      expect(r2.status).toBe(200);
      const t2 = (await r2.json()) as { access_token: string; refresh_token: string; expires_in: number };
      expect(t2.refresh_token).not.toBe(t1.refresh_token);
      expect(t2.access_token).not.toBe(t1.access_token);
      expect(t2.expires_in).toBe(3600);
      expect((await mcp(t2.access_token)).status).toBe(200);

      await expectError(await refresh(t1.refresh_token), 400, 'invalid_grant');
      await expect401(await mcp(t2.access_token));
      await expectError(await refresh(t2.refresh_token), 400, 'invalid_grant');
    });

    it('a family ends 90 days after sign-in, however often it refreshes', async () => {
      let t = await tokens();
      for (let day = 0; day < 89; day++) {
        advance(24 * 60 * 60 * 1000);
        const r = await refresh(t.refresh_token);
        expect(r.status).toBe(200);
        t = (await r.json()) as typeof t;
      }
      advance(24 * 60 * 60 * 1000);
      await expect401(await mcp(t.access_token));
      await expectError(await refresh(t.refresh_token), 400, 'invalid_grant');
    });

    it('a changed password ends the family, and changing it back does not revive it', async () => {
      const t = await tokens();
      env.STAFF_UI_PASSWORD = 'a new password';
      await expect401(await mcp(t.access_token));
      await expectError(await refresh(t.refresh_token), 400, 'invalid_grant');
      env.STAFF_UI_PASSWORD = PASSWORD;
      await expect401(await mcp(t.access_token));
      await expectError(await refresh(t.refresh_token), 400, 'invalid_grant');
    });

    it('ten failed client authentications from one IP give 429, but the right secret from that IP still gets tokens', async () => {
      const code = await signIn();
      for (let i = 0; i < 10; i++) {
        await expectError(await tokenReq({ grant_type: 'refresh_token', refresh_token: 'x', client_id: CLIENT_ID, client_secret: `wrong-${i}` }), 401, 'invalid_client');
      }
      const blocked = await tokenReq({ grant_type: 'refresh_token', refresh_token: 'x', client_id: CLIENT_ID, client_secret: 'wrong-again' });
      expect(blocked.status).toBe(429);
      // Same IP (the shared range Claude's servers call from), right id and secret: never refused for the count.
      const r = await exchange(code);
      expect(r.status).toBe(200);
      const t = (await r.json()) as { refresh_token: string };
      expect((await refresh(t.refresh_token)).status).toBe(200);
    });

    it('a body over 8 KB answers 413 at the sign-in POST and the token endpoint', async () => {
      const big = 'x'.repeat(9 * 1024);
      const a = await fetch(`${base}/os/oauth/authorize`, { method: 'POST', headers: FORM, body: `pad=${big}` }).catch(() => null);
      expect(a?.status).toBe(413);
      const t = await tokenReq({ grant_type: 'refresh_token', refresh_token: big, ...clientPost }).catch(() => null);
      expect(t?.status).toBe(413);
    });

    it("pruning keeps a live family's rotated rows, so a replay 40 days on still ends the family", async () => {
      const first = await tokens();
      let t = first;
      for (let day = 0; day < 40; day++) {
        advance(24 * 60 * 60 * 1000);
        const r = await refresh(t.refresh_token);
        expect(r.status).toBe(200);
        t = (await r.json()) as typeof t;
      }
      const rows = () => (db.prepare('SELECT COUNT(*) AS n FROM os_oauth_tokens').get() as { n: number }).n;
      const before = rows();
      await signIn('192.0.2.60'); // a sign-in runs the prune
      expect(rows()).toBe(before + 1);
      await expectError(await refresh(first.refresh_token), 400, 'invalid_grant');
      await expect401(await mcp(t.access_token));
    });

    it('two refreshes with the same token at once never leave two live pairs', async () => {
      const t = await tokens();
      const [a, b] = await Promise.all([refresh(t.refresh_token), refresh(t.refresh_token)]);
      expect([a.status, b.status].filter((s) => s === 200).length).toBeLessThanOrEqual(1);
      const liveRefresh = (db.prepare("SELECT COUNT(*) AS n FROM os_oauth_tokens WHERE kind = 'refresh' AND used_at IS NULL AND revoked_at IS NULL").get() as { n: number }).n;
      const liveAccess = (db.prepare("SELECT COUNT(*) AS n FROM os_oauth_tokens WHERE kind = 'access' AND revoked_at IS NULL AND expires_at > ?").get(clock.now) as { n: number }).n;
      expect(liveRefresh).toBeLessThanOrEqual(1);
      // One live pair (the first access token is still live beside it), or a revoked family.
      if (liveRefresh === 1) expect(liveAccess).toBe(2); else expect(liveAccess).toBe(0);
    });

    it('a changed SPINE_ADMIN_TOKEN ends every family, and changing it back does not revive one', async () => {
      const t = await tokens();
      env.SPINE_ADMIN_TOKEN = 'another-admin-token-987654321';
      await expect401(await mcp(t.access_token));
      env.SPINE_ADMIN_TOKEN = baseEnv().SPINE_ADMIN_TOKEN;
      await expect401(await mcp(t.access_token));
      await expectError(await refresh(t.refresh_token), 400, 'invalid_grant');
    });

    it('a password changed and changed back across a restart, with nothing presented, revives nothing', async () => {
      const t = await tokens();
      env.STAFF_UI_PASSWORD = 'a new password';
      createOsOAuth({ db, env, now: () => clock.now, limiter: createLoginLimiter() }); // the restart
      env.STAFF_UI_PASSWORD = PASSWORD;
      await expect401(await mcp(t.access_token));
    });

    it('a grant that fails with the right client secret is not counted against the IP', async () => {
      for (let i = 0; i < 12; i++) await expectError(await refresh(crypto.randomBytes(32).toString('base64url')), 400, 'invalid_grant');
      await expectError(await tokenReq({ grant_type: 'refresh_token', refresh_token: 'x', client_id: CLIENT_ID, client_secret: 'wrong' }), 401, 'invalid_client');
    });

    it('scopes the server does not know are ignored and os is granted', async () => {
      const fields = await pageFields({ scope: 'os offline_access mcp:tools profile' });
      const r = await postSignIn(fields, PASSWORD);
      expect(r.status).toBe(302);
      const loc = new URL(r.headers.get('location')!);
      expect(loc.searchParams.get('error')).toBeNull();
      const t = await exchange(loc.searchParams.get('code')!);
      expect(t.status).toBe(200);
      const body = (await t.json()) as { scope: string; refresh_token: string };
      expect(body.scope).toBe('os');
      const rr = await tokenReq({ grant_type: 'refresh_token', refresh_token: body.refresh_token, scope: 'something-else', ...clientPost });
      expect(rr.status).toBe(200);
      expect(((await rr.json()) as { scope: string }).scope).toBe('os');
    });
  });

  // ── settings ──
  it('missing settings: every path answers 503 and nothing is issued', async () => {
    for (const unset of ['OS_CONNECTOR_BASE_URL', 'OS_CONNECTOR_CLIENT_ID', 'OS_CONNECTOR_CLIENT_SECRET', 'STAFF_UI_PASSWORD', 'SPINE_ADMIN_TOKEN']) {
      Object.assign(env, baseEnv());
      const fields = await pageFields();
      delete env[unset];
      for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/os/mcp', '/.well-known/oauth-authorization-server']) {
        expect((await fetch(`${base}${p}`)).status).toBe(503);
      }
      expect((await fetch(`${base}/os/oauth/authorize?${authorizeQuery()}`, { redirect: 'manual' })).status).toBe(503);
      const post = await postSignIn(fields, PASSWORD);
      expect(post.status).toBe(503);
      expect(post.headers.get('location')).toBeNull();
      expect((await tokenReq({ grant_type: 'refresh_token', refresh_token: 'x', ...clientPost })).status).toBe(503);
      expect((await mcp('anything')).status).toBe(503);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM os_oauth_tokens').get()).toEqual({ n: 0 });
  });

  it('refuses to start with a client id under 24 characters or a secret under 43', async () => {
    env.OS_CONNECTOR_CLIENT_ID = 'x'.repeat(23);
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(503);
    env.OS_CONNECTOR_CLIENT_ID = CLIENT_ID;
    env.OS_CONNECTOR_CLIENT_SECRET = 'y'.repeat(42);
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(503);
    expect((await mcp('anything')).status).toBe(503);
  });

  it('falls back to PUBLIC_BASE_URL; refuses a base that is not an https origin', async () => {
    delete env.OS_CONNECTOR_BASE_URL;
    env.PUBLIC_BASE_URL = 'https://public.example.test/';
    expect(((await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()) as { resource: string }).resource)
      .toBe('https://public.example.test/os/mcp');
    for (const bad of ['http://mcs.example.test', 'https://mcs.example.test/sub', 'not a url']) {
      env.OS_CONNECTOR_BASE_URL = bad;
      expect((await fetch(`${base}/.well-known/oauth-protected-resource`)).status).toBe(503);
    }
  });

  // ── metadata ──
  it('protected resource metadata, at both paths, field by field', async () => {
    for (const p of ['/.well-known/oauth-protected-resource/os/mcp', '/.well-known/oauth-protected-resource']) {
      const r = await fetch(`${base}${p}`);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({
        resource: `${HOST}/os/mcp`,
        authorization_servers: [HOST],
        scopes_supported: ['os'],
        bearer_methods_supported: ['header'],
      });
    }
  });

  it('authorization server metadata, field by field', async () => {
    const r = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      issuer: HOST,
      authorization_endpoint: `${HOST}/os/oauth/authorize`,
      token_endpoint: `${HOST}/os/oauth/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      scopes_supported: ['os'],
    });
  });
});
