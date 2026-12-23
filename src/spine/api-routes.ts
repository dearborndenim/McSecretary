import type http from 'node:http';
import type Database from 'better-sqlite3';
import { agentForBearer } from './agent-keys.js';
import { matchesType, mayPropose, mayReadHand, sourceHandAllowed, type AgentPolicy, type AgentPolicyEntry } from './agent-policy.js';
import { forwardBrandKey, isBrandActive, listBrandIds, loadBrandConfig, publicBrandEntry, resolveHand } from './brand-config.js';
import { resolveHandUrl } from './executor.js';
import { validateEmailPayload } from './email-hand.js';
import { checkCsAlertProposal, CS_ALERTS_AGENT } from './cs-agent-alerts.js';
import { checkPayrollDeskProposal, PAYROLL_DESK_AGENT } from './payroll-desk.js';

/** The in-code proposal guards this build enforces, listed by GET /spine/policy/self so a key script can check the live build. */
export const SPINE_GUARDS = [CS_ALERTS_AGENT, PAYROLL_DESK_AGENT];
import { CHIEF_APPROVALS_AGENT, DECISION_EVENT } from './chief-digest.js';
import { acceptVendorRequest, parseVendorRequest, TODO_QUEUE, VENDOR_REQUEST_EVENT } from './vendor-requests.js';
import {
  FEEDBACK_ACTION_TYPE, FEEDBACK_HAND, FEEDBACK_TO_AGENTS, feedbackRelPath, readFeedbackRows, validateFeedbackPayload,
} from './feedback-hand.js';
import { BodyTooLarge, readBody, readBodyBytes, readCapped } from '../http-util.js';
import fs from 'node:fs';
import nodePath from 'node:path';
import {
  acceptedContentType, cleanFileName, countFilesSince, DEFAULT_FILES_PER_HOUR, FILE_ID_RE, FILE_MAX_BYTES,
  getSpineFile, pruneExpiredFiles, storeSpineFile,
} from './files.js';
import { insertEvent, drainEvents, peekEvents, ackEvents, eventTypesOf, countPendingByType, countEventsSince } from '../db/event-queries.js';
import { insertOutcome } from '../db/outcome-queries.js';
import { countProposalsSince } from '../db/proposal-queries.js';
import { upsertRun } from '../db/run-index-queries.js';
import { listSweepLog } from '../db/inbox-sweep-schema.js';
import { buildFeedsView, feedWatchEnabled, feedWatchLastRun, listFeedRows } from './feed-watch.js';
import {
  ADMIN_READ_DEFAULT_LIMIT, ADMIN_READ_MAX_LIMIT, listAdminAudit, listAdminConversations, listAdminProposals, listAdminTrust,
} from './admin-read.js';
import {
  ackOsCommand, countOsSnapshotsSince, listUnackedOsCommands, OS_ACK_RESULT_MAX, OS_SNAPSHOT_MAX_BYTES, OS_SNAPSHOTS_PER_HOUR,
  parseOsSnapshot, recordOsContact, storeOsSnapshot,
} from './os-store.js';
import { compileWorkingMemory } from '../memory/compiler.js';
import { runMemoryGc } from '../memory/gc.js';
import { ingestFeedback } from '../memory/intake.js';
import type { AuthorityTier } from '../memory/schema.js';
import { applyMemoryBatch, getMemoryChanges, getMemoryRules, queryMemoryContext } from '../memory/store.js';
import { listTrustRowsForAgent, promoteTrust, getTrustRow, TRUST_WILDCARD } from '../db/trust-queries.js';
import type { Routed } from './router.js';
import type { OutcomeInput, ProposalInput, RunIndexInput, SpineEventInput, TrustLevel } from './types.js';

export interface SpineRouterDeps {
  db: Database.Database;
  now: () => string;
  agentKeys: Map<string, string>;
  brandsDir: string;
  file: (input: ProposalInput) => Promise<{ id: number; routed: Routed }>;
  /** Used only by the read-only hand proxy; the executor has its own fetch. */
  handFetch: (url: string, init: RequestInit) => Promise<Response>;
  env: Record<string, string | undefined>;
  /** Per-agent restrictions (AGENT_POLICY). Absent = every agent unrestricted. */
  agentPolicy?: AgentPolicy;
  /** Root of the built-in `feedback` hand's store; absent = reads answer 404. */
  feedbackRoot?: string;
  /** Called after an event is queued over HTTP (SPINE_WAKE_HOOKS); must not throw or block. */
  wake?: (eventType: string, eventId: number) => void;
  /** Volume dir of the file drop (`/spine/files`); absent = those routes answer 404. */
  filesDir?: string;
  /** OPERATOR direct actions (src/staff/grok-action.ts): a `grok_action` event is answered, not queued. */
  grokAction?: (agent: string, event: SpineEventInput) => { status: number; body: unknown; done?: Promise<unknown> };
  /** Chief digest decisions (src/spine/chief-digest.ts): a `chief_draft_decision` event is answered, not queued. */
  chiefDecision?: (agent: string, event: SpineEventInput) => { status: number; body: unknown; done?: Promise<unknown> };
}

const MAX_BODY_BYTES = 64 * 1024;
const BRAND_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const NAME_MAX = 128;
const MAX_PENDING_TYPES = 50;
/** Most events one `drain?ack=1` page returns, and most ids one ack takes. */
const MAX_ACK_EVENTS = 100;
const OS_ACK_RE = /^\/spine\/os\/commands\/([1-9]\d{0,15})\/ack$/;
const SWEEP_LOG_DEFAULT_LIMIT = 500;
const SWEEP_LOG_MAX_LIMIT = 2000;
// design-module's collections list (the Design Artist's first read) is already >1 MB
// (113 collections, ~90 more per designer fan-out this week) and growing; 8 MiB gives
// headroom well past the next several fan-outs before this needs raising again.
const HAND_PROXY_BODY_CAP = 8 * 1024 * 1024;
const NOTES_TITLE_MAX = 120;
const NOTES_SUMMARY_MAX = 2000;
const NOTES_NOTIFY_MAX = 600;
const DEFAULT_BRAND_ID = 'dearborn-denim';
const PROMOTE_FIELDS = ['agent', 'action_type', 'level'];
/**
 * Queues only a key with an AGENT_POLICY entry granting them may drain or count
 * (Robert, 2026-10-27): Robert's Grok tasks (grok-bots) and purchasing jobs
 * (grok-purchasing). A key with no entry keeps every other type.
 */
const RESERVED_DRAIN_TYPES = ['grok_task_*', 'purchasing_job'];

/** The first of `types` the caller may not drain or count, or undefined. */
function refusedDrainType(policy: AgentPolicyEntry | null, types: string[]): string | undefined {
  const allowed = (t: string) => (policy
    ? matchesType(policy.events.drain_types, t)
    : !matchesType(RESERVED_DRAIN_TYPES, t));
  return types.find((t) => !allowed(t));
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  // Content-Length, not chunked: a client can tell a cut-off body from a whole one.
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

/** 403 for a request the caller's AGENT_POLICY entry does not grant. `thing` is sliced to 64 chars. */
function refuse(res: http.ServerResponse, agent: string, verb: string, thing: string): true {
  json(res, 403, { error: `policy: ${agent} may not ${verb} ${thing.slice(0, 64)}` });
  return true;
}

function requireFields(obj: Record<string, unknown>, fields: string[]): string | null {
  for (const f of fields) if (!(f in obj)) return `Missing field: ${f}`;
  return null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isIsoString(v: unknown): v is string {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

function isFiniteNumberMap(v: unknown): v is Record<string, number> {
  return isPlainObject(v) && Object.values(v).every((n) => typeof n === 'number' && Number.isFinite(n));
}

/** Intake shape check so a bad payload is a 400 here, not a failed execution after Robert approved it. Origin safety is enforced again in the executor (`resolveHandUrl`). */
function validateActionPayload(p: unknown): string | null {
  if (!isPlainObject(p)) return 'action_payload must be an object';
  if (typeof p.hand !== 'string' || !p.hand) return 'action_payload.hand must be a non-empty string';
  if (!METHODS.includes(p.method as string)) return 'action_payload.method must be POST, PUT, PATCH or DELETE';
  if (typeof p.path !== 'string' || !/^\/(?!\/)/.test(p.path) || !/^\/[A-Za-z0-9._~%!$&'()*+,;=:\/-]*$/.test(p.path) || p.path.length > 2048) {
    return "action_payload.path must start with a single '/' and contain only unreserved and sub-delim characters";
  }
  if (!isPlainObject(p.body)) return 'action_payload.body must be an object';
  return null;
}

/**
 * The built-in `notes` hand (card-only decisions with no hand to call): POST
 * to `/note` with a title/summary the executor short-circuits on and the
 * Telegram card renders directly. Only called once validateActionPayload has
 * already confirmed the generic shape.
 */
function validateNotesPayload(p: { method: unknown; path: unknown; body: Record<string, unknown> }): string | null {
  if (p.method !== 'POST') return "action_payload.method must be POST for hand 'notes'";
  if (p.path !== '/note') return "action_payload.path must be '/note' for hand 'notes'";
  const { body } = p;
  if (typeof body.title !== 'string' || body.title.length === 0 || body.title.length > NOTES_TITLE_MAX) {
    return `action_payload.body.title must be a string of 1–${NOTES_TITLE_MAX} chars`;
  }
  if (typeof body.summary !== 'string' || body.summary.length === 0 || body.summary.length > NOTES_SUMMARY_MAX) {
    return `action_payload.body.summary must be a string of 1–${NOTES_SUMMARY_MAX} chars`;
  }
  if (body.notify !== undefined && (typeof body.notify !== 'string' || body.notify.length > NOTES_NOTIFY_MAX)) {
    return `action_payload.body.notify must be a string of at most ${NOTES_NOTIFY_MAX} chars`;
  }
  if (body.details !== undefined && !isPlainObject(body.details)) return 'action_payload.body.details must be an object';
  return null;
}

function validateProposal(b: Record<string, unknown>): string | null {
  if (typeof b.brand_id !== 'string' || !BRAND_ID_RE.test(b.brand_id)) return 'brand_id must be a lowercase slug';
  if (typeof b.action_type !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(b.action_type)) return 'action_type must be a snake_case identifier';
  const shape = validateActionPayload(b.action_payload);
  if (shape) return shape;
  const payload = b.action_payload as { hand: string; method: unknown; path: unknown; body: Record<string, unknown> };
  if (payload.hand === 'notes') {
    const notesBad = validateNotesPayload(payload);
    if (notesBad) return notesBad;
  }
  if (payload.hand === 'email') {
    const emailCheck = validateEmailPayload(payload);
    if (!emailCheck.ok) return emailCheck.error;
  }
  // The built-in feedback hand writes only design_feedback rows; a bad row is
  // a 400 here, never a failed execution after it was routed.
  if (payload.hand === FEEDBACK_HAND || b.action_type === FEEDBACK_ACTION_TYPE) {
    if (payload.hand !== FEEDBACK_HAND || b.action_type !== FEEDBACK_ACTION_TYPE) {
      return `action_type '${FEEDBACK_ACTION_TYPE}' and hand '${FEEDBACK_HAND}' go together`;
    }
    const feedbackCheck = validateFeedbackPayload(payload, b.brand_id);
    if (!feedbackCheck.ok) return feedbackCheck.error;
  }
  // The `graph` hand starts Designer runs and rewrites the vendor registry.
  // Its only legitimate producer is McSecretary's own chat tool, which files
  // in-process through `spine.file`. No agent bearer may reach it, whatever
  // action_type it names.
  if (payload.hand === 'graph') {
    return "action_payload.hand 'graph' is filed in-process by McSecretary only; it cannot be filed over HTTP";
  }
  if (typeof b.reason !== 'string' || b.reason.length === 0 || b.reason.length > 2000) return 'reason must be a string of 1–2000 chars';
  if (!isPlainObject(b.evidence)) return 'evidence must be an object';
  if (typeof b.cost_usd !== 'number' || !Number.isFinite(b.cost_usd) || b.cost_usd < 0) return 'cost_usd must be a non-negative number';
  if (typeof b.reversible !== 'boolean') return 'reversible must be a boolean';
  if (![0, 1, 2, 3].includes(b.level_required as number)) return 'level_required must be 0, 1, 2 or 3';
  if (!isIsoString(b.expires_at)) return 'expires_at must be an ISO timestamp';
  if (b.run_id !== undefined && b.run_id !== null && (typeof b.run_id !== 'string' || b.run_id.length === 0 || b.run_id.length > NAME_MAX)) return `run_id must be a string of 1–${NAME_MAX} chars`;
  return null;
}

/**
 * The brand must have a config file and the hand must be registered in it, or
 * Robert would approve a card that can only fail. Exceptions: `notes`,
 * `email` and `feedback` are built-in hands available to every brand that
 * hasn't registered its own hand of that name — `notes` and `feedback` never
 * make an HTTP call and `email` goes out through Microsoft Graph, so none
 * needs a config entry. The third
 * built-in hand, `graph`, is deliberately NOT an exception here: `validateProposal`
 * refuses it outright on this path.
 */
function validateBrandAndHand(brandsDir: string, brandId: string, hand: string): string | null {
  let brand;
  try { brand = loadBrandConfig(brandsDir, brandId); } catch { return `Unknown brand: ${brandId}`; }
  if ((hand === 'notes' || hand === 'email' || hand === FEEDBACK_HAND) && !Object.hasOwn(brand.hands, hand)) return null;
  if (!Object.hasOwn(brand.hands, hand)) return `Unknown hand for ${brandId}: ${hand}`;
  return null;
}

function validateEvent(b: Record<string, unknown>): string | null {
  if (typeof b.source_hand !== 'string' || b.source_hand.length === 0 || b.source_hand.length > NAME_MAX) return `source_hand must be a string of 1–${NAME_MAX} chars`;
  if (typeof b.event_type !== 'string' || b.event_type.length === 0 || b.event_type.length > NAME_MAX) return `event_type must be a string of 1–${NAME_MAX} chars`;
  if (typeof b.brand_id !== 'string' || !BRAND_ID_RE.test(b.brand_id)) return 'brand_id must be a lowercase slug';
  if (!isPlainObject(b.payload)) return 'payload must be an object';
  if (typeof b.urgent !== 'boolean') return 'urgent must be a boolean';
  return null;
}

function validateOutcome(b: Record<string, unknown>): string | null {
  if (typeof b.artifact_id !== 'string' || b.artifact_id.length === 0) return 'artifact_id must be a non-empty string';
  if (typeof b.brand_id !== 'string' || !BRAND_ID_RE.test(b.brand_id)) return 'brand_id must be a lowercase slug';
  if (!LANES.includes(b.lane as string)) return `lane must be one of ${LANES.join('|')}`;
  if (!isPlainObject(b.attributes) || Object.keys(b.attributes).length === 0) return 'attributes must be a non-empty object';
  if (!isFiniteNumberMap(b.metrics) || Object.keys(b.metrics).length === 0) return 'metrics must be a non-empty object of finite numbers';
  if (b.prediction !== undefined && b.prediction !== null && !isFiniteNumberMap(b.prediction)) return 'prediction must be null or an object of finite numbers';
  if (!isIsoString(b.observed_at)) return 'observed_at must be an ISO timestamp';
  return null;
}

function validateRun(b: Record<string, unknown>): string | null {
  if (typeof b.run_id !== 'string' || b.run_id.length === 0 || b.run_id.length > 128) return 'run_id must be a string of 1–128 chars';
  if (typeof b.brand_id !== 'string' || !BRAND_ID_RE.test(b.brand_id)) return 'brand_id must be a lowercase slug';
  if (typeof b.skill_commit !== 'string') return 'skill_commit must be a string';
  if (typeof b.model !== 'string') return 'model must be a string';
  if (!isIsoString(b.started_at)) return 'started_at must be an ISO timestamp';
  if (b.finished_at !== undefined && b.finished_at !== null && !isIsoString(b.finished_at)) return 'finished_at must be null or an ISO timestamp';
  if (!RUN_OUTCOMES.includes(b.outcome as string)) return `outcome must be one of ${RUN_OUTCOMES.join('|')}`;
  if (b.notes !== undefined && (typeof b.notes !== 'string' || b.notes.length > 1000)) return 'notes must be a string of at most 1000 chars';
  if (b.cost_usd !== undefined && b.cost_usd !== null
    && (typeof b.cost_usd !== 'number' || !Number.isFinite(b.cost_usd) || b.cost_usd < 0)) return 'cost_usd must be a non-negative number';
  return null;
}

function validatePromoteBody(b: Record<string, unknown>): string | null {
  if (typeof b.agent !== 'string' || b.agent.length === 0 || b.agent.length > NAME_MAX) return `agent must be a string of 1–${NAME_MAX} chars`;
  // `*` (TRUST_WILDCARD) is a wildcard row for agent and/or action_type; see getTrustLevel.
  if (typeof b.action_type !== 'string' || !(b.action_type === TRUST_WILDCARD || /^[a-z][a-z0-9_]{0,63}$/.test(b.action_type))) return 'action_type must be a snake_case identifier or *';
  if (!Number.isInteger(b.level) || (b.level as number) < 0 || (b.level as number) > 3) return 'level must be an integer 0–3';
  if (b.brand_id !== undefined && (typeof b.brand_id !== 'string' || !BRAND_ID_RE.test(b.brand_id))) return 'brand_id must be a lowercase slug';
  return null;
}

/** Mirrors the Telegram `promote` command's refusal text (§6 pinned gates). */
function promoteRefusalMessage(actionType: string, reason: 'pinned' | 'out_of_range'): string {
  return reason === 'pinned'
    ? `${actionType} is a pinned human gate and stays at level 1.`
    : 'Level must be 0–3.';
}

/** True when the header is `Bearer <SPINE_ADMIN_TOKEN>`; false when the token is unset. */
function isAdminBearer(env: Record<string, string | undefined>, auth: string | undefined): boolean {
  const adminToken = env.SPINE_ADMIN_TOKEN;
  return !!adminToken && !!auth && auth.startsWith('Bearer ') && auth.slice(7) === adminToken;
}

/**
 * Brand registry reads (routing decision 13): `GET /spine/brands` lists every
 * brand with `active`; `GET /spine/brands/<slug>` serves `publicBrandEntry`
 * (identity and settings only, never hands or `*_env` names). Readable with an
 * agent key or SPINE_ADMIN_TOKEN, so a deployed service can hold either.
 */
function handleBrandsRoute(req: http.IncomingMessage, res: http.ServerResponse, deps: SpineRouterDeps, pathname: string): true {
  const auth = req.headers.authorization;
  const agent = agentForBearer(deps.agentKeys, auth);
  if (!agent && !isAdminBearer(deps.env, auth)) {
    json(res, 401, { error: 'Unauthorized' });
    return true;
  }
  const policy = agent ? deps.agentPolicy?.get(agent) : undefined;
  if (agent && policy && !policy.brands) return refuse(res, agent, 'read', 'brands');
  try {
    if (pathname === '/spine/brands') {
      const brands: Array<{ brand_id: string; active: boolean }> = [];
      for (const id of listBrandIds(deps.brandsDir)) {
        try { brands.push({ brand_id: id, active: isBrandActive(loadBrandConfig(deps.brandsDir, id)) }); }
        catch (err) { console.error('spine: brand config load failed', id, err); }
      }
      json(res, 200, { brands });
      return true;
    }
    const brandId = pathname.slice('/spine/brands/'.length);
    let brand;
    try {
      brand = loadBrandConfig(deps.brandsDir, brandId);
    } catch (err) {
      console.error('spine: brand config load failed', brandId.slice(0, 64), err);
      json(res, 404, { error: 'Unknown brand' });
      return true;
    }
    json(res, 200, publicBrandEntry(brand));
    return true;
  } catch (err) {
    console.error('spine route error', err);
    json(res, 500, { error: 'Internal error' });
    return true;
  }
}

/**
 * `/spine/trust/promote` is gated by SPINE_ADMIN_TOKEN, not agent keys — a
 * valid agent bearer must NOT unlock it, so this runs before (and instead of)
 * the agentForBearer check the rest of the router uses.
 */
async function handlePromoteRoute(req: http.IncomingMessage, res: http.ServerResponse, deps: SpineRouterDeps): Promise<true> {
  try {
    const adminToken = deps.env.SPINE_ADMIN_TOKEN;
    if (!adminToken) { json(res, 503, { error: 'SPINE_ADMIN_TOKEN is not configured' }); return true; }
    if (!isAdminBearer(deps.env, req.headers.authorization)) {
      json(res, 401, { error: 'Unauthorized' });
      return true;
    }
    const parsed = await readObject(req, PROMOTE_FIELDS);
    if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
    const bad = validatePromoteBody(parsed.body);
    if (bad) { json(res, 400, { error: bad }); return true; }
    const brand_id = (parsed.body.brand_id as string | undefined) ?? DEFAULT_BRAND_ID;
    try { loadBrandConfig(deps.brandsDir, brand_id); } catch { json(res, 400, { error: `Unknown brand: ${brand_id}` }); return true; }
    const key = { agent: parsed.body.agent as string, brand_id, action_type: parsed.body.action_type as string };
    const r = promoteTrust(deps.db, key, parsed.body.level as TrustLevel, 'admin-http', deps.now());
    if (!r.ok) { json(res, 400, { error: promoteRefusalMessage(key.action_type, r.reason) }); return true; }
    json(res, 200, getTrustRow(deps.db, key));
    return true;
  } catch (err) {
    if (err instanceof BodyTooLarge) {
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: 'Body too large' }), () => req.destroy());
      return true;
    }
    console.error('spine route error', err);
    json(res, 500, { error: 'Internal error' });
    return true;
  }
}

const PROPOSAL_FIELDS = ['brand_id', 'action_type', 'action_payload', 'reason', 'evidence', 'cost_usd', 'reversible', 'level_required', 'expires_at'];
const EVENT_FIELDS = ['source_hand', 'brand_id', 'event_type', 'payload', 'urgent'];
const OUTCOME_FIELDS = ['artifact_id', 'brand_id', 'lane', 'attributes', 'metrics', 'observed_at'];
const RUN_FIELDS = ['run_id', 'brand_id', 'skill_commit', 'model', 'started_at', 'outcome'];
const LANES = ['marketing', 'ops', 'product'];
const RUN_OUTCOMES = ['ok', 'nothing_to_do', 'contract_violation', 'hand_error', 'running'];

/**
 * `?brand=` on the event routes: absent → undefined (every brand, as before
 * per-brand drains existed); present and a valid slug → the brand id;
 * present but malformed (including empty) → null, which the caller answers 400.
 */
function optionalBrandParam(params: URLSearchParams): string | undefined | null {
  if (!params.has('brand')) return undefined;
  const values = params.getAll('brand');
  if (values.length !== 1 || !BRAND_ID_RE.test(values[0]!)) return null;
  return values[0];
}

/** Parse a JSON object body or return the 400 message to send. Only the request body's own parse maps to 400; a SyntaxError from anywhere else is a 500. */
async function readObject(req: http.IncomingMessage, fields: string[]): Promise<{ body: Record<string, unknown> } | { error: string }> {
  const raw = await readBody(req, MAX_BODY_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { error: 'Invalid JSON' };
  }
  if (!isPlainObject(body)) return { error: 'Body must be an object' };
  const missing = requireFields(body, fields);
  return missing ? { error: missing } : { body };
}

const FEEDBACK_READ_RE = /^\/([a-z0-9-]{1,64})\/([a-z0-9][a-z0-9-]{0,127})$/;

/**
 * The built-in `feedback` hand's read side: `GET /spine/hands/feedback/<to_agent>/<prompt>?brand=<id>`
 * → `{to_agent, brand, prompt, path, rows}` (rows `[]` before anything was filed). Only the
 * addressed agent may read its own store.
 */
function readFeedbackRoute(res: http.ServerResponse, deps: SpineRouterDeps, agent: string, brandId: string, handPath: string): true {
  const m = FEEDBACK_READ_RE.exec(handPath);
  if (!m || !FEEDBACK_TO_AGENTS.includes(m[1]!)) { json(res, 400, { error: 'path must be /<to_agent>/<prompt>' }); return true; }
  const [, toAgent, prompt] = m as unknown as [string, string, string];
  if (toAgent !== agent) return refuse(res, agent, 'read feedback for', toAgent);
  if (!deps.feedbackRoot) { json(res, 404, { error: 'Feedback store is not configured' }); return true; }
  const rows = readFeedbackRows(deps.feedbackRoot, toAgent, brandId, prompt);
  json(res, 200, { to_agent: toAgent, brand: brandId, prompt, path: feedbackRelPath(toAgent, brandId, prompt), rows });
  return true;
}

/**
 * Returns a handler that answers `/spine/*` and returns true, or returns false
 * untouched for any other path so the existing api.ts chain continues.
 */
export function createSpineRouter(deps: SpineRouterDeps) {
  const known: ReadonlySet<string> = new Set(deps.agentKeys.values());
  return async function handleSpineRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const url = req.url ?? '';
    if (!url.startsWith('/spine/')) return false;

    const [pathname, qs = ''] = url.split('?', 2) as [string, string?];
    const params = new URLSearchParams(qs);

    // Admin-token gated, independent of agent keys — must run before the
    // agentForBearer check below so an agent bearer can never unlock it.
    if (req.method === 'POST' && pathname === '/spine/trust/promote') {
      return handlePromoteRoute(req, res, deps);
    }
    if (req.method === 'GET' && (pathname === '/spine/brands' || pathname.startsWith('/spine/brands/'))) {
      return handleBrandsRoute(req, res, deps, pathname);
    }

    const agent = agentForBearer(deps.agentKeys, req.headers.authorization);
    if (!agent) { json(res, 401, { error: 'Unauthorized' }); return true; }
    const policy = deps.agentPolicy?.get(agent) ?? null;
    const hourAgo = () => new Date(Date.parse(deps.now()) - 3_600_000).toISOString();

    try {
      if (req.method === 'GET' && pathname === '/spine/policy/self') {
        json(res, 200, { agent, restricted: policy !== null, policy, guards: SPINE_GUARDS });
        return true;
      }

      if (req.method === 'POST' && pathname === '/spine/proposals') {
        const parsed = await readObject(req, PROPOSAL_FIELDS);
        if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
        if (policy) {
          if (policy.propose === null) return refuse(res, agent, 'file', 'proposals');
          const ap = parsed.body.action_payload;
          const hand = isPlainObject(ap) && typeof ap.hand === 'string' ? ap.hand : null;
          const actionType = typeof parsed.body.action_type === 'string' ? parsed.body.action_type : null;
          if (hand !== null && actionType !== null && !mayPropose(policy, hand, actionType)) {
            return refuse(res, agent, `propose ${actionType.slice(0, 64)} on`, hand);
          }
        }
        // Whatever AGENT_POLICY says: the auto-run cs_agent_alert email only ever reaches @dearborndenim.com.
        const alertRule = checkCsAlertProposal(agent, parsed.body);
        if (alertRule) { json(res, 403, { error: `policy: ${alertRule}` }); return true; }
        // Same for payroll-desk's three auto-run emails.
        const payrollRule = checkPayrollDeskProposal(agent, parsed.body);
        if (payrollRule) { json(res, 403, { error: `policy: ${payrollRule}` }); return true; }
        const bad = validateProposal(parsed.body)
          ?? validateBrandAndHand(deps.brandsDir, parsed.body.brand_id as string, (parsed.body.action_payload as { hand: string }).hand);
        if (bad) { json(res, 400, { error: bad }); return true; }
        const proposalCap = policy?.rate?.proposals_per_hour;
        if (proposalCap && countProposalsSince(deps.db, agent, hourAgo()) >= proposalCap) {
          json(res, 429, { error: `policy: ${agent} is over ${proposalCap} proposals per hour` });
          return true;
        }
        const input = { ...(parsed.body as unknown as ProposalInput), agent };
        json(res, 200, await deps.file(input));
        return true;
      }

      if (req.method === 'POST' && pathname === '/spine/events') {
        const parsed = await readObject(req, EVENT_FIELDS);
        if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
        const { event_type: eventType, source_hand: sourceHand } = parsed.body;
        // Only the dedicated Chief approvals key may relay a draft decision, whatever any policy says.
        if (eventType === DECISION_EVENT && agent !== CHIEF_APPROVALS_AGENT) return refuse(res, agent, 'post', DECISION_EVENT);
        if (policy && typeof eventType === 'string' && typeof sourceHand === 'string') {
          if (!matchesType(policy.events.post_types, eventType)) return refuse(res, agent, 'post', eventType);
          if (!sourceHandAllowed(policy, agent, sourceHand, known)) return refuse(res, agent, 'post as', sourceHand);
        }
        const bad = validateEvent(parsed.body);
        if (bad) { json(res, 400, { error: bad }); return true; }
        const eventCap = policy?.rate?.events_per_hour;
        if (eventCap && countEventsSince(deps.db, agent, hourAgo()) >= eventCap) {
          json(res, 429, { error: `policy: ${agent} is over ${eventCap} events per hour` });
          return true;
        }
        if (eventType === DECISION_EVENT) {
          if (!deps.chiefDecision) { json(res, 503, { error: 'chief digest decisions are not available' }); return true; }
          const r = deps.chiefDecision(agent, parsed.body as unknown as SpineEventInput);
          json(res, r.status, r.body);
          r.done?.catch((err: unknown) => console.error(`chief_draft_decision run failed: ${err instanceof Error ? err.message : String(err)}`));
          return true;
        }
        if (eventType === 'grok_action' && deps.grokAction) {
          const r = deps.grokAction(agent, parsed.body as unknown as SpineEventInput);
          json(res, r.status, r.body);
          r.done?.catch((err: unknown) => console.error(`grok_action run failed: ${err instanceof Error ? err.message : String(err)}`));
          return true;
        }
        if (eventType === VENDOR_REQUEST_EVENT) {
          const event = parsed.body as unknown as SpineEventInput;
          const req = parseVendorRequest(event.payload);
          if (!req.ok) { json(res, 400, { error: `${VENDOR_REQUEST_EVENT}: ${req.error}` }); return true; }
          const r = acceptVendorRequest(deps.db, event, req, deps.now(), agent);
          json(res, 200, { id: r.eventId, task_event_id: r.taskEventId });
          if (r.taskEventId !== null) deps.wake?.(TODO_QUEUE, r.taskEventId);
          return true;
        }
        const id = insertEvent(deps.db, parsed.body as unknown as SpineEventInput, deps.now(), agent);
        json(res, 200, { id });
        deps.wake?.(eventType as string, id);
        return true;
      }

      if (req.method === 'GET' && pathname === '/spine/events/drain') {
        const types = (params.get('types') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        const refused = refusedDrainType(policy, types);
        if (refused !== undefined) return refuse(res, agent, 'drain', refused);
        const brand = optionalBrandParam(params);
        if (brand === null) { json(res, 400, { error: 'brand must be a lowercase slug' }); return true; }
        // ack=1: nothing is recorded until POST /spine/events/ack names the ids, so a response lost on
        // the way back loses no event (OP-20261215-010).
        if (params.has('ack') || params.has('limit')) {
          const limit = params.has('limit') ? Number(params.get('limit')) : MAX_ACK_EVENTS;
          if (params.get('ack') !== '1' || !Number.isInteger(limit) || limit < 1 || limit > MAX_ACK_EVENTS) {
            json(res, 400, { error: `ack must be 1, and limit (only with ack=1) 1 to ${MAX_ACK_EVENTS}` });
            return true;
          }
          const rows = peekEvents(deps.db, agent, types, deps.now(), brand, limit + 1);
          const page = rows.slice(0, limit).map((e) => ({ ...e, payload: JSON.parse(e.payload) as unknown }));
          json(res, 200, { events: page, more: rows.length > limit, ack_required: true });
          return true;
        }
        const events = drainEvents(deps.db, agent, types, deps.now(), brand)
          .map((e) => ({ ...e, payload: JSON.parse(e.payload) as unknown }));
        json(res, 200, { events });
        return true;
      }

      if (req.method === 'POST' && pathname === '/spine/events/ack') {
        const parsed = await readObject(req, ['ids']);
        if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
        const ids = parsed.body.ids;
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ACK_EVENTS || !ids.every((n) => Number.isSafeInteger(n) && n > 0)) {
          json(res, 400, { error: `ids must be 1 to ${MAX_ACK_EVENTS} event ids` });
          return true;
        }
        const refused = refusedDrainType(policy, eventTypesOf(deps.db, ids as number[]));
        if (refused !== undefined) return refuse(res, agent, 'drain', refused);
        json(res, 200, { acked: ackEvents(deps.db, agent, ids as number[], deps.now()) });
        return true;
      }

      if (req.method === 'GET' && pathname === '/spine/events/pending') {
        const types = (params.get('types') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        if (types.length > MAX_PENDING_TYPES || types.some((t) => t.length > NAME_MAX)) {
          json(res, 400, { error: `types must be at most ${MAX_PENDING_TYPES} names of at most ${NAME_MAX} chars` });
          return true;
        }
        const refused = refusedDrainType(policy, types);
        if (refused !== undefined) return refuse(res, agent, 'read pending', refused);
        const brand = optionalBrandParam(params);
        if (brand === null) { json(res, 400, { error: 'brand must be a lowercase slug' }); return true; }
        json(res, 200, { counts: countPendingByType(deps.db, types, brand, agent, deps.now()) });
        return true;
      }

      if (req.method === 'POST' && pathname === '/spine/outcomes') {
        if (policy && !policy.outcomes) return refuse(res, agent, 'post', 'outcomes');
        const parsed = await readObject(req, OUTCOME_FIELDS);
        if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
        const bad = validateOutcome(parsed.body);
        if (bad) { json(res, 400, { error: bad }); return true; }
        const o = parsed.body as unknown as OutcomeInput;
        const id = insertOutcome(deps.db, { ...o, prediction: o.prediction ?? null }, { requireAttributes: true });
        json(res, 200, { id });
        return true;
      }

      if (req.method === 'POST' && pathname === '/spine/runs') {
        if (policy && !policy.runs) return refuse(res, agent, 'post', 'runs');
        const parsed = await readObject(req, RUN_FIELDS);
        if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
        const bad = validateRun(parsed.body);
        if (bad) { json(res, 400, { error: bad }); return true; }
        const r = parsed.body as unknown as RunIndexInput;
        const ok = upsertRun(deps.db, { ...r, agent, finished_at: r.finished_at ?? null, notes: r.notes ?? '', cost_usd: r.cost_usd ?? null });
        if (!ok) { json(res, 409, { error: 'run_id belongs to another agent' }); return true; }
        json(res, 200, { ok: true });
        return true;
      }

      // Read-only Inbox Sweep log for the Mac mini. Granted only by an AGENT_POLICY
      // entry with inbox_sweep_log: true; a key with no entry is refused too.
      if (req.method === 'GET' && pathname === '/spine/inbox-sweep/log') {
        if (!policy?.inbox_sweep_log) return refuse(res, agent, 'read', 'inbox sweep log');
        const rawSince = params.get('since');
        let since: string | null = null;
        if (rawSince !== null) {
          if (!isIsoString(rawSince)) { json(res, 400, { error: 'since must be an ISO date-time' }); return true; }
          since = new Date(rawSince).toISOString();
        }
        const rawLimit = params.get('limit');
        let limit = SWEEP_LOG_DEFAULT_LIMIT;
        if (rawLimit !== null) {
          if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) { json(res, 400, { error: 'limit must be a positive integer' }); return true; }
          limit = Math.min(Number(rawLimit), SWEEP_LOG_MAX_LIMIT);
        }
        const rows = listSweepLog(deps.db, { since, limit });
        json(res, 200, { rows, count: rows.length, limit });
        return true;
      }

      // Read-only admin views (cards, chat log, audit) for the Mac mini, redacted.
      // Granted only by an AGENT_POLICY entry with admin_read: true; a key with no entry is refused too.
      if (req.method === 'GET' && (pathname === '/spine/admin/proposals'
        || pathname === '/spine/admin/conversations' || pathname === '/spine/admin/audit')) {
        if (!policy?.admin_read) return refuse(res, agent, 'read', pathname.slice('/spine/'.length));
        const rawSince = params.get('since');
        let since: string | null = null;
        if (rawSince !== null) {
          if (!isIsoString(rawSince)) { json(res, 400, { error: 'since must be an ISO date-time' }); return true; }
          since = new Date(rawSince).toISOString();
        }
        const rawLimit = params.get('limit');
        let limit = ADMIN_READ_DEFAULT_LIMIT;
        if (rawLimit !== null) {
          if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) { json(res, 400, { error: 'limit must be a positive integer' }); return true; }
          limit = Math.min(Number(rawLimit), ADMIN_READ_MAX_LIMIT);
        }
        let rows: Record<string, unknown>[];
        if (pathname === '/spine/admin/proposals') {
          const rawId = params.get('id');
          if (rawId !== null && !/^\d+$/.test(rawId)) { json(res, 400, { error: 'id must be a positive integer' }); return true; }
          const status = params.get('status');
          if (status !== null && (status.length === 0 || status.length > 64)) { json(res, 400, { error: 'status must be 1-64 chars' }); return true; }
          rows = listAdminProposals(deps.db, { since, limit, status, id: rawId === null ? null : Number(rawId) });
        } else if (pathname === '/spine/admin/conversations') {
          const userId = params.get('user_id');
          if (userId !== null && (userId.length === 0 || userId.length > NAME_MAX)) { json(res, 400, { error: `user_id must be 1-${NAME_MAX} chars` }); return true; }
          rows = listAdminConversations(deps.db, { since, limit, user_id: userId });
        } else {
          rows = listAdminAudit(deps.db, { since, limit });
        }
        json(res, 200, { rows, count: rows.length, limit });
        return true;
      }

      // Every trust_ledger row with its pinned flag (read-only, no secrets in the table).
      // Same grant as the admin views above: an entry with admin_read: true, never a key with no entry.
      if (req.method === 'GET' && pathname === '/spine/admin/trust') {
        if (!policy?.admin_read) return refuse(res, agent, 'read', 'admin/trust');
        const rows = listAdminTrust(deps.db);
        json(res, 200, { rows, count: rows.length });
        return true;
      }

      // Company OS (plan 2026-12-01 package 0.3): the Mac mini's snapshot and its command queue.
      // Granted only by an AGENT_POLICY entry with os_snapshot: true; a key with no entry is refused too.
      if (pathname === '/spine/os/snapshot' || pathname === '/spine/os/commands' || OS_ACK_RE.test(pathname)) {
        if (!policy?.os_snapshot) return refuse(res, agent, 'use', pathname.slice('/spine/'.length));
        if (req.method === 'POST' && pathname === '/spine/os/snapshot') {
          // Every post that gets this far is contact from the Mac mini, accepted or refused; a refusal is
          // logged (status and fault, never the body) and sends no notice.
          const refuseSnapshot = (status: number, error: string, close = false): true => {
            const now = deps.now();
            recordOsContact(deps.db, now, status, error);
            console.warn(`OS snapshot refused from ${agent}: ${status} ${error}`);
            res.writeHead(status, { 'Content-Type': 'application/json', ...(close ? { Connection: 'close' } : {}) });
            res.end(JSON.stringify({ error }), close ? () => req.destroy() : undefined);
            return true;
          };
          if (countOsSnapshotsSince(deps.db, agent, hourAgo()) >= OS_SNAPSHOTS_PER_HOUR) {
            return refuseSnapshot(429, `policy: ${agent} is over ${OS_SNAPSHOTS_PER_HOUR} snapshots per hour`);
          }
          let raw: Buffer;
          try {
            raw = await readBodyBytes(req, OS_SNAPSHOT_MAX_BYTES);
          } catch (err) {
            if (!(err instanceof BodyTooLarge)) throw err;
            return refuseSnapshot(400, `snapshot is over ${OS_SNAPSHOT_MAX_BYTES} bytes (1 MiB)`, true);
          }
          const parsed = parseOsSnapshot(raw);
          if (!parsed.ok) return refuseSnapshot(400, parsed.error);
          const now = deps.now();
          const id = storeOsSnapshot(deps.db, parsed.body, parsed.bytes, now, agent);
          recordOsContact(deps.db, now, 200, null);
          json(res, 200, { id });
          return true;
        }
        if (req.method === 'GET' && pathname === '/spine/os/commands') {
          if (params.get('unacked') !== '1') { json(res, 400, { error: 'unacked=1 is required' }); return true; }
          json(res, 200, { commands: listUnackedOsCommands(deps.db) });
          return true;
        }
        const ack = OS_ACK_RE.exec(pathname);
        if (req.method === 'POST' && ack) {
          const parsed = await readObject(req, ['result']);
          if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
          const result = parsed.body.result;
          if (typeof result !== 'string' || result.length > OS_ACK_RESULT_MAX) {
            json(res, 400, { error: `result must be a string of at most ${OS_ACK_RESULT_MAX} characters` });
            return true;
          }
          const r = ackOsCommand(deps.db, Number(ack[1]), result, deps.now());
          if (r.status === 'not_found') { json(res, 404, { error: 'No such command' }); return true; }
          json(res, 200, { ok: true, id: r.row!.id, acked_at: r.row!.acked_at, already_acked: r.status === 'already_acked' });
          return true;
        }
        json(res, 405, { error: 'Method not allowed' });
        return true;
      }

      if (req.method === 'GET' && pathname === '/spine/trust') {
        json(res, 200, { rows: listTrustRowsForAgent(deps.db, agent) });
        return true;
      }

      // Operational Working Memory (/spine/memory/*):
      // - All authenticated spine keys may call GET routes.
      // - POST routes allowed for unrestricted keys (policy === null), os_snapshot: true,
      //   memory_write: true, and grok-* keys (with actor/tier clamping on Grok bot keys).
      if (pathname.startsWith('/spine/memory/')) {
        if (req.method === 'GET' && pathname === '/spine/memory/briefing') {
          const now = deps.now();
          const compiled = compileWorkingMemory(deps.db, now);
          json(res, 200, {
            ok: true,
            rev: compiled.stats.rev,
            current_rev: compiled.stats.rev,
            generated_at: now,
            bytes: compiled.bytes,
            stats: compiled.stats,
            markdown: compiled.markdown,
            briefing_markdown: compiled.markdown,
          });
          return true;
        }
        if (req.method === 'GET' && pathname === '/spine/memory/rules') {
          json(res, 200, getMemoryRules(deps.db, deps.now()));
          return true;
        }
        if (req.method === 'GET' && pathname === '/spine/memory/context') {
          const q = (params.get('q') ?? '').trim();
          if (!q) { json(res, 400, { error: 'q= is required' }); return true; }
          json(res, 200, queryMemoryContext(deps.db, q, deps.now()));
          return true;
        }
        if (req.method === 'GET' && pathname === '/spine/memory/changes') {
          const rawSince = params.get('since_rev');
          let sinceRev = 0;
          if (rawSince !== null) {
            if (!/^\d+$/.test(rawSince)) {
              json(res, 400, { error: 'since_rev must be a non-negative integer' });
              return true;
            }
            sinceRev = Number(rawSince);
          }
          json(res, 200, getMemoryChanges(deps.db, sinceRev));
          return true;
        }

        if (req.method === 'POST' && (pathname === '/spine/memory/batch' || pathname === '/spine/memory/intake' || pathname === '/spine/memory/gc')) {
          const isGrokKey = agent.startsWith('grok-');
          const mayWrite = policy === null
            || policy.os_snapshot === true
            || policy.memory_write === true
            || isGrokKey;
          if (!mayWrite) {
            return refuse(res, agent, 'write', 'memory');
          }

          // Trusted Mac-mini bridge keys (unrestricted, os_snapshot, explicit memory_write, or grok-inbox with admin_read)
          // may pass explicit actor; Grok cloud bot keys are clamped to bot:<agent> and capped in authority_tier.
          const isTrustedBridge = policy === null
            || policy.os_snapshot === true
            || policy.memory_write === true
            || (agent === 'grok-inbox' && policy.admin_read === true);
          const clampGrokBot = isGrokKey && !isTrustedBridge;

          if (pathname === '/spine/memory/gc') {
            json(res, 200, runMemoryGc(deps.db, deps.now()));
            return true;
          }

          if (pathname === '/spine/memory/batch') {
            const parsed = await readObject(req, ['idempotency_key', 'mutations']);
            if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
            const { body } = parsed;
            if (typeof body.idempotency_key !== 'string' || !body.idempotency_key.trim()) {
              json(res, 400, { error: 'idempotency_key must be a non-empty string' });
              return true;
            }
            if (!Array.isArray(body.mutations)) {
              json(res, 400, { error: 'mutations must be an array' });
              return true;
            }

            const requestedActor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : agent;
            const actor = clampGrokBot ? `bot:${agent}` : requestedActor;
            const maxTier: AuthorityTier | undefined = clampGrokBot
              ? (agent === 'grok-frank' || agent === 'grok-chip' ? 'staff_verified' : 'agent_inferred')
              : (actor.startsWith('bot:') ? (actor === 'bot:grok-frank' || actor === 'bot:grok-chip' || actor === 'bot:frank' || actor === 'bot:chip' ? 'staff_verified' : 'agent_inferred') : undefined);
            const surface = typeof body.surface === 'string' && body.surface.trim() ? body.surface.trim() : 'spine_api';

            let result;
            try {
              result = applyMemoryBatch(deps.db, {
                actor,
                surface,
                idempotency_key: body.idempotency_key.trim(),
                mutations: body.mutations as Array<Record<string, unknown>>,
                max_authority_tier: maxTier,
              }, deps.now());
            } catch (err) {
              json(res, 400, { error: err instanceof Error ? err.message : 'Invalid batch' });
              return true;
            }

            for (const evId of result.spine_event_ids) {
              deps.wake?.('grok_task_chief', evId);
            }

            const shieldConflict = result.conflicts.find((c) => c.kind === 'authority_shield');
            if (shieldConflict && (body.mutations.length === 1 || result.applied === 0)) {
              json(res, 409, {
                ok: false,
                error: shieldConflict.message,
                rev: result.rev,
                current_rev: result.rev,
                applied: result.applied,
                overrides: result.overrides,
                conflicts: result.conflicts,
              });
              return true;
            }

            json(res, 200, {
              ok: true,
              duplicate: result.duplicate,
              rev: result.rev,
              current_rev: result.rev,
              applied: result.applied,
              overrides: result.overrides,
              conflicts: result.conflicts,
              briefing_markdown: result.briefing_markdown,
            });
            return true;
          }

          if (pathname === '/spine/memory/intake') {
            const parsed = await readObject(req, ['quote']);
            if ('error' in parsed) { json(res, 400, { error: parsed.error }); return true; }
            const { body } = parsed;
            if (typeof body.quote !== 'string' || !body.quote.trim()) {
              json(res, 400, { error: 'quote must be a non-empty string' });
              return true;
            }
            if (body.hint_thread_id !== undefined && body.hint_thread_id !== null && typeof body.hint_thread_id !== 'string') {
              json(res, 400, { error: 'hint_thread_id must be a string' });
              return true;
            }
            if (body.entity_refs !== undefined && (!Array.isArray(body.entity_refs) || !body.entity_refs.every((x) => typeof x === 'string'))) {
              json(res, 400, { error: 'entity_refs must be an array of strings' });
              return true;
            }

            const requestedActor = typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : (isTrustedBridge ? 'robert' : `bot:${agent}`);
            const actor = clampGrokBot ? `bot:${agent}` : requestedActor;
            const maxTier: AuthorityTier | undefined = clampGrokBot
              ? (agent === 'grok-frank' || agent === 'grok-chip' ? 'staff_verified' : 'agent_inferred')
              : (actor.startsWith('bot:') ? (actor === 'bot:grok-frank' || actor === 'bot:grok-chip' || actor === 'bot:frank' || actor === 'bot:chip' ? 'staff_verified' : 'agent_inferred') : undefined);
            const surface = typeof body.surface === 'string' && body.surface.trim() ? body.surface.trim() : 'spine_intake';
            const idemKey = typeof body.idempotency_key === 'string' && body.idempotency_key.trim() ? body.idempotency_key.trim() : undefined;

            const result = ingestFeedback(deps.db, {
              quote: body.quote,
              actor,
              surface,
              hint_thread_id: typeof body.hint_thread_id === 'string' ? body.hint_thread_id : undefined,
              entity_refs: Array.isArray(body.entity_refs) ? (body.entity_refs as string[]) : undefined,
              idempotency_key: idemKey,
              max_authority_tier: maxTier,
            }, deps.now());

            for (const evId of result.spine_event_ids) {
              deps.wake?.('grok_task_chief', evId);
            }

            const shieldConflict = result.conflicts.find((c) => c.kind === 'authority_shield');
            if (shieldConflict && result.mutations_applied === 0) {
              json(res, 409, {
                ...result,
                ok: false,
                error: shieldConflict.message,
              });
              return true;
            }

            json(res, 200, result);
            return true;
          }
        }

        if (pathname === '/spine/memory/briefing' || pathname === '/spine/memory/rules' || pathname === '/spine/memory/context'
          || pathname === '/spine/memory/changes' || pathname === '/spine/memory/batch' || pathname === '/spine/memory/intake'
          || pathname === '/spine/memory/gc') {
          json(res, 405, { error: 'Method not allowed' });
          return true;
        }
      }

      // Feed watch state (contract C2): any agent key, restricted or not, like
      // /spine/trust; AGENT_POLICY has no field for it, so no key is locked out.
      if (req.method === 'GET' && pathname === '/spine/feeds') {
        if (!feedWatchEnabled(deps.env)) { json(res, 503, { error: 'feed watch is off (FEED_WATCH=off)' }); return true; }
        json(res, 200, buildFeedsView(listFeedRows(deps.db), feedWatchLastRun(deps.db)));
        return true;
      }

      if (req.method === 'POST' && pathname === '/spine/files') {
        if (policy && !policy.files) return refuse(res, agent, 'upload', 'files');
        if (!deps.filesDir) { json(res, 404, { error: 'File store is not configured' }); return true; }
        const rawName = params.get('name') ?? '';
        if (!rawName || rawName.length > 255) { json(res, 400, { error: 'name= is required (the filename, at most 255 chars)' }); return true; }
        const name = cleanFileName(rawName);
        const contentType = acceptedContentType(req.headers['content-type'], name);
        if (!contentType) {
          json(res, 415, { error: 'Content-Type must be image/* (not SVG), application/pdf, text/csv, xlsx or application/zip' });
          return true;
        }
        const source = params.get('source');
        if (source !== null && policy && !sourceHandAllowed(policy, agent, source, known)) return refuse(res, agent, 'upload as', source);
        if (source !== null && (source.length === 0 || source.length > NAME_MAX)) { json(res, 400, { error: `source must be 1–${NAME_MAX} chars` }); return true; }
        if (Number(req.headers['content-length']) > FILE_MAX_BYTES) throw new BodyTooLarge('Body too large');
        const fileCap = policy?.rate?.files_per_hour ?? DEFAULT_FILES_PER_HOUR;
        if (countFilesSince(deps.db, agent, hourAgo()) >= fileCap) {
          json(res, 429, { error: `policy: ${agent} is over ${fileCap} files per hour` });
          return true;
        }
        const bytes = await readBodyBytes(req, FILE_MAX_BYTES);
        if (bytes.length === 0) { json(res, 400, { error: 'Body is empty; send the file as the raw body' }); return true; }
        const now = deps.now();
        pruneExpiredFiles(deps.db, deps.filesDir, now);
        const row = storeSpineFile(deps.db, deps.filesDir, { name, content_type: contentType, bytes, uploaded_by: agent, source }, now);
        json(res, 200, {
          file_id: row.id, url: `/spine/files/${row.id}`, sha256: row.sha256, bytes: row.bytes,
          content_type: row.content_type, name: row.name, expires_at: row.expires_at,
        });
        return true;
      }

      if (req.method === 'GET' && pathname.startsWith('/spine/files/')) {
        if (policy && !policy.files) return refuse(res, agent, 'read', 'files');
        const id = pathname.slice('/spine/files/'.length);
        const row = deps.filesDir && FILE_ID_RE.test(id) ? getSpineFile(deps.db, id) : undefined;
        // A restricted agent (a Grok bot) reads back only its own uploads; anyone else's id is "not found".
        if (!row || row.expires_at <= deps.now() || (policy && row.uploaded_by !== agent)) {
          json(res, 404, { error: 'File not found' });
          return true;
        }
        let bytes: Buffer;
        try { bytes = fs.readFileSync(nodePath.join(deps.filesDir!, row.id)); } catch {
          json(res, 404, { error: 'File not found' });
          return true;
        }
        res.writeHead(200, {
          'Content-Type': row.content_type,
          'Content-Length': String(bytes.length),
          'Content-Disposition': `attachment; filename="${row.name.replace(/"/g, '')}"`,
          'X-Content-Type-Options': 'nosniff',
          'X-File-Sha256': row.sha256,
        });
        res.end(bytes);
        return true;
      }

      // Read-only proxy so an agent can read a hand's data without holding the hand's bearer.
      if (pathname.startsWith('/spine/hands/')) {
        // An entry without hands_proxy reads only its hands_read list (agent-policy.ts mayReadHand); none at all → refused as before.
        const narrow = policy !== null && !policy.hands_proxy;
        if (narrow && policy.hands_read.length === 0) return refuse(res, agent, 'read', 'hands');
        if (req.method !== 'GET') { json(res, 405, { error: 'Only GET is proxied' }); return true; }
        const rest = pathname.slice('/spine/hands/'.length);
        const slash = rest.indexOf('/');
        const hand = slash === -1 ? rest : rest.slice(0, slash);
        const handPath = slash === -1 ? '/' : rest.slice(slash);
        if (narrow) {
          // No encoding or traversal trick is ever matched: refuse it outright, before any brand or hand is read.
          if (/\.\.|\/\/|\\|%/.test(rest)) return refuse(res, agent, 'read', `hand ${hand}`);
          if (!policy.hands_read.some((item) => item.slice(0, item.indexOf(':')) === hand)) return refuse(res, agent, 'read', `hand ${hand}`);
          // The built-in feedback read is never granted by hands_read (its paths are not under /api/integration/).
          // A brand that registers its own `feedback` hand gets the ordinary path check below.
        }
        const brandId = params.get('brand') ?? '';
        params.delete('brand');
        if (!BRAND_ID_RE.test(brandId)) { json(res, 400, { error: 'brand= is required' }); return true; }
        if (hand === FEEDBACK_HAND) {
          let builtIn = false;
          try { builtIn = !Object.hasOwn(loadBrandConfig(deps.brandsDir, brandId).hands, FEEDBACK_HAND); } catch { /* unknown brand: 404 below */ }
          if (builtIn) {
            if (narrow) return refuse(res, agent, 'read', `hand ${hand}`);
            return readFeedbackRoute(res, deps, agent, brandId, handPath);
          }
        }
        let target: { url: string; bearer: string };
        try {
          const brand = loadBrandConfig(deps.brandsDir, brandId);
          if (!Object.hasOwn(brand.hands, hand)) { json(res, 404, { error: `Unknown hand: ${hand.slice(0, 64)}` }); return true; }
          target = resolveHand(brand, hand, deps.env);
          // Opt-in per hand (`forward_brand` in the brand file): the spine's own
          // brand id wins over anything the caller sent under that key.
          const fwd = forwardBrandKey(brand, hand);
          if (fwd) params.set(fwd, brandId);
        } catch (err) {
          console.error('spine: hand proxy config', hand, err);
          json(res, 404, { error: 'Unknown brand or hand' });
          return true;
        }
        const resolved = resolveHandUrl(target.url, handPath);
        if (!resolved.ok) { json(res, 400, { error: resolved.error }); return true; }
        if (narrow) {
          // Match the path that will actually be requested: the resolved URL's pathname, relative to the hand's base.
          const basePath = new URL(target.url).pathname.replace(/\/*$/, '');
          const upstreamPath = new URL(resolved.href).pathname.slice(basePath.length);
          if (!mayReadHand(policy, hand, upstreamPath)) return refuse(res, agent, 'read', `hand ${hand}`);
        }
        const qs = params.toString();
        // No signal here: deps.handFetch owns the timeout (wiring's fetchWithTimeout).
        // params.toString() re-encodes as application/x-www-form-urlencoded (space → '+', literal '+' → '%2B').
        const upstream = await deps.handFetch(`${resolved.href}${qs ? `?${qs}` : ''}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${target.bearer}`, Accept: 'application/json' },
        });
        if (upstream.status < 200 || upstream.status >= 300) {
          void upstream.body?.cancel().catch(() => {});
          json(res, 502, { error: 'Hand returned an error', hand_status: upstream.status });
          return true;
        }
        const body = await readCapped(upstream, HAND_PROXY_BODY_CAP);
        if (!body.ok) {
          json(res, 502, { error: 'Hand response too large', hand_status: upstream.status });
          return true;
        }
        res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' });
        res.end(body.text);
        return true;
      }

      json(res, 404, { error: 'Not found' });
      return true;
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        // Flush the 413 before dropping the socket so the client sees it rather than a reset.
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'Body too large' }), () => req.destroy());
        return true;
      }
      console.error('spine route error', err);
      json(res, 500, { error: 'Internal error' });
      return true;
    }
  };
}
