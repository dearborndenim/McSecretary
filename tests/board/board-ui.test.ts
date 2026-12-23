import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/db/schema.js';
import { getProposalById } from '../../src/db/proposal-queries.js';
import { applyMemoryBatch } from '../../src/memory/store.js';
import { loadCatalogue } from '../../src/staff/catalogue.js';
import { createStaffRouter } from '../../src/staff/ui/router.js';
import { buildSpine } from '../../src/spine/wiring.js';
import { storeOsSnapshot, type OsSnapshotBody } from '../../src/spine/os-store.js';
import type { InboxTransport } from '../../src/spine/telegram-card.js';
import { createBoardRouter, boardToken } from '../../src/board/router.js';
import type { ExecutiveBoardData, TeamBoardData } from '../../src/board/data.js';

const NOW = '2026-12-23T01:30:00.000Z';
const SECRETS = { password: 'board-secret-password', hmacKey: 'spine-admin-token-0123456789abcdef' };
const BASE_ENV: Record<string, string | undefined> = {
  STAFF_UI_PASSWORD: SECRETS.password,
  SPINE_ADMIN_TOKEN: SECRETS.hmacKey,
  SPINE_TELEGRAM_CARDS: 'off',
};
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const BRANDS_DIR = path.join(process.cwd(), 'config', 'brands');
const CATALOGUE = loadCatalogue(path.join(process.cwd(), 'config', 'staff-actions.json'));

function fakeBot(): InboxTransport & { sent: Array<{ chatId: string; text: string; card: boolean }> } {
  const sent: Array<{ chatId: string; text: string; card: boolean }> = [];
  return {
    sent,
    async sendCard(chatId, text) { sent.push({ chatId, text, card: true }); return { message_id: sent.length }; },
    async sendText(chatId, text) { sent.push({ chatId, text, card: false }); },
  };
}

/** Realistic Mac mini OS snapshot containing live-shape KPI rows (including ungraded 40.9% stock & raw QBO +$21.9k). */
function sampleSnapshot(extra?: { xssNote?: string }): OsSnapshotBody {
  const scorecardRows = [
    { kind: 'scorecard', as_of: NOW, ok: 9, watch: 1, problem: 12, no_target: 14, not_measured: 7 },
    { kind: 'scorecard_row', key: 'roas', category: 'sales', label: 'Return on ad spend', unit: 'ratio', status: 'problem', hidden: false, value: 1.77, value_text: '1.77', target_text: 'target 2.27', health: 'partial', health_note: 'Platform attributed before returns.', note: 'Sales for each $1 of ads over 7d.' },
    { kind: 'scorecard_row', key: 'google_true_roas', category: 'sales', label: 'Google ads, true return', unit: 'ratio', status: 'problem', hidden: false, value: 1.85, value_text: '1.85', target_text: 'target 2.27', health: 'live' },
    { kind: 'scorecard_row', key: 'sales_vs_plan', category: 'sales', label: 'Sales, last 4 weeks', unit: 'usd', status: 'problem', hidden: false, value: 187509.51, value_text: '$187,510', target_text: 'target $222,466', health: 'live' },
    { kind: 'scorecard_row', key: 'new_product_share', category: 'sales', label: "New products' share of sales", unit: 'share', status: 'no_target', hidden: false, value: 0.14, value_text: '14.0%', target_text: 'no target', health: 'live' },
    { kind: 'scorecard_row', key: 'releases_late', category: 'sales', label: 'Releases past their date', unit: 'count', status: 'ok', hidden: false, value: 0, value_text: '0', target_text: 'target 0', health: 'live' },
    { kind: 'scorecard_row', key: 'units_sewn_week_total', category: 'ops', label: 'All units sewn last week', unit: 'units', status: 'ok', hidden: false, value: 1554, value_text: '1,554', target_text: 'of 1,550', health: 'live' },
    { kind: 'scorecard_row', key: 'jeans_sewn_week', category: 'ops', label: 'Jeans sewn last week', unit: 'units', status: 'problem', hidden: false, value: 480, value_text: '480', target_text: 'of 750', health: 'live' },
    { kind: 'scorecard_row', key: 'shirts_sewn_week', category: 'ops', label: 'Vermont Flannel sewn last week', unit: 'units', status: 'ok', hidden: false, value: 1074, value_text: '1,074', target_text: 'of 800', health: 'live' },
    { kind: 'scorecard_row', key: 'labor_ratio', category: 'ops', label: 'Wages per $1 of standard work', unit: 'ratio', status: 'problem', hidden: false, value: 1.8748, value_text: '1.87', target_text: 'limit 1.60', health: 'live' },
    { kind: 'scorecard_row', key: 'fabric_cover_weeks', category: 'ops', label: 'Fabric cover', unit: 'weeks', status: 'problem', hidden: false, value: 26.19, value_text: '26.2', target_text: 'plan 4.0 to 12.0 weeks', health: 'live' },
    { kind: 'scorecard_row', key: 'units_past_due', category: 'ops', label: 'Production order units past due', unit: 'units', status: 'problem', hidden: false, value: 3868, value_text: '3,868', target_text: 'target 0', health: 'live' },
    { kind: 'scorecard_row', key: 'contract_billed_28d', category: 'ops', label: 'Contract billed, last 28 days', unit: 'usd', status: 'problem', hidden: false, value: 26490.82, value_text: '$26,491', target_text: 'target $92,055', health: 'live' },
    { kind: 'scorecard_row', key: 'return_rate', category: 'cust', label: 'Return rate', unit: 'share', status: 'ok', hidden: false, value: 0.158, value_text: '15.8%', target_text: 'limit 19.8%', health: 'live' },
    { kind: 'scorecard_row', key: 'on_time_ship', category: 'cust', label: 'Web orders shipped within 24 business hours', unit: 'share', status: 'no_target', hidden: false, value: 0.7711, value_text: '77.1%', target_text: 'no target', health: 'live' },
    { kind: 'scorecard_row', key: 'web_orders_waiting_old', category: 'cust', label: 'Web orders waiting more than 12 days', unit: 'units', status: 'problem', hidden: false, value: 127, value_text: '127', target_text: 'target 0', health: 'live' },
    { kind: 'scorecard_row', key: 'customer_satisfaction', category: 'cust', label: 'Customer satisfaction, 1 to 5', unit: 'ratio', status: 'watch', hidden: false, value: 4.46, value_text: '4.46', target_text: 'target 4.50', health: 'live' },
    { kind: 'scorecard_row', key: 'cs_agent_live', category: 'cust', label: 'CS agent live and active', unit: 'yesno', status: 'ok', hidden: false, value: 1, value_text: 'Yes', target_text: 'target Yes', health: 'live' },
    // Intentionally shipped with status: 'no_target' to test server-side RED grading fix
    { kind: 'scorecard_row', key: 'core_sizes_in_stock', category: 'cust', label: 'Core sizes in stock', unit: 'share', status: 'no_target', hidden: false, value: 0.4088, value_text: '40.9%', target_text: 'no target', health: 'live', note: extra?.xssNote ?? 'Factory-only shelf count.' },
    // Confidential financial rows (must show on /board with accuracy fixes and be 100% redacted on /board/tv/<token>)
    { kind: 'scorecard_row', key: 'cash_total', category: 'fin', label: 'Cash on hand', unit: 'usd', status: 'no_target', hidden: false, value: 180716.83, value_text: '$180,717', target_text: 'no target', health: 'live' },
    { kind: 'scorecard_row', key: 'profit_ytd', category: 'fin', label: 'Profit this year', unit: 'usd', status: 'problem', hidden: false, value: 21888.67, value_text: '$21,889', target_text: 'target $500,000', health: 'partial' },
    { kind: 'scorecard_row', key: 'overhead_ytd', category: 'fin', label: 'Overhead this year', unit: 'usd', status: 'ok', hidden: false, value: 816038.21, value_text: '$816,038', target_text: 'limit $950,000', health: 'live' },
    { kind: 'scorecard_row', key: 'po_unpaid_usd', category: 'fin', label: 'Purchase orders still to pay', unit: 'usd', status: 'no_target', hidden: false, value: 87856.06, value_text: '$87,856', target_text: 'no target', health: 'live' },
    { kind: 'scorecard_row', key: 'attendance_share', category: 'people', label: 'Attendance last week', unit: 'share', status: 'no_target', hidden: false, value: 0.9174, value_text: '91.7%', target_text: 'no target', health: 'live' },
  ];

  return {
    host: 'mac-mini',
    at: NOW,
    boot_time: '2026-12-20T12:00:00.000Z',
    fleet: {
      page: [
        { id: 'mac-signin', item: 'Claude sign-in', state: 'ok', detail: 'Valid until Jan 1', since: '2026-12-04', your_move: '' },
        { id: 'legal-agent', item: 'Legal agent', state: 'problem', detail: 'Not loaded', since: '', your_move: 'Say go' },
      ],
      drift: [
        { name: 'board-nightly', your_move: 'Parked for vacation' },
        { name: 'actor-tick', your_move: 'Parked for vacation' },
      ],
      actor_detail: {
        scorecard: scorecardRows,
      },
    },
    todo: [],
    inflight: [],
    projects: [],
    plan: {},
  };
}

function seedCompanyMemory(db: Database.Database, opts: { xssPayload?: string } = {}): void {
  applyMemoryBatch(db, {
    actor: 'robert',
    surface: 'seed',
    idempotency_key: 'seed-board-test-1',
    mutations: [
      {
        op: 'upsert_goal',
        goal: {
          goal_id: 'goal:2027-profit-500k',
          kind: 'north_star',
          title: '2027 $500k Net Profit Above Base Pay',
          target_metric: '$500,000 net profit in 2027 while holding $50k cash floor',
          annual_impact_usd: 500_000,
          owner_seat: 'cfo',
          brand_id: 'all',
          status: 'active',
          priority_weight: 2.5,
          deadline: '2027-12-31',
        },
      },
      {
        op: 'upsert_goal',
        goal: {
          goal_id: 'init:long-ryder',
          kind: 'initiative',
          title: 'Long Ryder $39.99 Split Test',
          target_metric: 'Run $3,000 6-wk split test',
          annual_impact_usd: 150_000,
          owner_seat: 'cmo',
          brand_id: 'long-ryder',
          status: 'active',
          priority_weight: 1.4,
          deadline: '2027-02-28',
        },
      },
      {
        op: 'upsert_thread',
        thread: {
          thread_id: 'thread:cfo-q1-cash-bridge',
          goal_id: 'goal:2027-profit-500k',
          title: 'Q1 Cash Trough Bridge & Close',
          brand_id: 'all',
          owner_seat: 'cfo',
          stage: 'bridging_q1',
          status: 'active',
          anchor_sentence: 'Opening bank cash $180,716.83 (Dec 21); March 18 trough -$377,923 ($427,923 needed for $50k floor).',
          external_refs: ['#1682', 'Chase', 'Wintrust'],
          impact_usd: 427_923,
        },
      },
      {
        op: 'upsert_thread',
        thread: {
          thread_id: 'thread:long-ryder-split-test',
          goal_id: 'init:long-ryder',
          title: 'Long Ryder Split Test',
          brand_id: 'long-ryder',
          owner_seat: 'cmo',
          stage: 'pre_launch_cut',
          status: 'active',
          anchor_sentence: 'LR-WO-261214-001 198 pairs awaiting launch go.',
          external_refs: ['LR-WO-261214-001'],
          impact_usd: 150_000,
        },
      },
      {
        op: 'upsert_fact',
        fact: {
          fact_key: 'hold:vacation:dec2026',
          category: 'hold',
          value_display: 'Robert on vacation 2026-12-23 through 2027-01-02; autonomous actor/board/payroll cron loops parked',
          authority_tier: 'robert_direct',
          ttl_days: 90,
        },
      },
      {
        op: 'upsert_fact',
        fact: {
          fact_key: 'cash:opening:2026-12-21',
          category: 'cash',
          value_display: 'Opening cash $180,716.83 (Chase $45,024.30 + Wintrust ~$135,692); March 18 trough -$377,923 ($427,923 needed for $50k floor)',
          authority_tier: 'live_api',
          pinned_tier0: 1,
          ttl_days: 14,
        },
      },
      // Urgent unasked Robert focus action
      {
        op: 'upsert_action',
        action: {
          action_id: 'act:cfo-jan4-chase-transfer',
          thread_id: 'thread:cfo-q1-cash-bridge',
          what: opts.xssPayload
            ? `Transfer $60,000 into Chase ${opts.xssPayload}`
            : 'Transfer ~$60,000 into Chase checking ahead of Jan 7 payroll',
          why_important: 'Keeps cash above $50k floor ahead of Jan 7 cliff',
          impact_usd: 60_000,
          owner_type: 'robert',
          status: 'ready',
          due_at: '2027-01-04T15:00:00.000Z',
        },
      },
      // Already-asked Board Question (must collapse in <details>, below urgent Robert action)
      {
        op: 'upsert_action',
        action: {
          action_id: 'act:board-q42',
          thread_id: 'thread:cfo-q1-cash-bridge',
          what: '[Board Q#42] Count all cloth and finished goods on Wednesday, December 30?',
          why_important: 'Asked in Dec 22 board minutes',
          impact_usd: 50_000,
          owner_type: 'robert',
          status: 'needs_robert',
          dedupe_key: 'board:q42',
          source_ref: 'company/decisions.md',
        },
      },
      // Delegated staff action
      {
        op: 'upsert_action',
        action: {
          action_id: 'act:dd-receive-po1004',
          thread_id: 'thread:cfo-q1-cash-bridge',
          what: 'Track Parras PO 1004 fabric pickup',
          why_important: 'Unblocks core Tailored Dark restock',
          impact_usd: 40_000,
          owner_type: 'staff:olivier',
          status: 'ready',
        },
      },
      // Long Ryder child action (to verify Pause Long Ryder cascade)
      {
        op: 'upsert_action',
        action: {
          action_id: 'act:lr-sync-price',
          thread_id: 'thread:long-ryder-split-test',
          what: 'Sync longryder.us to $39.99',
          why_important: 'Pre-launch split test pricing',
          impact_usd: 20_000,
          owner_type: 'ai:cmo',
          status: 'ready',
        },
      },
    ],
  }, NOW);
}

describe('Executive Report Card & Focus Board (/board + /board/tv/<token>)', () => {
  let db: Database.Database;
  let server: http.Server;
  let base: string;
  let clock: { now: string };
  let bot: ReturnType<typeof fakeBot>;
  let spine: ReturnType<typeof buildSpine>;
  let wakes: Array<{ eventType: string; eventId: number }>;
  let handCalls: Array<{ url: string; method: string }>;

  async function startServer(opts: {
    env?: Record<string, string | undefined>;
    boardFetch?: (url: string, init: RequestInit) => Promise<Response>;
    upstreamTimeoutMs?: number;
  } = {}): Promise<void> {
    const env = opts.env ?? BASE_ENV;
    handCalls = [];
    wakes = [];
    bot = fakeBot();
    spine = buildSpine({
      db,
      transport: bot,
      now: () => clock.now,
      env,
      brandsDir: BRANDS_DIR,
      agentKeys: new Map(),
      fetch: async (url, init) => {
        handCalls.push({ url, method: init.method ?? 'GET' });
        return new Response(JSON.stringify({ ok: true, notify: 'Executed cleanly' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const handleStaff = createStaffRouter({
      db,
      env,
      brandsDir: BRANDS_DIR,
      now: () => clock.now,
      catalogue: () => CATALOGUE,
    });
    const handleBoard = createBoardRouter({
      db,
      env,
      now: () => clock.now,
      fetch: opts.boardFetch,
      decideProposal: spine.decideProposal,
      wake: (eventType, eventId) => { wakes.push({ eventType, eventId }); },
      upstreamTimeoutMs: opts.upstreamTimeoutMs,
    });

    server = http.createServer(async (req, res) => {
      if (await handleStaff(req, res)) return;
      if (await handleBoard(req, res)) return;
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function loginToBoard(): Promise<{ cookie: string; csrf: string; html: string }> {
    const loginRes = await fetch(`${base}/staff/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: FORM,
      body: new URLSearchParams({ password: SECRETS.password, next: '/board' }).toString(),
    });
    expect(loginRes.status).toBe(303);
    expect(loginRes.headers.get('location')).toBe('/board');
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const pageRes = await fetch(`${base}/board`, { headers: { cookie } });
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(pageHtml)![1]!;
    return { cookie, csrf, html: pageHtml };
  }

  beforeEach(() => {
    db = new Database(':memory:');
    initializeSchema(db);
    db.prepare(
      "INSERT INTO users (id, name, email, role, telegram_chat_id) VALUES ('robert-mcmillan','Robert','rob@dearborndenim.com','admin','555')",
    ).run();
    clock = { now: NOW };
  });

  afterEach(async () => {
    if (server?.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    db.close();
  });

  it('redirects unauthenticated GET /board -> /staff/login?next=/board, signs in straight to /board, and blocks open redirects', async () => {
    await startServer();

    const unauth = await fetch(`${base}/board`, { redirect: 'manual' });
    expect(unauth.status).toBe(303);
    expect(unauth.headers.get('location')).toBe('/staff/login?next=/board');

    // Login page preserves next=/board hidden input
    const loginPage = await (await fetch(`${base}/staff/login?next=/board`)).text();
    expect(loginPage).toContain('name="next" value="/board"');

    // Unsafe external next values are ignored and fall back to /staff
    const evilLogin = await fetch(`${base}/staff/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: FORM,
      body: new URLSearchParams({ password: SECRETS.password, next: '//evil.example/board' }).toString(),
    });
    expect(evilLogin.status).toBe(303);
    expect(evilLogin.headers.get('location')).toBe('/staff');

    // Valid next=/board sets Path=/ session cookie and redirects straight to /board
    const { cookie, html: boardHtml } = await loginToBoard();
    expect(boardHtml).toContain('Executive Report Card');
    // /staff nav also links Board first
    const staffHtml = await (await fetch(`${base}/staff`, { headers: { cookie } })).text();
    expect(staffHtml).toContain('<a href="/board"');

    // /board/data enforces auth and accepts either cookie or Bearer SPINE_ADMIN_TOKEN
    expect((await fetch(`${base}/board/data`)).status).toBe(401);
    expect((await fetch(`${base}/board/data`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const byCookie = await fetch(`${base}/board/data`, { headers: { cookie } });
    expect(byCookie.status).toBe(200);
    const byBearer = await fetch(`${base}/board/data`, { headers: { authorization: `Bearer ${SECRETS.hmacKey}` } });
    expect(byBearer.status).toBe(200);
    expect(((await byBearer.json()) as ExecutiveBoardData).team).toBe(false);
  });

  it('renders all 4 bands, escapes XSS, grades 40.9% core stock RED, displays -$757k normalized P&L + QBO subscript, collapses Board Qs, honors vacation CTO badge, and surfaces silent-queued proposals', async () => {
    const xss = '<script>alert("xss")</script><img src=x onerror=alert(2)>';
    seedCompanyMemory(db, { xssPayload: xss });
    storeOsSnapshot(db, sampleSnapshot({ xssNote: xss }), 4096, NOW, 'os-snapshot');

    let upstreamCalls = 0;
    const mockEnv: Record<string, string | undefined> = {
      ...BASE_ENV,
      QUICKBOOKS_SYNC_URL: 'https://qb.mock',
      QUICKBOOKS_SYNC_KEY: 'qb-key',
      DDA_CS_AGENT_URL: 'https://cs.mock',
      DDA_CS_AGENT_KEY: 'cs-key',
      CS_DESK_URL: 'https://desk.mock',
      CS_DESK_KEY: 'desk-key',
    };

    await startServer({
      env: mockEnv,
      boardFetch: async (url) => {
        upstreamCalls++;
        if (url.includes('/api/integration/cash-forecast')) {
          return new Response(JSON.stringify({
            ending_cash: [
              { week_start: '2026-12-28', ending_cash_usd: 120_000 },
              { week_start: '2027-01-04', ending_cash_usd: 32_000 },
              { week_start: '2027-03-18', ending_cash_usd: -377_923 },
            ],
            low_point_usd: -377_923,
            low_point_week: '2027-03-18',
            headroom_usd: -427_923,
          }), { status: 200 });
        }
        if (url.includes('/api/integration/finance-week')) {
          return new Response(JSON.stringify({
            cash: { total: 180_716.83 },
            weeks: [{ week_start: '2026-12-14', revenue_usd: 48_000, expenses_usd: 54_000 }],
          }), { status: 200 });
        }
        if (url.includes('/api/integration/cs-stats')) {
          return new Response(JSON.stringify({
            ok: true,
            as_of: NOW,
            agent_healthy: true,
            csat_7d: { avg: 3.30, count: 10, one_two_star_count: 3 },
            csat_30d: { avg: 4.42, count: 55, one_two_star_count: 6, one_two_star_share: 0.109 },
            csat_90d: { avg: 4.12, count: 120, one_two_star_share: 0.19 },
            tickets_7d: { real_customer: 94, bot_only: 72, bot_autonomy_share: 0.766, escalated: 14 },
            tickets_28d: { real_customer: 410 },
            escalation_stuck_open: 2,
          }), { status: 200 });
        }
        if (url.includes('/api/integration/shadow-scorecard')) {
          return new Response(JSON.stringify({
            ok: true,
            as_of: NOW,
            brand: 'dearborn-denim',
            shadow_mode: true,
            window_days: 7,
            totals: { inbound_tickets: 40, spam_filtered: 5, shadow_runs: 35, shadow_drafts: 32, paired_with_live_reply: 18, escalations: 4, errors: 0 },
            parity: { action_match_rate: 0.89, escalation_agreement_rate: 0.94, policy_safety_pass_rate: 1.0, safety_violations: { unasked_auto_cancel: 0, prohibited_custom_hem: 0, leaked_internal_tags: 0 } },
            avg_latency_ms: 1420,
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ role: 'other', actuals: {} }), { status: 200 });
      },
    });

    // File a gated proposal while SPINE_TELEGRAM_CARDS=off -> zero Telegram card spam, surfaces in Band 1!
    const filed = await spine.file({
      agent: 'kanban-purchaser',
      brand_id: 'dearborn-denim',
      action_type: 'po_fast_lane',
      action_payload: { hand: 'notes', method: 'POST', path: '/note', body: { title: 'PO 1066 Urgent Thread', summary: 'Approve $1,850 thread order' } },
      reason: 'Urgent thread restock <script>bad()</script>',
      evidence: { po: '1066' },
      cost_usd: 1850,
      reversible: false,
      level_required: 1,
      expires_at: '2026-12-25T01:30:00.000Z',
    });
    expect(filed.routed).toBe('card');
    expect(bot.sent).toHaveLength(0);

    const { cookie, html: page } = await loginToBoard();

    // All 4 bands present
    expect(page).toContain('id="band-1"');
    expect(page).toContain('id="band-2"');
    expect(page).toContain('id="band-3"');
    expect(page).toContain('id="band-4"');

    // XSS strictly escaped — zero raw <script or <img tags anywhere
    expect(page).not.toMatch(/<script|<img/i);
    expect(page).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');

    // Accuracy fix 1: core_sizes_in_stock 40.9% graded RED (`problem`), never neutral grey
    expect(page).toContain('data-kpi-key="core_sizes_in_stock" data-kpi-status="problem"');
    expect(page).toContain('40.9%');
    expect(page).toContain('data-seat="supply" data-seat-status="problem"');

    // Accuracy fix 2: cash_total graded against $50k floor + Jan 4/7 cliff
    expect(page).toContain('$180,717');
    expect(page).toContain('-$377,923');
    expect(page).toContain('$427,923');

    // Accuracy fix 3: profit_ytd normalized -$757k primary + (unadjusted QBO: +$21.9k) subscript
    expect(page).toContain('-$757k');
    expect(page).toContain('(unadjusted QBO: +$21.9k)');

    // Board Q#42 collapsed inside <details id="board-questions-drawer"> (NOT open) and BELOW urgent Robert action
    expect(page).toContain('<details class="drawer" id="board-questions-drawer">');
    expect(page.indexOf('act:cfo-jan4-chase-transfer')).toBeLessThan(page.indexOf('id="board-questions-drawer"'));
    expect(page.indexOf('id="board-questions-drawer"')).toBeLessThan(page.indexOf('act:board-q42'));

    // Silent-queued Spine proposal surfaces in Band 1 with Approve/Reject (and NOT duplicated as a Done action)
    expect(page).toContain(`data-proposal-id="${filed.id}"`);
    expect(page).not.toContain(`data-action-id="act:spine-proposal-${filed.id}"`);

    // Customer Service seat shows live 30d 4.42★, 7d 3.30★, and shadow scorecard parity
    expect(page).toContain('4.42★ (30d)');
    expect(page).toContain('7d 3.30★');
    expect(page).toContain('Shadow v2: 35 runs / 18 paired (89% match)');

    // CTO seat honors hold:vacation:dec2026 -> PAUSED (VACATION) instead of false red!
    expect(page).toContain('data-seat="cto" data-seat-status="paused"');
    expect(page).toContain('PAUSED (VACATION)');

    // 3-minute upstream cache avoids redundant fetches; ?refresh=1 bypasses cache
    const callsAfterFirst = upstreamCalls;
    expect(callsAfterFirst).toBeGreaterThan(0);
    await fetch(`${base}/board/data`, { headers: { cookie } });
    expect(upstreamCalls).toBe(callsAfterFirst);
    await fetch(`${base}/board/data?refresh=1`, { headers: { cookie } });
    expect(upstreamCalls).toBeGreaterThan(callsAfterFirst);
  });

  it('degrades gracefully when upstream QuickBooks / CS APIs fail or time out', async () => {
    seedCompanyMemory(db);
    storeOsSnapshot(db, sampleSnapshot(), 4096, NOW, 'os-snapshot');
    await startServer({
      env: {
        ...BASE_ENV,
        QUICKBOOKS_SYNC_URL: 'https://qb.down.invalid',
        QUICKBOOKS_SYNC_KEY: 'k',
        DDA_CS_AGENT_URL: 'https://cs.down.invalid',
        DDA_CS_AGENT_KEY: 'k',
      },
      boardFetch: async () => { throw new Error('ECONNREFUSED'); },
    });

    const { cookie } = await loginToBoard();
    const res = await fetch(`${base}/board/data`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const data = (await res.json()) as ExecutiveBoardData;
    expect(data.sources.quickbooks.status).toBe('unavailable');
    expect(data.sources.cs_agent.status).toBe('unavailable');
    // Still renders cash & KPIs cleanly from snapshot + ops_facts fallback!
    expect(data.cash.cash_total_usd).toBeCloseTo(180_716.83, 2);
    expect(data.cash.trough_usd).toBe(-377_923);
  });

  it('enforces CSRF on POST /board/action and executes done, not_mine, approve_proposal, reject_proposal, and tell', async () => {
    seedCompanyMemory(db);
    storeOsSnapshot(db, sampleSnapshot(), 4096, NOW, 'os-snapshot');
    await startServer({
      env: { ...BASE_ENV, CONTENT_ENGINE_URL: 'https://ce.mock', CONTENT_ENGINE_KEY: 'ce-key' },
    });

    // Two pending gated proposals (one to approve, one to reject)
    const pApprove = await spine.file({
      agent: 'marketing-manager',
      brand_id: 'dearborn-denim',
      action_type: 'creative_request',
      action_payload: { hand: 'content-engine', method: 'POST', path: '/api/briefs', body: { angle: 'heritage' } },
      reason: 'Approve Q1 denim shoot brief',
      evidence: { brief: 1 },
      cost_usd: 500,
      reversible: true,
      level_required: 1,
      expires_at: '2026-12-26T00:00:00.000Z',
    });
    const pReject = await spine.file({
      agent: 'marketing-manager',
      brand_id: 'dearborn-denim',
      action_type: 'creative_request',
      action_payload: { hand: 'content-engine', method: 'POST', path: '/api/briefs', body: { angle: 'discount' } },
      reason: 'Reject discount brief',
      evidence: { brief: 2 },
      cost_usd: 300,
      reversible: true,
      level_required: 1,
      expires_at: '2026-12-26T00:00:00.000Z',
    });

    const { cookie, csrf } = await loginToBoard();

    // 1. Missing or invalid CSRF -> 403 and zero state change
    const noCsrf = await fetch(`${base}/board/action`, {
      method: 'POST',
      headers: { ...FORM, cookie },
      body: new URLSearchParams({ op: 'done', action_id: 'act:cfo-jan4-chase-transfer' }).toString(),
    });
    expect(noCsrf.status).toBe(403);
    const badCsrf = await fetch(`${base}/board/action`, {
      method: 'POST',
      headers: { ...FORM, cookie },
      body: new URLSearchParams({ op: 'done', action_id: 'act:cfo-jan4-chase-transfer', csrf: 'forged-token' }).toString(),
    });
    expect(badCsrf.status).toBe(403);
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:cfo-jan4-chase-transfer'").get() as { status: string }).status).toBe('ready');

    // 2. op = 'done' -> evicts from Band 1, writes ops_resolutions, queues terminal item_resolved for Chief, sets flash
    const doneRes = await fetch(`${base}/board/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...FORM, cookie },
      body: new URLSearchParams({ op: 'done', action_id: 'act:cfo-jan4-chase-transfer', csrf }).toString(),
    });
    expect(doneRes.status).toBe(303);
    expect(doneRes.headers.get('location')).toBe('/board');
    const flashCookieHeader = doneRes.headers.get('set-cookie')!.split(';')[0]!;

    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:cfo-jan4-chase-transfer'").get() as { status: string }).status).toBe('done');
    const resRow = db.prepare("SELECT status, actor FROM ops_resolutions WHERE item_id = 'act:cfo-jan4-chase-transfer'").get() as { status: string; actor: string };
    expect(resRow).toEqual({ status: 'done', actor: 'robert' });

    const chiefEvents = db.prepare("SELECT payload FROM spine_events WHERE event_type = 'grok_task_chief'").all() as Array<{ payload: string }>;
    expect(chiefEvents.length).toBeGreaterThanOrEqual(1);
    const parsedChiefPayload = JSON.parse(chiefEvents[0]!.payload) as { kind: string; terminal: boolean; expects_reply: boolean };
    expect(parsedChiefPayload.kind).toBe('item_resolved');
    expect(parsedChiefPayload.terminal).toBe(true);
    expect(parsedChiefPayload.expects_reply).toBe(false);
    expect(wakes.some((w) => w.eventType === 'grok_task_chief')).toBe(true);

    // Reloading /board shows flash receipt and no longer renders the done action in Band 1
    const afterDoneHtml = await (await fetch(`${base}/board`, { headers: { cookie: `${cookie}; ${flashCookieHeader}` } })).text();
    expect(afterDoneHtml).toContain('Marked done');
    expect(afterDoneHtml).not.toContain('data-action-id="act:cfo-jan4-chase-transfer"');

    // 3. op = 'not_mine' -> marks ops_actions dropped + ops_resolutions not_mine (JSON mode)
    const dropRes = await fetch(`${base}/board/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie },
      body: JSON.stringify({ op: 'not_mine', action_id: 'act:board-q42', item_id: 'board:q42', csrf }),
    });
    expect(dropRes.status).toBe(200);
    expect((db.prepare("SELECT status FROM ops_actions WHERE action_id = 'act:board-q42'").get() as { status: string }).status).toBe('dropped');
    expect(db.prepare("SELECT status, actor FROM ops_resolutions WHERE item_id = 'board:q42'").get()).toEqual({ status: 'not_mine', actor: 'robert' });

    // 4. op = 'approve_proposal' & 'reject_proposal' -> executes/rejects proposal AND closes mirrored ops_action
    const appRes = await fetch(`${base}/board/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie },
      body: JSON.stringify({ op: 'approve_proposal', proposal_id: pApprove.id, csrf }),
    });
    expect(appRes.status).toBe(200);
    expect(getProposalById(db, pApprove.id)!.status).toBe('executed');
    expect(handCalls).toHaveLength(1);
    expect((db.prepare('SELECT status FROM ops_actions WHERE action_id = ?').get(`act:spine-proposal-${pApprove.id}`) as { status: string }).status).toBe('done');

    // Second approve on already-executed proposal is refused cleanly without re-executing the hand
    const dupAppRes = await fetch(`${base}/board/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie },
      body: JSON.stringify({ op: 'approve_proposal', proposal_id: pApprove.id, csrf }),
    });
    expect(dupAppRes.status).toBe(400);
    expect(handCalls).toHaveLength(1);

    const rejRes = await fetch(`${base}/board/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie },
      body: JSON.stringify({ op: 'reject_proposal', proposal_id: pReject.id, reason: 'No discounts', csrf }),
    });
    expect(rejRes.status).toBe(200);
    expect(getProposalById(db, pReject.id)!.status).toBe('rejected');
    expect((db.prepare('SELECT status FROM ops_actions WHERE action_id = ?').get(`act:spine-proposal-${pReject.id}`) as { status: string }).status).toBe('dropped');

    // 5. op = 'tell' -> executes goal pause ("Pause Long Ryder" via HTML form PRG + flash) and payment completion ("Paid CST $1,000")
    const pauseFormRes = await fetch(`${base}/board/action`, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...FORM, cookie },
      body: new URLSearchParams({ op: 'tell', quote: 'Pause Long Ryder', csrf }).toString(),
    });
    expect(pauseFormRes.status).toBe(303);
    expect(pauseFormRes.headers.get('location')).toBe('/board');
    const pauseFlash = pauseFormRes.headers.get('set-cookie')!.split(';')[0]!;
    const afterPauseHtml = await (await fetch(`${base}/board`, { headers: { cookie: `${cookie}; ${pauseFlash}` } })).text();
    expect(afterPauseHtml).toContain('Paused goal init:long-ryder');
    expect((db.prepare("SELECT status FROM ops_goals WHERE goal_id = 'init:long-ryder'").get() as { status: string }).status).toBe('paused');
    expect((db.prepare("SELECT status FROM ops_threads WHERE thread_id = 'thread:long-ryder-split-test'").get() as { status: string }).status).toBe('on_hold');

    const paidRes = await fetch(`${base}/board/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie },
      body: JSON.stringify({ op: 'tell', quote: 'Paid CST $1,000', csrf }),
    });
    expect(paidRes.status).toBe(200);
    const paidJson = (await paidRes.json()) as { ok: boolean; classification: string };
    expect(paidJson.ok).toBe(true);
    expect(paidJson.classification).toBe('completion_or_resolution');
    const paidFact = db.prepare("SELECT value_display, authority_tier FROM ops_facts WHERE value_display LIKE '%Paid CST $1,000%'").get() as { value_display: string; authority_tier: string } | undefined;
    expect(paidFact?.authority_tier).toBe('robert_direct');

    // Every action was recorded in admin_audit
    const audits = (db.prepare("SELECT action FROM admin_audit WHERE actor = 'board-ui'").all() as Array<{ action: string }>).map((r) => r.action);
    expect(audits).toEqual([
      'board_done',
      'board_not_mine',
      'board_approve_proposal',
      'board_approve_proposal_refused',
      'board_reject_proposal',
      'board_tell',
      'board_tell',
    ]);
  });

  it('enforces HMAC capability token on /board/tv/<token> (+ legacy /board/<token>) and strictly redacts all confidential dollar & executive fields', async () => {
    seedCompanyMemory(db);
    storeOsSnapshot(db, sampleSnapshot(), 4096, NOW, 'os-snapshot');

    const saltedEnv: Record<string, string | undefined> = {
      ...BASE_ENV,
      OS_BOARD_SALT: 'factory-tv-salt-v1',
      DDA_CS_AGENT_URL: 'https://cs.mock',
      DDA_CS_AGENT_KEY: 'cs-key',
    };
    await startServer({
      env: saltedEnv,
      boardFetch: async (url) => {
        if (url.includes('/api/integration/cs-stats')) {
          return new Response(JSON.stringify({
            ok: true,
            as_of: NOW,
            agent_healthy: true,
            csat_7d: { avg: 3.30, count: 10, one_two_star_count: 3 },
            csat_30d: { avg: 4.42, count: 55, one_two_star_count: 6, one_two_star_share: 0.11 },
            csat_90d: { avg: 4.10, count: 120, one_two_star_share: 0.20 },
            tickets_7d: { real_customer: 90, bot_only: 70, bot_autonomy_share: 0.78, escalated: 10 },
            tickets_28d: { real_customer: 400 },
            escalation_stuck_open: 0,
          }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      },
    });

    // Also file a pending proposal to guarantee proposals never leak onto TV
    await spine.file({
      agent: 'kanban-purchaser',
      brand_id: 'dearborn-denim',
      action_type: 'po_fast_lane',
      action_payload: { hand: 'notes', method: 'POST', path: '/note', body: { title: 'SECRET EXEC PO', summary: 'Confidential $99,999 wire' } },
      reason: 'Confidential executive payment',
      evidence: {},
      cost_usd: 99_999,
      reversible: false,
      level_required: 1,
      expires_at: '2026-12-25T00:00:00.000Z',
    });

    const goodToken = boardToken(saltedEnv)!;
    expect(goodToken).toMatch(/^[0-9a-f]{32}$/);
    const unsaltedToken = boardToken(BASE_ENV)!;
    expect(goodToken).not.toBe(unsaltedToken);

    // Bad / unsalted tokens -> 404 (never 303 redirect!)
    expect((await fetch(`${base}/board/tv/deadbeefdeadbeefdeadbeefdeadbeef`, { redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${base}/board/tv/${unsaltedToken}`, { redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${base}/board/tv/${unsaltedToken}/data`, { redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${base}/board/${unsaltedToken}`, { redirect: 'manual' })).status).toBe(404);

    // Valid token works on both /board/tv/<token> and legacy /board/<token>
    const tvHtmlRes = await fetch(`${base}/board/tv/${goodToken}`);
    expect(tvHtmlRes.status).toBe(200);
    const tvHtml = await tvHtmlRes.text();
    expect(tvHtml).toContain('<meta http-equiv="refresh" content="60">');

    const legacyHtmlRes = await fetch(`${base}/board/${goodToken}`);
    expect(legacyHtmlRes.status).toBe(200);
    expect(await legacyHtmlRes.text()).toContain('Floor Board');

    const tvDataRes = await fetch(`${base}/board/tv/${goodToken}/data`);
    expect(tvDataRes.status).toBe(200);
    const tvDataRaw = await tvDataRes.text();
    const tvData = JSON.parse(tvDataRaw) as TeamBoardData;
    expect(tvData.team).toBe(true);

    const legacyDataRes = await fetch(`${base}/board/${goodToken}/data`);
    expect(legacyDataRes.status).toBe(200);

    // Operational KPIs ARE shown on the TV board
    for (const expected of ['1,554', '1.87', '77.1%', '127', '40.9%', '15.8%', '4.42', '91.7%']) {
      expect(tvHtml).toContain(expected);
    }
    const tvKeys = new Set(tvData.kpis.map((r) => r.key));
    expect(tvKeys.has('units_sewn_week_total')).toBe(true);
    expect(tvKeys.has('labor_ratio')).toBe(true);
    expect(tvKeys.has('on_time_ship')).toBe(true);
    expect(tvKeys.has('web_orders_waiting_old')).toBe(true);
    expect(tvKeys.has('core_sizes_in_stock')).toBe(true);
    expect(tvKeys.has('return_rate')).toBe(true);
    expect(tvKeys.has('customer_satisfaction')).toBe(true);
    expect(tvKeys.has('attendance_share')).toBe(true);
    // Core sizes in stock is STILL graded RED (`problem`) on TV too!
    expect(tvData.kpis.find((r) => r.key === 'core_sizes_in_stock')?.status).toBe('problem');

    // STRICT REDACTION: ZERO confidential cash/trough/profit/dollar/executive data in TV HTML OR JSON!
    const forbiddenStrings = [
      '$180,717', '180716',
      '-$377,923', '-377923',
      '$427,923', '427923',
      '-$757,000', '-757000', '-$757k',
      '$21,889', '21888', '+$21.9k',
      '$816,038', '816038',
      '$87,856', '87856',
      '$26,491', '26490',
      'cash_total', 'profit_ytd', 'overhead_ytd', 'po_unpaid_usd', 'contract_billed_28d',
      'SECRET EXEC PO', '$99,999', 'Transfer ~$60,000', 'act:cfo-jan4-chase-transfer', 'Board Q#42',
    ];
    for (const secret of forbiddenStrings) {
      expect(tvHtml, `TV HTML leaked "${secret}"`).not.toContain(secret);
      expect(tvDataRaw, `TV JSON leaked "${secret}"`).not.toContain(secret);
    }

    // Also verify 404 when SPINE_ADMIN_TOKEN is unset
    await new Promise((resolve) => server.close(resolve));
    await startServer({ env: { STAFF_UI_PASSWORD: SECRETS.password } });
    expect((await fetch(`${base}/board/tv/${goodToken}`)).status).toBe(404);
    expect((await fetch(`${base}/board`)).status).toBe(503);
  });
});
