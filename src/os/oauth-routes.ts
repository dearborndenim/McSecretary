/**
 * Company OS connector sign-in: HTTP (claude_code spec
 * docs/superpowers/specs/2026-12-02-company-os-connector.md § 4, package A).
 * The rules live in oauth.ts; this file only reads requests and writes answers.
 *
 *   GET  /.well-known/oauth-protected-resource[/os/mcp]   RFC 9728 metadata
 *   GET  /.well-known/oauth-authorization-server           RFC 8414 metadata
 *   GET  /os/oauth/authorize                               password page
 *   POST /os/oauth/authorize                               password → code → 302 to claude.ai
 *   POST /os/oauth/token                                   code / refresh → tokens
 *
 * `checkBearer` is the gate for POST /os/mcp: call it before reading anything
 * else of the request, not even the body. Not mounted here (package C mounts
 * `handle` first in src/api.ts and passes the staff UI's own login limiter).
 * Any setting missing → every path here answers 503 and issues nothing.
 *
 * Never log a password, code, token, client secret or any of their hashes.
 */

import crypto from 'node:crypto';
import type http from 'node:http';
import type Database from 'better-sqlite3';
import { BodyTooLarge, readBodyBytes } from '../http-util.js';
import { recordAdminAudit } from '../db/staff-ui-queries.js';
import { passwordMatches, type LoginLimiter } from '../staff/ui/auth.js';
import { html, type Safe } from '../staff/ui/render.js';
import { clientIp } from '../staff/ui/router.js';
import {
  AUDIT_ACTOR, AUDIT_WRONG_PASSWORD, AUTHORIZATION_SERVER_PATH, AUTHORIZE_PATH, GLOBAL_FAIL_MAX, PROTECTED_RESOURCE_MCP_PATH,
  PROTECTED_RESOURCE_PATH, TOKEN_PATH, authenticateClient, authorizationServerMetadata, bearerChallenge, codeRedirect,
  createFailureCounter, errorRedirect, exchangeCode, issueCode, listSignIns, oauthConfigFromEnv, protectedResourceMetadata,
  recentPasswordFailures, refreshGrant, revokeAllSignIns, revokeStaleFamilies, secretTag, signAuthorizeForm, validateAuthorizeRequest, verifyAccessToken,
  verifyAuthorizeForm, type AuthorizeRequest, type FailureCounter, type OAuthConfig, type RandomBytes, type SignIn,
} from './oauth.js';

export const OAUTH_MAX_BODY_BYTES = 8 * 1024;
/** A sign-in or token body must arrive within this long, else 408 and the socket is closed. */
export const OAUTH_BODY_TIMEOUT_MS = 10_000;

class BodyTimeout extends Error {}

/** readBodyBytes with the size limit and a time limit. */
function readBodyWithin(req: http.IncomingMessage, maxBytes: number, ms: number): Promise<Buffer> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new BodyTimeout('Body too slow')), ms); });
  return Promise.race([readBodyBytes(req, maxBytes), timeout]).finally(() => clearTimeout(timer));
}

export interface OsOAuthDeps {
  db: Database.Database;
  env: Record<string, string | undefined>;
  /** ISO time; the only clock. */
  now: () => string;
  /** The staff UI's login limiter: the SAME instance createStaffRouter gets (5 tries per IP per 15 min, shared). */
  limiter: LoginLimiter;
  /** Defaults to crypto.randomBytes. */
  random?: RandomBytes;
  /** Token endpoint failures per IP; defaults to 10 per 15 min. */
  tokenFailures?: FailureCounter;
  /** Defaults to OAUTH_BODY_TIMEOUT_MS. */
  bodyTimeoutMs?: number;
}

export type BearerCheck =
  | { ok: true; familyId: string }
  | { ok: false; status: 401 | 503; headers: Record<string, string>; body: string };

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  // The spec's CSP plus base-uri. No form-action: browsers apply it to the
  // redirect after the POST, which would block the 302 to claude.ai.
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
};

const PATHS = new Set([PROTECTED_RESOURCE_PATH, PROTECTED_RESOURCE_MCP_PATH, AUTHORIZATION_SERVER_PATH, AUTHORIZE_PATH, TOKEN_PATH]);

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...JSON_HEADERS, ...headers });
  res.end(JSON.stringify(body));
}

function sendPage(res: http.ServerResponse, status: number, body: Safe, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...PAGE_HEADERS, ...headers });
  res.end(page(body));
}

function redirectTo(res: http.ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
  res.end();
}

function tooSlow(res: http.ServerResponse, req: http.IncomingMessage, jsonBody: boolean): void {
  res.writeHead(408, { ...(jsonBody ? JSON_HEADERS : PAGE_HEADERS), Connection: 'close' });
  res.end(jsonBody ? JSON.stringify({ error: 'invalid_request', error_description: 'Body too slow' }) : page(html`<h1>Too slow</h1>`),
    () => req.destroy());
}

function tooLarge(res: http.ServerResponse, req: http.IncomingMessage, jsonBody: boolean): void {
  res.writeHead(413, { ...(jsonBody ? JSON_HEADERS : PAGE_HEADERS), Connection: 'close' });
  res.end(jsonBody ? JSON.stringify({ error: 'invalid_request', error_description: 'Body too large' }) : page(html`<h1>Too large</h1>`),
    () => req.destroy());
}

function page(body: Safe): string {
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Company OS sign-in</title></head><body><main>${body}</main></body></html>`.s;
}

const BAD_LINK = html`<h1>This sign-in link is not valid</h1>
<p>Nothing was signed in and nothing was sent anywhere. Start again from claude.ai: Settings, Connectors, Company OS, Connect.</p>`;

function passwordPage(cfg: OAuthConfig, r: AuthorizeRequest, nowMs: number, error?: string): Safe {
  const hidden = (name: string, value: string | null) => (value === null ? '' : html`<input type="hidden" name="${name}" value="${value}">`);
  return html`<h1>Connect Company OS to Claude</h1>
<p>Signing in sends a one-time code to <strong>claude.ai</strong> (${r.redirectUri}). With it, Claude can read Robert's to-do list and
queue Done, Later, Not mine and Still open marks and facts for the Mac mini. Nothing else.</p>
${error ? html`<p><strong>${error}</strong></p>` : ''}
<form method="post" action="${AUTHORIZE_PATH}">
${hidden('response_type', 'code')}${hidden('client_id', r.clientId)}${hidden('redirect_uri', r.redirectUri)}
${hidden('code_challenge', r.codeChallenge)}${hidden('code_challenge_method', 'S256')}
${hidden('state', r.state)}${hidden('scope', r.scope)}${hidden('resource', r.resource)}
${hidden('form_token', signAuthorizeForm(cfg, r, nowMs))}
<p><label>Staff UI password <input type="password" name="password" autocomplete="current-password" required autofocus></label></p>
<p><button>Sign in and send the code to claude.ai</button></p>
</form>
<p>If you did not just press Connect in claude.ai, close this page.</p>`;
}

function contentType(req: http.IncomingMessage): string {
  return (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
}

function hasDuplicate(p: URLSearchParams): boolean {
  const seen = new Set<string>();
  for (const k of p.keys()) {
    if (seen.has(k)) return true;
    seen.add(k);
  }
  return false;
}

export function createOsOAuth(deps: OsOAuthDeps) {
  const random: RandomBytes = deps.random ?? ((n) => crypto.randomBytes(n));
  const tokenFailures = deps.tokenFailures ?? createFailureCounter();
  const bodyTimeoutMs = deps.bodyTimeoutMs ?? OAUTH_BODY_TIMEOUT_MS;

  const nowMs = (): number => Date.parse(deps.now());
  {
    // At startup: a family signed in under another password or admin token ends for good, so
    // changing a secret and changing it back while nothing was presented revives nothing.
    const cfg = oauthConfigFromEnv(deps.env);
    if (cfg) revokeStaleFamilies(deps.db, secretTag(cfg), nowMs());
  }
  const audit = (action: string, detail: Record<string, unknown>, at: number) =>
    recordAdminAudit(deps.db, { actor: AUDIT_ACTOR, action, target: null, detail }, new Date(at).toISOString());

  /**
   * The gate for /os/mcp. Reads only the Authorization header. 401 with the
   * exact WWW-Authenticate for no header, or a token that is unknown,
   * expired, revoked or issued for another resource; 503 when unconfigured.
   */
  function checkBearer(req: http.IncomingMessage): BearerCheck {
    const cfg = oauthConfigFromEnv(deps.env);
    if (!cfg) {
      return { ok: false, status: 503, headers: { ...JSON_HEADERS }, body: JSON.stringify({ error: 'temporarily_unavailable' }) };
    }
    const header = req.headers.authorization;
    const m = typeof header === 'string' ? /^Bearer ([^\s]+)$/i.exec(header.trim()) : null;
    const check = m ? verifyAccessToken(deps.db, cfg, m[1]!, nowMs()) : { ok: false as const };
    if (check.ok) return { ok: true, familyId: check.familyId };
    return {
      ok: false, status: 401,
      headers: { ...JSON_HEADERS, 'WWW-Authenticate': bearerChallenge(cfg) },
      body: JSON.stringify({ error: 'invalid_token' }),
    };
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://os.invalid');
    const path = url.pathname;
    if (!PATHS.has(path)) return false;
    try {
      const cfg = oauthConfigFromEnv(deps.env);
      if (!cfg) {
        req.resume();
        if (path === AUTHORIZE_PATH) sendPage(res, 503, html`<h1>Company OS sign-in is not configured</h1>`);
        else sendJson(res, 503, { error: 'temporarily_unavailable' });
        return true;
      }
      if (path === PROTECTED_RESOURCE_PATH || path === PROTECTED_RESOURCE_MCP_PATH || path === AUTHORIZATION_SERVER_PATH) {
        req.resume();
        if (req.method !== 'GET') { sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' }); return true; }
        sendJson(res, 200, path === AUTHORIZATION_SERVER_PATH ? authorizationServerMetadata(cfg) : protectedResourceMetadata(cfg));
        return true;
      }
      if (path === AUTHORIZE_PATH) {
        if (req.method === 'GET') { req.resume(); authorizeGet(cfg, url.searchParams, res); return true; }
        if (req.method === 'POST') { await authorizePost(cfg, req, res); return true; }
        req.resume();
        sendPage(res, 405, html`<h1>Method not allowed</h1>`, { Allow: 'GET, POST' });
        return true;
      }
      if (req.method !== 'POST') {
        req.resume();
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
        return true;
      }
      await token(cfg, req, res);
      return true;
    } catch (err) {
      console.error('os-oauth: request failed', req.method, path, err instanceof Error ? err.name : 'error');
      if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
      else res.end();
      return true;
    }
  }

  function authorizeGet(cfg: OAuthConfig, q: URLSearchParams, res: http.ServerResponse): void {
    const v = validateAuthorizeRequest(cfg, q);
    if (!v.ok) {
      if (v.kind === 'page') sendPage(res, 400, BAD_LINK);
      else redirectTo(res, errorRedirect(cfg, v.error, v.state));
      return;
    }
    sendPage(res, 200, passwordPage(cfg, v.request, nowMs()));
  }

  async function authorizePost(cfg: OAuthConfig, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const now = nowMs();
    const ip = clientIp(req);
    const paused = () => sendPage(res, 429, html`<h1>Sign-in is paused</h1><p>Too many wrong passwords in the last hour. Try again later.</p>`,
      { 'Retry-After': '3600' });
    // Both limits are decided before the body is read, so the password is never looked at when refused.
    if (recentPasswordFailures(deps.db, now) >= GLOBAL_FAIL_MAX) { req.resume(); paused(); return; }
    if (!deps.limiter.take(ip, now)) {
      req.resume();
      sendPage(res, 429, html`<h1>Too many attempts</h1><p>Try again in 15 minutes.</p>`, { 'Retry-After': '900' });
      return;
    }
    // Refusals before the password check write no audit row (anyone can send them).
    if (contentType(req) !== 'application/x-www-form-urlencoded') { req.resume(); sendPage(res, 415, BAD_LINK); return; }
    let raw: Buffer;
    try {
      raw = await readBodyWithin(req, OAUTH_MAX_BODY_BYTES, bodyTimeoutMs);
    } catch (err) {
      if (err instanceof BodyTooLarge) { tooLarge(res, req, false); return; }
      if (err instanceof BodyTimeout) { tooSlow(res, req, false); return; }
      throw err;
    }
    const form = new URLSearchParams(raw.toString('utf8'));
    const v = validateAuthorizeRequest(cfg, form);
    if (!v.ok || hasDuplicate(form)) {
      if (!v.ok && v.kind === 'redirect') redirectTo(res, errorRedirect(cfg, v.error, v.state));
      else sendPage(res, 400, BAD_LINK);
      return;
    }
    if (!verifyAuthorizeForm(cfg, v.request, form.get('form_token'), now)) {
      sendPage(res, 400, html`<h1>This sign-in page expired</h1>
<p>Nothing was signed in. Go back to claude.ai and press Connect again.</p>`);
      return;
    }
    // The global cap again, with a fresh clock, immediately before the password. No await from here
    // to the audit insert, so concurrent sign-ins cannot pass 20 wrong passwords an hour.
    const at = nowMs();
    if (recentPasswordFailures(deps.db, at) >= GLOBAL_FAIL_MAX) { paused(); return; }
    if (!passwordMatches(form.get('password') ?? '', cfg.password)) {
      audit(AUDIT_WRONG_PASSWORD, { ip }, at);
      sendPage(res, 401, passwordPage(cfg, v.request, at, 'Wrong password.'));
      return;
    }
    deps.limiter.succeed(ip);
    const code = issueCode(deps.db, cfg, v.request, ip, at, random);
    audit('signin_ok', { ip }, at);
    redirectTo(res, codeRedirect(cfg, code, v.request.state));
  }

  /**
   * The token endpoint. Claude's servers call it from a shared address range
   * that anyone can also call from (by adding this URL to their own Claude
   * account), so the per-IP limit must never lock Robert out: the client id
   * and secret are checked first (constant time), a request that presents
   * them is never refused for the IP's count, and only a failed client
   * authentication is counted.
   */
  async function token(cfg: OAuthConfig, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const now = nowMs();
    const ip = clientIp(req);
    const send = (status: number, error: string, headers: Record<string, string> = {}) => sendJson(res, status, { error }, headers);
    if (contentType(req) !== 'application/x-www-form-urlencoded') { req.resume(); send(400, 'invalid_request'); return; }
    let raw: Buffer;
    try {
      raw = await readBodyWithin(req, OAUTH_MAX_BODY_BYTES, bodyTimeoutMs);
    } catch (err) {
      if (err instanceof BodyTooLarge) { tooLarge(res, req, true); return; }
      if (err instanceof BodyTimeout) { tooSlow(res, req, true); return; }
      throw err;
    }
    const p = new URLSearchParams(raw.toString('utf8'));
    if (hasDuplicate(p)) { send(400, 'invalid_request'); return; }
    const authz = req.headers.authorization;
    const client = authenticateClient(cfg, typeof authz === 'string' ? authz : undefined, p);
    if (!client.ok) {
      // Consulted only now, for a request that failed client authentication.
      if (tokenFailures.blocked(ip, now)) {
        sendJson(res, 429, { error: 'invalid_request', error_description: 'Too many failed client authentications; try again later.' }, { 'Retry-After': '900' });
        return;
      }
      tokenFailures.fail(ip, now);
      if (client.error === 'invalid_request') send(400, 'invalid_request');
      else send(401, 'invalid_client', client.basic ? { 'WWW-Authenticate': 'Basic realm="company-os"' } : {});
      return;
    }
    const grant = p.get('grant_type');
    const result = grant === 'authorization_code' ? exchangeCode(deps.db, cfg, p, ip, now, random)
      : grant === 'refresh_token' ? refreshGrant(deps.db, cfg, p, ip, now, random)
        : null;
    if (!result) { send(400, grant ? 'unsupported_grant_type' : 'invalid_request'); return; }
    if (!result.ok) { send(400, result.error); return; }
    sendJson(res, 200, result.body);
  }

  return { handle, checkBearer };
}

export type OsOAuth = ReturnType<typeof createOsOAuth>;

/** Write a refused bearer check (401 or 503) as the answer. */
export function sendBearerRefusal(res: http.ServerResponse, r: Extract<BearerCheck, { ok: false }>): void {
  res.writeHead(r.status, r.headers);
  res.end(r.body);
}

/** For the staff page's "Claude connector" box: live sign-ins, newest first (signed in, last used, IP). */
export function listOsConnectorSignIns(db: Database.Database, env: Record<string, string | undefined>, nowIso: string): SignIn[] {
  return listSignIns(db, oauthConfigFromEnv(env), Date.parse(nowIso));
}

/** "Sign Claude out" (and `admin.ts os-connector-revoke`): revoke every code, access and refresh token. */
export function revokeOsConnectorSignIns(db: Database.Database, nowIso: string): { families: number } {
  return revokeAllSignIns(db, Date.parse(nowIso));
}
