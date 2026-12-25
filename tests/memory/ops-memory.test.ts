import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/db/schema.js';
import {
  TELEGRAM_MEMORY_MAX_CHARS,
  WORKING_MEMORY_MAX_BYTES,
  compileTelegramMemoryBlock,
  compileWorkingMemory,
} from '../../src/memory/compiler.js';
import {
  MAX_OPS_EVENTS,
  MAX_OPS_FACT_VERSIONS,
  runMemoryGc,
} from '../../src/memory/gc.js';
import { ingestFeedback } from '../../src/memory/intake.js';
import {
  getCurrentRev,
  nextRev,
  type OpsActionRow,
  type OpsFactRow,
  type OpsFactVersionRow,
  type OpsResolutionRow,
  type OpsThreadRow,
} from '../../src/memory/schema.js';
import {
  MAX_THREAD_EXTERNAL_REFS,
  STORY_SO_FAR_MAX,
  applyMemoryBatch,
  getMemoryChanges,
  getMemoryRules,
  queryMemoryContext,
} from '../../src/memory/store.js';
import { createSpineRouter, type SpineRouterDeps } from '../../src/spine/api-routes.js';
import { parseAgentPolicy } from '../../src/spine/agent-policy.js';
import { storeOsSnapshot, type OsSnapshotBody } from '../../src/spine/os-store.js';
import { handleMcpRequest } from '../../src/os/mcp.js';
import { buildChatSystemBlocks, type ChatPromptUser } from '../../src/chat-prompt.js';

const T0 = '2026-12-22T18:00:00.000Z';
const T1 = '2026-12-22T18:05:00.000Z';
const T2 = '2026-12-22T18:10:00.000Z';

function fakeReq(method: string, url: string, body?: unknown, auth?: string): http.IncomingMessage {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  return Object.assign(stream, {
    method,
    url,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
    },
  }) as unknown as http.IncomingMessage;
}

function fakeRes(): { res: http.ServerResponse; out: { status: number; body: string } } {
  const out = { status: 0, body: '' };
  const res = {
    writeHead(status: number) {
      out.status = status;
      return res;
    },
    end(chunk?: string | Buffer, cb?: () => void) {
      if (chunk !== undefined) out.body += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      cb?.();
      return res;
    },
  } as unknown as http.ServerResponse;
  return { res, out };
}

describe('Operational Working Memory Spine (Rule 7 Suite)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    initializeSchema(db);
  });

  afterEach(() => {
    db.close();
  });

  it('initializes all 8 ops_* tables idempotently and increments rev atomically', () => {
    initializeSchema(db); // second run must be 100% idempotent
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ops_%'").all() as Array<{ name: string }>)
      .map((r) => r.name)
      .sort();
    expect(tables).toEqual([
      'ops_actions',
      'ops_events',
      'ops_fact_versions',
      'ops_facts',
      'ops_goals',
      'ops_meta',
      'ops_resolutions',
      'ops_threads',
    ]);
    expect(getCurrentRev(db)).toBe(0);
    expect(nextRev(db)).toBe(1);
    expect(nextRev(db)).toBe(2);
    expect(getCurrentRev(db)).toBe(2);
  });

  it('handles all 9 OpsMutation ops, open dedupe_key merge, 2-slot story_so_far rollup <= 600 chars, fact versions, resolves_on_fact_key auto-close, and batch idempotency', () => {
    const longAnchor = 'Alake Wave 1 12-piece launch sewing in Chicago factory while waiting on European swim & linen fabric shipments and trims reconciliation across multiple mills and dye houses. '.repeat(3);

    const b1 = applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'seed',
      idempotency_key: 'batch-core-1',
      mutations: [
        {
          op: 'upsert_goal',
          goal: {
            goal_id: 'goal:2027-profit-500k',
            kind: 'north_star',
            title: '2027 $500k Net Profit Above Base Pay',
            target_metric: '$500,000 net profit with $50k cash floor',
            annual_impact_usd: 500_000,
            cfo_gate: '$50k minimum cash floor',
            owner_seat: 'cfo',
            status: 'active',
            priority_weight: 2.0,
          },
        },
        {
          op: 'upsert_thread',
          thread: {
            thread_id: 'thread:alake-wave1',
            goal_id: 'goal:2027-profit-500k',
            title: 'Alake Wave 1 Sample Sewing & Fabric Arrivals',
            brand_id: 'alake',
            owner_seat: 'cdo',
            stage: 'sampling',
            status: 'active',
            anchor_sentence: longAnchor,
            external_refs: ['PO 1053', 'PO 1057'],
            impact_usd: 85_000,
          },
        },
        {
          op: 'upsert_action',
          action_id: 'act:linas-po1053-check',
          thread_id: 'thread:alake-wave1',
          what: 'Confirm Linas PO 1053 linen delivery date',
          why_important: 'Unlocks Wave 1 linen dresses',
          impact_usd: 25_000,
          owner_type: 'ai_purchasing',
          status: 'waiting',
          dedupe_key: 'po:1053:arrival',
          resolves_on_fact_key: 'order_state:po_1053',
          source_ref: 'kanban:po:1053',
        },
        {
          op: 'upsert_action',
          action_id: 'act:carvico-po1057',
          thread_id: 'thread:alake-wave1',
          what: 'Receive Carvico PO 1057 swim fabric',
          why_important: 'Unlocks swim styles',
          impact_usd: 30_000,
          owner_type: 'ai_receiving',
          status: 'ready',
          dedupe_key: 'po:1057:receive',
          source_ref: 'kanban:po:1057',
        },
      ],
    }, T0);

    expect(b1.ok).toBe(true);
    expect(b1.duplicate).toBe(false);
    expect(b1.applied).toBe(4);

    // Replaying exact idempotency_key is a zero-op duplicate
    const dup = applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'seed',
      idempotency_key: 'batch-core-1',
      mutations: [{ op: 'upsert_goal', goal_id: 'goal:should-not-run', title: 'X' }],
    }, T1);
    expect(dup.duplicate).toBe(true);
    expect(dup.applied).toBe(0);
    expect(dup.rev).toBe(b1.rev);

    // Upserting another open action with same dedupe_key merges instead of crashing uq_ops_actions_open_dedupe!
    const merged = applyMemoryBatch(db, {
      actor: 'system',
      surface: 'sync',
      idempotency_key: 'batch-dedupe-merge',
      mutations: [{
        op: 'upsert_action',
        action_id: 'act:different-id-same-dedupe',
        thread_id: 'thread:alake-wave1',
        what: 'Receive Carvico PO 1057 swim fabric (updated ETA Dec 23)',
        impact_usd: 32_000,
        dedupe_key: 'po:1057:receive',
      }],
    }, T1);
    expect(merged.applied).toBe(1);
    const open1057 = db.prepare("SELECT * FROM ops_actions WHERE dedupe_key = 'po:1057:receive'").all() as OpsActionRow[];
    expect(open1057).toHaveLength(1);
    expect(open1057[0]!.action_id).toBe('act:carvico-po1057');
    expect(open1057[0]!.impact_usd).toBe(32_000);

    // Lease mutex check on act:carvico-po1057
    const leaseA = applyMemoryBatch(db, {
      actor: 'worker-a',
      surface: 'worker',
      idempotency_key: 'lease-a-1',
      mutations: [{ op: 'lease_action', action_id: 'act:carvico-po1057', lease_holder: 'worker-a', ttl_seconds: 600 }],
    }, T1);
    expect(leaseA.applied).toBe(1);
    expect(leaseA.conflicts).toHaveLength(0);

    const leaseB = applyMemoryBatch(db, {
      actor: 'worker-b',
      surface: 'worker',
      idempotency_key: 'lease-b-1',
      mutations: [{ op: 'lease_action', action_id: 'act:carvico-po1057', lease_holder: 'worker-b', ttl_seconds: 600 }],
    }, T1);
    expect(leaseB.applied).toBe(0);
    expect(leaseB.conflicts[0]?.kind).toBe('lease_busy');

    // Complete 3 actions/facts sequentially -> thread keeps strictly last 2 deltas and story_so_far <= 600 chars!
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'terminal',
      idempotency_key: 'complete-1057',
      mutations: [{
        op: 'complete_action',
        action_id: 'act:carvico-po1057',
        status: 'done',
        outcome_summary: 'Carvico PO 1057 received and inspected at Arthington',
      }],
    }, T1);

    // Upsert fact that matches resolves_on_fact_key = 'order_state:po_1053' -> auto-closes act:linas-po1053-check!
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'terminal',
      idempotency_key: 'fact-po1053-1',
      mutations: [{
        op: 'upsert_fact',
        fact_key: 'order_state:po_1053',
        category: 'order_state',
        value: 'in_transit_memphis',
        value_display: 'Linas PO 1053 cleared Memphis customs',
      }],
    }, T1);

    const closedByFact = db.prepare("SELECT * FROM ops_actions WHERE action_id = 'act:linas-po1053-check'").get() as OpsActionRow;
    expect(closedByFact.status).toBe('done');
    expect(closedByFact.outcome_summary).toContain('order_state:po_1053');

    // Overwrite fact order_state:po_1053 -> archives prior version to ops_fact_versions and returns override notice!
    const factUpdate = applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'terminal',
      idempotency_key: 'fact-po1053-2',
      mutations: [{
        op: 'upsert_fact',
        fact_key: 'order_state:po_1053',
        category: 'order_state',
        value: 'delivered_factory',
        value_display: 'Linas PO 1053 delivered to 4901 W Arthington dock',
      }],
    }, T2);
    expect(factUpdate.overrides).toEqual([{
      fact_key: 'order_state:po_1053',
      old_display: 'Linas PO 1053 cleared Memphis customs',
      new_display: 'Linas PO 1053 delivered to 4901 W Arthington dock',
    }]);

    const factRows = db.prepare("SELECT * FROM ops_facts WHERE fact_key = 'order_state:po_1053'").all() as OpsFactRow[];
    expect(factRows).toHaveLength(1);
    const versions = db.prepare("SELECT * FROM ops_fact_versions WHERE fact_key = 'order_state:po_1053'").all() as OpsFactVersionRow[];
    expect(versions).toHaveLength(1);
    expect(versions[0]!.value_display).toBe('Linas PO 1053 cleared Memphis customs');
    expect(versions[0]!.valid_until).toBe(T2);

    // Add & complete a 3rd action to verify 2-delta FIFO cap and <= 600 char story_so_far
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'terminal',
      idempotency_key: 'third-delta',
      mutations: [
        {
          op: 'upsert_action',
          action_id: 'act:alake-fit-review',
          thread_id: 'thread:alake-wave1',
          what: 'Approve Wave 1 fit samples',
        },
        {
          op: 'complete_action',
          action_id: 'act:alake-fit-review',
          outcome_summary: 'All 12 Alake Wave 1 fit samples approved',
        },
      ],
    }, T2);

    const thread = db.prepare("SELECT * FROM ops_threads WHERE thread_id = 'thread:alake-wave1'").get() as OpsThreadRow;
    const deltas = JSON.parse(thread.recent_deltas_json) as string[];
    expect(deltas).toHaveLength(2);
    expect(deltas[0]).toContain('order_state:po_1053');
    expect(deltas[1]).toContain('All 12 Alake Wave 1 fit samples approved');
    expect(thread.story_so_far.length).toBeLessThanOrEqual(STORY_SO_FAR_MAX);
    expect(thread.story_so_far).toContain('All 12 Alake Wave 1 fit samples approved');

    // Compiled working memory must NOT contain any of the closed actions!
    const compiled = compileWorkingMemory(db, T2);
    expect(compiled.markdown).not.toContain('act:carvico-po1057');
    expect(compiled.markdown).not.toContain('act:linas-po1053-check');
    expect(compiled.markdown).not.toContain('act:alake-fit-review');
    expect(compiled.markdown).toContain('thread:alake-wave1');
  });

  it('enforces Authority Shield (409 on Grok bot overwrite of robert_direct hold/policy) and AGENT_POLICY route auth', async () => {
    const ADMIN_UNRESTRICTED = 'key-finance-unrestricted-123456';
    const OS_SNAP_KEY = 'key-os-snapshot-1234567890';
    const GROK_FRANK_KEY = 'key-grok-frank-1234567890';
    const GROK_BOTS_KEY = 'key-grok-bots-1234567890';
    const GROK_INBOX_KEY = 'key-grok-inbox-1234567890';
    const RUNNER_KEY = 'key-runner-readonly-123456';
    const MEM_WRITER_KEY = 'key-runner-memwrite-123456';

    const agentKeys = new Map<string, string>([
      [ADMIN_UNRESTRICTED, 'finance'],
      [OS_SNAP_KEY, 'os-snapshot'],
      [GROK_FRANK_KEY, 'grok-frank'],
      [GROK_BOTS_KEY, 'grok-bots'],
      [GROK_INBOX_KEY, 'grok-inbox'],
      [RUNNER_KEY, 'runner'],
      [MEM_WRITER_KEY, 'runner-writer'],
    ]);

    const policy = parseAgentPolicy(JSON.stringify({
      'os-snapshot': { os_snapshot: true },
      'grok-frank': { events: { post_types: ['grok_action'], drain_types: ['grok_task_frank'], source_hand: 'self' } },
      'grok-bots': { events: { post_types: ['grok_report'], drain_types: ['grok_task_*'], source_hand: 'grok-*' } },
      'grok-inbox': { admin_read: true, inbox_sweep_log: true },
      runner: { runs: true },
      'runner-writer': { runs: true, memory_write: true },
    }), agentKeys.values());

    const wakes: Array<{ type: string; id: number }> = [];
    const handle = createSpineRouter({
      db,
      now: () => T0,
      agentKeys,
      agentPolicy: policy,
      brandsDir: path.join(process.cwd(), 'config', 'brands'),
      file: async () => ({ id: 1, routed: 'card' }),
      handFetch: (vi.fn() as unknown) as SpineRouterDeps['handFetch'],
      env: {},
      wake: (type, id) => wakes.push({ type, id }),
    });

    const call = async (method: string, url: string, key: string, body?: unknown) => {
      const r = fakeRes();
      await handle(fakeReq(method, url, body, `Bearer ${key}`), r.res);
      return { status: r.out.status, body: JSON.parse(r.out.body) as Record<string, unknown> };
    };

    // 1. Seed Robert's direct VF billing hold via Mac mini grok-inbox bridge
    const seedHold = await call('POST', '/spine/memory/batch', GROK_INBOX_KEY, {
      actor: 'robert',
      surface: 'mac_cli',
      idempotency_key: 'seed-vf-hold',
      mutations: [{
        op: 'upsert_fact',
        fact_key: 'billing:vf:owner',
        category: 'hold',
        value: 'merab_only',
        value_display: 'Merab owns all VF shipping papers, PO pricing & QBO invoicing — HANDS OFF',
        authority_tier: 'robert_direct',
        ttl_days: 90,
      }],
    });
    expect(seedHold.status).toBe(200);
    expect(seedHold.body.applied).toBe(1);

    // 2. Restricted non-memory key (runner) CAN read GET /spine/memory/rules & briefing, CANNOT write POST /spine/memory/batch
    const rulesRead = await call('GET', '/spine/memory/rules', RUNNER_KEY);
    expect(rulesRead.status).toBe(200);
    expect((rulesRead.body.holds as Array<{ fact_key: string }>).map((h) => h.fact_key)).toContain('billing:vf:owner');
    expect((rulesRead.body.anti_echo_rules as string[]).length).toBeGreaterThanOrEqual(3);

    const runnerWrite = await call('POST', '/spine/memory/batch', RUNNER_KEY, {
      idempotency_key: 'runner-blocked',
      mutations: [],
    });
    expect(runnerWrite.status).toBe(403);

    // Explicit memory_write: true key succeeds
    const explicitWriter = await call('POST', '/spine/memory/batch', MEM_WRITER_KEY, {
      idempotency_key: 'runner-writer-ok',
      mutations: [{
        op: 'upsert_fact',
        fact_key: 'metric:sewing_ratio',
        category: 'metric',
        value: 1.48,
        value_display: 'Sewing labor ratio 1.48x',
        authority_tier: 'live_api',
      }],
    });
    expect(explicitWriter.status).toBe(200);

    // 3. grok-frank attempts to overwrite Robert's billing:vf:owner hold spoofing actor='robert' -> HTTP 409!
    const frankOverwrite = await call('POST', '/spine/memory/batch', GROK_FRANK_KEY, {
      actor: 'robert',
      idempotency_key: 'frank-spoof-1',
      mutations: [{
        op: 'upsert_fact',
        fact_key: 'billing:vf:owner',
        category: 'hold',
        value: 'frank_can_bill',
        value_display: 'Frank can SHIPPED-scan VF billed orders now',
        authority_tier: 'robert_direct',
      }],
    });
    expect(frankOverwrite.status).toBe(409);
    const vfFact = db.prepare("SELECT * FROM ops_facts WHERE fact_key = 'billing:vf:owner'").get() as OpsFactRow;
    expect(vfFact.value_display).toContain('Merab owns all VF shipping papers');
    expect(vfFact.authority_tier).toBe('robert_direct');

    const refusedEvent = db.prepare("SELECT * FROM ops_events WHERE event_kind = 'fact_conflict_refused'").get() as { actor: string } | undefined;
    expect(refusedEvent?.actor).toBe('bot:grok-frank');

    // 4. grok-frank writing inventory fact is capped to staff_verified; grok-bots is capped to agent_inferred
    const frankInv = await call('POST', '/spine/memory/batch', GROK_FRANK_KEY, {
      actor: 'robert',
      idempotency_key: 'frank-ich-count',
      mutations: [{
        op: 'upsert_fact',
        fact_key: 'inventory:fabric:ICH_yards',
        category: 'inventory',
        value: 2000,
        value_display: '2,000 yd Parras ICH denim counted on floor',
        authority_tier: 'robert_direct',
      }],
    });
    expect(frankInv.status).toBe(200);
    expect((db.prepare("SELECT authority_tier FROM ops_facts WHERE fact_key = 'inventory:fabric:ICH_yards'").get() as { authority_tier: string }).authority_tier)
      .toBe('staff_verified');

    const botsFact = await call('POST', '/spine/memory/batch', GROK_BOTS_KEY, {
      actor: 'robert',
      idempotency_key: 'bots-note-1',
      mutations: [{
        op: 'upsert_fact',
        fact_key: 'order_state:test_bot_note',
        category: 'order_state',
        value: 'pending',
        value_display: 'Inferred pending state',
        authority_tier: 'robert_direct',
      }],
    });
    expect(botsFact.status).toBe(200);
    expect((db.prepare("SELECT authority_tier FROM ops_facts WHERE fact_key = 'order_state:test_bot_note'").get() as { authority_tier: string }).authority_tier)
      .toBe('agent_inferred');

    // 5. GET /spine/memory/changes?since_rev=0 & GET /spine/memory/context?q=ICH & GET /spine/memory/briefing
    const changes = await call('GET', '/spine/memory/changes?since_rev=0', RUNNER_KEY);
    expect(changes.status).toBe(200);
    expect(changes.body.rev).toBe(changes.body.current_rev);
    expect((changes.body.facts as unknown[]).length).toBeGreaterThanOrEqual(3);

    const ctxRes = await call('GET', '/spine/memory/context?q=ICH', RUNNER_KEY);
    expect(ctxRes.status).toBe(200);
    expect((ctxRes.body.facts as Array<{ fact_key: string }>).map((f) => f.fact_key)).toContain('inventory:fabric:ICH_yards');

    const briefRes = await call('GET', '/spine/memory/briefing', RUNNER_KEY);
    expect(briefRes.status).toBe(200);
    expect(typeof briefRes.body.markdown).toBe('string');
    expect((briefRes.body.bytes as number)).toBeLessThanOrEqual(WORKING_MEMORY_MAX_BYTES);

    // 6. resolve_item via /spine/memory/batch wakes grok_task_chief with terminal item_resolved event
    const resolveRes = await call('POST', '/spine/memory/batch', OS_SNAP_KEY, {
      actor: 'robert',
      idempotency_key: 'resolve-vf-1730',
      mutations: [{
        op: 'resolve_item',
        item_id: 'vf-invoice-1730',
        aliases: ['inv-1730'],
        entity_ref: '#1730',
        status: 'done',
        resolution_note: 'Merab billed VF Invoice #1730 directly in QBO',
      }],
    });
    expect(resolveRes.status).toBe(200);
    expect(wakes.some((w) => w.type === 'grok_task_chief')).toBe(true);
    const chiefEv = db.prepare("SELECT payload FROM spine_events WHERE event_type = 'grok_task_chief' ORDER BY id DESC LIMIT 1").get() as { payload: string };
    const parsedEv = JSON.parse(chiefEv.payload) as { kind: string; terminal: boolean; expects_reply: boolean; args: { item_id: string } };
    expect(parsedEv.kind).toBe('item_resolved');
    expect(parsedEv.terminal).toBe(true);
    expect(parsedEv.expects_reply).toBe(false);
    expect(parsedEv.args.item_id).toBe('vf-invoice-1730');
  });

  it('cascades goal pause across child threads and ready/waiting actions', () => {
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'seed',
      idempotency_key: 'darkaus-setup',
      mutations: [
        {
          op: 'upsert_goal',
          goal_id: 'init:darkaus',
          kind: 'initiative',
          title: 'Darkaus Brand Launch',
          target_metric: 'Wave 1 collection',
          brand_id: 'darkaus',
          owner_seat: 'cdo',
          status: 'active',
          priority_weight: 1.4,
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:darkaus-wave1',
          goal_id: 'init:darkaus',
          title: 'Darkaus Wave 1 Tech Packs',
          brand_id: 'darkaus',
          owner_seat: 'cdo',
          stage: 'design',
          status: 'active',
          anchor_sentence: 'Drafting Darkaus hoodies and heavy tees.',
        },
        {
          op: 'upsert_action',
          action_id: 'act:darkaus-patterns',
          thread_id: 'thread:darkaus-wave1',
          what: 'Compile Darkaus hoodie DXF patterns',
          status: 'ready',
        },
      ],
    }, T0);

    // Pause Darkaus via 4-way feedback intake!
    const paused = ingestFeedback(db, {
      quote: 'Pause Darkaus for now',
      actor: 'robert',
      surface: 'telegram',
      idempotency_key: 'intake-pause-darkaus',
    }, T1);
    expect(paused.classification).toBe('goal_shift');

    const goal = db.prepare("SELECT status, priority_weight FROM ops_goals WHERE goal_id = 'init:darkaus'").get() as { status: string; priority_weight: number };
    expect(goal).toEqual({ status: 'paused', priority_weight: 0 });

    const thread = db.prepare("SELECT status FROM ops_threads WHERE thread_id = 'thread:darkaus-wave1'").get() as { status: string };
    expect(thread.status).toBe('on_hold');

    const action = db.prepare("SELECT status, outcome_summary FROM ops_actions WHERE action_id = 'act:darkaus-patterns'").get() as { status: string; outcome_summary: string };
    expect(action).toEqual({ status: 'dropped', outcome_summary: 'Parent goal paused' });

    const compiled = compileWorkingMemory(db, T1);
    expect(compiled.markdown).not.toContain('init:darkaus');
    expect(compiled.markdown).not.toContain('thread:darkaus-wave1');
    expect(compiled.markdown).not.toContain('act:darkaus-patterns');
  });

  it('executes all 5 deterministic GC sweeps (TTL quarantine, lease reclaim vs quarantine, waiting promotion, thread auto-resolve, >7d vacuum)', () => {
    const tenDaysAgo = '2026-12-10T10:00:00.000Z';
    const oneHourAgo = '2026-12-22T17:00:00.000Z';
    const future = '2027-01-15T00:00:00.000Z';

    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'test',
      idempotency_key: 'gc-fixture',
      mutations: [
        {
          op: 'upsert_fact',
          fact_key: 'cash:stale_balance',
          category: 'cash',
          value: 150_000,
          value_display: '$150,000 old cash snapshot',
          authority_tier: 'live_api',
          review_after: oneHourAgo,
          verify_hint: 'GET quickbooks-sync /api/integration/finance-week',
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:finished-cut',
          goal_id: 'goal:2027-profit-500k',
          title: 'Finished Cut Ticket',
          stage: 'done',
          status: 'active',
          anchor_sentence: 'Cut completed.',
          review_after: future,
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:held-thread',
          goal_id: 'goal:2027-profit-500k',
          title: 'Held Thread Must Not Auto-Resolve',
          stage: 'done',
          status: 'active',
          hold_rule: 'Hold until Robert reviews final dye lot',
          anchor_sentence: 'Dye lot pending.',
          review_after: oneHourAgo,
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:active-work',
          goal_id: 'goal:2027-profit-500k',
          title: 'Active Work',
          stage: 'sewing',
          status: 'active',
          anchor_sentence: 'In progress.',
          review_after: future,
        },
        {
          op: 'upsert_action',
          action_id: 'act:lease-retryable',
          thread_id: 'thread:active-work',
          what: 'Retryable leased task (attempts=1)',
          status: 'in_progress',
          attempts: 1,
          lease_holder: 'worker-1',
          lease_expires_at: oneHourAgo,
        },
        {
          op: 'upsert_action',
          action_id: 'act:lease-exhausted',
          thread_id: 'thread:active-work',
          what: 'Exhausted leased task (attempts=2)',
          status: 'in_progress',
          attempts: 2,
          lease_holder: 'worker-2',
          lease_expires_at: oneHourAgo,
        },
        {
          op: 'upsert_action',
          action_id: 'act:ai-waiting-due',
          thread_id: 'thread:active-work',
          what: 'Poll carrier tracking',
          owner_type: 'ai_purchasing',
          status: 'waiting',
          next_check_at: oneHourAgo,
        },
        {
          op: 'upsert_action',
          action_id: 'act:old-done-vacuum',
          thread_id: 'thread:active-work',
          what: 'Old closed action > 7d',
          status: 'done',
          completed_at: tenDaysAgo,
        },
        {
          op: 'upsert_action',
          action_id: 'act:recent-done-keep',
          thread_id: 'thread:active-work',
          what: 'Recently closed action < 7d',
          status: 'done',
          completed_at: oneHourAgo,
        },
      ],
    }, T0);

    const gc = runMemoryGc(db, T0);
    expect(gc.quarantined_facts).toBe(1);
    expect(gc.reclaimed_leases).toBe(1);
    expect(gc.quarantined_actions).toBe(1);
    expect(gc.promoted_waiting).toBe(1);
    expect(gc.auto_resolved_threads).toBe(1);
    expect(gc.vacuumed_actions).toBe(1);

    const qFact = db.prepare("SELECT quarantined_at, quarantine_reason FROM ops_facts WHERE fact_key = 'cash:stale_balance'").get() as { quarantined_at: string; quarantine_reason: string };
    expect(qFact).toEqual({ quarantined_at: T0, quarantine_reason: 'TTL_EXPIRED' });

    // Quarantined fact must ONLY appear in §5, NEVER in §1..§4!
    const compiled = compileWorkingMemory(db, T0);
    const [beforeS5, s5] = compiled.markdown.split('## §5 Quarantined');
    expect(beforeS5).not.toContain('cash:stale_balance');
    expect(s5).toContain('cash:stale_balance');

    expect((db.prepare("SELECT status, lease_holder FROM ops_actions WHERE action_id = 'act:lease-retryable'").get() as { status: string; lease_holder: string | null }))
      .toEqual({ status: 'ready', lease_holder: null });
    expect((db.prepare("SELECT status, lease_holder FROM ops_actions WHERE action_id = 'act:lease-exhausted'").get() as { status: string; lease_holder: string | null }))
      .toEqual({ status: 'quarantined', lease_holder: null });
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:ai-waiting-due'").get() as { status: string }).status)
      .toBe('ready');
    expect((db.prepare("SELECT status FROM ops_threads WHERE thread_id = 'thread:finished-cut'").get() as { status: string }).status)
      .toBe('resolved');
    expect((db.prepare("SELECT status FROM ops_threads WHERE thread_id = 'thread:held-thread'").get() as { status: string }).status)
      .toBe('active');
    expect(db.prepare("SELECT 1 FROM ops_actions WHERE action_id = 'act:old-done-vacuum'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM ops_actions WHERE action_id = 'act:recent-done-keep'").get()).toBeDefined();

    // Tombstoned fact disappears from §5 too!
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'test',
      idempotency_key: 'tombstone-stale-cash',
      mutations: [{ op: 'tombstone_fact', fact_key: 'cash:stale_balance' }],
    }, T1);
    expect(compileWorkingMemory(db, T1).markdown).not.toContain('cash:stale_balance');
  });

  it('enforces hard <= 12,288 UTF-8 byte ceiling under 130+ synthetic threads/actions, prefixes [ASKED — DO NOT RE-ASK], and caps Telegram block <= 2,600 chars', () => {
    const mutations: Array<Record<string, unknown>> = [
      {
        op: 'upsert_goal',
        goal_id: 'goal:high',
        kind: 'north_star',
        title: '2027 $500k Profit North Star',
        target_metric: '$500k net profit',
        annual_impact_usd: 500_000,
        priority_weight: 2.5,
      },
      {
        op: 'upsert_goal',
        goal_id: 'goal:low',
        kind: 'initiative',
        title: 'Low Priority Side Experiment',
        target_metric: 'Test',
        annual_impact_usd: 5_000,
        priority_weight: 0.4,
      },
      {
        op: 'upsert_fact',
        fact_key: 'hold:vf:billing',
        category: 'hold',
        value: 'merab',
        value_display: 'Merab owns VF billing — HANDS OFF',
        authority_tier: 'robert_direct',
      },
      {
        op: 'upsert_thread',
        thread_id: 'thread:critical-cash',
        goal_id: 'goal:high',
        title: 'Q1 Cash Trough Bridge — $427,923',
        stage: 'execution',
        impact_usd: 427_923,
        anchor_sentence: 'Bridge March 18 cash trough above $50k floor.',
      },
      {
        op: 'upsert_action',
        action_id: 'act:board-q1',
        thread_id: 'thread:critical-cash',
        what: 'Confirm Jan 4 $60k Wintrust -> Chase transfer schedule',
        why_important: 'Covers first January payroll',
        impact_usd: 60_000,
        owner_type: 'robert',
        status: 'needs_robert',
        dedupe_key: 'board:q1',
        attempts: 1,
        source_ref: 'company/decisions.md',
      },
    ];

    for (let i = 0; i < 130; i++) {
      const tid = `thread:synthetic-${String(i).padStart(3, '0')}`;
      mutations.push({
        op: 'upsert_thread',
        thread_id: tid,
        goal_id: 'goal:low',
        title: `Synthetic Workstream #${i} — Multi-byte UTF-8 check (€ / — / §)`,
        stage: 'active',
        impact_usd: 200 + i,
        anchor_sentence: `Detailed narrative for synthetic workstream ${i} covering fabric cutting, sewing SAM ratios, and vendor lead times across multiple factory bundles.`,
      });
      mutations.push({
        op: 'upsert_action',
        action_id: `act:synthetic-${String(i).padStart(3, '0')}`,
        thread_id: tid,
        what: `Low-impact follow-up step ${i} for synthetic bundle check — verify trim count`,
        why_important: 'Routine check',
        impact_usd: 200 + i,
        status: 'ready',
      });
    }

    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'stress_test',
      idempotency_key: 'stress-130',
      mutations,
    }, T0);

    const compiled = compileWorkingMemory(db, T0);
    expect(compiled.bytes).toBe(Buffer.byteLength(compiled.markdown, 'utf8'));
    expect(compiled.bytes).toBeLessThanOrEqual(WORKING_MEMORY_MAX_BYTES);
    expect(compiled.stats.threads_dropped_for_budget + compiled.stats.actions_dropped_for_budget).toBeGreaterThan(0);

    // Highest-ranked action + [ASKED — DO NOT RE-ASK] prefix + Standing Hold MUST survive budget trimming!
    expect(compiled.markdown).toContain('hold:vf:billing');
    expect(compiled.markdown).toContain('[ASKED — DO NOT RE-ASK] **[act:board-q1]**');

    const tgBlock = compileTelegramMemoryBlock(db, T0);
    expect(tgBlock.length).toBeGreaterThan(0);
    expect(tgBlock.length).toBeLessThanOrEqual(TELEGRAM_MEMORY_MAX_CHARS);
    expect(tgBlock).toContain('hold:vf:billing');
    expect(tgBlock).toContain('[ASKED — DO NOT RE-ASK] [act:board-q1]');

    // Verify admin vs member Telegram chat prompt volatile-context isolation!
    const adminUser: ChatPromptUser = { name: 'Robert', business_context: null, accounts: ['rob@dearborndenim.com'], is_admin: true };
    const memberUser: ChatPromptUser = { name: 'Olivier', business_context: null, accounts: ['olivier@dearborndenim.com'], is_admin: false };
    const chatCtx = { dailyContext: 'DAILY', opsMemoryContext: tgBlock, taskContext: 'TASKS', smsContext: 'SMS', emailContext: 'EMAILS' };

    const adminBlocks = buildChatSystemBlocks(adminUser, chatCtx);
    expect(adminBlocks[1]!.text).toContain('OPERATIONAL WORKING MEMORY');
    expect(adminBlocks[1]!.text).toContain('hold:vf:billing');

    const memberBlocks = buildChatSystemBlocks(memberUser, chatCtx);
    expect(memberBlocks[1]!.text).not.toContain('OPERATIONAL WORKING MEMORY');
    expect(memberBlocks[1]!.text).not.toContain('hold:vf:billing');
  });

  it('classifies all 4 deterministic feedback intake routes + fallback and wires /os/mcp tools (os_fact, os_tick, os_briefing, os_context)', () => {
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'seed',
      idempotency_key: 'intake-seed',
      mutations: [
        {
          op: 'upsert_goal',
          goal_id: 'init:long-ryder',
          kind: 'initiative',
          title: 'Long Ryder $39.99 Launch',
          target_metric: 'Two-offer split test',
          brand_id: 'long-ryder',
          priority_weight: 1.4,
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:long-ryder-launch',
          goal_id: 'init:long-ryder',
          title: 'Long Ryder Cut & Price Sync',
          brand_id: 'long-ryder',
          stage: 'cutting',
          anchor_sentence: 'Preparing LR-WO-261214-001 cut on Parras ICH.',
          external_refs: ['LR-WO-261214-001', 'PO 1004'],
        },
        {
          op: 'upsert_action',
          action_id: 'act:board-q2',
          thread_id: 'thread:long-ryder-launch',
          what: 'Decide Long Ryder price point ($39.99 vs $49)',
          status: 'needs_robert',
          dedupe_key: 'board:q2',
          attempts: 1,
        },
      ],
    }, T0);

    // 1. Target shift
    const r1 = ingestFeedback(db, { quote: '2027 profit target is $500k', actor: 'robert', surface: 'terminal' }, T0);
    expect(r1.classification).toBe('goal_shift');
    expect(r1.terminal).toBe(true);

    // 2. Ownership boundary / hold
    const r2 = ingestFeedback(db, { quote: 'Merab handles all VF billing — hands off', actor: 'robert', surface: 'terminal' }, T0);
    expect(r2.classification).toBe('hold_or_boundary');

    // 3. Policy / SOP rule
    const r3 = ingestFeedback(db, { quote: 'Standing rule: auto-book supplier invoice freight variances up to 10%', actor: 'robert', surface: 'terminal' }, T0);
    expect(r3.classification).toBe('policy_or_rule');

    // 4. Completion / board answer -> closes act:board-q2 + tombstones board:q2 in ops_resolutions + emits item_resolved!
    const r4 = ingestFeedback(db, { quote: '[board] q2: Lock $39.99 two-offer split test', actor: 'robert', surface: 'terminal' }, T1);
    expect(r4.classification).toBe('completion_or_resolution');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:board-q2'").get() as { status: string }).status).toBe('done');
    expect((db.prepare("SELECT status FROM ops_resolutions WHERE item_id = 'board:q2'").get() as OpsResolutionRow).status).toBe('done');

    // 5. Fallback milestone note attached via entity token LR-WO-261214-001
    const r5 = ingestFeedback(db, { quote: 'LR-WO-261214-001 markers nested at 83.4% efficiency', actor: 'robert', surface: 'terminal' }, T2);
    expect(r5.classification).toBe('milestone_note');
    expect((db.prepare("SELECT story_so_far FROM ops_threads WHERE thread_id = 'thread:long-ryder-launch'").get() as { story_so_far: string }).story_so_far)
      .toContain('83.4% efficiency');

    // 6. /os/mcp integration: store snapshot, call os_tick (done), os_fact (with ref), os_briefing, os_context
    const snap: OsSnapshotBody = {
      host: 'mac-mini',
      at: T1,
      boot_time: T0,
      fleet: {},
      todo: [{ id: 'wave1-sample-hold', bucket: 'today', rank: 1, do: 'Release Wave 1 samples for cutting' }],
      inflight: [],
      projects: [],
      plan: {},
    };
    storeOsSnapshot(db, snap, 100, T1, 'os-snapshot');

    const mcpCtx = { db, now: () => T2, caller: 'claude-ai-family-1' };

    const tickAns = handleMcpRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'os_tick', arguments: { ref: 'wave1-sample-hold', action: 'done' } },
    }, mcpCtx);
    expect(tickAns.status).toBe(200);
    const resRow = db.prepare("SELECT * FROM ops_resolutions WHERE item_id = 'wave1-sample-hold'").get() as OpsResolutionRow | undefined;
    expect(resRow?.status).toBe('done');
    expect(resRow?.synced_chief_at).toBe(T2);

    const factAns = handleMcpRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'os_fact', arguments: { text: 'Parras PO 1004 scheduled for Dec 23 pickup', ref: 'thread:long-ryder-launch' } },
    }, mcpCtx);
    expect(factAns.status).toBe(200);

    const ctxAns = handleMcpRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'os_context', arguments: { q: 'PO 1004' } },
    }, mcpCtx);
    expect(ctxAns.status).toBe(200);
    const ctxStruct = ((ctxAns.body!.result as { structuredContent: Record<string, unknown> }).structuredContent);
    expect((ctxStruct.threads as Array<{ thread_id: string }>).map((t) => t.thread_id)).toContain('thread:long-ryder-launch');
    expect(String(ctxStruct.summary_markdown)).toContain('Dec 23 pickup');

    const briefAns = handleMcpRequest({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'os_briefing', arguments: {} },
    }, mcpCtx);
    expect(briefAns.status).toBe(200);
    const briefStruct = ((briefAns.body!.result as { structuredContent: Record<string, unknown> }).structuredContent);
    expect((briefStruct.bytes as number)).toBeLessThanOrEqual(WORKING_MEMORY_MAX_BYTES);
    expect(String(briefStruct.markdown)).toContain('Merab handles all VF billing');
  });

  it('regression (Bug 1): queryMemoryContext keeps compound PO/BOL/Invoice/# IDs intact and enforces word boundaries on <=3-char tokens', () => {
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'seed',
      idempotency_key: 'bug1-context-precision',
      mutations: [
        {
          op: 'upsert_thread',
          thread_id: 'thread:floor-efficiency-and-somax',
          goal_id: 'goal:2027-profit-500k',
          title: 'Floor Efficiency & SOMAX Pocket Templates',
          stage: 'active',
          impact_usd: 450_000,
          anchor_sentence: 'SOMAX pocket templates voided; re-auditing stitching SAMs.',
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:dearborn-core-restock',
          goal_id: 'goal:2027-profit-500k',
          title: 'Dearborn Core Restock & Parras PO 1004',
          stage: 'cutting',
          impact_usd: 350_000,
          anchor_sentence: 'Parras PO 1004 pickup Dec 23.',
          external_refs: ['PO 1004'],
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:ballow-wave1',
          goal_id: 'goal:2027-profit-500k',
          title: 'Ballow Wave 1 Poly-Cotton & PFD Dye Wait',
          stage: 'sampling',
          impact_usd: 150_000,
          anchor_sentence: 'Poly-cotton pocketing and stitching check.',
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:alake-wave1-launch',
          goal_id: 'goal:2027-profit-500k',
          title: 'Alake Wave 1 Sample Sewing & Fabric Arrivals',
          stage: 'sampling',
          impact_usd: 120_000,
          anchor_sentence: 'Tracking Carvico PO 1057 and Linas PO 1053 linen.',
          external_refs: ['PO 1049', 'PO 1053', 'PO 1057'],
        },
        {
          op: 'upsert_fact',
          fact_key: 'policy:purchasing:auto_approve_usd',
          category: 'policy',
          value: 2000,
          value_display: 'Supply trims auto-approved under $2,000',
          authority_tier: 'robert_direct',
        },
        {
          op: 'upsert_fact',
          fact_key: 'hold:po_receiver:customer_auto_email',
          category: 'hold',
          value: 'frozen',
          value_display: 'External customer auto-emails frozen',
          authority_tier: 'robert_direct',
        },
        {
          op: 'upsert_fact',
          fact_key: 'billing:vf:owner',
          category: 'hold',
          value: 'merab',
          value_display: 'Merab owns all VF shipping papers & QBO invoicing — HANDS OFF',
          authority_tier: 'robert_direct',
        },
        {
          op: 'upsert_fact',
          fact_key: 'inventory:fabric:ICH_yards',
          category: 'inventory',
          value: 2000,
          value_display: 'Parras ICH cotton denim: 2,000 yd on hand',
          authority_tier: 'staff_verified',
        },
        {
          op: 'resolve_item',
          item_id: 'vf-invoice-1730',
          entity_ref: 'invoice:1730',
          status: 'not_mine',
          resolution_note: 'Merab owns VF billing (#1730)',
        },
      ],
    }, T0);

    // "PO 1053" must NOT leak bare "po" into "pocket", "poly-cotton", "PO 1004", "po_receiver", or "policy:*"!
    const poOnly = queryMemoryContext(db, 'PO 1053', T0);
    expect(poOnly.threads.map((t) => t.thread_id)).toEqual(['thread:alake-wave1-launch']);
    expect(poOnly.facts).toHaveLength(0);

    // "status on PO 1053 and VF #1730?" matches Alake PO 1053 + VF hold + vf-invoice-1730 with zero "pocket"/"poly-cotton"/"policy:*" leaks
    const combined = queryMemoryContext(db, 'status on PO 1053 and VF #1730?', T0);
    expect(combined.threads.map((t) => t.thread_id)).toEqual(['thread:alake-wave1-launch']);
    expect(combined.resolutions.map((r) => r.item_id)).toEqual(['vf-invoice-1730']);
    expect(combined.facts.map((f) => f.fact_key)).toEqual(['billing:vf:owner']);

    // Short <=3-char token "ICH" matches inventory:fabric:ICH_yards across underscore boundary, NOT "stitching" in Ballow/SOMAX!
    const ichOnly = queryMemoryContext(db, 'ICH', T0);
    expect(ichOnly.facts.map((f) => f.fact_key)).toEqual(['inventory:fabric:ICH_yards']);
    expect(ichOnly.threads).toHaveLength(0);
  });

  it('regression (Bug 3.1): ingestFeedback does NOT prematurely close multi-PO / multi-clause actions when paying a single PO', () => {
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'seed',
      idempotency_key: 'bug3-multi-po-seed',
      mutations: [
        {
          op: 'upsert_thread',
          thread_id: 'thread:alake-wave1-launch',
          goal_id: 'goal:2027-profit-500k',
          title: 'Alake Wave 1 Launch',
          brand_id: 'alake',
          stage: 'sampling',
          status: 'active',
          anchor_sentence: '12 Wave 1 samples cut; sewing with Rose from Dec 28.',
          external_refs: ['PO 1049', 'PO 1053', 'PO 1057'],
          impact_usd: 120_000,
        },
        {
          op: 'upsert_action',
          action_id: 'act:alake-wave1-sew-and-receive',
          thread_id: 'thread:alake-wave1-launch',
          what: 'Sew 12 already-cut Alake Wave 1 samples with Rose (from Dec 28) & book Sportek PO 1049 / track Carvico PO 1057 & Linas PO 1053 EXW quote',
          why_important: 'Core Wave 1 launch execution',
          impact_usd: 120_000,
          owner_type: 'human_floor',
          status: 'ready',
          dedupe_key: 'alake:wave1:sew',
          source_ref: 'company/now.md',
        },
        {
          op: 'upsert_action',
          action_id: 'act:pay-sportek-po1049',
          thread_id: 'thread:alake-wave1-launch',
          what: 'Pay Sportek proforma invoice for PO 1049',
          why_important: 'Releases swim lining shipment',
          impact_usd: 4_200,
          owner_type: 'robert',
          status: 'ready',
          dedupe_key: 'alake:sportek:pay',
          source_ref: 'company/now.md',
        },
      ],
    }, T0);

    // Paying PO 1053 must record cash:po_1053 + roll milestone into thread story_so_far WITHOUT closing the 3-PO sewing action!
    const paid1053 = ingestFeedback(db, {
      quote: 'Paid Linas $3,480 for PO 1053',
      actor: 'robert',
      surface: 'terminal',
      idempotency_key: 'tell-paid-linas-1053',
    }, T1);
    expect(paid1053.classification).toBe('completion_or_resolution');

    const bundledAfter1053 = db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:alake-wave1-sew-and-receive'").get() as { status: string };
    expect(bundledAfter1053.status).toBe('ready');

    const cashFact = db.prepare("SELECT value_display, thread_id FROM ops_facts WHERE fact_key = 'cash:po_1053'").get() as { value_display: string; thread_id: string };
    expect(cashFact).toEqual({
      value_display: 'Paid Linas $3,480 for PO 1053',
      thread_id: 'thread:alake-wave1-launch',
    });

    const threadAfter1053 = db.prepare("SELECT story_so_far FROM ops_threads WHERE thread_id = 'thread:alake-wave1-launch'").get() as { story_so_far: string };
    expect(threadAfter1053.story_so_far).toContain('Paid Linas $3,480 for PO 1053');

    // Conversely, paying PO 1049 DOES auto-close the dedicated single-PO action act:pay-sportek-po1049 while STILL keeping the bundled sewing action open!
    ingestFeedback(db, {
      quote: 'Paid Sportek $2,190 for PO 1049',
      actor: 'robert',
      surface: 'terminal',
      idempotency_key: 'tell-paid-sportek-1049',
    }, T2);

    const singleAfter1049 = db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-sportek-po1049'").get() as { status: string };
    expect(singleAfter1049.status).toBe('done');

    const bundledAfter1049 = db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:alake-wave1-sew-and-receive'").get() as { status: string };
    expect(bundledAfter1049.status).toBe('ready');
  });

  it('regression: blocks false action closures & thread-delta wipes on record-only/EOD/deploy relays & negated verbs while preserving real completions & board Q# answers', () => {
    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'seed',
      idempotency_key: 'relay-negation-seed',
      mutations: [
        {
          op: 'upsert_goal',
          goal_id: 'init:dearborn-core-stock',
          kind: 'initiative',
          title: 'Dearborn Core Stock',
          target_metric: 'Core restock',
          brand_id: 'dearborn-denim',
          status: 'active',
        },
        {
          op: 'upsert_thread',
          thread_id: 'thread:dearborn-core-restock',
          goal_id: 'init:dearborn-core-stock',
          title: 'Dearborn Core Restock & Parras PO 1004',
          brand_id: 'dearborn-denim',
          stage: 'in_transit',
          status: 'active',
          anchor_sentence: 'Parras PO 1004 denim inbound for Dearborn core restock.',
          recent_deltas: ['[2026-12-22] Parras confirmed Dec 23 border pickup'],
          external_refs: ['PO 1004'],
          impact_usd: 250_000,
        },
        {
          op: 'upsert_action',
          action_id: 'act:receive-po-1004',
          thread_id: 'thread:dearborn-core-restock',
          what: 'Receive Parras PO 1004 denim rolls at Arthington',
          status: 'ready',
          impact_usd: 45_000,
        },
        {
          op: 'upsert_action',
          action_id: 'act:pay-po-1003',
          thread_id: 'thread:dearborn-core-restock',
          what: 'Pay PO 1003 deposit',
          status: 'ready',
          impact_usd: 3_200,
        },
        {
          op: 'upsert_action',
          action_id: 'act:pay-inv-1744',
          thread_id: 'thread:dearborn-core-restock',
          what: 'Pay freight Invoice #1744',
          status: 'ready',
          impact_usd: 1_850,
        },
        {
          op: 'upsert_action',
          action_id: 'act:pay-cst-7844',
          thread_id: 'thread:dearborn-core-restock',
          what: 'Pay CST bond Invoice #7844',
          status: 'ready',
          impact_usd: 420,
        },
        {
          op: 'upsert_action',
          action_id: 'act:board-q30',
          thread_id: 'thread:dearborn-core-restock',
          what: 'Approve buying pocket cards for Dearborn Denim floor?',
          status: 'needs_robert',
          dedupe_key: 'board:q30',
          attempts: 1,
        },
      ],
    }, T0);

    const beforeThread = db.prepare("SELECT recent_deltas_json FROM ops_threads WHERE thread_id = 'thread:dearborn-core-restock'").get() as { recent_deltas_json: string };

    // 1. Record-only relay + EOD reconciliation relay + Shipped-and-verified-live software deploy summary
    const rel1 = ingestFeedback(db, {
      quote: 'Record-only relay: daily purchasing summary — change no PO status. Nothing placed, paid, cancelled or changed. Open: PO 1004 ($14,200).',
      actor: 'bot:grok-chief',
      surface: 'spine_intake',
    }, T1);
    expect(rel1.classification).toBe('record_only');
    expect(rel1.mutations_applied).toBe(0);

    const rel2 = ingestFeedback(db, {
      quote: 'RELAY: End of day daily reconciliation — PO 1004 ($14,200) still in transit; nothing paid or settled.',
      actor: 'bot:grok-chief',
      surface: 'spine_intake',
    }, T1);
    expect(rel2.classification).toBe('record_only');
    expect(rel2.mutations_applied).toBe(0);

    const deployMsg = ingestFeedback(db, {
      quote: 'Shipped and verified live: (1) dearborn-ai-agents PR #39 voice webhook fix, (2) purchase-order-receiver status check',
      actor: 'robert',
      surface: 'terminal',
    }, T1);
    expect(deployMsg.classification).toBe('record_only');
    expect(deployMsg.mutations_applied).toBe(0);

    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:receive-po-1004'").get() as { status: string }).status).toBe('ready');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-inv-1744'").get() as { status: string }).status).toBe('ready');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:board-q30'").get() as { status: string }).status).toBe('needs_robert');
    const afterRelaysThread = db.prepare("SELECT recent_deltas_json FROM ops_threads WHERE thread_id = 'thread:dearborn-core-restock'").get() as { recent_deltas_json: string };
    expect(afterRelaysThread.recent_deltas_json).toBe(beforeThread.recent_deltas_json);
    expect((db.prepare("SELECT COUNT(*) AS n FROM ops_facts WHERE fact_key LIKE 'cash:po_%' OR fact_key LIKE 'order_state:shipped_and_verified_live%'").get() as { n: number }).n).toBe(0);

    // 2. Clause-level negated verbs, questions (including space before '?'), and "CST, Inc." abbreviations must NOT trigger completion_or_resolution
    for (const neg of [
      'Nothing placed, paid, cancelled or changed on PO 1004',
      'Invoice #1744 not paid yet',
      'PO 1004 was never sent by carrier',
      'No wire paid or transferred for Invoice #1744',
      'Nothing to CST, Inc. on Invoice #7844 was paid.',
      'Was Invoice #1744 paid ?',
    ]) {
      const negRes = ingestFeedback(db, { quote: neg, actor: 'robert', surface: 'terminal' }, T1);
      expect(negRes.classification).not.toBe('completion_or_resolution');
    }
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:receive-po-1004'").get() as { status: string }).status).toBe('ready');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-po-1003'").get() as { status: string }).status).toBe('ready');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-inv-1744'").get() as { status: string }).status).toBe('ready');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-cst-7844'").get() as { status: string }).status).toBe('ready');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:board-q30'").get() as { status: string }).status).toBe('needs_robert');

    // 3. Real completions (including "RELAY from Chief:", mixed negated + affirmative clauses, ", not PO 1003", and "CST, Inc. $1,000.00") close cleanly
    const paid1744 = ingestFeedback(db, {
      quote: 'Not sure about PO 1003, but RELAY from Chief: Robert says paid Invoice #1744, not PO 1003',
      actor: 'robert',
      surface: 'terminal',
      entity_refs: ['PO 1003', 'Invoice #1744'],
    }, T2);
    expect(paid1744.classification).toBe('completion_or_resolution');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-inv-1744'").get() as { status: string }).status).toBe('done');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-po-1003'").get() as { status: string }).status).toBe('ready');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:board-q30'").get() as { status: string }).status).toBe('needs_robert');

    const cstPaid = ingestFeedback(db, {
      quote: 'Not sure about PO 1003, we paid CST, Inc. $1,000.00 for Invoice #7844',
      actor: 'robert',
      surface: 'terminal',
      entity_refs: ['PO 1003', 'Invoice #7844'],
    }, T2);
    expect(cstPaid.classification).toBe('completion_or_resolution');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-cst-7844'").get() as { status: string }).status).toBe('done');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:pay-po-1003'").get() as { status: string }).status).toBe('ready');
    expect(db.prepare("SELECT 1 FROM ops_facts WHERE fact_key = 'cash:invoice_7844'").get()).toBeDefined();

    const rec1004 = ingestFeedback(db, { quote: 'Received PO 1004', actor: 'robert', surface: 'terminal' }, T2);
    expect(rec1004.classification).toBe('completion_or_resolution');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:receive-po-1004'").get() as { status: string }).status).toBe('done');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:board-q30'").get() as { status: string }).status).toBe('needs_robert');

    // Generic Done: on same thread with word overlap ("Dearborn pocket cards") must NOT close act:board-q30
    ingestFeedback(db, {
      quote: 'Done: Dearborn pocket cards count',
      actor: 'robert',
      surface: 'terminal',
      hint_thread_id: 'thread:dearborn-core-restock',
    }, T2);
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:board-q30'").get() as { status: string }).status).toBe('needs_robert');

    // Explicit "[board] Q#30 yes, buy pocket cards" closes act:board-q30
    const board30 = ingestFeedback(db, { quote: '[board] Q#30 yes, buy pocket cards', actor: 'robert', surface: 'terminal' }, T2);
    expect(board30.classification).toBe('completion_or_resolution');
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:board-q30'").get() as { status: string }).status).toBe('done');
    expect((db.prepare("SELECT status FROM ops_resolutions WHERE item_id = 'board:q30'").get() as OpsResolutionRow).status).toBe('done');
  });

  it('regression: runMemoryGc evicts >14d quarantined / >7d tombstoned non-pinned facts, preserves robert_direct & hold facts, and caps history & external_refs', () => {
    const nowGc = '2026-12-25T18:00:00.000Z';
    const manyRefs = Array.from({ length: 24 }, (_, i) => `PO ${4001 + i}`);

    applyMemoryBatch(db, {
      actor: 'robert',
      surface: 'test',
      idempotency_key: 'gc-eviction-spine',
      mutations: [
        {
          op: 'upsert_thread',
          thread_id: 'thread:ref-cap',
          goal_id: 'goal:2027-profit-500k',
          title: 'Ref Cap Thread',
          stage: 'active',
          status: 'active',
          anchor_sentence: 'Capping external refs.',
          external_refs: manyRefs,
          review_after: '2027-01-20T00:00:00.000Z',
        },
        {
          op: 'upsert_fact',
          fact_key: 'order_state:evict_quar_15d',
          category: 'order_state',
          value: 'stale',
          value_display: 'Evict >14d quarantined',
          authority_tier: 'agent_inferred',
        },
        {
          op: 'upsert_fact',
          fact_key: 'inventory:evict_tomb_8d',
          category: 'inventory',
          value: 5,
          value_display: 'Evict >7d tombstoned',
          authority_tier: 'staff_verified',
        },
        {
          op: 'upsert_fact',
          fact_key: 'order_state:keep_quar_5d',
          category: 'order_state',
          value: 'recent',
          value_display: 'Keep <14d quarantined',
          authority_tier: 'agent_inferred',
        },
        {
          op: 'upsert_fact',
          fact_key: 'decision:keep_robert_20d',
          category: 'decision',
          value: 'robert',
          value_display: 'Preserve robert_direct',
          authority_tier: 'robert_direct',
        },
        {
          op: 'upsert_fact',
          fact_key: 'hold:keep_hold_20d',
          category: 'hold',
          value: 'hold',
          value_display: 'Preserve hold category',
          authority_tier: 'agent_inferred',
        },
        {
          op: 'upsert_fact',
          fact_key: 'metric:keep_pinned_20d',
          category: 'metric',
          value: 99,
          value_display: 'Preserve pinned_tier0',
          authority_tier: 'live_api',
          pinned_tier0: 1,
        },
      ],
    }, nowGc);

    const cappedOnWrite = JSON.parse(
      (db.prepare("SELECT external_refs_json FROM ops_threads WHERE thread_id = 'thread:ref-cap'").get() as { external_refs_json: string }).external_refs_json,
    ) as string[];
    expect(cappedOnWrite).toHaveLength(MAX_THREAD_EXTERNAL_REFS);
    expect(cappedOnWrite.slice(0, 4)).toEqual(['PO 4001', 'PO 4002', 'PO 4003', 'PO 4004']);
    expect(cappedOnWrite[15]).toBe('PO 4024');

    // Inject raw 24-element refs to verify GC trims pre-existing bloated rows too
    db.prepare("UPDATE ops_threads SET external_refs_json = ? WHERE thread_id = 'thread:ref-cap'").run(JSON.stringify(manyRefs));

    db.prepare("UPDATE ops_facts SET quarantined_at = '2026-12-05T00:00:00.000Z', quarantine_reason = 'TTL_EXPIRED' WHERE fact_key IN ('order_state:evict_quar_15d', 'decision:keep_robert_20d', 'hold:keep_hold_20d', 'metric:keep_pinned_20d')").run();
    db.prepare("UPDATE ops_facts SET quarantined_at = '2026-12-20T00:00:00.000Z', quarantine_reason = 'TTL_EXPIRED' WHERE fact_key = 'order_state:keep_quar_5d'").run();
    db.prepare("UPDATE ops_facts SET valid_until = '2026-12-10T00:00:00.000Z' WHERE fact_key = 'inventory:evict_tomb_8d'").run();

    db.transaction(() => {
      const insEv = db.prepare(`
        INSERT INTO ops_events (rev, occurred_at, actor, surface, event_kind, summary_line, idempotency_key)
        VALUES (1, ?, 'bot', 'test', 'bulk_ev', 'bulk', ?)
      `);
      const insFv = db.prepare(`
        INSERT INTO ops_fact_versions (fact_key, category, value_json, value_display, authority_tier, source, verified_at, valid_from, valid_until, superseded_by_event_id)
        VALUES ('metric:bulk', 'metric', '1', '1', 'live_api', 'test', ?, ?, ?, 0)
      `);
      for (let i = 0; i < 2520; i++) {
        const ts = i < 5 ? '2026-10-01T00:00:00.000Z' : '2026-12-24T00:00:00.000Z';
        insEv.run(ts, `spine-bulk-ev-${i}`);
        insFv.run(ts, ts, ts);
      }
    })();

    const gc = runMemoryGc(db, nowGc);
    expect(gc.evicted_facts).toBe(2);
    expect(gc.trimmed_thread_refs).toBe(1);
    expect(gc.pruned_events).toBeGreaterThan(20);
    expect(gc.pruned_fact_versions).toBeGreaterThan(20);

    expect(db.prepare("SELECT 1 FROM ops_facts WHERE fact_key = 'order_state:evict_quar_15d'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM ops_facts WHERE fact_key = 'inventory:evict_tomb_8d'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM ops_fact_versions WHERE fact_key = 'order_state:evict_quar_15d'").get()).toBeDefined();

    expect(db.prepare("SELECT 1 FROM ops_facts WHERE fact_key = 'order_state:keep_quar_5d'").get()).toBeDefined();
    expect(db.prepare("SELECT 1 FROM ops_facts WHERE fact_key = 'decision:keep_robert_20d'").get()).toBeDefined();
    expect(db.prepare("SELECT 1 FROM ops_facts WHERE fact_key = 'hold:keep_hold_20d'").get()).toBeDefined();
    expect(db.prepare("SELECT 1 FROM ops_facts WHERE fact_key = 'metric:keep_pinned_20d'").get()).toBeDefined();

    expect((db.prepare('SELECT COUNT(*) AS n FROM ops_events').get() as { n: number }).n).toBeLessThanOrEqual(MAX_OPS_EVENTS);
    expect((db.prepare("SELECT COUNT(*) AS n FROM ops_events WHERE occurred_at < '2026-11-01T00:00:00.000Z'").get() as { n: number }).n).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM ops_fact_versions').get() as { n: number }).n).toBeLessThanOrEqual(MAX_OPS_FACT_VERSIONS);
    const trimmed = JSON.parse(
      (db.prepare("SELECT external_refs_json FROM ops_threads WHERE thread_id = 'thread:ref-cap'").get() as { external_refs_json: string }).external_refs_json,
    ) as string[];
    expect(trimmed).toHaveLength(MAX_THREAD_EXTERNAL_REFS);
  });
});
