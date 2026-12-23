import { describe, it, expect } from 'vitest';
import { parseAgentPolicy, matchesType, mayReadHand, sourceHandAllowed, type AgentPolicyEntry } from '../../src/spine/agent-policy.js';

const KNOWN = ['grok-bots', 'grok-inbox', 'grok-task', 'finance'];

describe('parseAgentPolicy', () => {
  it('returns an empty map for undefined or empty input', () => {
    expect(parseAgentPolicy(undefined, ['finance']).size).toBe(0);
    expect(parseAgentPolicy('', ['finance']).size).toBe(0);
  });

  it('throws on malformed policies with a message naming the problem', () => {
    for (const [raw, re] of [
      ['{not json', /not valid JSON/],
      ['[]', /JSON object/],
      ['{"finance": 3}', /entry for finance must be an object/],
      ['{"finance": {"propse": null}}', /finance: unknown field propse/],
      ['{"finance": {"propose": {"hands": [], "action_type": []}}}', /unknown field propose\.action_type/],
      ['{"finance": {"events": {"post_type": []}}}', /unknown field events\.post_type/],
      ['{"finance": {"rate": {"per_hour": 5}}}', /unknown field rate\.per_hour/],
      ['{"finance": {"hands_proxy": "yes"}}', /hands_proxy must be a boolean/],
      ['{"finance": {"events": {"post_types": "grok_daily"}}}', /events\.post_types must be an array/],
      ['{"finance": {"events": {"drain_types": ["grok_*_x"]}}}', /'\*' only as its last character/],
      ['{"finance": {"events": {"source_hand": "grok-"}}}', /source_hand/],
      ['{"finance": {"rate": {"events_per_hour": 0}}}', /events_per_hour must be an integer >= 1/],
    ] as const) {
      expect(() => parseAgentPolicy(raw, KNOWN), raw).toThrow(re);
    }
  });

  it('refuses a bare * so no pattern can match every type', () => {
    expect(() => parseAgentPolicy('{"finance": {"events": {"drain_types": ["*"]}}}', KNOWN))
      .toThrow("AGENT_POLICY finance: events.drain_types entry * needs a prefix before '*'");
    expect(parseAgentPolicy('{"finance": {"events": {"drain_types": ["grok_task_*"]}}}', ['finance']).get('finance')!.events.drain_types)
      .toEqual(['grok_task_*']);
  });

  it('refuses any * in the exact propose lists', () => {
    expect(() => parseAgentPolicy('{"finance": {"propose": {"hands": ["notes"], "action_types": ["grok_*"]}}}', ['finance']))
      .toThrow("AGENT_POLICY finance: propose.action_types entries are exact; '*' is not allowed");
  });

  it('throws on an entry for an agent with no key', () => {
    expect(() => parseAgentPolicy('{"grok-typo": {}}', ['finance']))
      .toThrow('AGENT_POLICY names grok-typo, which has no key in AGENT_KEYS');
  });

  it('throws when a grok- agent has no entry, even with no policy at all', () => {
    for (const raw of [undefined, '{"finance": {}}']) {
      expect(() => parseAgentPolicy(raw, ['finance', 'grok-bots']))
        .toThrow('AGENT_KEYS agent grok-bots must have an AGENT_POLICY entry');
    }
  });

  it('refuses to boot with an os-snapshot or runner key that has no entry', () => {
    expect(() => parseAgentPolicy('{}', ['os-snapshot'])).toThrow('AGENT_KEYS agent os-snapshot must have an AGENT_POLICY entry');
    expect(() => parseAgentPolicy('{"os-snapshot":{"os_snapshot":true}}', ['os-snapshot', 'runner']))
      .toThrow('AGENT_KEYS agent runner must have an AGENT_POLICY entry');
    expect(parseAgentPolicy('{"os-snapshot":{"os_snapshot":true},"runner":{"runs":true}}', ['os-snapshot', 'runner']).get('runner')!.runs).toBe(true);
  });

  it('defaults everything an entry does not grant to refused', () => {
    const p = parseAgentPolicy('{"grok-task":{"events":{"post_types":["grok_task_*"]}}}', ['grok-task']);
    expect(p.get('grok-task')).toEqual({
      propose: null,
      events: { post_types: ['grok_task_*'], drain_types: [], source_hand: 'self' },
      hands_proxy: false, outcomes: false, brands: false, runs: false, files: false, inbox_sweep_log: false, admin_read: false, os_snapshot: false, memory_write: false, hands_read: [], rate: null,
    });
    expect(parseAgentPolicy('{"runner":{"memory_write":true}}', ['runner']).get('runner')!.memory_write).toBe(true);
    expect(() => parseAgentPolicy('{"runner":{"memory_write":"yes"}}', ['runner'])).toThrow(/memory_write must be a boolean/);
  });
});

describe('hands_read', () => {
  const READS = ['quickbooks-sync:/api/integration/plan/directive', 'kanban-purchaser:/api/integration/pos'];
  const load = (v: unknown) => parseAgentPolicy(JSON.stringify({ runner: { runs: true, hands_read: v } }), ['runner']).get('runner')!;

  it('loads a valid list', () => {
    expect(load(READS).hands_read).toEqual(READS);
  });

  it('refuses every bad form, naming the agent and the field', () => {
    const long = `h:/api/integration/${'a'.repeat(112)}`; // path of 129 chars
    expect(load([long.slice(0, -1)]).hands_read).toHaveLength(1); // 128 loads
    for (const bad of [
      'quickbooks-sync/api/integration/x', 'h:/api/other/x', 'h:/api/integration/../x', 'h:/api/integration//x',
      'h:/api/integration/*', 'h:/api/integration/a%2e', 'h:/api/integration/x?a=1', 'h:/api/integration/x/',
      'h:/api/integration/', long, 'Bad_Hand:/api/integration/x', ':/api/integration/x',
    ]) {
      expect(() => load([bad]), bad).toThrow(/^AGENT_POLICY runner: hands_read /);
    }
    expect(() => load([1])).toThrow('AGENT_POLICY runner: hands_read entries must be strings');
    expect(() => load('h:/api/integration/x')).toThrow(/hands_read must be an array/);
    expect(() => load([READS[0], READS[0]])).toThrow(/listed twice/);
    expect(() => load(Array.from({ length: 21 }, (_, i) => `h:/api/integration/x${i}`))).toThrow(/at most 20 entries/);
    expect(load(Array.from({ length: 20 }, (_, i) => `h:/api/integration/x${i}`)).hands_read).toHaveLength(20);
  });

  it('mayReadHand: exact and child paths of a listed hand only', () => {
    const e = load(READS);
    expect(mayReadHand(e, 'kanban-purchaser', '/api/integration/pos')).toBe(true);
    expect(mayReadHand(e, 'kanban-purchaser', '/api/integration/pos/123')).toBe(true);
    expect(mayReadHand(e, 'kanban-purchaser', '/api/integration/pos-drafts')).toBe(false);
    expect(mayReadHand(e, 'kanban-purchaser', '/api/integration/po')).toBe(false);
    expect(mayReadHand(e, 'kanban-purchaser', '/api/integration/plan/directive')).toBe(false);
    expect(mayReadHand(e, 'quickbooks-sync', '/api/integration/pos')).toBe(false);
    expect(mayReadHand(e, 'design-module', '/api/integration/pos')).toBe(false);
    expect(mayReadHand({ ...e, hands_proxy: true, hands_read: [] }, 'design-module', '/anything')).toBe(true);
  });
});

describe('matchesType', () => {
  it('matches exact names and trailing-* prefixes only', () => {
    expect(matchesType(['grok_daily'], 'grok_daily')).toBe(true);
    expect(matchesType(['grok_task_*'], 'grok_task_gina')).toBe(true);
    expect(matchesType(['grok_task_*'], 'grok_tasks')).toBe(false);
    expect(matchesType(['grok_task_*'], 'grok_daily')).toBe(false);
    expect(matchesType(['grok_lead'], 'grok_lead_x')).toBe(false);
  });
});

describe('sourceHandAllowed', () => {
  const entry = (source_hand: string): AgentPolicyEntry => ({
    propose: null, events: { post_types: [], drain_types: [], source_hand },
    hands_proxy: false, outcomes: false, brands: false, runs: false, rate: null,
  });
  const known = new Set(KNOWN);

  it("rule 'grok-*' allows a bot slug but never a keyed agent or a bad slug", () => {
    for (const ok of ['grok-gina', 'grok-wholesale-tshirt-bot']) {
      expect(sourceHandAllowed(entry('grok-*'), 'grok-bots', ok, known), ok).toBe(true);
    }
    for (const bad of ['grok-inbox', 'grok-task', 'grok-bots', 'finance', 'grok-', 'grok-Bad_Slug']) {
      expect(sourceHandAllowed(entry('grok-*'), 'grok-bots', bad, known), bad).toBe(false);
    }
  });

  it("rule 'self' allows only the agent's own name", () => {
    expect(sourceHandAllowed(entry('self'), 'grok-task', 'grok-task', known)).toBe(true);
    expect(sourceHandAllowed(entry('self'), 'grok-task', 'grok-gina', known)).toBe(false);
  });
});
