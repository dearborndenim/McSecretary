/**
 * Company OS connector: the one HTTP entry for every `/os/` path and every
 * `/.well-known/oauth-` path (claude_code spec
 * docs/superpowers/specs/2026-12-02-company-os-connector.md, package C).
 * Mounted first in src/api.ts, so no other router or its authentication ever
 * sees these paths.
 *
 *   POST /os/mcp            bearer check → body (≤ 64 KB) → JSON → handleMcpRequest
 *   GET/DELETE /os/mcp      405
 *   sign-in + metadata      createOsOAuth(...).handle (oauth-routes.ts)
 *   anything else here      404 (503 while the connector is not configured)
 *
 * Never log a token or a request body.
 */

import type http from 'node:http';
import type Database from 'better-sqlite3';
import { BodyTooLarge, readBodyBytes } from '../http-util.js';
import { handleMcpRequest, mcpParseError } from './mcp.js';
import { MCP_PATH, oauthConfigFromEnv } from './oauth.js';
import { sendBearerRefusal, type OsOAuth } from './oauth-routes.js';

export const MCP_MAX_BODY_BYTES = 64 * 1024;

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function underConnector(path: string): boolean {
  return path === '/os' || path.startsWith('/os/') || path.startsWith('/.well-known/oauth-');
}

/**
 * True when the request belongs to the connector: its raw path or its
 * normalised path (dot segments resolved) is under `/os` or
 * `/.well-known/oauth-`. Both are checked so `/staff/../os/mcp` cannot reach
 * another router.
 */
export function isOsConnectorPath(rawUrl: string | undefined): boolean {
  const raw = (rawUrl ?? '/').split('?')[0]!;
  if (underConnector(raw)) return true;
  try {
    return underConnector(new URL(rawUrl ?? '/', 'http://os.invalid').pathname);
  } catch {
    return false;
  }
}

export interface OsConnectorHttpDeps {
  db: Database.Database;
  env: Record<string, string | undefined>;
  /** ISO time; the only clock. */
  now: () => string;
  oauth: OsOAuth;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...JSON_HEADERS, ...headers });
  res.end(JSON.stringify(body));
}

export function createOsConnectorHttp(deps: OsConnectorHttpDeps) {
  async function mcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      req.resume();
      if (!oauthConfigFromEnv(deps.env)) sendJson(res, 503, { error: 'temporarily_unavailable' });
      else sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
      return;
    }
    // 1. The bearer check reads only the Authorization header; a refusal (401, or 503 unconfigured)
    //    goes out before a byte of the body is read.
    const auth = deps.oauth.checkBearer(req);
    if (!auth.ok) {
      sendBearerRefusal(res, auth);
      req.resume();
      return;
    }
    // 2. At most 64 KB of body.
    let raw: Buffer;
    try {
      raw = await readBodyBytes(req, MCP_MAX_BODY_BYTES);
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) throw err;
      res.writeHead(413, { ...JSON_HEADERS, Connection: 'close' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }), () => req.destroy());
      return;
    }
    // 3. JSON, then the MCP message with the sign-in (token family) as the caller.
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      const e = mcpParseError();
      sendJson(res, e.status, e.body);
      return;
    }
    const answer = handleMcpRequest(body, { db: deps.db, now: deps.now, caller: auth.familyId });
    if (answer.body === null) {
      res.writeHead(answer.status, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, answer.status, answer.body);
  }

  return async function handleOsConnector(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    if (!isOsConnectorPath(req.url)) return false;
    let path = '';
    try {
      path = new URL(req.url ?? '/', 'http://os.invalid').pathname;
      if (path === MCP_PATH) { await mcp(req, res); return true; }
      if (await deps.oauth.handle(req, res)) return true;
      req.resume();
      if (!oauthConfigFromEnv(deps.env)) sendJson(res, 503, { error: 'temporarily_unavailable' });
      else sendJson(res, 404, { error: 'not_found' });
      return true;
    } catch (err) {
      console.error('os-connector: request failed', req.method, path, err instanceof Error ? err.name : 'error');
      if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
      else res.end();
      return true;
    }
  };
}
