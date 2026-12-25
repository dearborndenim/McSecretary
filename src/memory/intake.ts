import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  getCurrentRev,
  type AuthorityTier,
  type FactCategory,
  type OpsActionRow,
  type OpsFactRow,
  type OpsGoalRow,
  type OpsThreadRow,
} from './schema.js';
import {
  MAX_THREAD_EXTERNAL_REFS,
  applyMemoryBatch,
  capExternalRefs,
  isBatchDuplicate,
  type FactOverrideNotice,
  type MemoryConflictNotice,
} from './store.js';

export type FeedbackClassification =
  | 'goal_shift'
  | 'hold_or_boundary'
  | 'completion_or_resolution'
  | 'policy_or_rule'
  | 'milestone_note'
  | 'record_only'
  | 'duplicate';

export interface FeedbackIntakeRequest {
  quote: string;
  actor?: string;
  surface?: string;
  hint_thread_id?: string;
  entity_refs?: string[];
  idempotency_key?: string;
  max_authority_tier?: AuthorityTier;
}

export interface FeedbackIntakeResult {
  ok: boolean;
  duplicate?: boolean;
  rev: number;
  classification: FeedbackClassification;
  mutations_applied: number;
  overrides: FactOverrideNotice[];
  conflicts: MemoryConflictNotice[];
  receipt_line: string;
  terminal: true;
  spine_event_ids: number[];
}

const KNOWN_BRAND_SLUGS: Record<string, string> = {
  darkaus: 'darkaus',
  'robby mac': 'robby-mac',
  'robby-mac': 'robby-mac',
  alake: 'alake',
  ballow: 'ballow',
  'long ryder': 'long-ryder',
  'long-ryder': 'long-ryder',
  longryder: 'long-ryder',
  dearborn: 'dearborn-denim',
  'dearborn denim': 'dearborn-denim',
  'dearborn-denim': 'dearborn-denim',
  mmi: 'mmi',
  'vermont flannel': 'vermont-flannel',
};

function slugify(s: string, maxLen = 40): string {
  const slug = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (slug || 'item').slice(0, maxLen).replace(/_+$/g, '');
}

function shortHash(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
}

function parseDollarAmount(raw: string): number {
  const m = raw.trim().match(/^\$?\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*([km])?$/i);
  if (!m) return 0;
  const num = Number.parseFloat(m[1]!.replace(/,/g, ''));
  if (!Number.isFinite(num)) return 0;
  const mult = m[2]?.toLowerCase() === 'm' ? 1_000_000 : (m[2]?.toLowerCase() === 'k' ? 1_000 : 1);
  return num * mult;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractEntityTokens(quote: string, entityRefs?: string[]): string[] {
  const out = new Set<string>();
  const patterns = [
    /\b(?:PO|BOL|INV|INVOICE)[- #:]*\d{2,12}\b/gi,
    /(?<![a-z0-9_:-])(?<!\b(?:pr|pull|issue|commit|line|step|msg|seq|port|err|error|bug|q)\s*)#\d{3,7}(?![0-9a-fA-F])\b/gi,
    /\b[A-Z]{2,5}-WO-[A-Z0-9-]+\b/gi,
    /\bthread:[a-z0-9_:-]+\b/gi,
    /\bact:[a-z0-9_:-]+\b/gi,
    /\bboard:q\d+\b/gi,
  ];
  for (const re of patterns) {
    for (const m of quote.matchAll(re)) {
      out.add(m[0]);
    }
  }
  for (const r of entityRefs ?? []) {
    if (typeof r === 'string' && r.trim()) out.add(r.trim());
  }
  return Array.from(out);
}

/** Canonicalizes an order/PO/BOL/invoice/WO token (e.g. "PO 1053" / "po:1053" -> "po:1053", "Invoice #1744" / "#1744" -> "inv:1744") or returns null. */
function canonicalOrderEntity(tok: string): string | null {
  const t = tok.trim();
  const cmp = /^(po|bol|inv|invoice)[- #:_]*(\d{2,12})$/i.exec(t);
  if (cmp) {
    const p = cmp[1]!.toLowerCase().startsWith('inv') ? 'inv' : cmp[1]!.toLowerCase();
    return `${p}:${cmp[2]}`;
  }
  const hash = /^#(\d{3,7})$/.exec(t);
  if (hash) return `inv:${hash[1]}`;
  const wo = /^([a-z]{2,5}-wo-[a-z0-9-]+)$/i.exec(t);
  if (wo) return wo[1]!.toLowerCase();
  return null;
}

/** Extracts all distinct canonical order/PO/BOL/invoice/WO entities mentioned in a free-text description. */
function extractDistinctOrderEntities(text: string): string[] {
  const set = new Set<string>();
  for (const m of text.matchAll(/\b(po|bol|inv|invoice)[- #:_]*(\d{2,12})\b/gi)) {
    const p = m[1]!.toLowerCase().startsWith('inv') ? 'inv' : m[1]!.toLowerCase();
    set.add(`${p}:${m[2]}`);
  }
  for (const m of text.matchAll(/(?<![a-z0-9_:-])(?<!\b(?:pr|pull|issue|commit|line|step|msg|seq|port|err|error|bug|q)\s*)#(\d{3,7})(?![0-9a-fA-F])\b/gi)) {
    set.add(`inv:${m[1]}`);
  }
  for (const m of text.matchAll(/\b([a-z]{2,5}-wo-[a-z0-9-]+)\b/gi)) {
    set.add(m[1]!.toLowerCase());
  }
  return Array.from(set);
}

/** Boundary-safe regex for matching an extracted entity token against text/IDs. */
function buildEntityTokenRegex(tok: string): RegExp {
  const cmp = /^(po|bol|inv|invoice)[- #:_]*(\d{2,12})$/i.exec(tok.trim());
  if (cmp) {
    const p = cmp[1]!.toLowerCase();
    const digits = escapeRegExp(cmp[2]!);
    if (p.startsWith('inv')) {
      return new RegExp(`(?:(?:#${digits})|(?:(?:^|[^a-z0-9])inv(?:oice)?[- #:_]*${digits}))(?:$|[^a-z0-9])`, 'i');
    }
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(p)}[- #:_]*${digits}(?:$|[^a-z0-9])`, 'i');
  }
  const hash = /^#(\d{3,7})$/.exec(tok.trim());
  if (hash) {
    const digits = escapeRegExp(hash[1]!);
    return new RegExp(`(?:(?:#${digits})|(?:(?:^|[^a-z0-9])(?:inv(?:oice)?|order|card|id|qbo|bill|check)[- #:_]*${digits}))(?:$|[^a-z0-9])`, 'i');
  }
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(tok.trim().toLowerCase())}(?:$|[^a-z0-9])`, 'i');
}

export function isRecordOnlyOrAutomatedRelay(quote: string): boolean {
  const s = quote.trim();
  if (!s) return false;
  if (/\brecord[- ]only\b/i.test(s)) return true;
  if (/\bchange\s+no\s+(?:[a-z0-9_-]+\s+)?status\b/i.test(s)) return true;
  if (/^(?:\[[^\]]+\]\s*)?RELAY:\s*(?:end[- ]of[- ]day\b|eod\b|daily\b.*\breconciliation\b|reconciliation\b)/i.test(s)) return true;
  if (/^(?:\[[^\]]+\]\s*)?(?:shipped|deployed)\s+and\s+verified\s+live\b/i.test(s)) return true;
  return false;
}

export function isBoardQuestionAction(action: Pick<OpsActionRow, 'action_id' | 'dedupe_key'>): boolean {
  return /^act:board-q\d+\b/i.test(action.action_id)
    || /^board:q\d+\b/i.test(action.dedupe_key ?? '')
    || /^board:q\d+\b/i.test(action.action_id);
}

export function parseBoardQuestionAnswer(quote: string): {
  qNum: string;
  dedupeKey: string;
  actionId: string;
  answerText: string;
} | null {
  const s = quote.trim();
  const m = s.match(/(?:\[board\]\s*q#?|\bboard[:\s-]+q#?)(\d+)\b\s*[:—\-]?\s*(.*)/i);
  if (!m) return null;
  return {
    qNum: m[1]!,
    dedupeKey: `board:q${m[1]}`,
    actionId: `act:board-q${m[1]}`,
    answerText: (m[2] ?? '').trim() || s,
  };
}

const AFFIRMATIVE_CLAUSE_SEP_RE = /(?:(?<!\b(?:inc|ltd|corp|co|llc|no|vs|mr|mrs|ms|dr|st|ave|approx|est))\.(?!\d)|[;!?\n])+|\s+[—–-]\s+|\b(?:but|however|although|though|except|whereas)\b|,\s+(?:and\s+)?(?=(?:we|i|robert|merab|olivier)\b)|,\s*(?=(?:not|never)\b)|(?<=\b(?:inc|ltd|corp|co|llc)\.)\s+(?=(?:we|i|robert|merab|olivier|but|however)\b)/gi;

function splitClausesWithSeparators(s: string): Array<{ text: string; sep: string }> {
  const segments: Array<{ text: string; sep: string }> = [];
  let lastIdx = 0;
  for (const m of s.matchAll(AFFIRMATIVE_CLAUSE_SEP_RE)) {
    const idx = m.index ?? 0;
    segments.push({ text: s.slice(lastIdx, idx), sep: m[0] });
    lastIdx = idx + m[0].length;
  }
  if (lastIdx < s.length) {
    segments.push({ text: s.slice(lastIdx), sep: '' });
  }
  return segments;
}

export function extractAffirmativeCompletionInfo(quote: string): {
  affirmative: boolean;
  clauses: string[];
} {
  const s = quote.trim();
  if (!s) return { affirmative: false, clauses: [] };
  const segments = splitClausesWithSeparators(s);
  const verbRe = /\b(already\s+(?:cut|paid|sent|shipped|done|wired|ordered|approved|handled|closed|billed|invoiced|received|completed|settled)|paid|wired|transferred|funded|sent|completed|settled|received|shipped)\b/gi;
  const affirmativeClauses: string[] = [];

  for (const seg of segments) {
    const clause = seg.text.trim();
    if (!clause) continue;
    if (/\?/.test(seg.sep)) continue;

    let clauseHasAffirmative = false;
    for (const m of clause.matchAll(verbRe)) {
      const idx = m.index ?? 0;
      const matchedVerb = m[0].toLowerCase();
      const before = clause.slice(0, idx);
      const after = clause.slice(idx + m[0].length);

      if (matchedVerb === 'shipped' && /^\s+and\s+verified\s+live\b/i.test(after)) continue;
      if (/^\s*[:=-]?\s*(?:no|false|not\b|none\b|0\b)/i.test(after)) continue;

      if (/\b(?:nothing|none|nobody|no\s+one|neither|zero)\b(?![^]*,\s*(?:we|i)\b)/i.test(before)) continue;

      if (/\bno\s+(?:(?!(?:we|i)\b)[a-z0-9_#'-]+,?\s+){0,8}$/i.test(before) && !/\bno\s+(?:problem|worries|issue|issues),\s*(?:we|i)\b/i.test(before)) {
        continue;
      }

      if (/(?:\b(?:not|never|cannot|can't|won't|didn't|doesn't|don't|haven't|hasn't|hadn't|isn't|aren't|wasn't|weren't|shouldn't|wouldn't|couldn't|without|unpaid|unsent|unshipped)\b|n't\b)(?:\s+(?:[a-z0-9_#'-]+,?|or|nor|and)){0,6}\s*$/i.test(before)) {
        continue;
      }

      if (/\b(?:to\s+be|will\s+be|shall\s+be|should\s+be|must\s+be|needs?\s+to\s+be|waiting\s+to\s+be|has\s+to\s+be|have\s+to\s+be|going\s+to\s+be)\s+(?:fully\s+|partially\s+)?$/i.test(before)) {
        continue;
      }
      if (/\b(?:until|unless|whether|if)\b(?:\s+[a-z0-9_#'-]+){0,5}\s*$/i.test(before)) {
        continue;
      }

      clauseHasAffirmative = true;
      break;
    }
    if (clauseHasAffirmative) {
      affirmativeClauses.push(clause);
    }
  }

  return {
    affirmative: affirmativeClauses.length > 0,
    clauses: affirmativeClauses,
  };
}

function findMatchingGoal(db: Database.Database, targetRaw: string): OpsGoalRow | undefined {
  const clean = targetRaw.trim().toLowerCase().replace(/[.!,;:]+$/g, '');
  if (!clean) return undefined;
  const goals = db.prepare('SELECT * FROM ops_goals ORDER BY priority_weight DESC').all() as OpsGoalRow[];
  const brandSlug = KNOWN_BRAND_SLUGS[clean] ?? clean.replace(/\s+/g, '-');

  return goals.find((g) =>
    g.goal_id.toLowerCase() === clean
    || g.goal_id.toLowerCase() === `init:${brandSlug}`
    || g.goal_id.toLowerCase().includes(brandSlug)
    || g.brand_id.toLowerCase() === brandSlug
    || g.title.toLowerCase().includes(clean),
  );
}

function findMatchingThread(
  db: Database.Database,
  quote: string,
  hintThreadId?: string,
  entityTokens: string[] = [],
): OpsThreadRow | undefined {
  if (hintThreadId && hintThreadId.trim()) {
    const exact = db.prepare('SELECT * FROM ops_threads WHERE thread_id = ?').get(hintThreadId.trim()) as OpsThreadRow | undefined;
    if (exact) return exact;
  }

  const threads = db.prepare(
    "SELECT * FROM ops_threads WHERE status NOT IN ('dropped') ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, impact_usd DESC",
  ).all() as OpsThreadRow[];

  for (const tok of entityTokens) {
    const re = buildEntityTokenRegex(tok);
    const hit = threads.find((t) => re.test(`${t.thread_id} ${t.title} ${t.external_refs_json} ${t.story_so_far}`));
    if (hit) return hit;
  }

  // Strip hyphenated repo slugs (dearborn-ai-agents, dearborn-theme, purchase-order-receiver) and emails/domains
  // so technical repo identifiers never fuzzy-match apparel brand threads like 'dearborn-denim'.
  const sanitizedForWords = quote
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, ' ')
    .replace(/\bdearborn[-_][a-z0-9_-]+\b/gi, ' ')
    .replace(/\bpurchase-order-receiver\b/gi, ' ')
    .replace(/\bdearborn\.[a-z]{2,}\b/gi, ' ');

  const words = sanitizedForWords
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !['already', 'done', 'paid', 'wired', 'sent', 'that', 'this', 'with', 'from', 'have', 'been', 'hold', 'hands', 'shipped', 'verified', 'live'].includes(w));
  if (words.length === 0) return undefined;

  let best: { thread: OpsThreadRow; hits: number } | undefined;
  for (const t of threads) {
    const hay = `${t.thread_id} ${t.title} ${t.brand_id} ${t.external_refs_json} ${t.anchor_sentence}`.toLowerCase();
    const hits = words.filter((w) => hay.includes(w)).length;
    if (hits >= 2 || (hits === 1 && words.length === 1)) {
      if (!best || hits > best.hits) best = { thread: t, hits };
    }
  }
  return best?.thread;
}

/**
 * Finds open actions that should be auto-closed by a completion quote.
 * Guard against premature closure of multi-item actions:
 * - An action matches directly if an entity token hits `action_id`, `dedupe_key`, or `source_ref` (when single-entity).
 * - Otherwise, an order/PO/invoice token in `action.what` matches ONLY when it is the SOLE distinct order/PO/invoice
 *   entity in `action.what` AND `action.what` does not bundle unrelated production tasks (e.g. "Sew 12 samples & ...").
 */
function findMatchingOpenActions(
  db: Database.Database,
  quote: string,
  entityTokens: string[],
  hintThreadId?: string,
  allowFuzzyForDonePrefix = false,
): OpsActionRow[] {
  const open = db.prepare(
    "SELECT * FROM ops_actions WHERE status NOT IN ('done','dropped') ORDER BY impact_usd DESC",
  ).all() as OpsActionRow[];
  if (open.length === 0) return [];

  const boardQ = parseBoardQuestionAnswer(quote);
  if (boardQ) {
    const qHits = open.filter((a) =>
      (a.dedupe_key ?? '').toLowerCase() === boardQ.dedupeKey.toLowerCase()
      || a.action_id.toLowerCase() === boardQ.dedupeKey.toLowerCase()
      || a.action_id.toLowerCase() === boardQ.actionId.toLowerCase(),
    );
    return qHits;
  }

  // Never auto-close act:board-q* / board:q* actions via entity/thread/fuzzy matching!
  const nonBoardOpen = open.filter((a) => !isBoardQuestionAction(a));
  if (nonBoardOpen.length === 0) return [];

  const isPaymentOrWireOnly = /\b(?:paid|wired|transferred|funded)\b/i.test(quote) && !/\bsew/i.test(quote);

  if (entityTokens.length > 0) {
    const tokenMatches = nonBoardOpen.filter((a) => {
      const idFields = `${a.action_id} ${a.dedupe_key ?? ''} ${a.source_ref}`;
      const idEntities = extractDistinctOrderEntities(idFields);
      const whatEntities = extractDistinctOrderEntities(a.what);
      const bundlesSewingWithOtherWork = isPaymentOrWireOnly && /\bsew\b.+\s(?:&|and|\/)\s/i.test(a.what);
      const bundlesSampleOrCutWork = /\b(?:sew|samples?|cut\s+ticket)\b/i.test(a.what) && /[&/]/.test(a.what);

      return entityTokens.some((tok) => {
        const low = tok.trim().toLowerCase();
        if (a.action_id.toLowerCase() === low || (a.dedupe_key ?? '').toLowerCase() === low || a.source_ref.toLowerCase() === low) {
          return true;
        }
        const re = buildEntityTokenRegex(tok);
        // Direct match on action_id / dedupe_key / source_ref (when not bundling multiple order IDs)
        if (re.test(idFields) && idEntities.length <= 1) {
          return true;
        }
        // Match on action.what ONLY if this entity is the sole distinct PO/order/invoice in action.what
        const canon = canonicalOrderEntity(tok);
        if (canon) {
          return !bundlesSewingWithOtherWork && !bundlesSampleOrCutWork && whatEntities.length === 1 && whatEntities[0] === canon;
        }
        return false;
      });
    });
    // If specific order/entity tokens were named in the quote, never fall through to fuzzy word-overlap
    // that would accidentally close a multi-PO action on the same thread!
    return tokenMatches;
  }

  if (hintThreadId) {
    const threadActions = nonBoardOpen.filter((a) => a.thread_id === hintThreadId && extractDistinctOrderEntities(a.what).length <= 1);
    if (threadActions.length === 1 && /^(?:done|completed|resolved|closed|dropped|not\s+mine)\b/i.test(quote)) {
      return threadActions;
    }
  }

  if (!allowFuzzyForDonePrefix) {
    return [];
  }

  const words = quote
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !['already', 'done', 'paid', 'wired', 'sent', 'that', 'this', 'with', 'from', 'have', 'been'].includes(w));
  if (words.length === 0) return [];

  const scored = nonBoardOpen
    .filter((a) => extractDistinctOrderEntities(a.what).length <= 1)
    .map((a) => {
      const hay = `${a.action_id} ${a.thread_id} ${a.what} ${a.why_important} ${a.dedupe_key ?? ''}`.toLowerCase();
      const hits = words.filter((w) => hay.includes(w)).length;
      return { a, hits };
    })
    .filter((x) => x.hits >= 2)
    .sort((x, y) => y.hits - x.hits);

  return scored.length > 0 ? [scored[0]!.a] : [];
}

function findExistingBoundaryFactKey(db: Database.Database, category: FactCategory, topicText: string): string | null {
  const rows = db.prepare(
    "SELECT * FROM ops_facts WHERE valid_until IS NULL AND category IN ('hold','authority','policy','rule')",
  ).all() as OpsFactRow[];
  const words = topicText
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !['the', 'all', 'and', 'for', 'not', 'hands', 'off', 'leave', 'alone', 'owns', 'handles', 'hold', 'rule', 'policy'].includes(w));
  if (words.length < 2) return null;

  let best: { key: string; hits: number } | undefined;
  for (const r of rows) {
    if (r.category !== category && !(category === 'authority' && r.category === 'hold')) continue;
    const hay = `${r.fact_key} ${r.value_display}`.toLowerCase();
    const hits = words.filter((w) => hay.includes(w)).length;
    if (hits >= 2 && (!best || hits > best.hits)) {
      best = { key: r.fact_key, hits };
    }
  }
  return best?.key ?? null;
}

/**
 * Deterministic 4-Way (+ Fallback) Feedback Classifier & Router.
 * Zero external API calls; 100% deterministic in tests and production.
 */
export function ingestFeedback(
  db: Database.Database,
  req: FeedbackIntakeRequest,
  nowIso: string,
): FeedbackIntakeResult {
  const quote = (req.quote ?? '').replace(/\s+/g, ' ').trim();
  if (!quote) {
    throw new Error('quote must be a non-empty string');
  }
  const actor = (req.actor ?? 'robert').trim() || 'robert';
  const surface = (req.surface ?? 'spine_intake').trim() || 'spine_intake';
  const idemKey = (req.idempotency_key ?? '').trim() || `intake:${actor}:${shortHash(`${nowIso}:${quote}`)}`;

  if (isBatchDuplicate(db, idemKey)) {
    return {
      ok: true,
      duplicate: true,
      rev: getCurrentRev(db),
      classification: 'duplicate',
      mutations_applied: 0,
      overrides: [],
      conflicts: [],
      receipt_line: 'Duplicate feedback (already recorded).',
      terminal: true,
      spine_event_ids: [],
    };
  }

  // 0. Record-only / automated EOD reconciliation / software deploy verification guard:
  // Never auto-close ops_actions, never wipe ops_threads.recent_deltas_json, and never synthesize bogus cash/order_state slug facts.
  if (isRecordOnlyOrAutomatedRelay(quote)) {
    const revNow = getCurrentRev(db);
    db.prepare(`
      INSERT OR IGNORE INTO ops_events (
        rev, occurred_at, actor, surface, event_kind, summary_line, verbatim_quote, idempotency_key
      ) VALUES (?, ?, ?, ?, 'intake_record_only', ?, ?, ?)
    `).run(
      revNow,
      nowIso,
      actor,
      surface,
      `Record-only relay (0 state mutations): ${quote.slice(0, 240)}`,
      quote,
      idemKey,
    );
    return {
      ok: true,
      rev: revNow,
      classification: 'record_only',
      mutations_applied: 0,
      overrides: [],
      conflicts: [],
      receipt_line: `Record-only relay logged without state mutation (rev ${revNow})`,
      terminal: true,
      spine_event_ids: [],
    };
  }

  const defaultTier: AuthorityTier = actor === 'robert' ? 'robert_direct' : 'agent_inferred';
  const entityTokens = extractEntityTokens(quote, req.entity_refs);
  const mutations: Array<Record<string, unknown>> = [];
  let classification: FeedbackClassification = 'milestone_note';
  let receiptSummary = '';

  // -------------------------------------------------------------------------
  // 1. Goal / Initiative pause, resume, or target shift
  // -------------------------------------------------------------------------
  const pauseMatch = quote.match(/^(?:please\s+)?(?:pause|park|shelve|defer)\s+([a-z0-9][a-z0-9 _-]{1,40}?)(?:[.!,\s]+(?:for\s+now|until\s+.+|indefinitely).*)?$/i);
  const resumeMatch = !pauseMatch
    ? quote.match(/^(?:please\s+)?(?:resume|unpause|restart|reactivate)\s+([a-z0-9][a-z0-9 _-]{1,40}?)(?:[.!,].*)?$/i)
    : null;
  const targetShiftMatch = !pauseMatch && !resumeMatch
    ? quote.match(/\b(2027|2028|north\s*star|annual|profit)\s+(?:profit\s+)?target\s+(?:is|=|->|to)\s*(\$?[0-9][0-9,.]*\s*[km]?)\b/i)
    : null;

  if (pauseMatch || resumeMatch) {
    const rawTarget = (pauseMatch?.[1] ?? resumeMatch?.[1] ?? '').trim();
    const cleanTarget = rawTarget.replace(/\b(brand|initiative|launch|goal|project)\b/gi, '').trim() || rawTarget;
    const matchedGoal = findMatchingGoal(db, cleanTarget);
    const knownBrandSlug = KNOWN_BRAND_SLUGS[cleanTarget.toLowerCase()];
    if (matchedGoal || knownBrandSlug || /\b(goal|initiative|brand|launch)\b/i.test(rawTarget)) {
      classification = 'goal_shift';
      const newStatus = pauseMatch ? 'paused' : 'active';
      const slug = matchedGoal?.brand_id && matchedGoal.brand_id !== 'all'
        ? matchedGoal.brand_id
        : (knownBrandSlug ?? slugify(cleanTarget).replace(/_/g, '-'));
      const goalId = matchedGoal?.goal_id ?? `init:${slug}`;
      mutations.push({
        op: 'upsert_goal',
        goal_id: goalId,
        kind: matchedGoal?.kind ?? 'initiative',
        title: matchedGoal?.title ?? `${cleanTarget} Initiative`,
        target_metric: matchedGoal?.target_metric ?? `${newStatus === 'paused' ? 'Paused' : 'Active'}: ${quote}`,
        brand_id: slug,
        owner_seat: matchedGoal?.owner_seat ?? 'cdo',
        status: newStatus,
        priority_weight: newStatus === 'paused' ? 0 : (matchedGoal && matchedGoal.priority_weight > 0 ? matchedGoal.priority_weight : 1.0),
        verbatim_quote: quote,
      });
      receiptSummary = `${newStatus === 'paused' ? 'Paused' : 'Resumed'} goal ${goalId}`;
    }
  } else if (targetShiftMatch) {
    classification = 'goal_shift';
    const horizon = targetShiftMatch[1]!.toLowerCase();
    const amtRaw = targetShiftMatch[2]!.trim();
    const usd = parseDollarAmount(amtRaw);
    const northStar = (db.prepare("SELECT * FROM ops_goals WHERE kind = 'north_star' ORDER BY rev DESC LIMIT 1").get() as OpsGoalRow | undefined);
    const goalId = northStar?.goal_id ?? `goal:${horizon.includes('2028') ? '2028' : '2027'}-profit-target`;
    mutations.push({
      op: 'upsert_goal',
      goal_id: goalId,
      kind: 'north_star',
      title: northStar?.title ?? `${horizon.toUpperCase()} Net Profit North Star`,
      target_metric: quote,
      annual_impact_usd: usd > 0 ? usd : (northStar?.annual_impact_usd ?? 0),
      owner_seat: northStar?.owner_seat ?? 'cfo',
      brand_id: northStar?.brand_id ?? 'all',
      status: 'active',
      priority_weight: northStar?.priority_weight ?? 2.0,
      verbatim_quote: quote,
    });
    mutations.push({
      op: 'upsert_fact',
      fact_key: `decision:target:${slugify(horizon, 20)}`,
      category: 'decision',
      value: usd > 0 ? usd : amtRaw,
      value_display: quote,
      authority_tier: defaultTier,
      source: surface,
      verbatim_quote: quote,
      pinned_tier0: 1,
      ttl_days: 90,
    });
    receiptSummary = `Updated target on ${goalId} to ${amtRaw}`;
  }

  // -------------------------------------------------------------------------
  // 2. Policy / SOP standing rules (checked before Hold/Completion)
  // -------------------------------------------------------------------------
  if (mutations.length === 0) {
    const explicitRule = quote.match(/^(?:standing\s+rule|rule|policy|sop)\s*[:—-]\s*(.+)/i);
    const autoThreshold = !explicitRule
      ? /\bauto-?(?:book|approve|pay|accept|file|post)\b.+?\b(?:up\s+to|under|below|within)\s+\$?\d+(?:\.\d+)?%?/i.test(quote)
      : false;
    if (explicitRule || autoThreshold) {
      classification = 'policy_or_rule';
      const isRulePrefix = /^(:?standing\s+)?rule\s*[:—-]/i.test(quote);
      const category: FactCategory = isRulePrefix ? 'rule' : 'policy';
      const bodyText = (explicitRule?.[1] ?? quote).trim();
      const existingKey = findExistingBoundaryFactKey(db, category, bodyText);
      const factKey = existingKey ?? `${category}:${slugify(bodyText, 36)}`;
      mutations.push({
        op: 'upsert_fact',
        fact_key: factKey,
        category,
        value: bodyText,
        value_display: bodyText,
        authority_tier: defaultTier,
        source: surface,
        verbatim_quote: quote,
        ttl_days: 90,
      });
      receiptSummary = `Recorded ${category} ${factKey}`;
    }
  }

  // -------------------------------------------------------------------------
  // 3. Holds & Ownership Boundaries
  // -------------------------------------------------------------------------
  if (mutations.length === 0) {
    const ownerMatch = quote.match(/\b([A-Z][a-z]{2,20})\s+(?:handles|owns|is\s+handling|manages|runs)\s+(.+)/);
    const handsOff = /\bhands\s+off\b|\bleave\s+.+?\s+alone\b/i.test(quote);
    const doNotTouch = /\b(?:do\s+not|don't|never)\s+(?:cut|email|send|touch|modify|ship|bill|invoice|message|contact|ask|re-?ask)\b/i.test(quote);
    const explicitHold = /^(?:hold|on\s+hold)\b[:\s-]*(.+)/i.exec(quote)
      ?? /\bput\s+(.+?)\s+on\s+hold\b/i.exec(quote)
      ?? (/\b(?:frozen\s+until|voided)\b/i.test(quote) ? [quote, quote] : null);

    if (ownerMatch || handsOff || doNotTouch || explicitHold) {
      classification = 'hold_or_boundary';
      const category: FactCategory = ownerMatch && !explicitHold && !(doNotTouch && !handsOff) ? 'authority' : 'hold';
      const existingKey = findExistingBoundaryFactKey(db, category, quote);
      let factKey = existingKey;
      if (!factKey) {
        if (ownerMatch) {
          const person = ownerMatch[1]!.toLowerCase();
          const topic = slugify(ownerMatch[2]!.replace(/\bhands\s+off.*$/i, ''), 28);
          factKey = `authority:${person}:${topic}`;
        } else if (explicitHold && explicitHold[1]) {
          factKey = `hold:${slugify(explicitHold[1], 34)}`;
        } else {
          factKey = `hold:${slugify(quote, 34)}`;
        }
      }

      const matchedThread = findMatchingThread(db, quote, req.hint_thread_id, entityTokens);
      mutations.push({
        op: 'upsert_fact',
        fact_key: factKey,
        category,
        value: quote,
        value_display: quote,
        authority_tier: defaultTier,
        source: surface,
        verbatim_quote: quote,
        thread_id: matchedThread?.thread_id ?? null,
        ttl_days: 90,
      });

      if (matchedThread && (explicitHold || handsOff || doNotTouch)) {
        mutations.push({
          op: 'upsert_thread',
          thread_id: matchedThread.thread_id,
          status: 'on_hold',
          hold_rule: quote,
          verbatim_quote: quote,
        });
      }
      receiptSummary = `Recorded ${category} boundary ${factKey}`;
    }
  }

  // -------------------------------------------------------------------------
  // 4. Action / Thread completions, Board answers, payments, receipts, cuts, wires
  // -------------------------------------------------------------------------
  if (mutations.length === 0) {
    const boardQ = parseBoardQuestionAnswer(quote);
    const donePrefix = quote.match(/^(?:done|completed|resolved|closed|dropped|not\s+mine)\s*[:—-]\s*(.+)/i);
    const completionInfo = (!boardQ && !donePrefix)
      ? extractAffirmativeCompletionInfo(quote)
      : { affirmative: false, clauses: [] as string[] };

    const completionClauseText = donePrefix ? quote : completionInfo.clauses.join(' ; ');
    const filteredCallerRefs = (req.entity_refs ?? []).filter((ref) => {
      if (typeof ref !== 'string' || !ref.trim()) return false;
      const re = buildEntityTokenRegex(ref);
      return !re.test(quote) || re.test(completionClauseText);
    });
    const completionTokens = boardQ
      ? entityTokens
      : (donePrefix ? entityTokens : extractEntityTokens(completionClauseText, filteredCallerRefs));

    if (boardQ || donePrefix || completionInfo.affirmative) {
      classification = 'completion_or_resolution';
      const isDropped = /^(?:dropped|not\s+mine)\s*[:—-]/i.test(quote);
      const actionStatus = isDropped ? 'dropped' : 'done';
      const resStatus = /^not\s+mine/i.test(quote) ? 'not_mine' : (isDropped ? 'dropped' : 'done');

      const matchedActions = findMatchingOpenActions(
        db,
        quote,
        completionTokens,
        req.hint_thread_id,
        Boolean(donePrefix),
      );

      for (const act of matchedActions) {
        mutations.push({
          op: 'complete_action',
          action_id: act.action_id,
          status: actionStatus,
          outcome_summary: quote,
          verbatim_quote: quote,
        });
      }

      if (boardQ) {
        mutations.push({
          op: 'resolve_item',
          item_id: boardQ.dedupeKey,
          aliases: [boardQ.actionId, `q${boardQ.qNum}`],
          status: 'done',
          resolution_note: quote,
        });
        mutations.push({
          op: 'upsert_fact',
          fact_key: `decision:board_q${boardQ.qNum}`,
          category: 'decision',
          value: boardQ.answerText,
          value_display: quote,
          authority_tier: defaultTier,
          source: surface,
          verbatim_quote: quote,
          ttl_days: 90,
        });
      } else {
        if (donePrefix) {
          for (const ref of req.entity_refs ?? []) {
            if (ref.trim() && ref.trim() !== req.hint_thread_id) {
              mutations.push({
                op: 'resolve_item',
                item_id: ref.trim(),
                entity_ref: ref.trim(),
                status: resStatus,
                resolution_note: quote,
              });
            }
          }
        }
        if (matchedActions.length > 0) {
          const primary = matchedActions[0]!;
          mutations.push({
            op: 'resolve_item',
            item_id: primary.dedupe_key ?? primary.action_id,
            aliases: primary.dedupe_key ? [primary.action_id] : [],
            entity_ref: completionTokens[0] ?? (donePrefix ? entityTokens[0] : null) ?? null,
            status: resStatus,
            resolution_note: quote,
          });
        }
      }

      const matchedThread = findMatchingThread(db, quote, req.hint_thread_id, completionTokens);
      if (!boardQ) {
        const isPaymentWithAmount = /\b(?:paid|wired|transferred|funded)\b/i.test(completionClauseText)
          && /\$[0-9][0-9,.]*\s*[km]?/i.test(completionClauseText);
        const isSampleAlreadyCut = /\balready\s+cut\b/i.test(completionClauseText);
        const primaryEntity = completionTokens[0] ?? (donePrefix ? entityTokens[0] : null) ?? null;

        if (isPaymentWithAmount || primaryEntity || isSampleAlreadyCut) {
          const cat: FactCategory = isPaymentWithAmount ? 'cash' : 'order_state';
          const keySlug = primaryEntity ? slugify(primaryEntity, 28) : slugify(completionClauseText, 28);
          mutations.push({
            op: 'upsert_fact',
            fact_key: `${cat}:${keySlug}`,
            category: cat,
            value: quote,
            value_display: quote,
            authority_tier: defaultTier,
            source: surface,
            verbatim_quote: quote,
            thread_id: matchedThread?.thread_id ?? null,
            ttl_days: 30,
          });
        }
      }
      if (matchedThread && matchedActions.length === 0) {
        const existingDeltas = (() => {
          try { return JSON.parse(matchedThread.recent_deltas_json) as string[]; } catch { return []; }
        })();
        const existingRefs = (() => {
          try {
            const p = JSON.parse(matchedThread.external_refs_json) as unknown;
            return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
          } catch {
            return [];
          }
        })();
        mutations.push({
          op: 'upsert_thread',
          thread_id: matchedThread.thread_id,
          recent_deltas: [...existingDeltas, `[${nowIso.slice(0, 10)}] ${quote}`].slice(-2),
          external_refs: capExternalRefs([...existingRefs, ...completionTokens], MAX_THREAD_EXTERNAL_REFS),
          verbatim_quote: quote,
        });
      }

      receiptSummary = matchedActions.length > 0
        ? `Closed ${matchedActions.length} action(s) (${matchedActions.map((a) => a.action_id).join(', ')})`
        : `Recorded completion: ${quote.slice(0, 90)}`;
    }
  }

  // -------------------------------------------------------------------------
  // 5. Fallback: attach dated milestone to matched thread or record fact note
  // -------------------------------------------------------------------------
  if (mutations.length === 0) {
    classification = 'milestone_note';
    const matchedThread = findMatchingThread(db, quote, req.hint_thread_id, entityTokens);
    if (matchedThread) {
      const existingDeltas = (() => {
        try {
          const p = JSON.parse(matchedThread.recent_deltas_json) as unknown;
          return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
        } catch {
          return [];
        }
      })();
      const existingRefs = (() => {
        try {
          const p = JSON.parse(matchedThread.external_refs_json) as unknown;
          return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
        } catch {
          return [];
        }
      })();
      mutations.push({
        op: 'upsert_thread',
        thread_id: matchedThread.thread_id,
        recent_deltas: [...existingDeltas, `[${nowIso.slice(0, 10)}] ${quote}`].slice(-2),
        external_refs: capExternalRefs([...existingRefs, ...entityTokens], MAX_THREAD_EXTERNAL_REFS),
        verbatim_quote: quote,
      });
      receiptSummary = `Attached milestone to thread ${matchedThread.thread_id}`;
    } else {
      const factCategory: FactCategory = actor === 'robert' ? 'decision' : 'order_state';
      const factKey = `${factCategory}:note_${nowIso.slice(0, 10).replace(/-/g, '')}_${shortHash(quote)}`;
      mutations.push({
        op: 'upsert_fact',
        fact_key: factKey,
        category: factCategory,
        value: quote,
        value_display: quote,
        authority_tier: defaultTier,
        source: surface,
        verbatim_quote: quote,
        ttl_days: actor === 'robert' ? 90 : 14,
      });
      receiptSummary = `Recorded operational note ${factKey}`;
    }
  }

  const batchResult = applyMemoryBatch(db, {
    actor,
    surface,
    idempotency_key: idemKey,
    mutations,
    max_authority_tier: req.max_authority_tier,
  }, nowIso);

  return {
    ok: true,
    rev: batchResult.rev,
    classification,
    mutations_applied: batchResult.applied,
    overrides: batchResult.overrides,
    conflicts: batchResult.conflicts,
    receipt_line: `${receiptSummary} (rev ${batchResult.rev})`,
    terminal: true,
    spine_event_ids: batchResult.spine_event_ids,
  };
}
