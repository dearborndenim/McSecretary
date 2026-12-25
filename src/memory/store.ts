import type Database from 'better-sqlite3';
import { insertEvent } from '../db/event-queries.js';
import {
  ACTION_STATUSES,
  AUTHORITY_TIERS,
  FACT_CATEGORIES,
  GOAL_KINDS,
  GOAL_STATUSES,
  RESOLUTION_STATUSES,
  SHIELDED_FACT_CATEGORIES,
  THREAD_STATUSES,
  getCurrentRev,
  nextRev,
  type ActionStatus,
  type AuthorityTier,
  type FactCategory,
  type GoalKind,
  type GoalStatus,
  type OpsActionRow,
  type OpsEventRow,
  type OpsFactRow,
  type OpsGoalRow,
  type OpsResolutionRow,
  type OpsThreadRow,
  type ResolutionStatus,
  type ThreadStatus,
} from './schema.js';
import { compileWorkingMemory } from './compiler.js';

export const STORY_SO_FAR_MAX = 600;
export const MAX_RECENT_DELTAS = 2;
export const MAX_THREAD_EXTERNAL_REFS = 16;

export function capExternalRefs(refs: string[], maxRefs = MAX_THREAD_EXTERNAL_REFS): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of refs) {
    const clean = String(raw ?? '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  if (unique.length <= maxRefs) return unique;
  const keepHead = Math.min(4, maxRefs);
  const keepTail = maxRefs - keepHead;
  return [...unique.slice(0, keepHead), ...unique.slice(-keepTail)];
}

export const CANONICAL_ANTI_ECHO_RULES: readonly string[] = [
  "HTTP 200 on /spine/events IS your receipt. NEVER send a message, report, or task just to say 'Got it', 'Confirmed', 'Recorded', or 'Acknowledged'.",
  'Any task or event with terminal: true or expects_reply: false (needs_claude_result, action_result, item_resolved) MUST NOT be replied to.',
  'Read GET /spine/memory/rules and GET /spine/memory/context?q=<PO|Invoice|SKU|brand> before escalating needs_claude or asking staff/Robert.',
  'Include exact entity identifiers (PO 1053, PO24750, #1730, thread:...) in structured prefixes on every needs_claude, relay_message, and grok_report; batch related answers from one staff conversation into ONE report.',
];

export type OpsMutationOp =
  | 'upsert_goal'
  | 'upsert_thread'
  | 'upsert_action'
  | 'complete_action'
  | 'lease_action'
  | 'upsert_fact'
  | 'verify_fact'
  | 'tombstone_fact'
  | 'resolve_item';

export const OPS_MUTATION_OPS: readonly OpsMutationOp[] = [
  'upsert_goal',
  'upsert_thread',
  'upsert_action',
  'complete_action',
  'lease_action',
  'upsert_fact',
  'verify_fact',
  'tombstone_fact',
  'resolve_item',
];

export interface FactOverrideNotice {
  fact_key: string;
  old_display: string;
  new_display: string;
}

export interface MemoryConflictNotice {
  kind: 'authority_shield' | 'lease_busy' | 'not_found';
  fact_key?: string;
  action_id?: string;
  existing_tier?: AuthorityTier;
  existing_display?: string;
  attempted_by: string;
  attempted_display?: string;
  lease_holder?: string;
  lease_expires_at?: string;
  message: string;
}

export interface MemoryBatchRequest {
  actor?: string;
  surface?: string;
  idempotency_key: string;
  mutations: Array<Record<string, unknown>>;
  /** Optional authority_tier ceiling enforced on untrusted callers (e.g. grok-* bots). */
  max_authority_tier?: AuthorityTier;
}

export interface MemoryBatchResult {
  ok: boolean;
  duplicate: boolean;
  rev: number;
  applied: number;
  overrides: FactOverrideNotice[];
  conflicts: MemoryConflictNotice[];
  briefing_markdown: string;
  spine_event_ids: number[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function addDaysIso(nowIso: string, days: number): string {
  const base = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);
  return new Date(base + days * 86_400_000).toISOString();
}

function addSecondsIso(nowIso: string, seconds: number): string {
  const base = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);
  return new Date(base + seconds * 1000).toISOString();
}

function defaultTtlDaysForCategory(cat: FactCategory): number {
  switch (cat) {
    case 'hold':
    case 'authority':
    case 'decision':
    case 'policy':
    case 'rule':
      return 90;
    case 'secret_expiry':
      return 21;
    case 'metric':
    case 'order_state':
      return 14;
    case 'cash':
    case 'inventory':
      return 7;
  }
}

const TIER_RANK: Record<AuthorityTier, number> = {
  robert_direct: 4,
  live_api: 3,
  staff_verified: 2,
  agent_inferred: 1,
};

export function clampAuthorityTier(requested: AuthorityTier, maxTier?: AuthorityTier): AuthorityTier {
  if (!maxTier) return requested;
  return TIER_RANK[requested] > TIER_RANK[maxTier] ? maxTier : requested;
}

function parseStringArrayJson(rawJson: unknown, rawArr: unknown): string[] {
  if (Array.isArray(rawArr)) {
    return rawArr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim());
  }
  if (typeof rawJson === 'string' && rawJson.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim());
      }
    } catch {
      /* fall back */
    }
  }
  return [];
}

function capChars(s: string, max: number): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * Deterministically builds thread.story_so_far (<= 600 chars) from anchor_sentence
 * and up to the last 2 dated deltas, guaranteeing the latest deltas are never truncated out.
 */
export function buildStorySoFar(anchorSentence: string, recentDeltas: string[], holdRule?: string | null): string {
  const deltas = recentDeltas.filter((d) => d.trim().length > 0).slice(-MAX_RECENT_DELTAS);
  const holdPrefix = holdRule && holdRule.trim().length > 0 ? `[HOLD: ${capChars(holdRule, 110)}] ` : '';

  if (deltas.length === 0) {
    return capChars(`${holdPrefix}${anchorSentence}`, STORY_SO_FAR_MAX);
  }

  const cappedDeltas = deltas.map((d) => capChars(d, 140));
  const deltaTail = ` Latest: ${cappedDeltas.join(' | ')}`;
  const anchorBudget = Math.max(80, STORY_SO_FAR_MAX - holdPrefix.length - deltaTail.length);
  const cappedAnchor = capChars(anchorSentence, anchorBudget);
  return capChars(`${holdPrefix}${cappedAnchor}${deltaTail}`, STORY_SO_FAR_MAX);
}

function unwrapMutation(raw: Record<string, unknown>, nestedKey: string): Record<string, unknown> {
  const nested = raw[nestedKey];
  if (isPlainObject(nested)) {
    return { ...raw, ...nested };
  }
  return raw;
}

function recordOpsEvent(
  db: Database.Database,
  e: {
    rev: number;
    occurred_at: string;
    actor: string;
    surface: string;
    event_kind: string;
    goal_id?: string | null;
    thread_id?: string | null;
    action_id?: string | null;
    fact_key?: string | null;
    before_json?: string | null;
    after_json?: string | null;
    summary_line: string;
    verbatim_quote?: string | null;
    idempotency_key: string;
  },
): number {
  const r = db.prepare(`
    INSERT INTO ops_events (
      rev, occurred_at, actor, surface, event_kind,
      goal_id, thread_id, action_id, fact_key,
      before_json, after_json, summary_line, verbatim_quote, idempotency_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    e.rev,
    e.occurred_at,
    e.actor,
    e.surface,
    e.event_kind,
    e.goal_id ?? null,
    e.thread_id ?? null,
    e.action_id ?? null,
    e.fact_key ?? null,
    e.before_json ?? null,
    e.after_json ?? null,
    capChars(e.summary_line, 500),
    e.verbatim_quote ?? null,
    e.idempotency_key,
  );
  return Number(r.lastInsertRowid);
}

function rollDeltaIntoThread(
  db: Database.Database,
  threadId: string,
  deltaLine: string,
  rev: number,
  nowIso: string,
): void {
  const thread = db.prepare('SELECT * FROM ops_threads WHERE thread_id = ?').get(threadId) as OpsThreadRow | undefined;
  if (!thread) return;
  const existingDeltas = parseStringArrayJson(thread.recent_deltas_json, undefined);
  const nextDeltas = [...existingDeltas, capChars(deltaLine, 180)].slice(-MAX_RECENT_DELTAS);
  const nextStory = buildStorySoFar(thread.anchor_sentence, nextDeltas, thread.hold_rule);
  db.prepare(`
    UPDATE ops_threads
    SET recent_deltas_json = ?, story_so_far = ?, rev = ?, updated_at = ?
    WHERE thread_id = ?
  `).run(JSON.stringify(nextDeltas), nextStory, rev, nowIso, threadId);
}

function completeActionRowInTx(
  db: Database.Database,
  existing: OpsActionRow,
  status: 'done' | 'dropped',
  outcomeSummary: string,
  rev: number,
  nowIso: string,
  actor: string,
  surface: string,
  idemKey: string,
  verbatimQuote?: string | null,
): void {
  db.prepare(`
    UPDATE ops_actions
    SET status = ?, completed_at = ?, outcome_summary = ?,
        lease_holder = NULL, lease_expires_at = NULL,
        rev = ?, updated_at = ?
    WHERE action_id = ?
  `).run(status, nowIso, outcomeSummary, rev, nowIso, existing.action_id);

  const datePrefix = nowIso.slice(0, 10);
  rollDeltaIntoThread(db, existing.thread_id, `[${datePrefix}] ${outcomeSummary}`, rev, nowIso);

  const after = db.prepare('SELECT * FROM ops_actions WHERE action_id = ?').get(existing.action_id) as OpsActionRow;
  recordOpsEvent(db, {
    rev,
    occurred_at: nowIso,
    actor,
    surface,
    event_kind: status === 'done' ? 'action_completed' : 'action_dropped',
    thread_id: existing.thread_id,
    action_id: existing.action_id,
    before_json: JSON.stringify(existing),
    after_json: JSON.stringify(after),
    summary_line: `${status === 'done' ? 'Completed' : 'Dropped'} action ${existing.action_id}: ${outcomeSummary}`,
    verbatim_quote: verbatimQuote ?? null,
    idempotency_key: idemKey,
  });
}

export function isBatchDuplicate(db: Database.Database, idempotencyKey: string): boolean {
  if (!idempotencyKey) return false;
  const hit = db.prepare(
    'SELECT 1 FROM ops_events WHERE idempotency_key = ? OR idempotency_key = ? LIMIT 1',
  ).get(idempotencyKey, `${idempotencyKey}:0`);
  return hit !== undefined;
}

/**
 * Executes a batch of OpsMutations atomically in a single SQLite transaction.
 */
export function applyMemoryBatch(
  db: Database.Database,
  req: MemoryBatchRequest,
  nowIso: string,
): MemoryBatchResult {
  const actor = (req.actor ?? 'system').trim() || 'system';
  const surface = (req.surface ?? 'spine_api').trim() || 'spine_api';
  const idemBase = (req.idempotency_key ?? '').trim();
  if (!idemBase) {
    throw new Error('idempotency_key is required');
  }
  if (!Array.isArray(req.mutations)) {
    throw new Error('mutations must be an array');
  }

  if (isBatchDuplicate(db, idemBase)) {
    return {
      ok: true,
      duplicate: true,
      rev: getCurrentRev(db),
      applied: 0,
      overrides: [],
      conflicts: [],
      briefing_markdown: compileWorkingMemory(db, nowIso).markdown,
      spine_event_ids: [],
    };
  }

  const overrides: FactOverrideNotice[] = [];
  const conflicts: MemoryConflictNotice[] = [];
  const spineEventIds: number[] = [];
  let applied = 0;

  const runTx = db.transaction(() => {
    if (req.mutations.length === 0) {
      return getCurrentRev(db);
    }

    const rev = nextRev(db);

    for (let idx = 0; idx < req.mutations.length; idx++) {
      const rawMut = req.mutations[idx];
      if (!isPlainObject(rawMut) || typeof rawMut.op !== 'string') {
        throw new Error(`mutations[${idx}].op must be a string`);
      }
      const op = rawMut.op as OpsMutationOp;
      if (!OPS_MUTATION_OPS.includes(op)) {
        throw new Error(`mutations[${idx}]: unknown op '${String(rawMut.op)}'`);
      }
      const itemIdem = `${idemBase}:${idx}`;

      if (op === 'upsert_goal') {
        const m = unwrapMutation(rawMut, 'goal');
        const goalId = typeof m.goal_id === 'string' ? m.goal_id.trim() : '';
        if (!goalId) throw new Error(`mutations[${idx}]: goal_id is required`);
        const existing = db.prepare('SELECT * FROM ops_goals WHERE goal_id = ?').get(goalId) as OpsGoalRow | undefined;

        const kindRaw = typeof m.kind === 'string' ? m.kind : (existing?.kind ?? 'initiative');
        if (!(GOAL_KINDS as readonly string[]).includes(kindRaw)) {
          throw new Error(`mutations[${idx}]: invalid goal kind '${kindRaw}'`);
        }
        const statusRaw = typeof m.status === 'string' ? m.status : (existing?.status ?? 'active');
        if (!(GOAL_STATUSES as readonly string[]).includes(statusRaw)) {
          throw new Error(`mutations[${idx}]: invalid goal status '${statusRaw}'`);
        }
        const title = typeof m.title === 'string' && m.title.trim() ? m.title.trim() : (existing?.title ?? goalId);
        const targetMetric = typeof m.target_metric === 'string' ? m.target_metric : (existing?.target_metric ?? '');
        const annualImpact = typeof m.annual_impact_usd === 'number' && Number.isFinite(m.annual_impact_usd)
          ? m.annual_impact_usd
          : (existing?.annual_impact_usd ?? 0);
        const cfoGate = m.cfo_gate !== undefined
          ? (typeof m.cfo_gate === 'string' ? m.cfo_gate : null)
          : (existing?.cfo_gate ?? null);
        const ownerSeat = typeof m.owner_seat === 'string' && m.owner_seat.trim()
          ? m.owner_seat.trim()
          : (existing?.owner_seat ?? 'cfo');
        const brandId = typeof m.brand_id === 'string' && m.brand_id.trim()
          ? m.brand_id.trim()
          : (existing?.brand_id ?? 'all');
        const parentGoalId = m.parent_goal_id !== undefined
          ? (typeof m.parent_goal_id === 'string' ? m.parent_goal_id : null)
          : (existing?.parent_goal_id ?? null);
        const deadline = m.deadline !== undefined
          ? (typeof m.deadline === 'string' ? m.deadline : null)
          : (existing?.deadline ?? null);

        let priorityWeight = typeof m.priority_weight === 'number' && Number.isFinite(m.priority_weight)
          ? m.priority_weight
          : (existing?.priority_weight ?? 1.0);
        if (statusRaw === 'paused') {
          priorityWeight = 0;
        } else if (statusRaw === 'active' && existing?.status === 'paused' && priorityWeight === 0) {
          priorityWeight = 1.0;
        }

        db.prepare(`
          INSERT INTO ops_goals (
            goal_id, parent_goal_id, kind, title, target_metric, annual_impact_usd,
            cfo_gate, owner_seat, brand_id, status, priority_weight, deadline, rev, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(goal_id) DO UPDATE SET
            parent_goal_id = excluded.parent_goal_id,
            kind = excluded.kind,
            title = excluded.title,
            target_metric = excluded.target_metric,
            annual_impact_usd = excluded.annual_impact_usd,
            cfo_gate = excluded.cfo_gate,
            owner_seat = excluded.owner_seat,
            brand_id = excluded.brand_id,
            status = excluded.status,
            priority_weight = excluded.priority_weight,
            deadline = excluded.deadline,
            rev = excluded.rev,
            updated_at = excluded.updated_at
        `).run(
          goalId, parentGoalId, kindRaw as GoalKind, title, targetMetric, annualImpact,
          cfoGate, ownerSeat, brandId, statusRaw as GoalStatus, priorityWeight, deadline, rev, nowIso,
        );

        // Cascading goal pause: active child threads -> on_hold, ready/waiting child actions -> dropped
        if (statusRaw === 'paused') {
          db.prepare(`
            UPDATE ops_threads
            SET status = 'on_hold', rev = ?, updated_at = ?
            WHERE goal_id = ? AND status = 'active'
          `).run(rev, nowIso, goalId);

          db.prepare(`
            UPDATE ops_actions
            SET status = 'dropped',
                completed_at = ?,
                outcome_summary = 'Parent goal paused',
                lease_holder = NULL,
                lease_expires_at = NULL,
                rev = ?,
                updated_at = ?
            WHERE thread_id IN (SELECT thread_id FROM ops_threads WHERE goal_id = ?)
              AND status IN ('ready', 'waiting')
          `).run(nowIso, rev, nowIso, goalId);
        } else if (statusRaw === 'active' && existing?.status === 'paused') {
          db.prepare(`
            UPDATE ops_threads
            SET status = 'active', rev = ?, updated_at = ?
            WHERE goal_id = ? AND status = 'on_hold' AND (hold_rule IS NULL OR TRIM(hold_rule) = '')
          `).run(rev, nowIso, goalId);
        }

        const after = db.prepare('SELECT * FROM ops_goals WHERE goal_id = ?').get(goalId) as OpsGoalRow;
        recordOpsEvent(db, {
          rev,
          occurred_at: nowIso,
          actor,
          surface,
          event_kind: existing ? 'goal_updated' : 'goal_created',
          goal_id: goalId,
          before_json: existing ? JSON.stringify(existing) : null,
          after_json: JSON.stringify(after),
          summary_line: `${existing ? 'Updated' : 'Created'} goal ${goalId} (${statusRaw}): ${title}`,
          verbatim_quote: typeof m.verbatim_quote === 'string' ? m.verbatim_quote : null,
          idempotency_key: itemIdem,
        });
        applied++;
        continue;
      }

      if (op === 'upsert_thread') {
        const m = unwrapMutation(rawMut, 'thread');
        const threadId = typeof m.thread_id === 'string' ? m.thread_id.trim() : '';
        if (!threadId) throw new Error(`mutations[${idx}]: thread_id is required`);
        const existing = db.prepare('SELECT * FROM ops_threads WHERE thread_id = ?').get(threadId) as OpsThreadRow | undefined;

        const goalId = typeof m.goal_id === 'string' && m.goal_id.trim()
          ? m.goal_id.trim()
          : (existing?.goal_id ?? 'goal:2027-profit-500k');
        const title = typeof m.title === 'string' && m.title.trim() ? m.title.trim() : (existing?.title ?? threadId);
        const brandId = typeof m.brand_id === 'string' && m.brand_id.trim() ? m.brand_id.trim() : (existing?.brand_id ?? 'all');
        const ownerSeat = typeof m.owner_seat === 'string' && m.owner_seat.trim() ? m.owner_seat.trim() : (existing?.owner_seat ?? 'coo');
        const stage = typeof m.stage === 'string' && m.stage.trim() ? m.stage.trim() : (existing?.stage ?? 'active');
        const statusRaw = typeof m.status === 'string' ? m.status : (existing?.status ?? 'active');
        if (!(THREAD_STATUSES as readonly string[]).includes(statusRaw)) {
          throw new Error(`mutations[${idx}]: invalid thread status '${statusRaw}'`);
        }
        const holdRule = m.hold_rule !== undefined
          ? (typeof m.hold_rule === 'string' && m.hold_rule.trim() ? m.hold_rule.trim() : null)
          : (existing?.hold_rule ?? null);
        const anchorSentence = typeof m.anchor_sentence === 'string' && m.anchor_sentence.trim()
          ? m.anchor_sentence.trim()
          : (existing?.anchor_sentence ?? title);

        const deltas = (m.recent_deltas !== undefined || m.recent_deltas_json !== undefined)
          ? parseStringArrayJson(m.recent_deltas_json, m.recent_deltas).slice(-MAX_RECENT_DELTAS)
          : parseStringArrayJson(existing?.recent_deltas_json, undefined).slice(-MAX_RECENT_DELTAS);

        const externalRefs = capExternalRefs(
          (m.external_refs !== undefined || m.external_refs_json !== undefined)
            ? parseStringArrayJson(m.external_refs_json, m.external_refs)
            : parseStringArrayJson(existing?.external_refs_json, undefined),
          MAX_THREAD_EXTERNAL_REFS,
        );

        const storySoFar = typeof m.story_so_far === 'string' && m.story_so_far.trim() && m.recent_deltas === undefined && m.recent_deltas_json === undefined
          ? capChars(m.story_so_far, STORY_SO_FAR_MAX)
          : buildStorySoFar(anchorSentence, deltas, holdRule);

        const impactUsd = typeof m.impact_usd === 'number' && Number.isFinite(m.impact_usd)
          ? m.impact_usd
          : (existing?.impact_usd ?? 0);
        const reviewAfter = typeof m.review_after === 'string' && m.review_after.trim()
          ? m.review_after.trim()
          : (existing?.review_after ?? addDaysIso(nowIso, 14));
        const resolvedAt = statusRaw === 'resolved'
          ? (typeof m.resolved_at === 'string' ? m.resolved_at : (existing?.resolved_at ?? nowIso))
          : (m.resolved_at === null ? null : (statusRaw === 'active' ? null : (existing?.resolved_at ?? null)));

        db.prepare(`
          INSERT INTO ops_threads (
            thread_id, goal_id, title, brand_id, owner_seat, stage, status, hold_rule,
            anchor_sentence, recent_deltas_json, story_so_far, external_refs_json,
            impact_usd, review_after, resolved_at, rev, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET
            goal_id = excluded.goal_id,
            title = excluded.title,
            brand_id = excluded.brand_id,
            owner_seat = excluded.owner_seat,
            stage = excluded.stage,
            status = excluded.status,
            hold_rule = excluded.hold_rule,
            anchor_sentence = excluded.anchor_sentence,
            recent_deltas_json = excluded.recent_deltas_json,
            story_so_far = excluded.story_so_far,
            external_refs_json = excluded.external_refs_json,
            impact_usd = excluded.impact_usd,
            review_after = excluded.review_after,
            resolved_at = excluded.resolved_at,
            rev = excluded.rev,
            updated_at = excluded.updated_at
        `).run(
          threadId, goalId, title, brandId, ownerSeat, stage, statusRaw as ThreadStatus, holdRule,
          anchorSentence, JSON.stringify(deltas), storySoFar, JSON.stringify(externalRefs),
          impactUsd, reviewAfter, resolvedAt, rev, nowIso,
        );

        const after = db.prepare('SELECT * FROM ops_threads WHERE thread_id = ?').get(threadId) as OpsThreadRow;
        recordOpsEvent(db, {
          rev,
          occurred_at: nowIso,
          actor,
          surface,
          event_kind: existing ? 'thread_updated' : 'thread_created',
          goal_id: goalId,
          thread_id: threadId,
          before_json: existing ? JSON.stringify(existing) : null,
          after_json: JSON.stringify(after),
          summary_line: `${existing ? 'Updated' : 'Created'} thread ${threadId} (${statusRaw}): ${title}`,
          verbatim_quote: typeof m.verbatim_quote === 'string' ? m.verbatim_quote : null,
          idempotency_key: itemIdem,
        });
        applied++;
        continue;
      }

      if (op === 'upsert_action') {
        const m = unwrapMutation(rawMut, 'action');
        const requestedId = typeof m.action_id === 'string' ? m.action_id.trim() : '';
        const dedupeKey = typeof m.dedupe_key === 'string' && m.dedupe_key.trim() ? m.dedupe_key.trim() : null;
        if (!requestedId && !dedupeKey) {
          throw new Error(`mutations[${idx}]: action_id or dedupe_key is required`);
        }

        const statusRaw = typeof m.status === 'string' ? m.status : undefined;
        if (statusRaw !== undefined && !(ACTION_STATUSES as readonly string[]).includes(statusRaw)) {
          throw new Error(`mutations[${idx}]: invalid action status '${statusRaw}'`);
        }
        const isClosedStatus = statusRaw === 'done' || statusRaw === 'dropped';

        // If an open row with the same dedupe_key already exists, merge into that existing open row!
        let existing: OpsActionRow | undefined;
        if (dedupeKey && !isClosedStatus) {
          existing = db.prepare(
            "SELECT * FROM ops_actions WHERE dedupe_key = ? AND status NOT IN ('done','dropped') LIMIT 1",
          ).get(dedupeKey) as OpsActionRow | undefined;
        }
        if (!existing && requestedId) {
          existing = db.prepare('SELECT * FROM ops_actions WHERE action_id = ?').get(requestedId) as OpsActionRow | undefined;
        }

        const actionId = existing?.action_id ?? (requestedId || `act:${dedupeKey}`);
        const threadId = typeof m.thread_id === 'string' && m.thread_id.trim()
          ? m.thread_id.trim()
          : (existing?.thread_id ?? 'thread:general');
        const what = typeof m.what === 'string' && m.what.trim() ? m.what.trim() : (existing?.what ?? actionId);
        const whyImportant = typeof m.why_important === 'string'
          ? m.why_important.trim()
          : (existing?.why_important ?? '');
        const impactUsd = typeof m.impact_usd === 'number' && Number.isFinite(m.impact_usd)
          ? m.impact_usd
          : (existing?.impact_usd ?? 0);
        const ownerType = typeof m.owner_type === 'string' && m.owner_type.trim()
          ? m.owner_type.trim()
          : (existing?.owner_type ?? 'ai');
        const finalStatus = (statusRaw ?? existing?.status ?? 'ready') as ActionStatus;
        const finalDedupeKey = m.dedupe_key !== undefined ? dedupeKey : (existing?.dedupe_key ?? null);
        const resolvesOnFactKey = m.resolves_on_fact_key !== undefined
          ? (typeof m.resolves_on_fact_key === 'string' && m.resolves_on_fact_key.trim() ? m.resolves_on_fact_key.trim() : null)
          : (existing?.resolves_on_fact_key ?? null);
        const dependsOnActionId = m.depends_on_action_id !== undefined
          ? (typeof m.depends_on_action_id === 'string' && m.depends_on_action_id.trim() ? m.depends_on_action_id.trim() : null)
          : (existing?.depends_on_action_id ?? null);
        const attempts = typeof m.attempts === 'number' && Number.isInteger(m.attempts) && m.attempts >= 0
          ? m.attempts
          : (existing?.attempts ?? 0);
        const leaseHolder = m.lease_holder !== undefined
          ? (typeof m.lease_holder === 'string' ? m.lease_holder : null)
          : (existing?.lease_holder ?? null);
        const leaseExpiresAt = m.lease_expires_at !== undefined
          ? (typeof m.lease_expires_at === 'string' ? m.lease_expires_at : null)
          : (existing?.lease_expires_at ?? null);
        const createdAt = typeof m.created_at === 'string' && m.created_at.trim()
          ? m.created_at.trim()
          : (existing?.created_at ?? nowIso);
        const dueAt = m.due_at !== undefined
          ? (typeof m.due_at === 'string' ? m.due_at : null)
          : (existing?.due_at ?? null);
        const nextCheckAt = typeof m.next_check_at === 'string' && m.next_check_at.trim()
          ? m.next_check_at.trim()
          : (existing?.next_check_at ?? dueAt ?? addDaysIso(nowIso, 1));
        const completedAt = (finalStatus === 'done' || finalStatus === 'dropped')
          ? (typeof m.completed_at === 'string' ? m.completed_at : (existing?.completed_at ?? nowIso))
          : (m.completed_at === null ? null : (existing?.completed_at ?? null));
        const outcomeSummary = m.outcome_summary !== undefined
          ? (typeof m.outcome_summary === 'string' ? m.outcome_summary : null)
          : (existing?.outcome_summary ?? null);
        const sourceRef = typeof m.source_ref === 'string' && m.source_ref.trim()
          ? m.source_ref.trim()
          : (existing?.source_ref ?? surface);

        db.prepare(`
          INSERT INTO ops_actions (
            action_id, thread_id, what, why_important, impact_usd, owner_type, status,
            dedupe_key, resolves_on_fact_key, depends_on_action_id, attempts,
            lease_holder, lease_expires_at, created_at, due_at, next_check_at,
            completed_at, outcome_summary, source_ref, rev, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(action_id) DO UPDATE SET
            thread_id = excluded.thread_id,
            what = excluded.what,
            why_important = excluded.why_important,
            impact_usd = excluded.impact_usd,
            owner_type = excluded.owner_type,
            status = excluded.status,
            dedupe_key = excluded.dedupe_key,
            resolves_on_fact_key = excluded.resolves_on_fact_key,
            depends_on_action_id = excluded.depends_on_action_id,
            attempts = excluded.attempts,
            lease_holder = excluded.lease_holder,
            lease_expires_at = excluded.lease_expires_at,
            created_at = excluded.created_at,
            due_at = excluded.due_at,
            next_check_at = excluded.next_check_at,
            completed_at = excluded.completed_at,
            outcome_summary = excluded.outcome_summary,
            source_ref = excluded.source_ref,
            rev = excluded.rev,
            updated_at = excluded.updated_at
        `).run(
          actionId, threadId, what, whyImportant, impactUsd, ownerType, finalStatus,
          finalDedupeKey, resolvesOnFactKey, dependsOnActionId, attempts,
          leaseHolder, leaseExpiresAt, createdAt, dueAt, nextCheckAt,
          completedAt, outcomeSummary, sourceRef, rev, nowIso,
        );

        const after = db.prepare('SELECT * FROM ops_actions WHERE action_id = ?').get(actionId) as OpsActionRow;
        recordOpsEvent(db, {
          rev,
          occurred_at: nowIso,
          actor,
          surface,
          event_kind: existing ? 'action_merged' : 'action_created',
          thread_id: threadId,
          action_id: actionId,
          before_json: existing ? JSON.stringify(existing) : null,
          after_json: JSON.stringify(after),
          summary_line: `${existing ? 'Merged' : 'Created'} action ${actionId} (${finalStatus}): ${what}`,
          idempotency_key: itemIdem,
        });
        applied++;
        continue;
      }

      if (op === 'complete_action') {
        const m = unwrapMutation(rawMut, 'action');
        const actionId = typeof m.action_id === 'string' ? m.action_id.trim() : '';
        const dedupeKey = typeof m.dedupe_key === 'string' ? m.dedupe_key.trim() : '';
        let existing: OpsActionRow | undefined;
        if (actionId) {
          existing = db.prepare('SELECT * FROM ops_actions WHERE action_id = ?').get(actionId) as OpsActionRow | undefined;
        }
        if (!existing && (dedupeKey || actionId)) {
          const key = dedupeKey || actionId;
          existing = db.prepare(
            "SELECT * FROM ops_actions WHERE dedupe_key = ? AND status NOT IN ('done','dropped') LIMIT 1",
          ).get(key) as OpsActionRow | undefined;
        }
        if (!existing) {
          conflicts.push({
            kind: 'not_found',
            action_id: actionId || dedupeKey,
            attempted_by: actor,
            message: `Action '${actionId || dedupeKey}' not found`,
          });
          continue;
        }

        const statusRaw = m.status === 'dropped' ? 'dropped' : 'done';
        const outcomeSummary = typeof m.outcome_summary === 'string' && m.outcome_summary.trim()
          ? m.outcome_summary.trim()
          : (statusRaw === 'done' ? 'Completed' : 'Dropped');

        completeActionRowInTx(
          db, existing, statusRaw, outcomeSummary, rev, nowIso, actor, surface, itemIdem,
          typeof m.verbatim_quote === 'string' ? m.verbatim_quote : null,
        );
        applied++;
        continue;
      }

      if (op === 'lease_action') {
        const m = unwrapMutation(rawMut, 'action');
        const actionId = typeof m.action_id === 'string' ? m.action_id.trim() : '';
        if (!actionId) throw new Error(`mutations[${idx}]: action_id is required`);
        const existing = db.prepare('SELECT * FROM ops_actions WHERE action_id = ?').get(actionId) as OpsActionRow | undefined;
        if (!existing) {
          conflicts.push({
            kind: 'not_found',
            action_id: actionId,
            attempted_by: actor,
            message: `Action '${actionId}' not found`,
          });
          continue;
        }

        const holder = typeof m.lease_holder === 'string' && m.lease_holder.trim() ? m.lease_holder.trim() : actor;
        const ttlSeconds = typeof m.ttl_seconds === 'number' && m.ttl_seconds > 0 ? m.ttl_seconds : 900;
        const leaseExpiresAt = typeof m.lease_expires_at === 'string' && m.lease_expires_at.trim()
          ? m.lease_expires_at.trim()
          : addSecondsIso(nowIso, ttlSeconds);

        const activeOtherLease = existing.lease_holder !== null
          && existing.lease_holder !== holder
          && existing.lease_expires_at !== null
          && existing.lease_expires_at > nowIso;

        if (activeOtherLease || existing.status === 'done' || existing.status === 'dropped' || existing.status === 'quarantined') {
          conflicts.push({
            kind: 'lease_busy',
            action_id: actionId,
            attempted_by: holder,
            lease_holder: existing.lease_holder ?? undefined,
            lease_expires_at: existing.lease_expires_at ?? undefined,
            message: activeOtherLease
              ? `Action '${actionId}' is currently leased by '${existing.lease_holder}' until ${existing.lease_expires_at}`
              : `Action '${actionId}' cannot be leased in status '${existing.status}'`,
          });
          continue;
        }

        const isRenewal = existing.lease_holder === holder && existing.status === 'in_progress' && (existing.lease_expires_at ?? '') > nowIso;
        const nextAttempts = isRenewal ? existing.attempts : existing.attempts + 1;

        db.prepare(`
          UPDATE ops_actions
          SET status = 'in_progress', lease_holder = ?, lease_expires_at = ?, attempts = ?, rev = ?, updated_at = ?
          WHERE action_id = ?
        `).run(holder, leaseExpiresAt, nextAttempts, rev, nowIso, actionId);

        const after = db.prepare('SELECT * FROM ops_actions WHERE action_id = ?').get(actionId) as OpsActionRow;
        recordOpsEvent(db, {
          rev,
          occurred_at: nowIso,
          actor,
          surface,
          event_kind: 'action_leased',
          thread_id: existing.thread_id,
          action_id: actionId,
          before_json: JSON.stringify(existing),
          after_json: JSON.stringify(after),
          summary_line: `Leased action ${actionId} to ${holder} until ${leaseExpiresAt}`,
          idempotency_key: itemIdem,
        });
        applied++;
        continue;
      }

      if (op === 'upsert_fact') {
        const m = unwrapMutation(rawMut, 'fact');
        const factKey = typeof m.fact_key === 'string' ? m.fact_key.trim() : '';
        if (!factKey) throw new Error(`mutations[${idx}]: fact_key is required`);
        const existing = db.prepare('SELECT * FROM ops_facts WHERE fact_key = ?').get(factKey) as OpsFactRow | undefined;

        const categoryRaw = typeof m.category === 'string' ? m.category : (existing?.category ?? 'decision');
        if (!(FACT_CATEGORIES as readonly string[]).includes(categoryRaw)) {
          throw new Error(`mutations[${idx}]: invalid fact category '${categoryRaw}'`);
        }
        const category = categoryRaw as FactCategory;

        const rawTier = typeof m.authority_tier === 'string'
          ? m.authority_tier
          : (actor === 'robert' ? 'robert_direct' : (existing?.authority_tier ?? 'agent_inferred'));
        if (!(AUTHORITY_TIERS as readonly string[]).includes(rawTier)) {
          throw new Error(`mutations[${idx}]: invalid authority_tier '${rawTier}'`);
        }
        const authorityTier = clampAuthorityTier(rawTier as AuthorityTier, req.max_authority_tier);

        const valueJson = typeof m.value_json === 'string'
          ? m.value_json
          : JSON.stringify(m.value !== undefined ? m.value : (m.value_display ?? null));
        const valueDisplay = typeof m.value_display === 'string' && m.value_display.trim()
          ? m.value_display.trim()
          : (m.value !== undefined ? String(m.value) : valueJson);

        // Authority Shield: non-Robert actor cannot overwrite an active robert_direct shielded fact
        if (
          existing
          && existing.valid_until === null
          && existing.authority_tier === 'robert_direct'
          && SHIELDED_FACT_CATEGORIES.has(existing.category)
          && actor !== 'robert'
        ) {
          recordOpsEvent(db, {
            rev,
            occurred_at: nowIso,
            actor,
            surface,
            event_kind: 'fact_conflict_refused',
            fact_key: factKey,
            thread_id: existing.thread_id,
            before_json: JSON.stringify(existing),
            after_json: JSON.stringify({ attempted_value_display: valueDisplay, attempted_tier: authorityTier, actor }),
            summary_line: `Authority shield refused overwrite of robert_direct fact '${factKey}' by '${actor}'`,
            verbatim_quote: typeof m.verbatim_quote === 'string' ? m.verbatim_quote : null,
            idempotency_key: itemIdem,
          });
          conflicts.push({
            kind: 'authority_shield',
            fact_key: factKey,
            existing_tier: existing.authority_tier,
            existing_display: existing.value_display,
            attempted_by: actor,
            attempted_display: valueDisplay,
            message: `Authority shield: '${actor}' cannot overwrite robert_direct ${existing.category} '${factKey}'`,
          });
          continue;
        }

        const unit = m.unit !== undefined ? (typeof m.unit === 'string' ? m.unit : null) : (existing?.unit ?? null);
        const source = typeof m.source === 'string' && m.source.trim() ? m.source.trim() : surface;
        const verbatimQuote = m.verbatim_quote !== undefined
          ? (typeof m.verbatim_quote === 'string' ? m.verbatim_quote : null)
          : null;
        const threadId = m.thread_id !== undefined
          ? (typeof m.thread_id === 'string' ? m.thread_id : null)
          : (existing?.thread_id ?? null);
        const pinnedTier0 = m.pinned_tier0 !== undefined
          ? (m.pinned_tier0 === 1 || m.pinned_tier0 === true ? 1 : 0)
          : (existing?.pinned_tier0 ?? 0);
        const verifiedAt = typeof m.verified_at === 'string' && m.verified_at.trim() ? m.verified_at.trim() : nowIso;
        const validFrom = typeof m.valid_from === 'string' && m.valid_from.trim() ? m.valid_from.trim() : nowIso;
        const ttlDays = typeof m.ttl_days === 'number' && m.ttl_days > 0 ? m.ttl_days : defaultTtlDaysForCategory(category);
        const reviewAfter = typeof m.review_after === 'string' && m.review_after.trim()
          ? m.review_after.trim()
          : addDaysIso(nowIso, ttlDays);
        const verifyHint = m.verify_hint !== undefined
          ? (typeof m.verify_hint === 'string' ? m.verify_hint : null)
          : (existing?.verify_hint ?? null);

        const nextRow: OpsFactRow = {
          fact_key: factKey,
          category,
          value_json: valueJson,
          value_display: valueDisplay,
          unit,
          authority_tier: authorityTier,
          source,
          verbatim_quote: verbatimQuote,
          thread_id: threadId,
          pinned_tier0: pinnedTier0,
          verified_at: verifiedAt,
          valid_from: validFrom,
          valid_until: null,
          review_after: reviewAfter,
          quarantined_at: null,
          quarantine_reason: null,
          verify_hint: verifyHint,
          rev,
          updated_at: nowIso,
        };

        const eventId = recordOpsEvent(db, {
          rev,
          occurred_at: nowIso,
          actor,
          surface,
          event_kind: existing ? 'fact_superseded' : 'fact_created',
          fact_key: factKey,
          thread_id: threadId,
          before_json: existing ? JSON.stringify(existing) : null,
          after_json: JSON.stringify(nextRow),
          summary_line: `${existing ? 'Updated' : 'Recorded'} fact ${factKey}: ${valueDisplay}`,
          verbatim_quote: verbatimQuote,
          idempotency_key: itemIdem,
        });

        // Copy prior active row to ops_fact_versions before overwriting PK
        if (existing && existing.valid_until === null) {
          db.prepare(`
            INSERT INTO ops_fact_versions (
              fact_key, category, value_json, value_display, authority_tier,
              source, verbatim_quote, verified_at, valid_from, valid_until, superseded_by_event_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            existing.fact_key,
            existing.category,
            existing.value_json,
            existing.value_display,
            existing.authority_tier,
            existing.source,
            existing.verbatim_quote,
            existing.verified_at,
            existing.valid_from,
            nowIso,
            eventId,
          );
          if (existing.value_display !== valueDisplay || existing.value_json !== valueJson) {
            overrides.push({
              fact_key: factKey,
              old_display: existing.value_display,
              new_display: valueDisplay,
            });
          }
        }

        db.prepare(`
          INSERT INTO ops_facts (
            fact_key, category, value_json, value_display, unit, authority_tier, source,
            verbatim_quote, thread_id, pinned_tier0, verified_at, valid_from, valid_until,
            review_after, quarantined_at, quarantine_reason, verify_hint, rev, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(fact_key) DO UPDATE SET
            category = excluded.category,
            value_json = excluded.value_json,
            value_display = excluded.value_display,
            unit = excluded.unit,
            authority_tier = excluded.authority_tier,
            source = excluded.source,
            verbatim_quote = excluded.verbatim_quote,
            thread_id = excluded.thread_id,
            pinned_tier0 = excluded.pinned_tier0,
            verified_at = excluded.verified_at,
            valid_from = excluded.valid_from,
            valid_until = NULL,
            review_after = excluded.review_after,
            quarantined_at = NULL,
            quarantine_reason = NULL,
            verify_hint = excluded.verify_hint,
            rev = excluded.rev,
            updated_at = excluded.updated_at
        `).run(
          nextRow.fact_key, nextRow.category, nextRow.value_json, nextRow.value_display,
          nextRow.unit, nextRow.authority_tier, nextRow.source, nextRow.verbatim_quote,
          nextRow.thread_id, nextRow.pinned_tier0, nextRow.verified_at, nextRow.valid_from,
          nextRow.valid_until, nextRow.review_after, nextRow.quarantined_at,
          nextRow.quarantine_reason, nextRow.verify_hint, nextRow.rev, nextRow.updated_at,
        );

        // Auto-close open ops_actions waiting on resolves_on_fact_key = fact_key
        const waitingActions = db.prepare(
          "SELECT * FROM ops_actions WHERE resolves_on_fact_key = ? AND status NOT IN ('done','dropped')",
        ).all(factKey) as OpsActionRow[];
        for (let wIdx = 0; wIdx < waitingActions.length; wIdx++) {
          const wa = waitingActions[wIdx]!;
          completeActionRowInTx(
            db,
            wa,
            'done',
            `Resolved by fact ${factKey}: ${valueDisplay}`,
            rev,
            nowIso,
            actor,
            surface,
            `${itemIdem}:autoresolve:${wIdx}`,
          );
        }

        applied++;
        continue;
      }

      if (op === 'verify_fact') {
        const m = unwrapMutation(rawMut, 'fact');
        const factKey = typeof m.fact_key === 'string' ? m.fact_key.trim() : '';
        if (!factKey) throw new Error(`mutations[${idx}]: fact_key is required`);
        const existing = db.prepare('SELECT * FROM ops_facts WHERE fact_key = ?').get(factKey) as OpsFactRow | undefined;
        if (!existing) {
          conflicts.push({
            kind: 'not_found',
            fact_key: factKey,
            attempted_by: actor,
            message: `Fact '${factKey}' not found`,
          });
          continue;
        }
        const ttlDays = typeof m.ttl_days === 'number' && m.ttl_days > 0
          ? m.ttl_days
          : defaultTtlDaysForCategory(existing.category);
        const reviewAfter = typeof m.review_after === 'string' && m.review_after.trim()
          ? m.review_after.trim()
          : addDaysIso(nowIso, ttlDays);

        db.prepare(`
          UPDATE ops_facts
          SET quarantined_at = NULL, quarantine_reason = NULL, verified_at = ?, review_after = ?, rev = ?, updated_at = ?
          WHERE fact_key = ?
        `).run(nowIso, reviewAfter, rev, nowIso, factKey);

        const after = db.prepare('SELECT * FROM ops_facts WHERE fact_key = ?').get(factKey) as OpsFactRow;
        recordOpsEvent(db, {
          rev,
          occurred_at: nowIso,
          actor,
          surface,
          event_kind: 'fact_verified',
          fact_key: factKey,
          thread_id: existing.thread_id,
          before_json: JSON.stringify(existing),
          after_json: JSON.stringify(after),
          summary_line: `Verified fact ${factKey} until ${reviewAfter}`,
          idempotency_key: itemIdem,
        });
        applied++;
        continue;
      }

      if (op === 'tombstone_fact') {
        const m = unwrapMutation(rawMut, 'fact');
        const factKey = typeof m.fact_key === 'string' ? m.fact_key.trim() : '';
        if (!factKey) throw new Error(`mutations[${idx}]: fact_key is required`);
        const existing = db.prepare('SELECT * FROM ops_facts WHERE fact_key = ?').get(factKey) as OpsFactRow | undefined;
        if (!existing) {
          conflicts.push({
            kind: 'not_found',
            fact_key: factKey,
            attempted_by: actor,
            message: `Fact '${factKey}' not found`,
          });
          continue;
        }

        db.prepare(`
          UPDATE ops_facts
          SET valid_until = ?, quarantined_at = NULL, quarantine_reason = NULL, rev = ?, updated_at = ?
          WHERE fact_key = ?
        `).run(nowIso, rev, nowIso, factKey);

        const after = db.prepare('SELECT * FROM ops_facts WHERE fact_key = ?').get(factKey) as OpsFactRow;
        const eventId = recordOpsEvent(db, {
          rev,
          occurred_at: nowIso,
          actor,
          surface,
          event_kind: 'fact_tombstoned',
          fact_key: factKey,
          thread_id: existing.thread_id,
          before_json: JSON.stringify(existing),
          after_json: JSON.stringify(after),
          summary_line: `Tombstoned fact ${factKey}`,
          idempotency_key: itemIdem,
        });
        if (existing.valid_until === null) {
          db.prepare(`
            INSERT INTO ops_fact_versions (
              fact_key, category, value_json, value_display, authority_tier,
              source, verbatim_quote, verified_at, valid_from, valid_until, superseded_by_event_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            existing.fact_key,
            existing.category,
            existing.value_json,
            existing.value_display,
            existing.authority_tier,
            existing.source,
            existing.verbatim_quote,
            existing.verified_at,
            existing.valid_from,
            nowIso,
            eventId,
          );
        }
        applied++;
        continue;
      }

      if (op === 'resolve_item') {
        const m = unwrapMutation(rawMut, 'resolution');
        const itemId = typeof m.item_id === 'string' ? m.item_id.trim() : '';
        if (!itemId) throw new Error(`mutations[${idx}]: item_id is required`);
        const existing = db.prepare('SELECT * FROM ops_resolutions WHERE item_id = ?').get(itemId) as OpsResolutionRow | undefined;

        const statusRaw = typeof m.status === 'string' ? m.status : (existing?.status ?? 'done');
        if (!(RESOLUTION_STATUSES as readonly string[]).includes(statusRaw)) {
          throw new Error(`mutations[${idx}]: invalid resolution status '${statusRaw}'`);
        }
        const status = statusRaw as ResolutionStatus;
        const aliases = (m.aliases !== undefined || m.aliases_json !== undefined)
          ? parseStringArrayJson(m.aliases_json, m.aliases)
          : parseStringArrayJson(existing?.aliases_json, undefined);
        const entityRef = m.entity_ref !== undefined
          ? (typeof m.entity_ref === 'string' && m.entity_ref.trim() ? m.entity_ref.trim() : null)
          : (existing?.entity_ref ?? null);
        const resolutionNote = typeof m.resolution_note === 'string' && m.resolution_note.trim()
          ? m.resolution_note.trim()
          : (existing?.resolution_note ?? `Marked ${status}`);
        const decidedAt = typeof m.decided_at === 'string' && m.decided_at.trim() ? m.decided_at.trim() : nowIso;
        const resolutionId = existing?.resolution_id
          ?? (typeof m.resolution_id === 'string' && m.resolution_id.trim() ? m.resolution_id.trim() : `res:${itemId}`);

        const shouldSyncChief = actor === 'robert' || m.sync_chief !== false;
        const syncedChiefAt = shouldSyncChief ? nowIso : (existing?.synced_chief_at ?? null);
        const syncedMiniAt = typeof m.synced_mini_at === 'string' ? m.synced_mini_at : (existing?.synced_mini_at ?? null);

        db.prepare(`
          INSERT INTO ops_resolutions (
            resolution_id, item_id, aliases_json, entity_ref, status, resolution_note,
            actor, decided_at, synced_chief_at, synced_mini_at, rev
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(item_id) DO UPDATE SET
            aliases_json = excluded.aliases_json,
            entity_ref = excluded.entity_ref,
            status = excluded.status,
            resolution_note = excluded.resolution_note,
            actor = excluded.actor,
            decided_at = excluded.decided_at,
            synced_chief_at = COALESCE(excluded.synced_chief_at, ops_resolutions.synced_chief_at),
            synced_mini_at = COALESCE(excluded.synced_mini_at, ops_resolutions.synced_mini_at),
            rev = excluded.rev
        `).run(
          resolutionId, itemId, JSON.stringify(aliases), entityRef, status, resolutionNote,
          actor, decidedAt, syncedChiefAt, syncedMiniAt, rev,
        );

        // Close matching open ops_actions by action_id, dedupe_key, or source_ref
        const matchKeys = Array.from(new Set([itemId, ...aliases, ...(entityRef ? [entityRef] : [])]));
        if (matchKeys.length > 0 && status !== 'on_hold') {
          const placeholders = matchKeys.map(() => '?').join(',');
          const matchedActions = db.prepare(`
            SELECT * FROM ops_actions
            WHERE status NOT IN ('done','dropped')
              AND (action_id IN (${placeholders}) OR dedupe_key IN (${placeholders}) OR source_ref IN (${placeholders}))
          `).all(...matchKeys, ...matchKeys, ...matchKeys) as OpsActionRow[];
          const actionStatus: 'done' | 'dropped' = status === 'done' ? 'done' : 'dropped';
          for (let aIdx = 0; aIdx < matchedActions.length; aIdx++) {
            completeActionRowInTx(
              db,
              matchedActions[aIdx]!,
              actionStatus,
              resolutionNote,
              rev,
              nowIso,
              actor,
              surface,
              `${itemIdem}:action:${aIdx}`,
            );
          }
        }

        // Queue terminal item_resolved event on grok_task_chief so Chief drops undead items permanently
        if (shouldSyncChief) {
          const evId = insertEvent(db, {
            source_hand: 'mcsecretary',
            brand_id: 'dearborn-denim',
            event_type: 'grok_task_chief',
            urgent: false,
            payload: {
              task_id: `item-resolved-${itemId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60)}-${rev}`,
              kind: 'item_resolved',
              terminal: true,
              expects_reply: false,
              notify: false,
              due: null,
              filed_by: 'mcsecretary',
              reply_type: null,
              args: {
                item_id: itemId,
                aliases,
                entity_ref: entityRef,
                status,
                resolution_note: resolutionNote,
                actor,
                decided_at: decidedAt,
                terminal: true,
                expects_reply: false,
              },
            },
          }, nowIso);
          spineEventIds.push(evId);
        }

        const after = db.prepare('SELECT * FROM ops_resolutions WHERE item_id = ?').get(itemId) as OpsResolutionRow;
        recordOpsEvent(db, {
          rev,
          occurred_at: nowIso,
          actor,
          surface,
          event_kind: 'item_resolved',
          before_json: existing ? JSON.stringify(existing) : null,
          after_json: JSON.stringify(after),
          summary_line: `Resolved item ${itemId} (${status}): ${resolutionNote}`,
          idempotency_key: itemIdem,
        });
        applied++;
        continue;
      }
    }

    return rev;
  });

  const finalRev = runTx();
  return {
    ok: true,
    duplicate: false,
    rev: finalRev,
    applied,
    overrides,
    conflicts,
    briefing_markdown: compileWorkingMemory(db, nowIso).markdown,
    spine_event_ids: spineEventIds,
  };
}

/** Convenience helper for single item resolution (e.g. from os_tick). */
export function resolveItem(
  db: Database.Database,
  input: {
    item_id: string;
    aliases?: string[];
    entity_ref?: string | null;
    status: ResolutionStatus;
    resolution_note: string;
    actor: string;
    surface: string;
    idempotency_key: string;
    sync_chief?: boolean;
  },
  nowIso: string,
): MemoryBatchResult {
  return applyMemoryBatch(db, {
    actor: input.actor,
    surface: input.surface,
    idempotency_key: input.idempotency_key,
    mutations: [{
      op: 'resolve_item',
      item_id: input.item_id,
      aliases: input.aliases ?? [],
      entity_ref: input.entity_ref ?? null,
      status: input.status,
      resolution_note: input.resolution_note,
      sync_chief: input.sync_chief,
    }],
  }, nowIso);
}

export interface MemoryChangesPayload {
  ok: true;
  rev: number;
  current_rev: number;
  since_rev: number;
  goals: OpsGoalRow[];
  threads: OpsThreadRow[];
  actions: OpsActionRow[];
  facts: OpsFactRow[];
  resolutions: OpsResolutionRow[];
  events: OpsEventRow[];
}

export function getMemoryChanges(db: Database.Database, sinceRev: number): MemoryChangesPayload {
  const rev = getCurrentRev(db);
  const goals = db.prepare('SELECT * FROM ops_goals WHERE rev > ? ORDER BY rev ASC, goal_id ASC').all(sinceRev) as OpsGoalRow[];
  const threads = db.prepare('SELECT * FROM ops_threads WHERE rev > ? ORDER BY rev ASC, thread_id ASC').all(sinceRev) as OpsThreadRow[];
  const actions = db.prepare('SELECT * FROM ops_actions WHERE rev > ? ORDER BY rev ASC, action_id ASC').all(sinceRev) as OpsActionRow[];
  const facts = db.prepare('SELECT * FROM ops_facts WHERE rev > ? ORDER BY rev ASC, fact_key ASC').all(sinceRev) as OpsFactRow[];
  const resolutions = db.prepare('SELECT * FROM ops_resolutions WHERE rev > ? ORDER BY rev ASC, resolution_id ASC').all(sinceRev) as OpsResolutionRow[];
  const events = db.prepare('SELECT * FROM ops_events WHERE rev > ? ORDER BY event_id ASC LIMIT 500').all(sinceRev) as OpsEventRow[];
  return {
    ok: true,
    rev,
    current_rev: rev,
    since_rev: sinceRev,
    goals,
    threads,
    actions,
    facts,
    resolutions,
    events,
  };
}

export interface MemoryRulesPayload {
  ok: true;
  rev: number;
  generated_at: string;
  holds: OpsFactRow[];
  authority_boundaries: OpsFactRow[];
  policies: OpsFactRow[];
  thread_holds: Array<{ thread_id: string; title: string; hold_rule: string; status: ThreadStatus }>;
  anti_echo_rules: readonly string[];
}

export function getMemoryRules(db: Database.Database, nowIso: string): MemoryRulesPayload {
  const rev = getCurrentRev(db);
  const activeFacts = db.prepare(`
    SELECT * FROM ops_facts
    WHERE valid_until IS NULL AND quarantined_at IS NULL
      AND category IN ('hold', 'authority', 'policy', 'rule', 'decision')
    ORDER BY pinned_tier0 DESC, fact_key ASC
  `).all() as OpsFactRow[];

  const holds = activeFacts.filter((f) => f.category === 'hold');
  const authority_boundaries = activeFacts.filter((f) => f.category === 'authority');
  const policies = activeFacts.filter((f) => f.category === 'policy' || f.category === 'rule' || f.category === 'decision');
  const thread_holds = db.prepare(`
    SELECT thread_id, title, hold_rule, status FROM ops_threads
    WHERE status NOT IN ('resolved', 'dropped') AND hold_rule IS NOT NULL AND TRIM(hold_rule) <> ''
    ORDER BY thread_id ASC
  `).all() as Array<{ thread_id: string; title: string; hold_rule: string; status: ThreadStatus }>;

  return {
    ok: true,
    rev,
    generated_at: nowIso,
    holds,
    authority_boundaries,
    policies,
    thread_holds,
    anti_echo_rules: CANONICAL_ANTI_ECHO_RULES,
  };
}

export interface MemoryContextPayload {
  ok: true;
  rev: number;
  q: string;
  goals: OpsGoalRow[];
  threads: OpsThreadRow[];
  actions: OpsActionRow[];
  facts: OpsFactRow[];
  resolutions: OpsResolutionRow[];
  summary_markdown: string;
}

const CONTEXT_STOPWORDS: ReadonlySet<string> = new Set([
  'po', 'pos', 'bol', 'bols', 'inv', 'invoice', 'invoices', 'wo', 'wos',
  'act', 'action', 'actions', 'thread', 'threads', 'goal', 'goals', 'init',
  'status', 'what', 'whats', 'where', 'when', 'who', 'how', 'why', 'which',
  'on', 'in', 'at', 'to', 'for', 'of', 'by', 'with', 'from', 'about', 'into', 'over', 'after', 'before',
  'and', 'or', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'has', 'have', 'had',
  'any', 'all', 'our', 'can', 'check', 'show', 'get', 'tell', 'update', 'latest', 'current', 'open',
]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses a natural-language or identifier query into strict token matchers:
 * - Consumes compound IDs (`PO 1053`, `PO1053`, `BOL 8842`, `INV-1730`, `Invoice #1730`, `#1730`, `LR-WO-...`, `thread:...`)
 *   as intact unit matchers before splitting free words, so `"PO 1053"` never leaks bare `"po"` to match `"pocket"`,
 *   `"poly-cotton"`, `"PO 1004"`, or `"policy:*"`.
 * - Filters prefix/query stopwords (`po`, `bol`, `inv`, `invoice`, `wo`, `status`, `on`, `and`, `for`, `the`, ...).
 * - Matches short <= 3-char tokens (`vf`, `ich`, `cst`, `aac`) and pure numbers on alphanumeric boundaries
 *   (`(?:^|[^a-z0-9])...(?:$|[^a-z0-9])`, treating `_`, `:`, `-` as boundaries).
 */
export function buildContextMatchers(rawQuery: string): Array<(haystack: string) => boolean> {
  const matchers: Array<(haystack: string) => boolean> = [];
  const seenKeys = new Set<string>();
  let remaining = rawQuery;

  const addRegex = (key: string, re: RegExp) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    matchers.push((hay) => re.test(hay));
  };

  // 1. Work orders like LR-WO-261214-001
  remaining = remaining.replace(/\b([a-z]{2,5}-wo-[a-z0-9-]+)\b/gi, (full) => {
    const low = full.toLowerCase();
    addRegex(`wo:${low}`, new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(low)}(?:$|[^a-z0-9])`, 'i'));
    return ' ';
  });

  // 2. Colon-prefixed IDs like thread:alake-wave1, act:foo, goal:bar, board:q2, po:1053, invoice:1730
  remaining = remaining.replace(/\b(thread|act|goal|init|board|po|bol|inv|invoice):([a-z0-9_:-]+)\b/gi, (full, prefixRaw: string, restRaw: string) => {
    const prefix = prefixRaw.toLowerCase();
    const rest = restRaw.toLowerCase();
    if ((prefix === 'po' || prefix === 'bol' || prefix === 'inv' || prefix === 'invoice' || prefix === 'wo') && /^\d{2,8}$/.test(rest)) {
      const pPat = prefix.startsWith('inv') ? 'inv(?:oice)?' : escapeRegExp(prefix);
      addRegex(`cmp:${prefix}:${rest}`, new RegExp(`(?:^|[^a-z0-9])${pPat}[- #:_]*${escapeRegExp(rest)}(?:$|[^a-z0-9])`, 'i'));
    } else {
      const low = full.toLowerCase();
      addRegex(`id:${low}`, new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(low)}(?:$|[^a-z0-9])`, 'i'));
    }
    return ' ';
  });

  // 3. Compound ID phrases like "PO 1053", "PO-1053", "PO1053", "BOL 8842", "Invoice #1730", "INV-1730", "WO 441"
  remaining = remaining.replace(/\b(po|bol|inv|invoice|wo)[- #:_]*(\d{2,8})\b/gi, (_full, prefixRaw: string, digits: string) => {
    const prefix = prefixRaw.toLowerCase();
    if (prefix.startsWith('inv')) {
      addRegex(
        `cmp:inv:${digits}`,
        new RegExp(`(?:(?:#${escapeRegExp(digits)})|(?:(?:^|[^a-z0-9])inv(?:oice)?[- #:_]*${escapeRegExp(digits)}))(?:$|[^a-z0-9])`, 'i'),
      );
    } else {
      addRegex(
        `cmp:${prefix}:${digits}`,
        new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(prefix)}[- #:_]*${escapeRegExp(digits)}(?:$|[^a-z0-9])`, 'i'),
      );
    }
    return ' ';
  });

  // 4. Bare hash numbers like "#1730"
  remaining = remaining.replace(/#(\d{3,7})\b/g, (_full, digits: string) => {
    addRegex(
      `hash:${digits}`,
      new RegExp(`(?:(?:#${escapeRegExp(digits)})|(?:(?:^|[^a-z0-9])(?:inv(?:oice)?|order|card|id|qbo)[- #:_]*${escapeRegExp(digits)}))(?:$|[^a-z0-9])`, 'i'),
    );
    return ' ';
  });

  // 5. Remaining free words
  const freeTokens = remaining
    .toLowerCase()
    .split(/[\s,;|?!/()[\]{}"']+/)
    .map((t) => t.replace(/^[^a-z0-9#:-]+|[^a-z0-9#:-]+$/g, ''))
    .filter((t) => t.length >= 2 && !CONTEXT_STOPWORDS.has(t));

  for (const tok of freeTokens) {
    if (matchers.length >= 12) break;
    if (tok.length <= 3 || /^\d+$/.test(tok)) {
      addRegex(`short:${tok}`, new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(tok)}(?:$|[^a-z0-9])`, 'i'));
    } else {
      addRegex(`word:${tok}`, new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(tok)}`, 'i'));
    }
  }

  return matchers;
}

export function queryMemoryContext(db: Database.Database, rawQuery: string, _nowIso?: string): MemoryContextPayload {
  const rev = getCurrentRev(db);
  const q = rawQuery.trim();
  const matchers = buildContextMatchers(q);

  if (matchers.length === 0) {
    return { ok: true, rev, q, goals: [], threads: [], actions: [], facts: [], resolutions: [], summary_markdown: 'No search terms supplied.' };
  }

  const matchesAny = (haystack: string): boolean => matchers.some((fn) => fn(haystack));

  const allGoals = db.prepare("SELECT * FROM ops_goals WHERE status <> 'dropped' ORDER BY priority_weight DESC").all() as OpsGoalRow[];
  const goals = allGoals.filter((g) => matchesAny(`${g.goal_id} ${g.title} ${g.brand_id} ${g.target_metric}`));

  const allThreads = db.prepare("SELECT * FROM ops_threads WHERE status <> 'dropped' ORDER BY impact_usd DESC").all() as OpsThreadRow[];
  const threads = allThreads.filter((t) =>
    matchesAny(`${t.thread_id} ${t.title} ${t.brand_id} ${t.story_so_far} ${t.anchor_sentence} ${t.hold_rule ?? ''} ${t.external_refs_json}`),
  );
  const matchedThreadIds = new Set(threads.map((t) => t.thread_id));

  const allOpenActions = db.prepare("SELECT * FROM ops_actions WHERE status NOT IN ('done','dropped') ORDER BY impact_usd DESC").all() as OpsActionRow[];
  const actions = allOpenActions.filter((a) =>
    matchedThreadIds.has(a.thread_id)
    || matchesAny(`${a.action_id} ${a.thread_id} ${a.what} ${a.why_important} ${a.dedupe_key ?? ''} ${a.source_ref}`),
  );

  const allActiveFacts = db.prepare('SELECT * FROM ops_facts WHERE valid_until IS NULL ORDER BY pinned_tier0 DESC, fact_key ASC').all() as OpsFactRow[];
  const facts = allActiveFacts.filter((f) =>
    (f.thread_id !== null && matchedThreadIds.has(f.thread_id))
    || matchesAny(`${f.fact_key} ${f.category} ${f.value_display} ${f.verbatim_quote ?? ''} ${f.thread_id ?? ''}`),
  );

  const allResolutions = db.prepare('SELECT * FROM ops_resolutions ORDER BY decided_at DESC').all() as OpsResolutionRow[];
  const resolutions = allResolutions.filter((r) =>
    matchesAny(`${r.item_id} ${r.aliases_json} ${r.entity_ref ?? ''} ${r.resolution_note}`),
  );

  const lines: string[] = [`# Operational Context for "${q}" (rev ${rev})`];
  if (facts.length > 0) {
    lines.push('## Matching Facts & Boundaries');
    for (const f of facts.slice(0, 10)) {
      const qTag = f.quarantined_at ? ' [QUARANTINED — RE-VERIFY]' : '';
      lines.push(`- **${f.fact_key}** (${f.category}, ${f.authority_tier})${qTag}: ${f.value_display}`);
    }
  }
  if (threads.length > 0) {
    lines.push('## Matching Threads');
    for (const t of threads.slice(0, 8)) {
      lines.push(`- **[${t.thread_id}] ${t.title}** (${t.status} | ${t.stage}): ${t.story_so_far}`);
    }
  }
  if (actions.length > 0) {
    lines.push('## Open Actions');
    for (const a of actions.slice(0, 8)) {
      lines.push(`- **[${a.action_id}]** (${a.status} | ${a.owner_type}): ${a.what}`);
    }
  }
  if (resolutions.length > 0) {
    lines.push('## Prior Resolutions (Do Not Re-Open)');
    for (const r of resolutions.slice(0, 8)) {
      lines.push(`- **${r.item_id}** (${r.status} by ${r.actor} on ${r.decided_at.slice(0, 10)}): ${r.resolution_note}`);
    }
  }
  if (facts.length === 0 && threads.length === 0 && actions.length === 0 && resolutions.length === 0 && goals.length === 0) {
    lines.push('No matching operational facts, threads, actions, or resolutions.');
  }

  return {
    ok: true,
    rev,
    q,
    goals,
    threads,
    actions,
    facts,
    resolutions,
    summary_markdown: lines.join('\n'),
  };
}
