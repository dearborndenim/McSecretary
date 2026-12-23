import type Database from 'better-sqlite3';

export const GOAL_KINDS = ['north_star', 'initiative'] as const;
export type GoalKind = (typeof GOAL_KINDS)[number];

export const GOAL_STATUSES = ['active', 'paused', 'achieved', 'dropped'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const THREAD_STATUSES = ['active', 'blocked', 'on_hold', 'quarantined', 'resolved', 'dropped'] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export const ACTION_STATUSES = ['ready', 'in_progress', 'waiting', 'needs_robert', 'quarantined', 'done', 'dropped'] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

export const FACT_CATEGORIES = [
  'metric', 'inventory', 'cash', 'order_state', 'hold', 'authority', 'decision', 'policy', 'secret_expiry', 'rule',
] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];

export const AUTHORITY_TIERS = ['robert_direct', 'live_api', 'staff_verified', 'agent_inferred'] as const;
export type AuthorityTier = (typeof AUTHORITY_TIERS)[number];

export const RESOLUTION_STATUSES = ['done', 'dropped', 'not_mine', 'superseded', 'on_hold'] as const;
export type ResolutionStatus = (typeof RESOLUTION_STATUSES)[number];

/** Categories shielded from non-Robert overwrites when authority_tier === 'robert_direct'. */
export const SHIELDED_FACT_CATEGORIES: ReadonlySet<FactCategory> = new Set<FactCategory>([
  'hold', 'authority', 'decision', 'policy', 'rule',
]);

export interface OpsGoalRow {
  goal_id: string;
  parent_goal_id: string | null;
  kind: GoalKind;
  title: string;
  target_metric: string;
  annual_impact_usd: number;
  cfo_gate: string | null;
  owner_seat: string;
  brand_id: string;
  status: GoalStatus;
  priority_weight: number;
  deadline: string | null;
  rev: number;
  updated_at: string;
}

export interface OpsThreadRow {
  thread_id: string;
  goal_id: string;
  title: string;
  brand_id: string;
  owner_seat: string;
  stage: string;
  status: ThreadStatus;
  hold_rule: string | null;
  anchor_sentence: string;
  recent_deltas_json: string;
  story_so_far: string;
  external_refs_json: string;
  impact_usd: number;
  review_after: string;
  resolved_at: string | null;
  rev: number;
  updated_at: string;
}

export interface OpsActionRow {
  action_id: string;
  thread_id: string;
  what: string;
  why_important: string;
  impact_usd: number;
  owner_type: string;
  status: ActionStatus;
  dedupe_key: string | null;
  resolves_on_fact_key: string | null;
  depends_on_action_id: string | null;
  attempts: number;
  lease_holder: string | null;
  lease_expires_at: string | null;
  created_at: string;
  due_at: string | null;
  next_check_at: string;
  completed_at: string | null;
  outcome_summary: string | null;
  source_ref: string;
  rev: number;
  updated_at: string;
}

export interface OpsFactRow {
  fact_key: string;
  category: FactCategory;
  value_json: string;
  value_display: string;
  unit: string | null;
  authority_tier: AuthorityTier;
  source: string;
  verbatim_quote: string | null;
  thread_id: string | null;
  pinned_tier0: number;
  verified_at: string;
  valid_from: string;
  valid_until: string | null;
  review_after: string;
  quarantined_at: string | null;
  quarantine_reason: string | null;
  verify_hint: string | null;
  rev: number;
  updated_at: string;
}

export interface OpsFactVersionRow {
  version_id: number;
  fact_key: string;
  category: FactCategory;
  value_json: string;
  value_display: string;
  authority_tier: AuthorityTier;
  source: string;
  verbatim_quote: string | null;
  verified_at: string;
  valid_from: string;
  valid_until: string;
  superseded_by_event_id: number;
}

export interface OpsEventRow {
  event_id: number;
  rev: number;
  occurred_at: string;
  actor: string;
  surface: string;
  event_kind: string;
  goal_id: string | null;
  thread_id: string | null;
  action_id: string | null;
  fact_key: string | null;
  before_json: string | null;
  after_json: string | null;
  summary_line: string;
  verbatim_quote: string | null;
  idempotency_key: string;
}

export interface OpsResolutionRow {
  resolution_id: string;
  item_id: string;
  aliases_json: string;
  entity_ref: string | null;
  status: ResolutionStatus;
  resolution_note: string;
  actor: string;
  decided_at: string;
  synced_chief_at: string | null;
  synced_mini_at: string | null;
  rev: number;
}

export function initializeMemorySchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT OR IGNORE INTO ops_meta (key, value) VALUES ('rev', '0');
    INSERT OR IGNORE INTO ops_meta (key, value) VALUES ('last_gc_at', '');

    CREATE TABLE IF NOT EXISTS ops_goals (
      goal_id TEXT PRIMARY KEY,
      parent_goal_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('north_star','initiative')),
      title TEXT NOT NULL,
      target_metric TEXT NOT NULL,
      annual_impact_usd REAL NOT NULL DEFAULT 0,
      cfo_gate TEXT,
      owner_seat TEXT NOT NULL,
      brand_id TEXT NOT NULL DEFAULT 'all',
      status TEXT NOT NULL CHECK (status IN ('active','paused','achieved','dropped')),
      priority_weight REAL NOT NULL DEFAULT 1.0,
      deadline TEXT,
      rev INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ops_goals_rev ON ops_goals(rev);
    CREATE INDEX IF NOT EXISTS idx_ops_goals_status ON ops_goals(status);

    CREATE TABLE IF NOT EXISTS ops_threads (
      thread_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      title TEXT NOT NULL,
      brand_id TEXT NOT NULL DEFAULT 'all',
      owner_seat TEXT NOT NULL,
      stage TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active','blocked','on_hold','quarantined','resolved','dropped')),
      hold_rule TEXT,
      anchor_sentence TEXT NOT NULL,
      recent_deltas_json TEXT NOT NULL DEFAULT '[]',
      story_so_far TEXT NOT NULL,
      external_refs_json TEXT NOT NULL DEFAULT '[]',
      impact_usd REAL NOT NULL DEFAULT 0,
      review_after TEXT NOT NULL,
      resolved_at TEXT,
      rev INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ops_threads_rev ON ops_threads(rev);
    CREATE INDEX IF NOT EXISTS idx_ops_threads_goal ON ops_threads(goal_id);
    CREATE INDEX IF NOT EXISTS idx_ops_threads_status ON ops_threads(status);

    CREATE TABLE IF NOT EXISTS ops_actions (
      action_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      what TEXT NOT NULL,
      why_important TEXT NOT NULL,
      impact_usd REAL NOT NULL DEFAULT 0,
      owner_type TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('ready','in_progress','waiting','needs_robert','quarantined','done','dropped')),
      dedupe_key TEXT,
      resolves_on_fact_key TEXT,
      depends_on_action_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_holder TEXT,
      lease_expires_at TEXT,
      created_at TEXT NOT NULL,
      due_at TEXT,
      next_check_at TEXT NOT NULL,
      completed_at TEXT,
      outcome_summary TEXT,
      source_ref TEXT NOT NULL,
      rev INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_ops_actions_open_dedupe
      ON ops_actions(dedupe_key)
      WHERE dedupe_key IS NOT NULL AND status NOT IN ('done','dropped');
    CREATE INDEX IF NOT EXISTS idx_ops_actions_rev ON ops_actions(rev);
    CREATE INDEX IF NOT EXISTS idx_ops_actions_thread ON ops_actions(thread_id);
    CREATE INDEX IF NOT EXISTS idx_ops_actions_status ON ops_actions(status);
    CREATE INDEX IF NOT EXISTS idx_ops_actions_resolves_fact ON ops_actions(resolves_on_fact_key)
      WHERE resolves_on_fact_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS ops_facts (
      fact_key TEXT PRIMARY KEY,
      category TEXT NOT NULL CHECK (category IN ('metric','inventory','cash','order_state','hold','authority','decision','policy','secret_expiry','rule')),
      value_json TEXT NOT NULL,
      value_display TEXT NOT NULL,
      unit TEXT,
      authority_tier TEXT NOT NULL CHECK (authority_tier IN ('robert_direct','live_api','staff_verified','agent_inferred')),
      source TEXT NOT NULL,
      verbatim_quote TEXT,
      thread_id TEXT,
      pinned_tier0 INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT NOT NULL,
      valid_from TEXT NOT NULL,
      valid_until TEXT,
      review_after TEXT NOT NULL,
      quarantined_at TEXT,
      quarantine_reason TEXT,
      verify_hint TEXT,
      rev INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ops_facts_rev ON ops_facts(rev);
    CREATE INDEX IF NOT EXISTS idx_ops_facts_category ON ops_facts(category);

    CREATE TABLE IF NOT EXISTS ops_fact_versions (
      version_id INTEGER PRIMARY KEY AUTOINCREMENT,
      fact_key TEXT NOT NULL,
      category TEXT NOT NULL,
      value_json TEXT NOT NULL,
      value_display TEXT NOT NULL,
      authority_tier TEXT NOT NULL,
      source TEXT NOT NULL,
      verbatim_quote TEXT,
      verified_at TEXT NOT NULL,
      valid_from TEXT NOT NULL,
      valid_until TEXT NOT NULL,
      superseded_by_event_id INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ops_fact_versions_key ON ops_fact_versions(fact_key, version_id DESC);

    CREATE TABLE IF NOT EXISTS ops_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      rev INTEGER NOT NULL,
      occurred_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      surface TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      goal_id TEXT,
      thread_id TEXT,
      action_id TEXT,
      fact_key TEXT,
      before_json TEXT,
      after_json TEXT,
      summary_line TEXT NOT NULL,
      verbatim_quote TEXT,
      idempotency_key TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS idx_ops_events_rev ON ops_events(rev);

    CREATE TABLE IF NOT EXISTS ops_resolutions (
      resolution_id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      entity_ref TEXT,
      status TEXT NOT NULL CHECK (status IN ('done','dropped','not_mine','superseded','on_hold')),
      resolution_note TEXT NOT NULL,
      actor TEXT NOT NULL,
      decided_at TEXT NOT NULL,
      synced_chief_at TEXT,
      synced_mini_at TEXT,
      rev INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_ops_resolutions_item_id ON ops_resolutions(item_id);
    CREATE INDEX IF NOT EXISTS idx_ops_resolutions_rev ON ops_resolutions(rev);
  `);
}

export function getCurrentRev(db: Database.Database): number {
  const row = db.prepare("SELECT value FROM ops_meta WHERE key = 'rev'").get() as { value: string } | undefined;
  return row ? Number.parseInt(row.value, 10) || 0 : 0;
}

/** Increments ops_meta.rev atomically inside a transaction and returns the new rev (> 0). */
export function nextRev(db: Database.Database): number {
  return db.transaction(() => {
    db.prepare("INSERT OR IGNORE INTO ops_meta (key, value) VALUES ('rev', '0')").run();
    const row = db.prepare("SELECT value FROM ops_meta WHERE key = 'rev'").get() as { value: string } | undefined;
    const next = (row ? Number.parseInt(row.value, 10) || 0 : 0) + 1;
    db.prepare("UPDATE ops_meta SET value = ? WHERE key = 'rev'").run(String(next));
    return next;
  })();
}
