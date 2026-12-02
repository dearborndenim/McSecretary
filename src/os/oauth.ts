/**
 * Company OS connector sign-in: the pure rules (claude_code spec
 * docs/superpowers/specs/2026-12-02-company-os-connector.md § 4, package A).
 *
 * McSecretary is its own OAuth authorization server for one pre-registered
 * confidential client (claude.ai, "Use your own OAuth client") and one person
 * (whoever knows STAFF_UI_PASSWORD, i.e. Robert). No HTTP objects here; time
 * comes in as `nowMs`, randomness through `RandomBytes`, so every rule is
 * testable. HTTP lives in oauth-routes.ts.
 *
 * Never log a password, code, token, client secret or any of their hashes.
 */

import crypto from 'node:crypto';
import type Database from 'better-sqlite3';

export const OS_SCOPE = 'os';
export const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
export const MCP_PATH = '/os/mcp';
export const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';
export const PROTECTED_RESOURCE_MCP_PATH = '/.well-known/oauth-protected-resource/os/mcp';
export const AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server';
export const AUTHORIZE_PATH = '/os/oauth/authorize';
export const TOKEN_PATH = '/os/oauth/token';

export const CODE_TTL_MS = 60 * 1000;
export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const FAMILY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const FORM_TTL_MS = 10 * 60 * 1000;
export const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** Failed passwords across all IPs; at the cap every sign-in is refused until the oldest of them is an hour old. */
export const GLOBAL_FAIL_MAX = 20;
export const GLOBAL_FAIL_WINDOW_MS = 60 * 60 * 1000;
/** Token endpoint: failed client authentications per IP (a request with the right client secret is never refused for them). */
export const TOKEN_FAIL_MAX = 10;
export const TOKEN_FAIL_WINDOW_MS = 15 * 60 * 1000;
export const AUDIT_ACTOR = 'os-connector';
/** The admin_audit action of a wrong password; the global cap counts these rows. */
export const AUDIT_WRONG_PASSWORD = 'signin_wrong_password';
/** The client secret is 32 random bytes in base64url (43 characters); anything shorter is refused as unset. */
export const MIN_CLIENT_SECRET_CHARS = 43;
/** The client id must be random too (it gates the sign-in page): anything shorter is refused as unset. */
export const MIN_CLIENT_ID_CHARS = 24;
const STATE_MAX = 1024;

export type RandomBytes = (n: number) => Buffer;

export interface OAuthConfig {
  /** `https://<host>`, no path, no trailing slash. */
  issuer: string;
  /** `https://<host>/os/mcp`: the protected resource, exactly as Robert enters it in claude.ai. */
  mcpUrl: string;
  clientId: string;
  clientSecret: string;
  /** STAFF_UI_PASSWORD. */
  password: string;
  /** SPINE_ADMIN_TOKEN. */
  hmacKey: string;
}

/**
 * Every setting the connector needs, else null (every handler answers 503 and
 * issues nothing). Base URL: OS_CONNECTOR_BASE_URL, else PUBLIC_BASE_URL; it
 * must be an https origin with no path, query or credentials. An
 * OS_CONNECTOR_BASE_URL that is set but invalid does not fall back.
 */
export function oauthConfigFromEnv(env: Record<string, string | undefined>): OAuthConfig | null {
  const rawBase = env.OS_CONNECTOR_BASE_URL ? env.OS_CONNECTOR_BASE_URL : env.PUBLIC_BASE_URL;
  const issuer = httpsOrigin(rawBase);
  const clientId = env.OS_CONNECTOR_CLIENT_ID ?? '';
  const clientSecret = env.OS_CONNECTOR_CLIENT_SECRET ?? '';
  const password = env.STAFF_UI_PASSWORD ?? '';
  const hmacKey = env.SPINE_ADMIN_TOKEN ?? '';
  if (!issuer || clientId.length < MIN_CLIENT_ID_CHARS || clientId !== clientId.trim() || clientSecret.length < MIN_CLIENT_SECRET_CHARS
    || !password || !hmacKey) {
    return null;
  }
  return { issuer, mcpUrl: `${issuer}${MCP_PATH}`, clientId, clientSecret, password, hmacKey };
}

function httpsOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw.trim().replace(/\/+$/, '')); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  return u.origin;
}

// ── Hashing and constant-time comparison ────────────────────────────────────

export function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Constant-time equality over SHA-256 digests: unequal lengths cost the same and never throw. */
export function safeEqual(a: string, b: string): boolean {
  const da = crypto.createHash('sha256').update(a, 'utf8').digest();
  const db = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

/**
 * The tag each family stores for the secrets it signed in with: an HMAC keyed
 * by SPINE_ADMIN_TOKEN over the password's digest. A changed password (or
 * admin token) gives a different tag, which ends every family. The database
 * never holds the password's plain digest.
 */
export function secretTag(cfg: OAuthConfig): string {
  return crypto.createHmac('sha256', cfg.hmacKey).update(`os-connector-family:${sha256Hex(cfg.password)}`).digest('hex');
}

/** The form-token key, derived like the staff UI's session key but with its own label. */
function formKey(cfg: OAuthConfig): Buffer {
  return crypto.createHmac('sha256', cfg.hmacKey).update(`os-connector-form:${sha256Hex(cfg.password)}`).digest();
}

/** S256 code challenge for a verifier (RFC 7636 § 4.2). */
export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function newSecret(random: RandomBytes, n: number): string {
  const b = random(n);
  if (!Buffer.isBuffer(b) || b.length !== n) throw new Error('random source returned the wrong length');
  return b.toString('base64url');
}

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

// ── Metadata documents ──────────────────────────────────────────────────────

export function protectedResourceMetadata(cfg: OAuthConfig) {
  return {
    resource: cfg.mcpUrl,
    authorization_servers: [cfg.issuer],
    scopes_supported: [OS_SCOPE],
    bearer_methods_supported: ['header'],
  };
}

export function authorizationServerMetadata(cfg: OAuthConfig) {
  return {
    issuer: cfg.issuer,
    authorization_endpoint: `${cfg.issuer}${AUTHORIZE_PATH}`,
    token_endpoint: `${cfg.issuer}${TOKEN_PATH}`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    scopes_supported: [OS_SCOPE],
  };
}

/** The exact WWW-Authenticate value of a refused MCP call. */
export function bearerChallenge(cfg: OAuthConfig): string {
  return `Bearer resource_metadata="${cfg.issuer}${PROTECTED_RESOURCE_MCP_PATH}", scope="${OS_SCOPE}"`;
}

// ── Authorization request ───────────────────────────────────────────────────

export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  /** null when not sent; echoed back on the redirect. */
  state: string | null;
  /** As sent (never checked: scopes the server does not know are ignored and `os` is granted). */
  scope: string | null;
  resource: string | null;
}

export type AuthorizeCheck =
  | { ok: true; request: AuthorizeRequest }
  /** A plain 400 page, never a redirect: the client or redirect is not ours (or state is unusable). */
  | { ok: false; kind: 'page' }
  /** Redirect to the fixed callback with this error. */
  | { ok: false; kind: 'redirect'; error: 'invalid_request' | 'unsupported_response_type'; state: string | null };

const DUP = Symbol('duplicate');

function single(p: URLSearchParams, key: string): string | null | typeof DUP {
  const all = p.getAll(key);
  if (all.length === 0) return null;
  if (all.length > 1) return DUP;
  return all[0]!;
}

/**
 * Validate an authorization request (the query of GET /os/oauth/authorize, or
 * the hidden fields of its POST). Client and redirect first: a wrong one is a
 * 400 page, never a redirect. Then PKCE S256, response type, resource.
 * Scope is never a reason to refuse: nobody knows what claude.ai sends, so a
 * scope the server does not know is ignored and the grant is always `os`.
 */
export function validateAuthorizeRequest(cfg: OAuthConfig, p: URLSearchParams): AuthorizeCheck {
  const clientId = single(p, 'client_id');
  const redirectUri = single(p, 'redirect_uri');
  const stateRaw = single(p, 'state');
  // Every page check is computed, then one answer: a wrong client id costs the same work and gets
  // the same page as a wrong redirect or an unusable state, so probing tells nothing about the id.
  const idOk = safeEqual(typeof clientId === 'string' ? clientId : '', cfg.clientId);
  const redirectOk = safeEqual(typeof redirectUri === 'string' ? redirectUri : '', CLAUDE_CALLBACK);
  const stateOk = stateRaw !== DUP && (stateRaw === null || stateRaw.length <= STATE_MAX);
  if (!idOk || !redirectOk || !stateOk || typeof clientId !== 'string' || typeof redirectUri !== 'string') {
    return { ok: false, kind: 'page' };
  }
  const state = stateRaw === '' ? null : stateRaw;
  const fail = (error: 'invalid_request' | 'unsupported_response_type'): AuthorizeCheck =>
    ({ ok: false, kind: 'redirect', error, state });

  const responseType = single(p, 'response_type');
  if (responseType === null || responseType === DUP) return fail('invalid_request');
  if (responseType !== 'code') return fail('unsupported_response_type');
  const method = single(p, 'code_challenge_method');
  const challenge = single(p, 'code_challenge');
  if (method !== 'S256' || typeof challenge !== 'string' || !CHALLENGE_RE.test(challenge)) return fail('invalid_request');
  const resource = single(p, 'resource');
  if (resource === DUP || (resource !== null && resource !== cfg.mcpUrl)) return fail('invalid_request');
  const scope = single(p, 'scope');
  if (scope === DUP) return fail('invalid_request');
  return { ok: true, request: { clientId, redirectUri, codeChallenge: challenge, state, scope, resource } };
}

/** The callback URL carrying an error (RFC 6749 § 4.1.2.1), with `iss` (RFC 9207). */
export function errorRedirect(cfg: OAuthConfig, error: string, state: string | null): string {
  const u = new URL(CLAUDE_CALLBACK);
  u.searchParams.set('error', error);
  if (state !== null) u.searchParams.set('state', state);
  u.searchParams.set('iss', cfg.issuer);
  return u.toString();
}

/** The callback URL carrying a fresh code, the client's state and `iss`. */
export function codeRedirect(cfg: OAuthConfig, code: string, state: string | null): string {
  const u = new URL(CLAUDE_CALLBACK);
  u.searchParams.set('code', code);
  if (state !== null) u.searchParams.set('state', state);
  u.searchParams.set('iss', cfg.issuer);
  return u.toString();
}

// ── Form token: HMAC over the request fields + a 10-minute expiry ───────────

function formMac(cfg: OAuthConfig, r: AuthorizeRequest, exp: number): string {
  const fields = JSON.stringify(['os-authorize-v1', r.clientId, r.redirectUri, r.codeChallenge, r.state, r.scope, r.resource, exp]);
  return crypto.createHmac('sha256', formKey(cfg)).update(fields).digest('base64url');
}

export function signAuthorizeForm(cfg: OAuthConfig, r: AuthorizeRequest, nowMs: number): string {
  const exp = nowMs + FORM_TTL_MS;
  return `${exp}.${formMac(cfg, r, exp)}`;
}

export function verifyAuthorizeForm(cfg: OAuthConfig, r: AuthorizeRequest, token: string | null, nowMs: number): boolean {
  if (!token) return false;
  const m = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isSafeInteger(exp) || exp <= nowMs || exp > nowMs + FORM_TTL_MS) return false;
  return safeEqual(m[2]!, formMac(cfg, r, exp));
}

// ── Storage ─────────────────────────────────────────────────────────────────

interface TokenRow {
  id: number;
  family_id: string;
  kind: 'code' | 'access' | 'refresh';
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  secret_tag: string;
  created_at: string;
  expires_at: string;
  family_expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const ms = (s: string): number => Date.parse(s);

function findRow(db: Database.Database, kind: TokenRow['kind'], token: string): TokenRow | undefined {
  return db.prepare('SELECT * FROM os_oauth_tokens WHERE token_hash = ? AND kind = ?').get(sha256Hex(token), kind) as TokenRow | undefined;
}

export function revokeFamily(db: Database.Database, familyId: string, nowMs: number): void {
  db.prepare('UPDATE os_oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(iso(nowMs), familyId);
}

/**
 * Drop whole families only, and only once a family has ended (90 days after
 * sign-in) or been revoked, more than 7 days ago. No row of a live family is
 * ever pruned: its rotated refresh rows are the tripwire that revokes the
 * family when an old refresh token is replayed.
 */
function prune(db: Database.Database, nowMs: number): void {
  const cutoff = iso(nowMs - PRUNE_AFTER_MS);
  db.prepare(`DELETE FROM os_oauth_tokens WHERE family_id IN (
      SELECT family_id FROM os_oauth_tokens GROUP BY family_id
      HAVING MAX(family_expires_at) < ?
        OR (SUM(revoked_at IS NULL) = 0 AND MAX(revoked_at) < ?))`).run(cutoff, cutoff);
}

/**
 * End, permanently, every family signed in with other secrets (a changed
 * password or admin token): revoked_at is set, so changing the secret back
 * never revives one. Run at startup (createOsOAuth) and at each sign-in.
 */
export function revokeStaleFamilies(db: Database.Database, tag: string, nowMs: number): void {
  db.prepare('UPDATE os_oauth_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND secret_tag != ?').run(iso(nowMs), tag);
}

function insertRow(db: Database.Database, row: {
  family_id: string; kind: TokenRow['kind']; token: string; client_id: string; redirect_uri: string;
  code_challenge: string; resource: string; secret_tag: string; created_ms: number; expires_ms: number;
  family_expires_at: string; ip: string;
}): void {
  db.prepare(`INSERT INTO os_oauth_tokens (family_id, kind, token_hash, client_id, redirect_uri, code_challenge, resource,
      secret_tag, created_at, expires_at, family_expires_at, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.family_id, row.kind, sha256Hex(row.token), row.client_id, row.redirect_uri, row.code_challenge, row.resource,
      row.secret_tag, iso(row.created_ms), iso(row.expires_ms), row.family_expires_at, row.ip.slice(0, 200));
}

/**
 * After a correct password: a new family and its code (32 random bytes, stored
 * as SHA-256, 60 s, single use). Returns the code; it is shown only in the
 * redirect to claude.ai.
 */
export function issueCode(db: Database.Database, cfg: OAuthConfig, r: AuthorizeRequest, ip: string, nowMs: number, random: RandomBytes): string {
  const code = newSecret(random, 32);
  const familyId = newSecret(random, 16);
  const tag = secretTag(cfg);
  db.transaction(() => {
    prune(db, nowMs);
    revokeStaleFamilies(db, tag, nowMs);
    insertRow(db, {
      family_id: familyId, kind: 'code', token: code, client_id: cfg.clientId, redirect_uri: r.redirectUri,
      code_challenge: r.codeChallenge, resource: cfg.mcpUrl, secret_tag: tag, created_ms: nowMs,
      expires_ms: nowMs + CODE_TTL_MS, family_expires_at: iso(nowMs + FAMILY_TTL_MS), ip,
    });
  })();
  return code;
}

// ── Client authentication ───────────────────────────────────────────────────

export type ClientAuth = { ok: true } | { ok: false; error: 'invalid_client' | 'invalid_request'; basic: boolean };

function formDecode(s: string): string | null {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return null; }
}

/**
 * client_secret_basic or client_secret_post, never both (RFC 6749 § 2.3).
 * Id and secret are both compared in constant time, every time.
 */
export function authenticateClient(cfg: OAuthConfig, authorization: string | undefined, p: URLSearchParams): ClientAuth {
  const bodyId = single(p, 'client_id');
  const bodySecret = single(p, 'client_secret');
  if (bodyId === DUP || bodySecret === DUP) return { ok: false, error: 'invalid_request', basic: false };
  let id: string | null;
  let secret: string | null;
  const basic = authorization !== undefined;
  if (basic) {
    if (bodySecret !== null) return { ok: false, error: 'invalid_request', basic };
    const m = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization.trim());
    if (!m) return { ok: false, error: 'invalid_client', basic };
    const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0) return { ok: false, error: 'invalid_client', basic };
    id = formDecode(decoded.slice(0, colon));
    secret = formDecode(decoded.slice(colon + 1));
    if (bodyId !== null && bodyId !== id) return { ok: false, error: 'invalid_client', basic };
  } else {
    id = bodyId;
    secret = bodySecret;
  }
  const idOk = safeEqual(id ?? '', cfg.clientId);
  const secretOk = safeEqual(secret ?? '', cfg.clientSecret);
  if (id === null || secret === null || !idOk || !secretOk) return { ok: false, error: 'invalid_client', basic };
  return { ok: true };
}

// ── Token grants ────────────────────────────────────────────────────────────

export interface TokenBody {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export type TokenError = 'invalid_request' | 'invalid_grant' | 'unsupported_grant_type';
export type GrantResult = { ok: true; body: TokenBody } | { ok: false; error: TokenError };

function issuePair(db: Database.Database, cfg: OAuthConfig, from: TokenRow, ip: string, nowMs: number, random: RandomBytes): TokenBody {
  const access = newSecret(random, 32);
  const refresh = newSecret(random, 32);
  const famExp = ms(from.family_expires_at);
  const accessExp = Math.min(nowMs + ACCESS_TTL_MS, famExp);
  const refreshExp = Math.min(nowMs + REFRESH_TTL_MS, famExp);
  const common = {
    family_id: from.family_id, client_id: from.client_id, redirect_uri: '', code_challenge: '', resource: from.resource,
    secret_tag: from.secret_tag, created_ms: nowMs, family_expires_at: from.family_expires_at, ip,
  };
  insertRow(db, { ...common, kind: 'access', token: access, expires_ms: accessExp });
  insertRow(db, { ...common, kind: 'refresh', token: refresh, expires_ms: refreshExp });
  return {
    access_token: access, token_type: 'Bearer', expires_in: Math.floor((accessExp - nowMs) / 1000),
    refresh_token: refresh, scope: OS_SCOPE,
  };
}

/** True when a row of a live family may still be honoured: same client, secrets and resource, family unexpired. */
function familyCurrent(cfg: OAuthConfig, row: TokenRow, nowMs: number): boolean {
  return row.client_id === cfg.clientId && row.resource === cfg.mcpUrl && ms(row.family_expires_at) > nowMs;
}

/**
 * grant_type=authorization_code (the client is already authenticated). The
 * code is spent by any presentation; a second presentation revokes everything
 * issued from it.
 */
export function exchangeCode(db: Database.Database, cfg: OAuthConfig, p: URLSearchParams, ip: string, nowMs: number, random: RandomBytes): GrantResult {
  const code = single(p, 'code');
  const redirectUri = single(p, 'redirect_uri');
  const verifier = single(p, 'code_verifier');
  const resource = single(p, 'resource');
  if (typeof code !== 'string' || typeof redirectUri !== 'string' || typeof verifier !== 'string' || resource === DUP) {
    return { ok: false, error: 'invalid_request' };
  }
  if (!TOKEN_RE.test(code)) return { ok: false, error: 'invalid_grant' };
  return db.transaction((): GrantResult => {
    const row = findRow(db, 'code', code);
    if (!row) return { ok: false, error: 'invalid_grant' };
    const spent = db.prepare('UPDATE os_oauth_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL')
      .run(iso(nowMs), row.id).changes === 1;
    if (!spent) {
      revokeFamily(db, row.family_id, nowMs);
      return { ok: false, error: 'invalid_grant' };
    }
    if (row.secret_tag !== secretTag(cfg)) {
      revokeFamily(db, row.family_id, nowMs);
      return { ok: false, error: 'invalid_grant' };
    }
    const ok = ms(row.expires_at) > nowMs
      && familyCurrent(cfg, row, nowMs)
      && redirectUri === row.redirect_uri
      && (resource === null || resource === cfg.mcpUrl)
      && VERIFIER_RE.test(verifier)
      && safeEqual(pkceChallenge(verifier), row.code_challenge);
    if (!ok) return { ok: false, error: 'invalid_grant' };
    return { ok: true, body: issuePair(db, cfg, row, ip, nowMs, random) };
  })();
}

/**
 * grant_type=refresh_token: rotate. The old refresh token is marked used and a
 * new pair issued in one transaction; a used one presented again revokes its
 * whole family (a copy is loose). A `scope` sent with it is ignored, like at
 * authorize: the grant is always `os`.
 */
export function refreshGrant(db: Database.Database, cfg: OAuthConfig, p: URLSearchParams, ip: string, nowMs: number, random: RandomBytes): GrantResult {
  const token = single(p, 'refresh_token');
  const resource = single(p, 'resource');
  const scope = single(p, 'scope');
  if (typeof token !== 'string' || resource === DUP || scope === DUP) return { ok: false, error: 'invalid_request' };
  if (!TOKEN_RE.test(token)) return { ok: false, error: 'invalid_grant' };
  return db.transaction((): GrantResult => {
    const row = findRow(db, 'refresh', token);
    if (!row || row.revoked_at) return { ok: false, error: 'invalid_grant' };
    const spent = db.prepare('UPDATE os_oauth_tokens SET used_at = ?, last_used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL')
      .run(iso(nowMs), iso(nowMs), row.id).changes === 1;
    if (!spent) {
      revokeFamily(db, row.family_id, nowMs);
      return { ok: false, error: 'invalid_grant' };
    }
    if (row.secret_tag !== secretTag(cfg)) {
      revokeFamily(db, row.family_id, nowMs);
      return { ok: false, error: 'invalid_grant' };
    }
    if (ms(row.expires_at) <= nowMs || !familyCurrent(cfg, row, nowMs) || (resource !== null && resource !== cfg.mcpUrl)) {
      return { ok: false, error: 'invalid_grant' };
    }
    return { ok: true, body: issuePair(db, cfg, row, ip, nowMs, random) };
  })();
}

// ── Bearer check ────────────────────────────────────────────────────────────

export type AccessCheck = { ok: true; familyId: string } | { ok: false };

/**
 * An access token for /os/mcp: known, unrevoked, unexpired, issued for this
 * MCP URL to this client with the current secrets, family unexpired. A token
 * whose family signed in with other secrets ends that family.
 */
export function verifyAccessToken(db: Database.Database, cfg: OAuthConfig, token: string, nowMs: number): AccessCheck {
  if (!TOKEN_RE.test(token)) return { ok: false };
  const row = findRow(db, 'access', token);
  if (!row || row.revoked_at) return { ok: false };
  if (row.secret_tag !== secretTag(cfg)) {
    revokeFamily(db, row.family_id, nowMs);
    return { ok: false };
  }
  if (ms(row.expires_at) <= nowMs || !familyCurrent(cfg, row, nowMs)) return { ok: false };
  db.prepare('UPDATE os_oauth_tokens SET last_used_at = ? WHERE id = ?').run(iso(nowMs), row.id);
  return { ok: true, familyId: row.family_id };
}

// ── Live sign-ins and "Sign Claude out" ─────────────────────────────────────

export interface SignIn {
  family_id: string;
  /** When the password was entered. */
  signed_in_at: string;
  /** Last bearer check or refresh; null when never used. */
  last_used_at: string | null;
  /** The IP the password was entered from. */
  ip: string;
  /** Sign-in + 90 days. */
  ends_at: string;
}

/**
 * Families with a usable access or refresh token, newest sign-in first. With
 * a config, families signed in under other secrets or another client/URL
 * (dead already) are left out.
 */
export function listSignIns(db: Database.Database, cfg: OAuthConfig | null, nowMs: number): SignIn[] {
  const now = iso(nowMs);
  const rows = db.prepare(`
    SELECT c.family_id, c.created_at AS signed_in_at, c.ip, c.family_expires_at AS ends_at, c.secret_tag, c.client_id, c.resource,
      (SELECT MAX(t.last_used_at) FROM os_oauth_tokens t WHERE t.family_id = c.family_id) AS last_used_at
    FROM os_oauth_tokens c
    WHERE c.kind = 'code' AND c.family_expires_at > ?
      AND EXISTS (SELECT 1 FROM os_oauth_tokens t WHERE t.family_id = c.family_id AND t.revoked_at IS NULL AND t.expires_at > ?
        AND (t.kind = 'access' OR (t.kind = 'refresh' AND t.used_at IS NULL)))
    ORDER BY c.created_at DESC, c.id DESC`).all(now, now) as Array<SignIn & { secret_tag: string; client_id: string; resource: string }>;
  const tag = cfg ? secretTag(cfg) : null;
  return rows
    .filter((r) => !cfg || (r.secret_tag === tag && r.client_id === cfg.clientId && r.resource === cfg.mcpUrl))
    .map(({ family_id, signed_in_at, last_used_at, ip, ends_at }) => ({ family_id, signed_in_at, last_used_at, ip, ends_at }));
}

/** "Sign Claude out": revoked_at on every row not already revoked. Returns how many families that touched. */
export function revokeAllSignIns(db: Database.Database, nowMs: number): { families: number } {
  return db.transaction(() => {
    const n = (db.prepare('SELECT COUNT(DISTINCT family_id) AS n FROM os_oauth_tokens WHERE revoked_at IS NULL').get() as { n: number }).n;
    db.prepare('UPDATE os_oauth_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(iso(nowMs));
    return { families: n };
  })();
}

// ── Limits ──────────────────────────────────────────────────────────────────

/** Wrong passwords across all IPs in the last hour, from the admin_audit rows (so a restart does not reset it). */
export function recentPasswordFailures(db: Database.Database, nowMs: number): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM admin_audit WHERE actor = ? AND action = ? AND at > ?')
    .get(AUDIT_ACTOR, AUDIT_WRONG_PASSWORD, iso(nowMs - GLOBAL_FAIL_WINDOW_MS)) as { n: number }).n;
}

/** Failures per key in a sliding window, in memory (the token endpoint's 10 per IP per 15 min). */
export function createFailureCounter(max = TOKEN_FAIL_MAX, windowMs = TOKEN_FAIL_WINDOW_MS) {
  const hits = new Map<string, number[]>();
  const recent = (key: string, nowMs: number): number[] => {
    const r = (hits.get(key) ?? []).filter((t) => nowMs - t < windowMs);
    if (r.length === 0) hits.delete(key); else hits.set(key, r);
    return r;
  };
  return {
    blocked(key: string, nowMs: number): boolean {
      if (hits.size > 10_000) for (const k of [...hits.keys()]) recent(k, nowMs);
      return recent(key, nowMs).length >= max;
    },
    fail(key: string, nowMs: number): void {
      hits.set(key, [...recent(key, nowMs), nowMs]);
    },
  };
}
export type FailureCounter = ReturnType<typeof createFailureCounter>;
