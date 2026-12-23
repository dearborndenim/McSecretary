import type Database from 'better-sqlite3';
import {
  getCurrentRev,
  type OpsActionRow,
  type OpsFactRow,
  type OpsGoalRow,
  type OpsThreadRow,
} from './schema.js';

export const WORKING_MEMORY_MAX_BYTES = 12_288;
export const TELEGRAM_MEMORY_MAX_CHARS = 2_600;

export interface WorkingMemoryStats {
  rev: number;
  holds_count: number;
  goals_count: number;
  tier0_facts_count: number;
  actions_included: number;
  actions_dropped_for_budget: number;
  threads_included: number;
  threads_dropped_for_budget: number;
  quarantined_facts_count: number;
}

export interface CompiledWorkingMemory {
  markdown: string;
  bytes: number;
  stats: WorkingMemoryStats;
}

interface ScoredAction {
  action: OpsActionRow;
  thread?: OpsThreadRow;
  goal?: OpsGoalRow;
  score: number;
  alreadyAsked: boolean;
  line: string;
}

interface ScoredThread {
  thread: OpsThreadRow;
  goal?: OpsGoalRow;
  score: number;
  line: string;
}

function formatUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 1_000) return `$${Math.round(n / 1_000)}k`;
  return `$${Math.round(n)}`;
}

function parseRefsLabel(refsJson: string): string {
  try {
    const arr = JSON.parse(refsJson) as unknown;
    if (Array.isArray(arr)) {
      const strs = arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      if (strs.length > 0) return strs.slice(0, 4).join(', ');
    }
  } catch {
    /* ignore */
  }
  return 'no-refs';
}

export function isNeedsRobertAlreadyAsked(action: OpsActionRow): boolean {
  if (action.status !== 'needs_robert') return false;
  if (action.attempts > 0) return true;
  if (action.dedupe_key && /^board:q\d+/i.test(action.dedupe_key)) return true;
  if (/asked|decisions|awaiting|chief|telegram/i.test(action.source_ref)) return true;
  if (/\[asked/i.test(action.what) || /asked/i.test(action.why_important)) return true;
  return false;
}

export function scoreAction(
  action: OpsActionRow,
  thread: OpsThreadRow | undefined,
  goal: OpsGoalRow | undefined,
  nowMs: number,
): number {
  const priorityWeight = goal ? Math.max(goal.priority_weight, 0) : 1.0;
  if (priorityWeight <= 0) return 0;

  let urgency = 1.0;
  if (action.due_at) {
    const dueMs = Date.parse(action.due_at);
    if (!Number.isNaN(dueMs)) {
      const diffHours = (dueMs - nowMs) / 3_600_000;
      if (diffHours <= 0) urgency = 2.0;
      else if (diffHours <= 48) urgency = 1.6;
      else if (diffHours <= 168) urgency = 1.3;
    }
  } else if (action.status === 'in_progress' || action.status === 'ready') {
    urgency = 1.15;
  } else if (action.status === 'waiting') {
    urgency = 0.8;
  }

  const alreadyAsked = isNeedsRobertAlreadyAsked(action);
  let ownerFactor = 1.0;
  if (action.status === 'needs_robert') {
    ownerFactor = alreadyAsked ? 0.85 : 1.35;
  } else if (action.status === 'in_progress') {
    ownerFactor = 1.25;
  } else if (action.status === 'waiting') {
    ownerFactor = 0.75;
  }

  const impactBase = Math.max(action.impact_usd || 0, thread?.impact_usd || 0, 100);
  const impactTerm = 1 + Math.log(1 + impactBase / 1000);
  return priorityWeight * urgency * impactTerm * ownerFactor;
}

function truncateToUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  const suffix = '\n…[budget-capped]\n';
  const target = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let buf = Buffer.from(input, 'utf8').subarray(0, target);
  // Step back over any split UTF-8 continuation bytes
  while (buf.length > 0 && (buf[buf.length - 1]! & 0xc0) === 0x80) {
    buf = buf.subarray(0, buf.length - 1);
  }
  // If last byte starts a multi-byte sequence, drop it too
  if (buf.length > 0 && (buf[buf.length - 1]! & 0x80) !== 0) {
    buf = buf.subarray(0, buf.length - 1);
  }
  return `${buf.toString('utf8')}${suffix}`;
}

/**
 * Deterministically compiles the active operational memory into a single ranked Markdown briefing
 * strictly <= 12,288 UTF-8 bytes.
 *
 * Exclusions enforced:
 * - Never includes done/dropped/quarantined actions in active frontier.
 * - Never includes resolved/dropped/quarantined threads or threads under paused/dropped goals in active stories.
 * - Never includes paused/dropped goals in §2.
 * - Never includes tombstoned facts (valid_until IS NOT NULL) anywhere.
 * - Never includes quarantined facts in §1..§4 (quarantined facts appear ONLY in §5).
 */
export function compileWorkingMemory(db: Database.Database, nowIso: string): CompiledWorkingMemory {
  const rev = getCurrentRev(db);
  const nowMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);

  const allGoals = db.prepare('SELECT * FROM ops_goals ORDER BY priority_weight DESC, annual_impact_usd DESC, goal_id ASC').all() as OpsGoalRow[];
  const goalsById = new Map<string, OpsGoalRow>(allGoals.map((g) => [g.goal_id, g]));
  const activeGoals = allGoals.filter((g) => g.status === 'active');

  const allFacts = db.prepare('SELECT * FROM ops_facts WHERE valid_until IS NULL ORDER BY pinned_tier0 DESC, fact_key ASC').all() as OpsFactRow[];
  const trustedFacts = allFacts.filter((f) => f.quarantined_at === null && f.review_after > nowIso);
  const quarantinedFacts = allFacts.filter((f) => f.quarantined_at !== null || f.review_after <= nowIso);

  const boundaryFacts = trustedFacts.filter((f) =>
    f.category === 'hold' || f.category === 'authority' || f.category === 'policy' || f.category === 'rule',
  );
  const tier0AndPulseFacts = trustedFacts.filter((f) =>
    f.pinned_tier0 === 1
    || (f.category !== 'hold' && f.category !== 'authority' && f.category !== 'policy' && f.category !== 'rule'),
  );

  const rawThreads = db.prepare(
    "SELECT * FROM ops_threads WHERE status IN ('active','blocked','on_hold') ORDER BY impact_usd DESC, thread_id ASC",
  ).all() as OpsThreadRow[];
  const activeThreads = rawThreads.filter((t) => {
    const parentGoal = goalsById.get(t.goal_id);
    return !parentGoal || (parentGoal.status !== 'paused' && parentGoal.status !== 'dropped');
  });
  const threadsById = new Map<string, OpsThreadRow>(rawThreads.map((t) => [t.thread_id, t]));

  const rawActions = db.prepare(
    "SELECT * FROM ops_actions WHERE status IN ('ready','in_progress','waiting','needs_robert') ORDER BY impact_usd DESC, action_id ASC",
  ).all() as OpsActionRow[];
  const activeActions = rawActions.filter((a) => {
    const thread = threadsById.get(a.thread_id);
    const parentGoal = thread ? goalsById.get(thread.goal_id) : undefined;
    return !parentGoal || (parentGoal.status !== 'paused' && parentGoal.status !== 'dropped');
  });

  const holdLines: string[] = boundaryFacts.map((f) =>
    `- **[${f.category.toUpperCase()}] ${f.fact_key}** (${f.authority_tier}): ${f.value_display}`,
  );
  for (const t of activeThreads) {
    if (t.hold_rule && t.hold_rule.trim().length > 0) {
      holdLines.push(`- **[THREAD HOLD] ${t.thread_id}**: ${t.hold_rule.trim()}`);
    }
  }

  const goalLines: string[] = activeGoals.map((g) => {
    const gate = g.cfo_gate ? ` | gate: ${g.cfo_gate}` : '';
    return `- **[${g.goal_id}] ${g.title}** (${g.kind} | w=${g.priority_weight} | ${formatUsd(g.annual_impact_usd)}/yr${gate}): ${g.target_metric}`;
  });
  const pulseFactLines: string[] = tier0AndPulseFacts.map((f) =>
    `- **${f.fact_key}** (${f.category}, ${f.authority_tier}): ${f.value_display}`,
  );

  const scoredActions: ScoredAction[] = activeActions.map((action) => {
    const thread = threadsById.get(action.thread_id);
    const goal = thread ? goalsById.get(thread.goal_id) : undefined;
    const score = scoreAction(action, thread, goal, nowMs);
    const alreadyAsked = isNeedsRobertAlreadyAsked(action);
    const prefix = alreadyAsked
      ? '[ASKED — DO NOT RE-ASK] '
      : (action.status === 'needs_robert' ? '[NEEDS ROBERT] ' : '');
    const dueTag = action.due_at ? ` | due ${action.due_at.slice(0, 10)}` : '';
    const line = `- ${prefix}**[${action.action_id}]** (${action.status} | ${action.owner_type} | ${formatUsd(Math.max(action.impact_usd, thread?.impact_usd ?? 0))}${dueTag} | ${action.thread_id}): ${action.what}${action.why_important ? ` — *${action.why_important}*` : ''}`;
    return { action, thread, goal, score, alreadyAsked, line };
  }).sort((a, b) => b.score - a.score || b.action.impact_usd - a.action.impact_usd || a.action.action_id.localeCompare(b.action.action_id));

  const scoredThreads: ScoredThread[] = activeThreads.map((thread) => {
    const goal = goalsById.get(thread.goal_id);
    const w = goal ? Math.max(goal.priority_weight, 0.1) : 1.0;
    const score = w * (1 + Math.log(1 + Math.max(thread.impact_usd || 0, 100) / 1000));
    const refs = parseRefsLabel(thread.external_refs_json);
    const line = `- **[${thread.thread_id}] ${thread.title}** (${thread.stage} | ${thread.status} | ${formatUsd(thread.impact_usd)} | ${refs}): ${thread.story_so_far}`;
    return { thread, goal, score, line };
  }).sort((a, b) => b.score - a.score || b.thread.impact_usd - a.thread.impact_usd || a.thread.thread_id.localeCompare(b.thread.thread_id));

  const quarantinedLines: string[] = quarantinedFacts.map((f) => {
    const reason = f.quarantine_reason ?? 'TTL_EXPIRED';
    const hint = f.verify_hint ? ` (verify: ${f.verify_hint})` : '';
    return `- **${f.fact_key}** [${reason} — DO NOT QUOTE AS CURRENT]: last seen "${f.value_display}"${hint}`;
  });

  const keptActions = [...scoredActions];
  const keptThreads = [...scoredThreads];
  const keptPulseFacts = [...pulseFactLines];
  const keptQuarantined = [...quarantinedLines];
  let droppedActions = 0;
  let droppedThreads = 0;

  const render = (): string => {
    const s1 = holdLines.length > 0 ? holdLines.join('\n') : '_None active._';
    const s2Parts = [...goalLines, ...keptPulseFacts];
    const s2 = s2Parts.length > 0 ? s2Parts.join('\n') : '_No active goals or tier-0 facts._';
    const s3 = keptActions.length > 0 ? keptActions.map((a) => a.line).join('\n') : '_No open frontier actions._';
    const s3Note = droppedActions > 0 ? `\n_(+${droppedActions} lower-ranked action(s) omitted for 12 KB budget)_` : '';
    const s4 = keptThreads.length > 0 ? keptThreads.map((t) => t.line).join('\n') : '_No active workstream threads._';
    const s4Note = droppedThreads > 0 ? `\n_(+${droppedThreads} lower-ranked thread(s) omitted for 12 KB budget)_` : '';
    const s5 = keptQuarantined.length > 0 ? keptQuarantined.join('\n') : '_None._';

    return [
      `# Company Operational Working Memory`,
      `rev: ${rev} | generated_at: ${nowIso}`,
      '',
      '## §1 Standing Holds & Ownership Boundaries',
      s1,
      '',
      '## §2 2027-2028 Goals & Tier-0 Business Pulse',
      s2,
      '',
      '## §3 Top Ranked Frontier Actions',
      `${s3}${s3Note}`,
      '',
      '## §4 Active Workstream Stories',
      `${s4}${s4Note}`,
      '',
      '## §5 Quarantined — Re-Verify Live Source Before Quoting',
      s5,
      '',
    ].join('\n');
  };

  let markdown = render();
  while (Buffer.byteLength(markdown, 'utf8') > WORKING_MEMORY_MAX_BYTES) {
    if (keptThreads.length > 0) {
      keptThreads.pop();
      droppedThreads++;
    } else if (keptActions.length > 0) {
      keptActions.pop();
      droppedActions++;
    } else if (keptQuarantined.length > 0) {
      keptQuarantined.pop();
    } else if (keptPulseFacts.length > 0) {
      keptPulseFacts.pop();
    } else {
      markdown = truncateToUtf8Bytes(markdown, WORKING_MEMORY_MAX_BYTES);
      break;
    }
    markdown = render();
  }

  if (Buffer.byteLength(markdown, 'utf8') > WORKING_MEMORY_MAX_BYTES) {
    markdown = truncateToUtf8Bytes(markdown, WORKING_MEMORY_MAX_BYTES);
  }

  return {
    markdown,
    bytes: Buffer.byteLength(markdown, 'utf8'),
    stats: {
      rev,
      holds_count: holdLines.length,
      goals_count: activeGoals.length,
      tier0_facts_count: tier0AndPulseFacts.length,
      actions_included: keptActions.length,
      actions_dropped_for_budget: droppedActions,
      threads_included: keptThreads.length,
      threads_dropped_for_budget: droppedThreads,
      quarantined_facts_count: quarantinedFacts.length,
    },
  };
}

/**
 * Compact operational memory block (<= 2,600 chars) for McSecretary admin Telegram chat volatile context:
 * summarizes active holds/boundaries + top 5 ranked actions + top 5 active threads.
 */
export function compileTelegramMemoryBlock(db: Database.Database, nowIso: string): string {
  const rev = getCurrentRev(db);
  const nowMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);

  const allGoals = db.prepare('SELECT * FROM ops_goals').all() as OpsGoalRow[];
  const goalsById = new Map<string, OpsGoalRow>(allGoals.map((g) => [g.goal_id, g]));

  const holds = db.prepare(`
    SELECT * FROM ops_facts
    WHERE valid_until IS NULL AND quarantined_at IS NULL AND review_after > ?
      AND category IN ('hold', 'authority', 'policy', 'rule')
    ORDER BY pinned_tier0 DESC, fact_key ASC
    LIMIT 10
  `).all(nowIso) as OpsFactRow[];

  const rawThreads = db.prepare(
    "SELECT * FROM ops_threads WHERE status IN ('active','blocked','on_hold') ORDER BY impact_usd DESC, thread_id ASC",
  ).all() as OpsThreadRow[];
  const activeThreads = rawThreads.filter((t) => {
    const g = goalsById.get(t.goal_id);
    return !g || (g.status !== 'paused' && g.status !== 'dropped');
  });
  const threadsById = new Map<string, OpsThreadRow>(rawThreads.map((t) => [t.thread_id, t]));

  const rawActions = db.prepare(
    "SELECT * FROM ops_actions WHERE status IN ('ready','in_progress','waiting','needs_robert')",
  ).all() as OpsActionRow[];
  const activeActions = rawActions
    .filter((a) => {
      const t = threadsById.get(a.thread_id);
      const g = t ? goalsById.get(t.goal_id) : undefined;
      return !g || (g.status !== 'paused' && g.status !== 'dropped');
    })
    .map((a) => ({ a, score: scoreAction(a, threadsById.get(a.thread_id), threadsById.get(a.thread_id) ? goalsById.get(threadsById.get(a.thread_id)!.goal_id) : undefined, nowMs) }))
    .sort((x, y) => y.score - x.score || x.a.action_id.localeCompare(y.a.action_id))
    .slice(0, 5);

  if (holds.length === 0 && activeActions.length === 0 && activeThreads.length === 0 && rev === 0) {
    return '';
  }

  const lines: string[] = [`OPERATIONAL WORKING MEMORY (rev ${rev}):`];
  if (holds.length > 0) {
    lines.push('Standing Holds & Boundaries:');
    for (const h of holds) {
      lines.push(`- [${h.category}] ${h.fact_key}: ${h.value_display.slice(0, 160)}`);
    }
  }
  if (activeActions.length > 0) {
    lines.push('Top Open Actions:');
    for (const { a } of activeActions) {
      const asked = isNeedsRobertAlreadyAsked(a) ? '[ASKED — DO NOT RE-ASK] ' : '';
      lines.push(`- ${asked}[${a.action_id}] (${a.status}): ${a.what.slice(0, 160)}`);
    }
  }
  if (activeThreads.length > 0) {
    lines.push('Active Threads:');
    for (const t of activeThreads.slice(0, 5)) {
      lines.push(`- [${t.thread_id}] (${t.stage}): ${t.story_so_far.slice(0, 190)}`);
    }
  }

  const out = lines.join('\n');
  if (out.length <= TELEGRAM_MEMORY_MAX_CHARS) return out;
  return `${out.slice(0, TELEGRAM_MEMORY_MAX_CHARS - 4).trimEnd()}\n...`;
}
