import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import path from 'node:path';
import { initializeSchema } from '../../src/db/schema.js';
import { getTrustLevel, promoteTrust } from '../../src/db/trust-queries.js';
import { createSpineRouter } from '../../src/spine/api-routes.js';
import { parseAgentPolicy } from '../../src/spine/agent-policy.js';
import {
  checkPayrollDeskProposal, seedPayrollDeskTrust, PAYROLL_DESK_AGENT, PAYROLL_DESK_ACTION_TYPES,
} from '../../src/spine/payroll-desk.js';

const NOW = '2026-12-04T12:00:00.000Z';
const KEY = 'p'.repeat(32);
const A = PAYROLL_DESK_AGENT;

function mail(over: Record<string, unknown> = {}, body: Record<string, unknown> = {}) {
  return {
    brand_id: 'dearborn-denim', action_type: 'payroll_timecard_notice',
    action_payload: { hand: 'email', method: 'POST', path: '/send',
      body: { to: ['merab@dearborndenim.com'], cc: ['rob@dearborndenim.com'], subject: 'Timecards', text: 'Fix 2 timecards', ...body } },
    reason: 'timecards', evidence: {}, cost_usd: 0, reversible: false, level_required: 1, expires_at: '2026-12-05T12:00:00.000Z',
    ...over,
  };
}

describe('checkPayrollDeskProposal', () => {
  it('refuses the three types from any other key, and any other type from payroll-desk', () => {
    for (const t of PAYROLL_DESK_ACTION_TYPES) {
      expect(checkPayrollDeskProposal('cs-agent-alerts', mail({ action_type: t }))).toMatch(/only by payroll-desk/);
    }
    expect(checkPayrollDeskProposal(A, mail({ action_type: 'cs_agent_alert' }))).toMatch(/may file only/);
    expect(checkPayrollDeskProposal(A, mail({ action_type: 'rfq_send' }))).toMatch(/may file only/);
  });

  it('refuses an outside, subdomain, look-alike or display-name recipient in to or cc', () => {
    expect(checkPayrollDeskProposal(A, mail({}, { to: ['someone@gmail.com'] }))).toMatch(/@dearborndenim.com/);
    expect(checkPayrollDeskProposal(A, mail({}, { cc: 'someone@gmail.com' }))).toMatch(/@dearborndenim.com/);
    expect(checkPayrollDeskProposal(A, mail({}, { to: 'x@mail.dearborndenim.com' }))).toMatch(/@dearborndenim.com/);
    expect(checkPayrollDeskProposal(A, mail({}, { cc: ['x@evil-dearborndenim.com'] }))).toMatch(/@dearborndenim.com/);
    expect(checkPayrollDeskProposal(A, mail({}, { to: 'Merab <merab@dearborndenim.com>' }))).toMatch(/@dearborndenim.com/);
    expect(checkPayrollDeskProposal(A, mail({}, { to: 'a@x.com@dearborndenim.com' }))).toMatch(/@dearborndenim.com/);
    expect(checkPayrollDeskProposal(A, mail({}, { to: [42] }))).toMatch(/@dearborndenim.com/);
  });

  it('refuses bcc (even empty), attachments, no to, another brand, hand, method or path', () => {
    expect(checkPayrollDeskProposal(A, mail({}, { bcc: ['rob@dearborndenim.com'] }))).toMatch(/bcc/);
    expect(checkPayrollDeskProposal(A, mail({}, { bcc: [] }))).toMatch(/bcc/);
    expect(checkPayrollDeskProposal(A, mail({}, { attachments: [{ url: 'https://x/y', name: 'y' }] }))).toMatch(/attachments/);
    expect(checkPayrollDeskProposal(A, mail({}, { to: [] }))).toMatch(/recipient in to/);
    expect(checkPayrollDeskProposal(A, mail({}, { to: undefined }))).toMatch(/recipient in to/);
    expect(checkPayrollDeskProposal(A, mail({ brand_id: 'knits' }))).toMatch(/brand dearborn-denim/);
    expect(checkPayrollDeskProposal(A, mail({ action_payload: { hand: 'notes', method: 'POST', path: '/note', body: {} } }))).toMatch(/email hand/);
    expect(checkPayrollDeskProposal(A, mail({ action_payload: { hand: 'email', method: 'PUT', path: '/send', body: {} } }))).toMatch(/email hand/);
    expect(checkPayrollDeskProposal(A, mail({ action_payload: { hand: 'email', method: 'POST', path: '/other', body: {} } }))).toMatch(/email hand/);
    expect(checkPayrollDeskProposal(A, mail({ action_payload: 'email' }))).toMatch(/email hand/);
  });

  it('passes each of the three types to company addresses, and ignores other agents and types', () => {
    expect(checkPayrollDeskProposal(A, mail())).toBeNull();
    const both = { to: ['rob@dearborndenim.com', 'Merab@DearbornDenim.com'], cc: undefined, html: '<p>x</p>' };
    expect(checkPayrollDeskProposal(A, mail({ action_type: 'payroll_bonus_report' }, both))).toBeNull();
    expect(checkPayrollDeskProposal(A, mail({ action_type: 'sewing_weekly_digest' }, both))).toBeNull();
    expect(checkPayrollDeskProposal('marketing-manager', { action_type: 'creative_request' })).toBeNull();
  });
});

describe('payroll-desk trust and route', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); initializeSchema(db); });
  afterEach(() => db.close());

  it('seeds three level-2 rows once, only with the key, and leaves a demotion alone', () => {
    const row = (action_type: string) => ({ agent: A, brand_id: 'dearborn-denim', action_type });
    expect(seedPayrollDeskTrust(db, ['cs-agent-alerts'], NOW)).toBe(0);
    expect(getTrustLevel(db, row('payroll_bonus_report'))).toBe(1);
    expect(seedPayrollDeskTrust(db, ['finance', A], NOW)).toBe(3);
    for (const t of PAYROLL_DESK_ACTION_TYPES) expect(getTrustLevel(db, row(t))).toBe(2);
    promoteTrust(db, row('payroll_bonus_report'), 1, 'robert', NOW);
    expect(seedPayrollDeskTrust(db, [A], NOW)).toBe(0);
    expect(getTrustLevel(db, row('payroll_bonus_report'))).toBe(1);
  });

  it('a payroll-desk key with no AGENT_POLICY entry stops the boot', () => {
    expect(() => parseAgentPolicy('{}', [A])).toThrow(/must have an AGENT_POLICY entry/);
  });

  it('POST /spine/proposals answers 403 and files nothing for an outside recipient; policy/self lists the guards', async () => {
    const filed: unknown[] = [];
    const handle = createSpineRouter({
      db, now: () => NOW, agentKeys: new Map([[KEY, A]]),
      brandsDir: path.join(process.cwd(), 'config', 'brands'),
      file: async (input) => { filed.push(input); return { id: 1, routed: 'executed' }; },
      handFetch: async () => new Response('{}'), env: {},
    });
    const call = async (method: string, url: string, body?: unknown) => {
      const out = { status: 0, body: '' };
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
      const listeners: Record<string, ((...a: unknown[]) => void)[]> = {};
      const req = { method, url, headers: { authorization: `Bearer ${KEY}` }, destroyed: false,
        on(ev: string, fn: (...a: unknown[]) => void) { (listeners[ev] ??= []).push(fn); return req; },
        destroy() { return req; }, pause() { return req; } };
      queueMicrotask(() => { for (const c of chunks) listeners.data?.forEach((f) => f(c)); listeners.end?.forEach((f) => f()); });
      const res = { writeHead(s: number) { out.status = s; return res; }, end(b?: string, cb?: () => void) { out.body = b ?? ''; cb?.(); } };
      await handle(req as never, res as never);
      return out;
    };
    const refused = await call('POST', '/spine/proposals', mail({}, { cc: 'customer@gmail.com' }));
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).error).toMatch(/^policy: /);
    expect(filed).toHaveLength(0);
    expect((await call('POST', '/spine/proposals', mail())).status).toBe(200);
    expect(filed).toHaveLength(1);
    const self = JSON.parse((await call('GET', '/spine/policy/self')).body);
    expect(self.guards).toEqual(expect.arrayContaining(['cs-agent-alerts', 'payroll-desk']));
  });
});
