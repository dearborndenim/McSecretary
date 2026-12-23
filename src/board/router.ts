/**
 * `/board` & `/board/tv/<token>` — Executive Report Card & Factory Floor TV Wall.
 *
 * Routes:
 *   GET|HEAD /board                     — Authenticated Executive Dashboard (staff_session cookie)
 *   GET      /board/data                — Authenticated JSON API (staff_session OR Bearer SPINE_ADMIN_TOKEN)
 *   POST     /board/action              — CSRF-verified 1-tap actions: done, drop/not_mine,
 *                                         approve_proposal, reject_proposal, tell
 *   GET|HEAD /board/tv/<token>          — Read-only redacted Factory Floor TV view (HMAC capability token)
 *   GET      /board/tv/<token>/data     — Read-only redacted Factory Floor JSON
 *   GET|HEAD /board/<32-hex-token>      — Legacy bookmark alias for the TV view
 *   GET      /board/<32-hex-token>/data — Legacy bookmark alias for the TV JSON
 */

import crypto from 'node:crypto';
import type http from 'node:http';
import type Database from 'better-sqlite3';
import { recordAdminAudit } from '../db/staff-ui-queries.js';
import { getProposalById } from '../db/proposal-queries.js';
import { applyMemoryBatch } from '../memory/store.js';
import { ingestFeedback } from '../memory/intake.js';
import type { OpsActionRow } from '../memory/schema.js';
import { addOsCommand, getLatestOsSnapshot } from '../spine/os-store.js';
import type { RelayOutcome } from '../spine/telegram-card.js';
import {
  FLASH_COOKIE,
  clearedFlashCookie,
  csrfToken,
  csrfValid,
  flashCookie,
  issueFlash,
  readCookie,
  readFlash,
  uiSecretsFromEnv,
  verifySessionHeader,
  type Notice,
} from '../staff/ui/auth.js';
import { html, layout } from '../staff/ui/render.js';
import {
  buildExecutiveBoardData,
  buildTeamBoardData,
  createBoardUpstreamCache,
  type BoardUpstreamCache,
} from './data.js';
import { renderExecutiveBoard, renderTeamTvBoard } from './render.js';

const TOKEN_LABEL = 'os-team-board/v1';
const BOARD_FLASH_PATH = '/board';
const MAX_ACTION_BODY_BYTES = 64 * 1024;
const MAX_QUOTE_CHARS = 1500;
const MAX_ID_CHARS = 200;
const MAX_NOTE_CHARS = 500;

const TV_ROUTE_RE = /^\/board\/tv\/([^/]+)(\/data)?$/;
const LEGACY_TV_ROUTE_RE = /^\/board\/([0-9a-f]{32})(\/data)?$/;

const BASE_SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
} as const;

const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const TV_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

/** Capability token for the read-only Team / Factory TV board, or null when SPINE_ADMIN_TOKEN is unset. */
export function boardToken(env: Record<string, string | undefined> = process.env): string | null {
  const key = env.SPINE_ADMIN_TOKEN;
  if (!key) return null;
  return crypto
    .createHmac('sha256', key)
    .update(TOKEN_LABEL + (env.OS_BOARD_SALT ?? ''))
    .digest('hex')
    .slice(0, 32);
}

/** `/board/tv/<token>` when SPINE_ADMIN_TOKEN is set, else null. */
export function boardTvPath(env: Record<string, string | undefined> = process.env): string | null {
  const t = boardToken(env);
  return t === null ? null : `/board/tv/${t}`;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function tokenMatches(expected: string | null, given: string): boolean {
  if (expected === null || given.length === 0) return false;
  return constantTimeEquals(expected, given);
}

function bearerMatchesAdmin(req: http.IncomingMessage, env: Record<string, string | undefined>): boolean {
  const adminToken = env.SPINE_ADMIN_TOKEN;
  if (!adminToken) return false;
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return false;
  return constantTimeEquals(auth.slice('Bearer '.length).trim(), adminToken);
}

export interface BoardRouterDeps {
  db: Database.Database;
  env: Record<string, string | undefined>;
  now: () => string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Spine proposal approve/reject handler (wired via buildSpine().decideProposal). */
  decideProposal?: (id: number, decision: 'approve' | 'reject', by: string) => Promise<RelayOutcome>;
  /** Optional wake callback when Board mutations emit Chief events. */
  wake?: (eventType: string, eventId: number) => void;
  /** Optional shared upstream cache (defaults to an internal 3-min cache). */
  upstreamCache?: BoardUpstreamCache;
  /** Optional per-call upstream timeout override in ms (default 4000). */
  upstreamTimeoutMs?: number;
}

function sendHtml(
  res: http.ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string | string[]> = {},
  csp = HTML_CSP,
): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    ...BASE_SECURITY_HEADERS,
    ...headers,
  });
  res.end(body);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string | string[]> = {},
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...BASE_SECURITY_HEADERS,
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function redirect(
  res: http.ServerResponse,
  to: string,
  headers: Record<string, string | string[]> = {},
): void {
  res.writeHead(303, { Location: to, ...BASE_SECURITY_HEADERS, ...headers });
  res.end();
}

function wantsJsonResponse(req: http.IncomingMessage): boolean {
  const accept = (req.headers.accept ?? '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

function readActionPayload(req: http.IncomingMessage): Promise<Record<string, string> | null> {
  return new Promise((resolve, reject) => {
    const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const isForm = contentType === 'application/x-www-form-urlencoded';
    const isJson = contentType === 'application/json';
    if (!isForm && !isJson) {
      req.resume();
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ACTION_BODY_BYTES) {
        req.destroy();
        reject(new Error('request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (isForm) {
        const params = new URLSearchParams(raw);
        const out: Record<string, string> = {};
        for (const [k, v] of params.entries()) out[k] = v;
        resolve(out);
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          resolve(null);
          return;
        }
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            out[k] = String(v);
          }
        }
        resolve(out);
      } catch {
        resolve(null);
      }
    });
    req.on('error', reject);
  });
}

function hasSnapshotTodo(db: Database.Database, ref: string): boolean {
  const snap = getLatestOsSnapshot(db);
  if (!snap) return false;
  return snap.body.todo.some((r) => (typeof r.id === 'string' || typeof r.id === 'number') && String(r.id) === ref);
}

export function createBoardRouter(deps: BoardRouterDeps) {
  const upstreamCache = deps.upstreamCache ?? createBoardUpstreamCache();

  const dataDeps = {
    db: deps.db,
    env: deps.env,
    now: deps.now,
    fetch: deps.fetch,
    upstreamCache,
    upstreamTimeoutMs: deps.upstreamTimeoutMs,
  };

  const notFound = (req: http.IncomingMessage, res: http.ServerResponse): true => {
    req.resume();
    res.writeHead(404, { ...BASE_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return true;
  };

  return async function handleBoard(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://board.invalid');
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    if (pathname !== '/board' && !pathname.startsWith('/board/')) return false;

    try {
      // ---------------------------------------------------------------------
      // 1. Read-Only Factory Floor TV Wall (`/board/tv/<token>` + legacy `/board/<32-hex>`)
      //    No cookies read or set; 404 on missing SPINE_ADMIN_TOKEN or bad token.
      // ---------------------------------------------------------------------
      const tvMatch = TV_ROUTE_RE.exec(pathname) ?? LEGACY_TV_ROUTE_RE.exec(pathname);
      if (tvMatch) {
        if (!tokenMatches(boardToken(deps.env), tvMatch[1]!)) return notFound(req, res);
        const isData = tvMatch[2] !== undefined;
        const bypassCache = url.searchParams.get('refresh') === '1';
        if (!isData && (req.method === 'GET' || req.method === 'HEAD')) {
          const teamData = await buildTeamBoardData(dataDeps, { bypassCache });
          const body = renderTeamTvBoard(teamData);
          sendHtml(res, 200, req.method === 'HEAD' ? '' : body, {}, TV_CSP);
          return true;
        }
        if (isData && req.method === 'GET') {
          const teamData = await buildTeamBoardData(dataDeps, { bypassCache });
          sendJson(res, 200, teamData);
          return true;
        }
        return notFound(req, res);
      }

      // ---------------------------------------------------------------------
      // 2. Authenticated Executive JSON API (`GET /board/data`)
      //    Accepts `staff_session` cookie OR `Authorization: Bearer <SPINE_ADMIN_TOKEN>`.
      // ---------------------------------------------------------------------
      if (pathname === '/board/data') {
        if (req.method !== 'GET') {
          res.writeHead(405, { ...BASE_SECURITY_HEADERS, Allow: 'GET' });
          res.end('Method not allowed');
          return true;
        }
        if (!deps.env.SPINE_ADMIN_TOKEN) {
          sendJson(res, 503, { error: 'Board is not configured' });
          return true;
        }
        const nowMs = Date.parse(deps.now());
        const secrets = uiSecretsFromEnv(deps.env);
        const hasSession = secrets !== null
          && verifySessionHeader(secrets, deps.db, req.headers.cookie, nowMs) !== null;
        const hasBearer = bearerMatchesAdmin(req, deps.env);
        if (!hasSession && !hasBearer) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return true;
        }
        const data = await buildExecutiveBoardData(dataDeps, {
          bypassCache: url.searchParams.get('refresh') === '1',
        });
        sendJson(res, 200, data);
        return true;
      }

      // ---------------------------------------------------------------------
      // 3. Authenticated Executive View (`GET /board`) & 1-Tap Actions (`POST /board/action`)
      // ---------------------------------------------------------------------
      if (pathname === '/board' || pathname === '/board/action') {
        const secrets = uiSecretsFromEnv(deps.env);
        if (!secrets) {
          if (wantsJsonResponse(req)) {
            sendJson(res, 503, { error: 'Board UI is not configured' });
          } else {
            sendHtml(
              res,
              503,
              layout({
                title: 'Not configured',
                nav: null,
                body: html`<h1>Board UI is not configured</h1><p>Set STAFF_UI_PASSWORD and SPINE_ADMIN_TOKEN on McSecretary.</p>`,
              }),
            );
          }
          return true;
        }

        const nowIso = deps.now();
        const nowMs = Date.parse(nowIso);
        const verified = verifySessionHeader(secrets, deps.db, req.headers.cookie, nowMs);

        if (pathname === '/board') {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { ...BASE_SECURITY_HEADERS, Allow: 'GET, HEAD' });
            res.end('Method not allowed');
            return true;
          }
          if (!verified) {
            redirect(res, '/staff/login?next=/board');
            return true;
          }
          const csrf = csrfToken(secrets, verified.nonce);
          const flashToken = readCookie(req.headers.cookie, FLASH_COOKIE);
          const notice = readFlash(secrets, verified.nonce, flashToken, nowMs);
          const data = await buildExecutiveBoardData(dataDeps, {
            bypassCache: url.searchParams.get('refresh') === '1',
          });
          const body = renderExecutiveBoard(data, {
            csrf,
            notice,
            tvPath: boardTvPath(deps.env),
          });
          sendHtml(
            res,
            200,
            req.method === 'HEAD' ? '' : body,
            flashToken !== undefined ? { 'Set-Cookie': clearedFlashCookie(BOARD_FLASH_PATH) } : {},
          );
          return true;
        }

        // POST /board/action
        if (req.method !== 'POST') {
          res.writeHead(405, { ...BASE_SECURITY_HEADERS, Allow: 'POST' });
          res.end('Method not allowed');
          return true;
        }
        const jsonMode = wantsJsonResponse(req);
        if (!verified) {
          if (jsonMode) sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          else sendHtml(res, 401, layout({ title: 'Unauthorized', nav: null, body: html`<h1>Session expired</h1><p><a href="/staff/login?next=/board">Sign in</a> again.</p>` }));
          return true;
        }

        const body = await readActionPayload(req);
        if (!body) {
          if (jsonMode) sendJson(res, 415, { ok: false, error: 'Expected form or JSON body' });
          else sendHtml(res, 415, 'Expected form or JSON body');
          return true;
        }

        const headerCsrf = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : undefined;
        if (!csrfValid(secrets, verified.nonce, body.csrf ?? headerCsrf)) {
          if (jsonMode) sendJson(res, 403, { ok: false, error: 'Invalid or missing CSRF token' });
          else sendHtml(res, 403, layout({ title: 'Refused', nav: null, body: html`<h1>Refused</h1><p>The form expired. <a href="/board">Reload</a> and try again.</p>` }));
          return true;
        }

        const result = await executeBoardAction(deps, body, nowIso);
        const notice: Notice = { text: result.message, error: !result.ok };
        if (jsonMode) {
          sendJson(res, result.ok ? 200 : 400, { ok: result.ok, op: result.op, message: result.message, ...result.extra });
          return true;
        }
        redirect(res, '/board', {
          'Set-Cookie': flashCookie(issueFlash(secrets, verified.nonce, notice, nowMs), BOARD_FLASH_PATH),
        });
        return true;
      }

      return notFound(req, res);
    } catch (err) {
      console.error('board-ui: request failed', req.method, pathname, err);
      if (!res.headersSent) {
        if (wantsJsonResponse(req)) sendJson(res, 500, { ok: false, error: 'Internal error' });
        else sendHtml(res, 500, layout({ title: 'Error', nav: null, body: html`<h1>Something went wrong</h1><p>Try reloading <a href="/board">/board</a>.</p>` }));
      } else {
        res.end();
      }
      return true;
    }
  };
}

interface ActionResult {
  ok: boolean;
  op: string;
  message: string;
  extra?: Record<string, unknown>;
}

async function executeBoardAction(
  deps: BoardRouterDeps,
  body: Record<string, string>,
  nowIso: string,
): Promise<ActionResult> {
  const op = (body.op ?? '').trim().toLowerCase();
  const audit = (action: string, target: string | null, detail: Record<string, unknown>) => {
    recordAdminAudit(deps.db, { actor: 'board-ui', action, target, detail }, nowIso);
  };

  if (op === 'done' || op === 'drop' || op === 'not_mine') {
    const actionId = (body.action_id ?? '').trim().slice(0, MAX_ID_CHARS);
    const itemIdRaw = (body.item_id ?? '').trim().slice(0, MAX_ID_CHARS);
    const note = (body.note ?? '').trim().slice(0, MAX_NOTE_CHARS);
    if (!actionId && !itemIdRaw) {
      return { ok: false, op, message: 'action_id or item_id is required.' };
    }

    const isDone = op === 'done';
    const existingAction = actionId
      ? (deps.db.prepare('SELECT * FROM ops_actions WHERE action_id = ?').get(actionId) as OpsActionRow | undefined)
      : undefined;

    const primaryItemId = itemIdRaw || actionId;
    const aliasSet = new Set<string>();
    if (actionId && actionId !== primaryItemId) aliasSet.add(actionId);
    if (existingAction?.dedupe_key && existingAction.dedupe_key !== primaryItemId) {
      aliasSet.add(existingAction.dedupe_key);
    }

    const outcomeSummary = note || (isDone
      ? 'Marked done by Robert on /board'
      : (op === 'not_mine' ? 'Marked not mine by Robert on /board' : 'Dropped by Robert on /board'));

    const mutations: Array<Record<string, unknown>> = [];
    if (actionId.startsWith('act:')) {
      mutations.push({
        op: 'complete_action',
        action_id: actionId,
        status: isDone ? 'done' : 'dropped',
        outcome_summary: outcomeSummary,
      });
    }
    mutations.push({
      op: 'resolve_item',
      item_id: primaryItemId,
      aliases: Array.from(aliasSet),
      status: isDone ? 'done' : 'not_mine',
      resolution_note: outcomeSummary,
    });

    const idemKey = `board-${op}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const batch = applyMemoryBatch(deps.db, {
      actor: 'robert',
      surface: 'board_ui',
      idempotency_key: idemKey,
      mutations,
    }, nowIso);

    // If this also matches a Mac mini os_todo item, queue a tick so the mini drops it too.
    if (itemIdRaw && hasSnapshotTodo(deps.db, itemIdRaw)) {
      try {
        addOsCommand(deps.db, { verb: 'tick', ref: itemIdRaw, text: isDone ? 'done' : 'not_mine' }, nowIso);
      } catch { /* best-effort */ }
    }

    for (const evId of batch.spine_event_ids) {
      try { deps.wake?.('grok_task_chief', evId); } catch { /* ignore */ }
    }

    audit(`board_${op}`, actionId || primaryItemId, {
      action_id: actionId || null,
      item_id: primaryItemId,
      note: note || null,
      rev: batch.rev,
      spine_event_ids: batch.spine_event_ids,
    });

    return {
      ok: true,
      op,
      message: `${isDone ? 'Marked done' : 'Dropped / not mine'}: ${existingAction?.what ?? primaryItemId} (rev ${batch.rev}).`,
      extra: { rev: batch.rev, spine_event_ids: batch.spine_event_ids },
    };
  }

  if (op === 'approve_proposal' || op === 'reject_proposal') {
    const rawId = (body.proposal_id ?? '').trim();
    const proposalId = Number(rawId);
    if (!Number.isInteger(proposalId) || proposalId <= 0) {
      return { ok: false, op, message: 'Valid positive integer proposal_id is required.' };
    }
    if (!deps.decideProposal) {
      return { ok: false, op, message: 'Proposal decision handler is not configured.' };
    }
    const reason = (body.reason ?? '').trim().slice(0, MAX_NOTE_CHARS);
    const decision = op === 'approve_proposal' ? 'approve' : 'reject';
    const outcome = await deps.decideProposal(proposalId, decision, 'robert via board');

    if (!outcome.ok) {
      audit(`board_${op}_refused`, String(proposalId), { message: outcome.message, reason: reason || null });
      return { ok: false, op, message: outcome.message };
    }

    // Complete or drop the mirrored silent-queue action `act:spine-proposal-<id>` if present.
    const mirrorId = `act:spine-proposal-${proposalId}`;
    const hasMirror = deps.db.prepare('SELECT 1 FROM ops_actions WHERE action_id = ?').get(mirrorId) !== undefined;
    let memoryRev: number | null = null;
    if (hasMirror) {
      const mirrorOutcome = decision === 'approve'
        ? `Approved proposal #${proposalId} by Robert on /board${reason ? `: ${reason}` : ''}`
        : `Rejected proposal #${proposalId} by Robert on /board${reason ? `: ${reason}` : ''}`;
      const batch = applyMemoryBatch(deps.db, {
        actor: 'robert',
        surface: 'board_ui',
        idempotency_key: `board-proposal-${decision}-${proposalId}-${Date.now()}`,
        mutations: [{
          op: 'complete_action',
          action_id: mirrorId,
          status: decision === 'approve' ? 'done' : 'dropped',
          outcome_summary: mirrorOutcome,
        }],
      }, nowIso);
      memoryRev = batch.rev;
    }

    const updated = getProposalById(deps.db, proposalId);
    const finalStatus = updated?.status ?? outcome.message;

    audit(`board_${op}`, String(proposalId), {
      decision,
      final_status: finalStatus,
      reason: reason || null,
      memory_rev: memoryRev,
    });

    const msg = decision === 'approve'
      ? `Proposal #${proposalId} approved (${finalStatus}).`
      : `Proposal #${proposalId} rejected${reason ? ` (${reason})` : ''}.`;
    return {
      ok: true,
      op,
      message: msg,
      extra: { proposal_id: proposalId, status: finalStatus, memory_rev: memoryRev },
    };
  }

  if (op === 'tell') {
    const quote = (body.quote ?? '').replace(/\s+/g, ' ').trim();
    if (quote.length === 0 || quote.length > MAX_QUOTE_CHARS) {
      return { ok: false, op, message: `Tell command must be 1 to ${MAX_QUOTE_CHARS} characters.` };
    }
    const idemKey = `board-tell-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const intake = ingestFeedback(deps.db, {
      quote,
      actor: 'robert',
      surface: 'os_mcp',
      idempotency_key: idemKey,
    }, nowIso);

    for (const evId of intake.spine_event_ids) {
      try { deps.wake?.('grok_task_chief', evId); } catch { /* ignore */ }
    }

    audit('board_tell', intake.classification, {
      quote: quote.slice(0, 300),
      rev: intake.rev,
      mutations_applied: intake.mutations_applied,
      receipt_line: intake.receipt_line,
    });

    return {
      ok: true,
      op,
      message: intake.receipt_line,
      extra: {
        rev: intake.rev,
        classification: intake.classification,
        mutations_applied: intake.mutations_applied,
        receipt_line: intake.receipt_line,
      },
    };
  }

  return { ok: false, op: op || 'unknown', message: `Unsupported board action '${op}'.` };
}
