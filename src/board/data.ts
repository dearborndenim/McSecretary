/**
 * Live server-side data aggregator for the Executive Report Card & Focus Board
 * (`/board`, `/board/data`, `/board/tv/<token>`).
 *
 * Combines four sources without ever failing if an upstream service is slow or down:
 *   A. In-process SQLite `ops_*` Operational Working Memory + `proposals` (< 1 ms, always fresh)
 *   B. Live `quickbooks-sync` financial directives & 13-week cash forecast (3-min cache, 4s timeout)
 *   C. Live `dearborn-ai-agents` `/api/integration/cs-stats` + `cs-desk` `/api/integration/shadow-scorecard` (3-min cache, 4s timeout)
 *   D. Latest Mac mini `os_snapshot` (`getLatestOsSnapshot`) with server-side KPI accuracy fixes
 */

import type Database from 'better-sqlite3';
import {
  getCurrentRev,
  type OpsActionRow,
  type OpsFactRow,
  type OpsGoalRow,
  type OpsThreadRow,
} from '../memory/schema.js';
import { isNeedsRobertAlreadyAsked, scoreAction } from '../memory/compiler.js';
import { listPendingProposals } from '../db/proposal-queries.js';
import { getLatestOsSnapshot, type OsSnapshotRow } from '../spine/os-store.js';
import {
  parseCashForecast,
  parseFinanceWeek,
  type CashForecast,
  type FinanceWeekCash,
} from '../briefing/cash.js';
import type { ActionPayload, ProposalRow } from '../spine/types.js';

export const UPSTREAM_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes
export const UPSTREAM_TIMEOUT_MS = 4_000; // 4 seconds per upstream call
export const CASH_FLOOR_USD = 50_000;
/** Verified CFO 2026 normalized P&L baseline (before QBO year-end inventory/COGS adjustment). */
export const DEFAULT_NORMALIZED_2026_PNL_USD = -757_000;

export type KpiStatus = 'ok' | 'watch' | 'problem' | 'no_target' | 'not_measured';
export type BoardSeatStatus = 'ok' | 'watch' | 'problem' | 'paused';
export type BoardSeatBadge = 'ON TRACK' | 'WATCH' | 'ACTION NEEDED' | 'PAUSED (VACATION)';

/** Keys strictly omitted from the read-only Team / Factory TV view (`team: true`). */
export const TEAM_REDACTED_KPI_KEYS: ReadonlySet<string> = new Set([
  'cash_total',
  'profit_ytd',
  'overhead_ytd',
  'po_unpaid_usd',
  'contract_billed_28d',
  'margin_by_line',
  'ad_spend_last_30d',
  'ad_spend_next_30d',
  'new_product_sales_13w',
  'sales_vs_plan',
  'new_customer_cost',
]);

/** Primary operational tiles highlighted on the Factory Floor TV wall. */
const TEAM_HERO_KEYS = [
  'units_sewn_week_total',
  'jeans_sewn_week',
  'shirts_sewn_week',
  'labor_ratio',
  'on_time_ship',
  'web_orders_waiting_old',
  'core_sizes_in_stock',
  'return_rate',
  'customer_satisfaction',
  'attendance_share',
] as const;

export interface BoardKpiRow {
  key: string;
  category: string;
  label: string;
  unit: string;
  value: number | null;
  value_text: string;
  sub_text: string | null;
  target_text: string;
  status: KpiStatus;
  health: string;
  health_note: string | null;
  note: string | null;
  period: string | null;
  extras: Array<[string, string]>;
  hidden: boolean;
}

export interface BoardActionItem {
  action_id: string;
  thread_id: string;
  thread_title: string | null;
  goal_id: string | null;
  what: string;
  why_important: string;
  impact_usd: number;
  owner_type: string;
  status: string;
  dedupe_key: string | null;
  due_at: string | null;
  score: number;
  already_asked: boolean;
  is_board_question: boolean;
}

export interface BoardPendingProposal {
  id: number;
  agent: string;
  brand_id: string;
  action_type: string;
  hand: string;
  method: string;
  path: string;
  reason: string;
  preview: string;
  cost_usd: number;
  reversible: boolean;
  level_required: number;
  created_at: string;
  expires_at: string;
  suppressed_card: boolean;
}

export interface BoardGoalItem {
  goal_id: string;
  kind: string;
  title: string;
  target_metric: string;
  annual_impact_usd: number;
  cfo_gate: string | null;
  owner_seat: string;
  brand_id: string;
  status: string;
  priority_weight: number;
  deadline: string | null;
}

export interface BoardThreadItem {
  thread_id: string;
  goal_id: string;
  title: string;
  brand_id: string;
  owner_seat: string;
  stage: string;
  status: string;
  hold_rule: string | null;
  story_so_far: string;
  external_refs: string[];
  impact_usd: number;
  updated_at: string;
}

export interface BoardHoldItem {
  key: string;
  category: string;
  authority_tier: string;
  display: string;
  thread_id: string | null;
}

export interface BoardQuarantinedFact {
  fact_key: string;
  category: string;
  value_display: string;
  reason: string;
  verify_hint: string | null;
}

export interface BoardCashSummary {
  cash_total_usd: number | null;
  cash_floor_usd: number;
  cash_status: 'ok' | 'watch' | 'problem';
  cash_note: string | null;
  trough_usd: number | null;
  trough_week: string | null;
  bridge_needed_usd: number | null;
  first_breach_week: string | null;
  headroom_usd: number | null;
  profit_normalized_usd: number | null;
  profit_normalized_label: string;
  profit_qbo_raw_usd: number | null;
  profit_qbo_raw_label: string | null;
  last_week_revenue_usd: number | null;
  last_week_expenses_usd: number | null;
  source: string;
}

export interface BoardCsStats {
  as_of: string | null;
  agent_healthy: boolean | null;
  csat_7d: { avg: number | null; count: number; one_two_star_count: number };
  csat_30d: { avg: number | null; count: number; one_two_star_count: number; one_two_star_share: number | null };
  csat_90d: { avg: number | null; count: number; one_two_star_share: number | null };
  tickets_7d: { real_customer: number | null; bot_only: number | null; bot_autonomy_share: number | null; escalated: number | null };
  tickets_28d: { real_customer: number | null };
  escalation_stuck_open: number | null;
}

export interface BoardShadowScorecard {
  as_of: string | null;
  brand: string;
  shadow_mode: boolean;
  window_days: number;
  totals: {
    inbound_tickets: number;
    spam_filtered: number;
    shadow_runs: number;
    shadow_drafts: number;
    paired_with_live_reply: number;
    escalations: number;
    errors: number;
  };
  parity: {
    action_match_rate: number | null;
    escalation_agreement_rate: number | null;
    policy_safety_pass_rate: number | null;
    safety_violations: {
      unasked_auto_cancel: number;
      prohibited_custom_hem: number;
      leaked_internal_tags: number;
    };
  };
  avg_latency_ms: number | null;
}

export interface BoardSeatSummary {
  id: 'cfo' | 'cmo' | 'coo' | 'supply' | 'cdo' | 'cs' | 'cto' | 'legal';
  title: string;
  role: string;
  status: BoardSeatStatus;
  badge: BoardSeatBadge;
  headline_value: string;
  headline_target: string;
  summary: string;
  sub_note: string | null;
}

export interface BoardSourceHealth {
  ops_memory: { status: 'ok'; rev: number };
  os_snapshot: { status: 'ok' | 'stale' | 'missing'; received_at: string | null; age_minutes: number | null; kpi_count: number };
  quickbooks: { status: 'ok' | 'unavailable' | 'unconfigured'; fetched_at: string | null };
  cs_agent: { status: 'ok' | 'unavailable' | 'unconfigured'; fetched_at: string | null };
  cs_desk_shadow: { status: 'ok' | 'unavailable' | 'unconfigured'; fetched_at: string | null };
}

export interface ExecutiveBoardData {
  ok: true;
  team: false;
  as_of: string;
  rev: number;
  vacation_hold: { active: boolean; note: string | null };
  sources: BoardSourceHealth;
  pending_proposals: BoardPendingProposal[];
  focus_actions: BoardActionItem[];
  board_questions: BoardActionItem[];
  delegated_actions: BoardActionItem[];
  cash: BoardCashSummary;
  goals: BoardGoalItem[];
  paused_goals: BoardGoalItem[];
  seats: BoardSeatSummary[];
  kpis: BoardKpiRow[];
  kpi_counts: Record<KpiStatus, number>;
  cs_stats: BoardCsStats | null;
  cs_shadow: BoardShadowScorecard | null;
  threads: BoardThreadItem[];
  holds: BoardHoldItem[];
  quarantined_facts: BoardQuarantinedFact[];
}

export interface TeamBoardData {
  ok: true;
  team: true;
  as_of: string;
  snapshot_at: string | null;
  hero_kpis: BoardKpiRow[];
  kpis: BoardKpiRow[];
  kpi_counts: Record<KpiStatus, number>;
  cs_public: {
    csat_30d: number | null;
    csat_7d: number | null;
    agent_healthy: boolean | null;
  } | null;
}

export interface UpstreamBundle {
  fetched_at: string;
  quickbooks_status: 'ok' | 'unavailable' | 'unconfigured';
  cash_forecast: CashForecast | null;
  finance_week: FinanceWeekCash | null;
  directives: Record<string, Record<string, unknown>>;
  cs_agent_status: 'ok' | 'unavailable' | 'unconfigured';
  cs_stats: BoardCsStats | null;
  cs_desk_status: 'ok' | 'unavailable' | 'unconfigured';
  cs_shadow: BoardShadowScorecard | null;
}

export interface BoardUpstreamCache {
  get(nowMs: number, bypass: boolean): UpstreamBundle | null;
  set(nowMs: number, bundle: UpstreamBundle): void;
  clear(): void;
}

export function createBoardUpstreamCache(ttlMs = UPSTREAM_CACHE_TTL_MS): BoardUpstreamCache {
  let entry: { atMs: number; bundle: UpstreamBundle } | null = null;
  return {
    get(nowMs, bypass) {
      if (bypass || !entry) return null;
      if (nowMs - entry.atMs >= ttlMs) return null;
      return entry.bundle;
    },
    set(nowMs, bundle) {
      entry = { atMs: nowMs, bundle };
    },
    clear() {
      entry = null;
    },
  };
}

export interface BoardDataDeps {
  db: Database.Database;
  env: Record<string, string | undefined>;
  now: () => string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  upstreamCache?: BoardUpstreamCache;
  upstreamTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Formatting & parsing helpers
// ---------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function asNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export function formatUsd(n: number): string {
  const abs = Math.round(Math.abs(n)) || 0;
  return `${n < 0 && abs > 0 ? '-' : ''}$${abs.toLocaleString('en-US')}`;
}

export function formatCompactUsd(n: number, showPlus = false): string {
  const sign = n < 0 ? '-' : (showPlus && n > 0 ? '+' : '');
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (abs >= 100_000) return `${sign}$${Math.round(abs / 1_000)}k`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${sign}$${Math.round(abs)}`;
}

function formatKpiValue(val: number, unit: string): string {
  if (unit === 'yesno') return val >= 1 ? 'Yes' : 'No';
  if (unit === 'units' || unit === 'count') return (Math.round(val) || 0).toLocaleString('en-US');
  if (unit === 'usd') return formatUsd(val);
  if (unit === 'ratio') return val.toFixed(2);
  if (unit === 'share') {
    const share = val > 1 ? val / 100 : val;
    return `${(share * 100).toFixed(1)}%`;
  }
  if (unit === 'weeks' || unit === 'days') return val.toFixed(1);
  return String(val);
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim());
    }
  } catch { /* ignore */ }
  return [];
}

function parseExtrasPairs(raw: unknown): Array<[string, string]> {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const out: Array<[string, string]> = [];
        for (const item of parsed) {
          if (Array.isArray(item) && item.length >= 2) {
            out.push([String(item[0]), String(item[1])]);
          }
        }
        return out;
      }
    } catch { /* ignore */ }
  }
  if (Array.isArray(raw)) {
    const out: Array<[string, string]> = [];
    for (const item of raw) {
      if (isObj(item) && typeof item.label === 'string' && item.value !== undefined && item.value !== null) {
        out.push([item.label, String(item.value)]);
      }
    }
    return out;
  }
  return [];
}

function normalizeStatus(raw: unknown): KpiStatus {
  if (raw === 'ok' || raw === 'watch' || raw === 'problem' || raw === 'no_target' || raw === 'not_measured') {
    return raw;
  }
  return 'no_target';
}

function isBoardQuestionAction(a: OpsActionRow): boolean {
  if (a.dedupe_key && /^board:q\d+/i.test(a.dedupe_key)) return true;
  if (/^act:board-q\d+/i.test(a.action_id)) return true;
  if (/^\[board\s+q#/i.test(a.what)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Upstream HTTP fetchers (with 4s AbortSignal.timeout & graceful null fallback)
// ---------------------------------------------------------------------------

async function fetchJsonSafe(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  url: string,
  bearer: string,
  timeoutMs: number,
): Promise<unknown | null> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

function parseCsStatsResponse(raw: unknown): BoardCsStats | null {
  if (!isObj(raw)) return null;
  const c7 = isObj(raw.csat_7d) ? raw.csat_7d : {};
  const c30 = isObj(raw.csat_30d) ? raw.csat_30d : {};
  const c90 = isObj(raw.csat_90d) ? raw.csat_90d : {};
  const t7 = isObj(raw.tickets_7d) ? raw.tickets_7d : {};
  const t28 = isObj(raw.tickets_28d) ? raw.tickets_28d : {};

  const csat7Avg = asNum(c7.avg) ?? asNum(c7.value);
  const csat30Avg = asNum(c30.avg) ?? asNum(c30.value);
  const csat90Avg = asNum(c90.avg) ?? asNum(c90.value);
  if (csat7Avg === null && csat30Avg === null && csat90Avg === null && raw.ok !== true) return null;

  return {
    as_of: asStr(raw.as_of),
    agent_healthy: typeof raw.agent_healthy === 'boolean' ? raw.agent_healthy : null,
    csat_7d: {
      avg: csat7Avg,
      count: asNum(c7.count) ?? asNum(c7.n) ?? 0,
      one_two_star_count: asNum(c7.one_two_star_count) ?? 0,
    },
    csat_30d: {
      avg: csat30Avg,
      count: asNum(c30.count) ?? asNum(c30.n) ?? 0,
      one_two_star_count: asNum(c30.one_two_star_count) ?? 0,
      one_two_star_share: asNum(c30.one_two_star_share) ?? asNum(c30.low_share),
    },
    csat_90d: {
      avg: csat90Avg,
      count: asNum(c90.count) ?? asNum(c90.n) ?? 0,
      one_two_star_share: asNum(c90.one_two_star_share) ?? asNum(c90.low_share),
    },
    tickets_7d: {
      real_customer: asNum(t7.real_customer),
      bot_only: asNum(t7.bot_only),
      bot_autonomy_share: asNum(t7.bot_autonomy_share),
      escalated: asNum(t7.escalated),
    },
    tickets_28d: {
      real_customer: asNum(t28.real_customer) ?? asNum(t28.value),
    },
    escalation_stuck_open: asNum(raw.escalation_stuck_open),
  };
}

function parseShadowScorecardResponse(raw: unknown): BoardShadowScorecard | null {
  if (!isObj(raw) || raw.ok !== true) return null;
  const totals = isObj(raw.totals) ? raw.totals : {};
  const parity = isObj(raw.parity) ? raw.parity : {};
  const viol = isObj(parity.safety_violations) ? parity.safety_violations : {};
  return {
    as_of: asStr(raw.as_of),
    brand: asStr(raw.brand) ?? 'dearborn-denim',
    shadow_mode: raw.shadow_mode !== false,
    window_days: asNum(raw.window_days) ?? 7,
    totals: {
      inbound_tickets: asNum(totals.inbound_tickets) ?? 0,
      spam_filtered: asNum(totals.spam_filtered) ?? 0,
      shadow_runs: asNum(totals.shadow_runs) ?? 0,
      shadow_drafts: asNum(totals.shadow_drafts) ?? 0,
      paired_with_live_reply: asNum(totals.paired_with_live_reply) ?? 0,
      escalations: asNum(totals.escalations) ?? 0,
      errors: asNum(totals.errors) ?? 0,
    },
    parity: {
      action_match_rate: asNum(parity.action_match_rate),
      escalation_agreement_rate: asNum(parity.escalation_agreement_rate),
      policy_safety_pass_rate: asNum(parity.policy_safety_pass_rate),
      safety_violations: {
        unasked_auto_cancel: asNum(viol.unasked_auto_cancel) ?? 0,
        prohibited_custom_hem: asNum(viol.prohibited_custom_hem) ?? 0,
        leaked_internal_tags: asNum(viol.leaked_internal_tags) ?? 0,
      },
    },
    avg_latency_ms: asNum(raw.avg_latency_ms),
  };
}

async function fetchUpstreams(
  env: Record<string, string | undefined>,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  timeoutMs: number,
  nowIso: string,
): Promise<UpstreamBundle> {
  const qbUrl = env.QUICKBOOKS_SYNC_URL?.trim().replace(/\/+$/, '');
  const qbKey = env.QUICKBOOKS_SYNC_KEY?.trim();
  const csUrl = env.DDA_CS_AGENT_URL?.trim().replace(/\/+$/, '');
  const csKey = (env.DDA_CS_AGENT_KEY || env.CS_STATS_API_KEY || env.VOICE_API_KEY)?.trim();
  const deskUrl = env.CS_DESK_URL?.trim().replace(/\/+$/, '');
  const deskKey = env.CS_DESK_KEY?.trim();

  const qbConfigured = Boolean(qbUrl && qbKey);
  const csConfigured = Boolean(csUrl && csKey);
  const deskConfigured = Boolean(deskUrl && deskKey);

  const roles = ['cfo', 'cmo', 'coo', 'cdo', 'supply'] as const;

  const [qbForecastRaw, qbFinanceRaw, qbDirRawList, csRaw, deskRaw] = await Promise.all([
    qbConfigured ? fetchJsonSafe(fetchImpl, `${qbUrl}/api/integration/cash-forecast`, qbKey!, timeoutMs) : Promise.resolve(null),
    qbConfigured ? fetchJsonSafe(fetchImpl, `${qbUrl}/api/integration/finance-week?weeks=3`, qbKey!, timeoutMs) : Promise.resolve(null),
    qbConfigured
      ? Promise.all(
          roles.map(async (role) => [
            role,
            await fetchJsonSafe(
              fetchImpl,
              `${qbUrl}/api/integration/plan/directive?role=${role}&brand=dearborn-denim`,
              qbKey!,
              timeoutMs,
            ),
          ] as const),
        )
      : Promise.resolve([] as Array<readonly [string, unknown | null]>),
    csConfigured ? fetchJsonSafe(fetchImpl, `${csUrl}/api/integration/cs-stats`, csKey!, timeoutMs) : Promise.resolve(null),
    deskConfigured
      ? fetchJsonSafe(fetchImpl, `${deskUrl}/api/integration/shadow-scorecard?days=7&brand=dearborn-denim`, deskKey!, timeoutMs)
      : Promise.resolve(null),
  ]);

  const cash_forecast = qbForecastRaw ? parseCashForecast(qbForecastRaw) : null;
  const finance_week = qbFinanceRaw ? parseFinanceWeek(qbFinanceRaw) : null;
  const directives: Record<string, Record<string, unknown>> = {};
  for (const [role, body] of qbDirRawList) {
    if (isObj(body)) directives[role] = body;
  }
  const anyQbOk = cash_forecast !== null || finance_week !== null || Object.keys(directives).length > 0;

  const cs_stats = parseCsStatsResponse(csRaw);
  const cs_shadow = parseShadowScorecardResponse(deskRaw);

  return {
    fetched_at: nowIso,
    quickbooks_status: !qbConfigured ? 'unconfigured' : (anyQbOk ? 'ok' : 'unavailable'),
    cash_forecast,
    finance_week,
    directives,
    cs_agent_status: !csConfigured ? 'unconfigured' : (cs_stats ? 'ok' : 'unavailable'),
    cs_stats,
    cs_desk_status: !deskConfigured ? 'unconfigured' : (cs_shadow ? 'ok' : 'unavailable'),
    cs_shadow,
  };
}

// ---------------------------------------------------------------------------
// Source D — Extracting KPI rows from os_snapshot (+ merging live upstreams)
// ---------------------------------------------------------------------------

function extractSnapshotKpis(snap: OsSnapshotRow | null): BoardKpiRow[] {
  if (!snap) return [];
  const body = snap.body as unknown as Record<string, unknown>;
  const rows: BoardKpiRow[] = [];

  // Format 1: `snap.body.fleet.actor_detail.scorecard` (array of `scorecard_row` from os-actors.js pageRows)
  const fleet = isObj(body.fleet) ? body.fleet : null;
  const actorDetail = fleet && isObj(fleet.actor_detail) ? fleet.actor_detail : null;
  const pageScorecard = actorDetail && Array.isArray(actorDetail.scorecard) ? actorDetail.scorecard : null;

  if (pageScorecard && pageScorecard.length > 0) {
    for (const raw of pageScorecard) {
      if (!isObj(raw) || raw.kind !== 'scorecard_row') continue;
      const key = asStr(raw.key);
      if (!key) continue;
      const unit = asStr(raw.unit) ?? 'units';
      const val = asNum(raw.value);
      const hidden = raw.hidden === true;
      rows.push({
        key,
        category: asStr(raw.category) ?? 'ops',
        label: asStr(raw.label) ?? key,
        unit,
        value: hidden ? null : val,
        value_text: hidden ? 'Private' : (asStr(raw.value_text) ?? (val !== null ? formatKpiValue(val, unit) : '—')),
        sub_text: null,
        target_text: asStr(raw.target_text) ?? 'no target',
        status: normalizeStatus(raw.status),
        health: asStr(raw.health) ?? 'none',
        health_note: asStr(raw.health_note),
        note: asStr(raw.note),
        period: asStr(raw.period),
        extras: parseExtrasPairs(raw.extras_json),
        hidden,
      });
    }
    if (rows.length > 0) return rows;
  }

  // Format 2: `snap.body.scorecard.rows` (full `scorecard/1` object if embedded directly)
  const directSc = isObj(body.scorecard) ? body.scorecard : null;
  if (directSc && Array.isArray(directSc.rows)) {
    for (const raw of directSc.rows) {
      if (!isObj(raw)) continue;
      const key = asStr(raw.key);
      if (!key) continue;
      const unit = asStr(raw.unit) ?? 'units';
      const val = asNum(raw.value);
      const hidden = raw.hidden === true;
      let targetText = 'no target';
      if (isObj(raw.target) && asNum(raw.target.min) !== null && asNum(raw.target.max) !== null) {
        targetText = `plan ${formatKpiValue(raw.target.min as number, unit)} to ${formatKpiValue(raw.target.max as number, unit)}`;
      } else if (asNum(raw.target) !== null) {
        targetText = `target ${formatKpiValue(raw.target as number, unit)}`;
      }
      rows.push({
        key,
        category: asStr(raw.category) ?? 'ops',
        label: asStr(raw.label) ?? key,
        unit,
        value: hidden ? null : val,
        value_text: hidden ? 'Private' : (val !== null ? formatKpiValue(val, unit) : '—'),
        sub_text: null,
        target_text: targetText,
        status: normalizeStatus(raw.status),
        health: asStr(raw.health) ?? 'none',
        health_note: asStr(raw.health_note),
        note: asStr(raw.note),
        period: null,
        extras: parseExtrasPairs(raw.extras),
        hidden,
      });
    }
  }

  return rows;
}

function readDirectiveActual(directives: Record<string, Record<string, unknown>>, role: string, key: string): number | null {
  const dir = directives[role];
  if (!dir || !isObj(dir.actuals)) return null;
  const entry = dir.actuals[key];
  if (isObj(entry)) return asNum(entry.value);
  return asNum(entry);
}

function parseDollarInText(text: string, pattern: RegExp): number | null {
  const m = pattern.exec(text);
  if (!m) return null;
  const rawSign = m[1] ?? '';
  const numStr = (m[2] ?? '').replace(/,/g, '');
  const multStr = (m[3] ?? '').toLowerCase();
  const parsed = Number.parseFloat(numStr);
  if (!Number.isFinite(parsed)) return null;
  const mult = multStr === 'm' ? 1_000_000 : (multStr === 'k' ? 1_000 : 1);
  return (rawSign === '-' ? -1 : 1) * parsed * mult;
}

function extractCashFactsFromMemory(facts: OpsFactRow[], threads: OpsThreadRow[]): {
  openingCash: number | null;
  troughUsd: number | null;
  troughWeek: string | null;
  bridgeUsd: number | null;
  normalizedProfitUsd: number | null;
  qboRawProfitUsd: number | null;
  cashFactText: string | null;
} {
  let openingCash: number | null = null;
  let troughUsd: number | null = null;
  let troughWeek: string | null = null;
  let bridgeUsd: number | null = null;
  let normalizedProfitUsd: number | null = null;
  let qboRawProfitUsd: number | null = null;
  let cashFactText: string | null = null;

  for (const f of facts) {
    const keyLow = f.fact_key.toLowerCase();
    const disp = f.value_display;

    if (f.category === 'cash' || keyLow.startsWith('cash:')) {
      if (!cashFactText) cashFactText = disp;
      if (openingCash === null) {
        openingCash = parseDollarInText(disp, /(?:opening\s+cash|bank\s+cash|cash\s+on\s+hand)[^-$]*(-?)\$?([0-9][0-9,]*(?:\.[0-9]+)?)([km])?/i);
      }
      if (troughUsd === null) {
        troughUsd = parseDollarInText(disp, /trough\s+(-?)\$?([0-9][0-9,]*(?:\.[0-9]+)?)([km])?/i);
      }
      if (bridgeUsd === null) {
        bridgeUsd = parseDollarInText(disp, /(-?)\$([0-9][0-9,]*(?:\.[0-9]+)?)([km])?\s+(?:needed|bridge)/i);
      }
      if (!troughWeek) {
        const tm = /(?:trough|march\s+18|jan(?:uary)?\s+\d+|2027-\d{2}-\d{2})/i.exec(disp);
        if (tm && /march\s+18/i.test(disp)) troughWeek = '2027-03-18';
      }
    }

    if (/(?:profit|pnl).*norm|norm.*(?:profit|pnl)/i.test(keyLow) || /normalized\s+2026\s+p&l/i.test(disp)) {
      let val: number | null = null;
      try {
        const parsed = JSON.parse(f.value_json) as unknown;
        if (typeof parsed === 'number' && Number.isFinite(parsed)) val = parsed;
      } catch { /* ignore */ }
      if (val === null) {
        val = parseDollarInText(disp, /(-?)\$([0-9][0-9,]*(?:\.[0-9]+)?)([km])?/i);
      }
      if (val !== null) normalizedProfitUsd = val;
      const qboMatch = parseDollarInText(disp, /qbo[^-$+]*([+-]?)\$([0-9][0-9,]*(?:\.[0-9]+)?)([km])?/i);
      if (qboMatch !== null) qboRawProfitUsd = qboMatch;
    }
  }

  for (const t of threads) {
    if (!/cash|cfo/i.test(t.thread_id)) continue;
    const text = t.story_so_far;
    if (openingCash === null) {
      openingCash = parseDollarInText(text, /(?:opening\s+(?:bank\s+)?cash|bank\s+cash)[^-$]*(-?)\$?([0-9][0-9,]*(?:\.[0-9]+)?)([km])?/i);
    }
    if (troughUsd === null) {
      troughUsd = parseDollarInText(text, /trough\s+(-?)\$?([0-9][0-9,]*(?:\.[0-9]+)?)([km])?/i);
    }
    if (bridgeUsd === null) {
      bridgeUsd = parseDollarInText(text, /(-?)\$([0-9][0-9,]*(?:\.[0-9]+)?)([km])?\s+(?:needed|bridge)/i);
    }
    if (!troughWeek && /march\s+18/i.test(text)) {
      troughWeek = '2027-03-18';
    }
  }

  return { openingCash, troughUsd, troughWeek, bridgeUsd, normalizedProfitUsd, qboRawProfitUsd, cashFactText };
}

function upsertKpi(kpis: BoardKpiRow[], row: BoardKpiRow): void {
  const idx = kpis.findIndex((r) => r.key === row.key);
  if (idx >= 0) kpis[idx] = row;
  else kpis.push(row);
}

/**
 * Applies mandatory server-side KPI accuracy fixes and overlays live upstream metrics
 * (QuickBooks cash/directives + live CS Agent 7d/30d CSAT) so inaccurate or ungraded
 * scorecard rows are corrected before rendering.
 */
function enrichAndFixKpis(
  rawKpis: BoardKpiRow[],
  upstream: UpstreamBundle,
  memCash: ReturnType<typeof extractCashFactsFromMemory>,
  nowIso: string,
): { kpis: BoardKpiRow[]; cash: BoardCashSummary } {
  const kpis = rawKpis.map((r) => ({ ...r, extras: [...r.extras] }));
  const find = (key: string) => kpis.find((r) => r.key === key);

  // Overlay live QuickBooks directive metrics if snapshot lacked them or has older values
  const liveCash = upstream.finance_week?.cash_total_usd
    ?? readDirectiveActual(upstream.directives, 'cfo', 'cash_total');
  if (liveCash !== null) {
    const existing = find('cash_total');
    if (existing) {
      existing.value = liveCash;
      existing.value_text = formatUsd(liveCash);
      existing.health = 'live';
    } else {
      upsertKpi(kpis, {
        key: 'cash_total', category: 'fin', label: 'Cash on hand', unit: 'usd',
        value: liveCash, value_text: formatUsd(liveCash), sub_text: null,
        target_text: 'floor $50,000', status: 'watch', health: 'live',
        health_note: 'Live from QuickBooks.', note: null, period: null, extras: [], hidden: false,
      });
    }
  }

  const liveRoas = readDirectiveActual(upstream.directives, 'cmo', 'roas_matured');
  if (liveRoas !== null && !find('roas')) {
    upsertKpi(kpis, {
      key: 'roas', category: 'sales', label: 'Return on ad spend', unit: 'ratio',
      value: liveRoas, value_text: liveRoas.toFixed(2), sub_text: null,
      target_text: 'target 2.27 (Q1 gate 2.60)',
      status: liveRoas >= 2.27 ? 'ok' : (liveRoas >= 2.04 ? 'watch' : 'problem'),
      health: 'live', health_note: 'Live from QuickBooks directive.', note: null, period: null, extras: [], hidden: false,
    });
  }

  const liveLabor = readDirectiveActual(upstream.directives, 'coo', 'labor_ratio');
  if (liveLabor !== null && !find('labor_ratio')) {
    upsertKpi(kpis, {
      key: 'labor_ratio', category: 'ops', label: 'Wages per $1 of standard work', unit: 'ratio',
      value: liveLabor, value_text: liveLabor.toFixed(2), sub_text: null,
      target_text: 'limit 1.60 (plan 1.10)',
      status: liveLabor <= 1.6 ? 'ok' : (liveLabor <= 1.76 ? 'watch' : 'problem'),
      health: 'live', health_note: 'Live from QuickBooks directive.', note: null, period: null, extras: [], hidden: false,
    });
  }

  const liveCoreStock = readDirectiveActual(upstream.directives, 'coo', 'core_sizes_in_stock_share');
  if (liveCoreStock !== null && !find('core_sizes_in_stock')) {
    upsertKpi(kpis, {
      key: 'core_sizes_in_stock', category: 'cust', label: 'Core sizes in stock', unit: 'share',
      value: liveCoreStock, value_text: formatKpiValue(liveCoreStock, 'share'), sub_text: null,
      target_text: 'target 85.0%', status: 'no_target', health: 'live',
      health_note: 'Live from QuickBooks directive.', note: null, period: null, extras: [], hidden: false,
    });
  }

  // Overlay live CS Agent stats (7d + 30d CSAT)
  if (upstream.cs_stats) {
    const c30 = upstream.cs_stats.csat_30d.avg;
    const c7 = upstream.cs_stats.csat_7d.avg;
    const existingCsat = find('customer_satisfaction');
    const primary = c30 ?? c7;
    if (primary !== null) {
      const status: KpiStatus = (c7 !== null && c7 < 4.0) || primary < 4.05
        ? 'problem'
        : (primary < 4.5 || (c7 !== null && c7 < 4.3) ? 'watch' : 'ok');
      const sub = c7 !== null ? `7d: ${c7.toFixed(2)}★ (n=${upstream.cs_stats.csat_7d.count})` : null;
      if (existingCsat) {
        existingCsat.value = primary;
        existingCsat.value_text = primary.toFixed(2);
        existingCsat.sub_text = sub;
        existingCsat.status = status;
        existingCsat.health = 'live';
        existingCsat.health_note = 'Live from CS Agent Gorgias feed.';
      } else {
        upsertKpi(kpis, {
          key: 'customer_satisfaction', category: 'cust', label: 'Customer satisfaction, 1 to 5', unit: 'ratio',
          value: primary, value_text: primary.toFixed(2), sub_text: sub,
          target_text: 'target 4.50', status, health: 'live',
          health_note: 'Live from CS Agent Gorgias feed.', note: null, period: null, extras: [], hidden: false,
        });
      }
    }
    if (upstream.cs_stats.agent_healthy !== null) {
      const liveVal = upstream.cs_stats.agent_healthy ? 1 : 0;
      const existingHealth = find('cs_agent_live');
      if (existingHealth) {
        existingHealth.value = liveVal;
        existingHealth.value_text = liveVal === 1 ? 'Yes' : 'No';
        existingHealth.status = liveVal === 1 ? 'ok' : 'problem';
        existingHealth.health = 'live';
      }
    }
  }

  // -------------------------------------------------------------------------
  // Accuracy Fix 1: `core_sizes_in_stock` (>= 85% ok, 75-85% watch, < 75% problem RED)
  // -------------------------------------------------------------------------
  const coreStock = find('core_sizes_in_stock');
  if (coreStock && coreStock.value !== null) {
    const share = coreStock.value > 1 ? coreStock.value / 100 : coreStock.value;
    coreStock.value = share;
    coreStock.value_text = `${(share * 100).toFixed(1)}%`;
    coreStock.target_text = 'target 85.0% (watch 75–85%)';
    coreStock.status = share >= 0.85 ? 'ok' : (share >= 0.75 ? 'watch' : 'problem');
  }

  // -------------------------------------------------------------------------
  // Accuracy Fix 2: `cash_total` ($50k floor + upcoming Jan 7 / Q1 forecast cliff)
  // -------------------------------------------------------------------------
  const fc = upstream.cash_forecast;
  const cashFloor = (fc && fc.headroom_usd !== null)
    ? Math.max(CASH_FLOOR_USD, Math.round(fc.low_point_usd - fc.headroom_usd))
    : CASH_FLOOR_USD;

  const firstBreach = fc?.ending_cash.find((w) => w.ending_cash_usd < cashFloor) ?? null;
  const nowMs = Date.parse(nowIso);
  const daysToBreach = firstBreach && Number.isFinite(nowMs)
    ? Math.round((Date.parse(`${firstBreach.week_start}T00:00:00Z`) - nowMs) / 86_400_000)
    : null;

  const cashRow = find('cash_total');
  const cashTotalUsd = cashRow?.value ?? memCash.openingCash;
  const troughUsd = fc?.low_point_usd ?? memCash.troughUsd;
  const troughWeek = fc?.low_point_week ?? memCash.troughWeek;
  const headroomUsd = fc?.headroom_usd ?? (troughUsd !== null ? troughUsd - cashFloor : null);
  const bridgeNeededUsd = memCash.bridgeUsd ?? (headroomUsd !== null && headroomUsd < 0 ? Math.abs(headroomUsd) : null);

  let cashStatus: 'ok' | 'watch' | 'problem' = 'watch';
  if (cashTotalUsd !== null && cashTotalUsd < cashFloor) {
    cashStatus = 'problem';
  } else if (daysToBreach !== null && daysToBreach <= 16) {
    cashStatus = 'problem';
  } else if (firstBreach !== null || (troughUsd !== null && troughUsd < cashFloor)) {
    cashStatus = 'watch';
  } else if (cashTotalUsd !== null && cashTotalUsd >= 200_000) {
    cashStatus = 'ok';
  }

  let cashNote: string | null = null;
  if (firstBreach) {
    cashNote = `Forecast drops below ${formatUsd(cashFloor)} floor week of ${firstBreach.week_start} (${formatUsd(firstBreach.ending_cash_usd)})`;
  } else if (troughUsd !== null && troughUsd < cashFloor) {
    cashNote = `Q1 trough ${formatUsd(troughUsd)}${troughWeek ? ` (${troughWeek})` : ''}; ${formatUsd(bridgeNeededUsd ?? (cashFloor - troughUsd))} bridge needed for ${formatUsd(cashFloor)} floor`;
  } else if (memCash.cashFactText) {
    cashNote = memCash.cashFactText;
  }

  if (cashRow && cashRow.value !== null) {
    cashRow.target_text = `floor ${formatUsd(cashFloor)}`;
    cashRow.status = cashStatus;
    if (cashNote) cashRow.sub_text = cashNote;
  }

  // -------------------------------------------------------------------------
  // Accuracy Fix 3: `profit_ytd` (normalized 2026 P&L -$757k primary + unadjusted QBO subscript)
  // -------------------------------------------------------------------------
  const profitRow = find('profit_ytd');
  const rawQboProfit = profitRow?.value ?? readDirectiveActual(upstream.directives, 'cfo', 'profit_ytd') ?? memCash.qboRawProfitUsd;
  const normalizedProfitUsd = memCash.normalizedProfitUsd ?? DEFAULT_NORMALIZED_2026_PNL_USD;
  const normalizedLabel = formatCompactUsd(normalizedProfitUsd);
  const rawQboLabel = rawQboProfit !== null ? `(unadjusted QBO: ${formatCompactUsd(rawQboProfit, true)})` : null;

  if (profitRow) {
    profitRow.label = '2026 P&L (normalized est.)';
    profitRow.value = normalizedProfitUsd;
    profitRow.value_text = normalizedLabel;
    profitRow.sub_text = rawQboLabel;
    profitRow.target_text = '2027 plan $500k';
    profitRow.status = normalizedProfitUsd >= 0 ? 'ok' : 'problem';
  } else {
    upsertKpi(kpis, {
      key: 'profit_ytd',
      category: 'fin',
      label: '2026 P&L (normalized est.)',
      unit: 'usd',
      value: normalizedProfitUsd,
      value_text: normalizedLabel,
      sub_text: rawQboLabel,
      target_text: '2027 plan $500k',
      status: normalizedProfitUsd >= 0 ? 'ok' : 'problem',
      health: 'partial',
      health_note: 'Normalized CFO 2026 P&L estimate (adjusted for inventory/COGS timing).',
      note: 'Estimated normalized 2026 P&L before year-end inventory & COGS close.',
      period: '2026 YTD',
      extras: [],
      hidden: false,
    });
  }

  const lastWeek = upstream.finance_week?.weeks.at(-1) ?? null;

  const cash: BoardCashSummary = {
    cash_total_usd: cashTotalUsd,
    cash_floor_usd: cashFloor,
    cash_status: cashStatus,
    cash_note: cashNote,
    trough_usd: troughUsd,
    trough_week: troughWeek,
    bridge_needed_usd: bridgeNeededUsd,
    first_breach_week: firstBreach?.week_start ?? null,
    headroom_usd: headroomUsd,
    profit_normalized_usd: normalizedProfitUsd,
    profit_normalized_label: normalizedLabel,
    profit_qbo_raw_usd: rawQboProfit,
    profit_qbo_raw_label: rawQboLabel,
    last_week_revenue_usd: lastWeek?.revenue_usd ?? null,
    last_week_expenses_usd: lastWeek?.expenses_usd ?? null,
    source: upstream.quickbooks_status === 'ok'
      ? 'Live QuickBooks'
      : (cashRow ? 'Mac mini snapshot + Operational Memory' : 'Operational Memory'),
  };

  return { kpis, cash };
}

// ---------------------------------------------------------------------------
// 8-Seat Executive Report Card builder
// ---------------------------------------------------------------------------

function badgeFor(status: BoardSeatStatus): BoardSeatBadge {
  if (status === 'ok') return 'ON TRACK';
  if (status === 'watch') return 'WATCH';
  if (status === 'paused') return 'PAUSED (VACATION)';
  return 'ACTION NEEDED';
}

function buildSeatSummaries(opts: {
  kpis: BoardKpiRow[];
  cash: BoardCashSummary;
  threads: BoardThreadItem[];
  actions: BoardActionItem[];
  snap: OsSnapshotRow | null;
  snapAgeMin: number | null;
  vacationHold: { active: boolean; note: string | null };
  csStats: BoardCsStats | null;
  csShadow: BoardShadowScorecard | null;
  nowIso: string;
}): BoardSeatSummary[] {
  const byKey = new Map(opts.kpis.map((k) => [k.key, k]));
  const kpi = (k: string) => byKey.get(k);

  // 1. CFO
  const cfoStatus: BoardSeatStatus = opts.cash.cash_status === 'problem'
    || (opts.cash.trough_usd !== null && opts.cash.trough_usd < 0)
    ? 'problem'
    : (opts.cash.cash_status === 'watch' ? 'watch' : 'ok');
  const cfoHeadline = opts.cash.cash_total_usd !== null
    ? `${formatCompactUsd(opts.cash.cash_total_usd)} cash`
    : opts.cash.profit_normalized_label;
  const cfoTarget = `floor ${formatCompactUsd(opts.cash.cash_floor_usd)} · 2027 $500k`;
  const cfoSummaryParts = [
    `Normalized 2026 P&L ${opts.cash.profit_normalized_label}${opts.cash.profit_qbo_raw_label ? ` ${opts.cash.profit_qbo_raw_label}` : ''}.`,
  ];
  if (opts.cash.trough_usd !== null) {
    cfoSummaryParts.push(
      `Trough ${formatCompactUsd(opts.cash.trough_usd)}${opts.cash.bridge_needed_usd ? ` (${formatCompactUsd(opts.cash.bridge_needed_usd)} bridge)` : ''}.`,
    );
  }

  // 2. CMO
  const roas = kpi('roas');
  const gRoas = kpi('google_true_roas');
  const sales4w = kpi('sales_vs_plan');
  const cmoStatus: BoardSeatStatus = (roas?.status === 'problem' || gRoas?.status === 'problem' || sales4w?.status === 'problem')
    ? 'problem'
    : (roas?.status === 'watch' || sales4w?.status === 'watch' ? 'watch' : 'ok');
  const cmoHeadline = roas && roas.value !== null ? `${roas.value.toFixed(2)}x ROAS` : 'No ROAS';
  const cmoTarget = 'breakeven 2.27x · Q1 2.60x';
  const cmoSummary = [
    gRoas && gRoas.value !== null ? `Google true ${gRoas.value.toFixed(2)}x` : null,
    sales4w && sales4w.value !== null ? `4w sales ${formatCompactUsd(sales4w.value)} vs plan` : null,
    'Meta gated until core waist restock lands.',
  ].filter(Boolean).join(' · ');

  // 3. COO
  const labor = kpi('labor_ratio');
  const sewnTotal = kpi('units_sewn_week_total');
  const jeansWeek = kpi('jeans_sewn_week');
  const vfWeek = kpi('shirts_sewn_week');
  const pastDue = kpi('units_past_due');
  const cooStatus: BoardSeatStatus = (labor?.status === 'problem' || jeansWeek?.status === 'problem' || (pastDue?.value ?? 0) > 500)
    ? 'problem'
    : (labor?.status === 'watch' || jeansWeek?.status === 'watch' ? 'watch' : 'ok');
  const cooHeadline = labor && labor.value !== null
    ? `${labor.value.toFixed(2)}x labor`
    : (sewnTotal ? `${sewnTotal.value_text} sewn` : 'No data');
  const cooTarget = 'limit 1.60x · plan 1.10x';
  const cooSummary = [
    sewnTotal && sewnTotal.value !== null ? `${sewnTotal.value_text} units/wk` : null,
    jeansWeek && jeansWeek.value !== null ? `jeans ${jeansWeek.value_text}` : null,
    vfWeek && vfWeek.value !== null ? `VF ${vfWeek.value_text}` : null,
    pastDue && pastDue.value !== null ? `${pastDue.value_text} past due` : null,
  ].filter(Boolean).join(' · ') || 'Awaiting scanner telemetry.';

  // 4. Supply Chain
  const coreStock = kpi('core_sizes_in_stock');
  const fabricCover = kpi('fabric_cover_weeks');
  const unpaidPo = kpi('po_unpaid_usd');
  const supplyStatus: BoardSeatStatus = (coreStock?.status === 'problem' || fabricCover?.status === 'problem')
    ? 'problem'
    : (coreStock?.status === 'watch' || fabricCover?.status === 'watch' ? 'watch' : 'ok');
  const supplyHeadline = coreStock && coreStock.value !== null ? `${(coreStock.value * 100).toFixed(1)}% stock` : 'No stock data';
  const supplyTarget = 'target >= 85% core sizes';
  const supplySummary = [
    fabricCover && fabricCover.value !== null ? `Fabric cover ${fabricCover.value.toFixed(1)} wks (target 4–12)` : null,
    unpaidPo && unpaidPo.value !== null ? `Unpaid POs ${formatCompactUsd(unpaidPo.value)}` : null,
  ].filter(Boolean).join(' · ') || 'Tracking fabric receipts and core denim cuts.';

  // 5. CDO
  const newShare = kpi('new_product_share');
  const lateRel = kpi('releases_late');
  const cdoThreads = opts.threads.filter((t) => t.owner_seat === 'cdo' || ['alake', 'ballow', 'long-ryder', 'darkaus'].includes(t.brand_id));
  const cdoStatus: BoardSeatStatus = (lateRel && (lateRel.value ?? 0) > 0)
    ? 'problem'
    : (cdoThreads.some((t) => t.status === 'blocked' || t.status === 'on_hold') ? 'watch' : 'ok');
  const cdoHeadline = newShare && newShare.value !== null
    ? `${(newShare.value * 100).toFixed(1)}% new share`
    : `${cdoThreads.length} brand launches`;
  const cdoTarget = `${lateRel ? `${lateRel.value_text} late releases` : 'Q1 2027 wave launches'}`;
  const cdoSummary = cdoThreads.length > 0
    ? `${cdoThreads.length} active launch thread(s): ${cdoThreads.slice(0, 3).map((t) => t.brand_id || t.title).join(', ')}.`
    : 'No active brand launch threads recorded.';

  // 6. Customer Service
  const csatKpi = kpi('customer_satisfaction');
  const csLive = kpi('cs_agent_live');
  const waitingOld = kpi('web_orders_waiting_old');
  const c30 = opts.csStats?.csat_30d.avg ?? csatKpi?.value ?? null;
  const c7 = opts.csStats?.csat_7d.avg ?? null;
  const stuck = opts.csStats?.escalation_stuck_open ?? 0;
  const csDown = (opts.csStats?.agent_healthy === false) || (csLive?.value === 0);
  const csStatus: BoardSeatStatus = csDown
    || (c7 !== null && c7 < 4.0)
    || (c30 !== null && c30 < 4.05)
    || stuck > 0
    || ((waitingOld?.value ?? 0) > 25)
    ? 'problem'
    : ((c30 !== null && c30 < 4.5) || (c7 !== null && c7 < 4.3) ? 'watch' : 'ok');
  const csHeadline = c30 !== null
    ? `${c30.toFixed(2)}★ (30d)`
    : (c7 !== null ? `${c7.toFixed(2)}★ (7d)` : 'No CSAT');
  const csTarget = c7 !== null ? `7d ${c7.toFixed(2)}★ · target 4.50★` : 'target 4.50★';
  const csParts: string[] = [];
  if (opts.csStats?.tickets_7d.bot_autonomy_share !== null && opts.csStats?.tickets_7d.bot_autonomy_share !== undefined) {
    csParts.push(`Bot autonomy ${(opts.csStats.tickets_7d.bot_autonomy_share * 100).toFixed(0)}%`);
  }
  if (opts.csStats?.csat_30d.one_two_star_share !== null && opts.csStats?.csat_30d.one_two_star_share !== undefined) {
    csParts.push(`1-2★ ${(opts.csStats.csat_30d.one_two_star_share * 100).toFixed(1)}%`);
  }
  if (stuck > 0) csParts.push(`${stuck} stuck escalation(s)`);
  if (waitingOld && waitingOld.value !== null && waitingOld.value > 0) {
    csParts.push(`${waitingOld.value_text} web orders >12d`);
  }
  if (opts.csShadow) {
    const matchPct = opts.csShadow.parity.action_match_rate !== null
      ? `${(opts.csShadow.parity.action_match_rate * 100).toFixed(0)}% match`
      : 'warming up';
    csParts.push(`Shadow v2: ${opts.csShadow.totals.shadow_runs} runs / ${opts.csShadow.totals.paired_with_live_reply} paired (${matchPct})`);
  }
  const csSummary = csParts.join(' · ') || 'CS agent healthy; awaiting live survey stream.';

  // 7. CTO (honors `hold:vacation:*` so parked cron jobs show PAUSED (VACATION) instead of false red!)
  const fleet = opts.snap?.body.fleet ?? {};
  const fleetPage = Array.isArray(fleet.page) ? fleet.page.filter(isObj) : [];
  const fleetDrift = Array.isArray(fleet.drift) ? fleet.drift.filter(isObj) : [];
  const driftProblems = fleetDrift.filter((d) => typeof d.your_move === 'string' && d.your_move.trim() !== '').length;
  const pageProblems = fleetPage.filter((p) => p.state === 'problem' && !/legal/i.test(String(p.id ?? ''))).length;
  const totalFleetProblems = driftProblems + pageProblems;
  const snapStaleHard = opts.snapAgeMin !== null && opts.snapAgeMin > 24 * 60;

  let ctoStatus: BoardSeatStatus;
  let ctoHeadline: string;
  let ctoTarget: string;
  let ctoSummary: string;

  if (opts.vacationHold.active) {
    if (csDown) {
      ctoStatus = 'problem';
      ctoHeadline = 'CS Agent Down';
      ctoTarget = 'vacation hold active';
      ctoSummary = 'CS Agent health probe failed during vacation hold; autonomous cron loops remain parked.';
    } else {
      ctoStatus = 'paused';
      ctoHeadline = 'Vacation Parked';
      ctoTarget = 'core services live';
      ctoSummary = opts.vacationHold.note
        ? `${opts.vacationHold.note.slice(0, 140)} (parked cron jobs suppressed from red alarms).`
        : 'Autonomous actor/board/payroll cron loops intentionally paused for vacation.';
    }
  } else if (snapStaleHard || totalFleetProblems > 0 || csDown) {
    ctoStatus = 'problem';
    ctoHeadline = snapStaleHard ? 'Mac mini stale' : `${totalFleetProblems} fleet issue(s)`;
    ctoTarget = '0 broken jobs';
    ctoSummary = snapStaleHard
      ? `No Mac mini snapshot for ${Math.round((opts.snapAgeMin ?? 0) / 60)}h.`
      : `${driftProblems} drift alert(s) and ${pageProblems} machinery issue(s) need attention.`;
  } else if (opts.snap === null || (opts.snapAgeMin !== null && opts.snapAgeMin > 30)) {
    ctoStatus = 'watch';
    ctoHeadline = opts.snap === null ? 'No snapshot' : `Snap ${opts.snapAgeMin}m ago`;
    ctoTarget = 'snapshot <= 15m';
    ctoSummary = opts.snap === null
      ? 'Waiting for first Mac mini OS snapshot.'
      : `Mac mini snapshot slightly delayed (${opts.snapAgeMin} min).`;
  } else {
    ctoStatus = 'ok';
    ctoHeadline = 'Fleet Healthy';
    ctoTarget = '0 broken jobs';
    ctoSummary = `Mac mini snapshot fresh (${opts.snapAgeMin ?? 0}m ago); all watched feeds reporting.`;
  }

  // 8. Legal
  const legalActions = opts.actions.filter((a) =>
    /legal|llc|trademark|annual\s+report|lease|insurance|filing/i.test(`${a.action_id} ${a.thread_id} ${a.what}`),
  );
  const legalTodos = (opts.snap?.body.todo ?? []).filter((t) =>
    /legal|llc|trademark|annual\s+report|lease|insurance/i.test(`${String(t.id ?? '')} ${String(t.do ?? '')} ${String(t.project ?? '')}`),
  );
  const legalCount = legalActions.length + legalTodos.length;
  const overdueLegal = legalActions.some((a) => a.due_at !== null && a.due_at <= opts.nowIso);
  const legalAgentMissing = fleetPage.some((p) => String(p.id ?? '') === 'legal-agent' && p.state === 'problem');
  const legalStatus: BoardSeatStatus = overdueLegal
    ? 'problem'
    : (legalCount > 0 || legalAgentMissing ? 'watch' : 'ok');
  const legalHeadline = `${legalCount} open deadline${legalCount === 1 ? '' : 's'}`;
  const legalTarget = '0 overdue filings';
  const legalSummary = overdueLegal
    ? `${legalCount} legal item(s), including overdue deadline(s) requiring Robert action.`
    : (legalCount > 0
      ? `${legalCount} tracked entity/filing item(s) open; none overdue.`
      : (legalAgentMissing
        ? 'No overdue filings; Legal agent cron not yet armed (manual legal-check).'
        : 'All LLCs, filings, and deadlines clear.'));

  return [
    {
      id: 'cfo', title: 'CFO', role: 'Cash & Books', status: cfoStatus, badge: badgeFor(cfoStatus),
      headline_value: cfoHeadline, headline_target: cfoTarget, summary: cfoSummaryParts.join(' '),
      sub_note: opts.cash.cash_note,
    },
    {
      id: 'cmo', title: 'CMO', role: 'Ads & Growth', status: cmoStatus, badge: badgeFor(cmoStatus),
      headline_value: cmoHeadline, headline_target: cmoTarget, summary: cmoSummary, sub_note: null,
    },
    {
      id: 'coo', title: 'COO', role: 'Sewing Floor', status: cooStatus, badge: badgeFor(cooStatus),
      headline_value: cooHeadline, headline_target: cooTarget, summary: cooSummary, sub_note: null,
    },
    {
      id: 'supply', title: 'Supply Chain', role: 'Stock & Fabric', status: supplyStatus, badge: badgeFor(supplyStatus),
      headline_value: supplyHeadline, headline_target: supplyTarget, summary: supplySummary, sub_note: null,
    },
    {
      id: 'cdo', title: 'CDO', role: 'Product & Brands', status: cdoStatus, badge: badgeFor(cdoStatus),
      headline_value: cdoHeadline, headline_target: cdoTarget, summary: cdoSummary, sub_note: null,
    },
    {
      id: 'cs', title: 'Customer Service', role: 'Gorgias & Shadow v2', status: csStatus, badge: badgeFor(csStatus),
      headline_value: csHeadline, headline_target: csTarget, summary: csSummary, sub_note: null,
    },
    {
      id: 'cto', title: 'CTO', role: 'Fleet & Systems', status: ctoStatus, badge: badgeFor(ctoStatus),
      headline_value: ctoHeadline, headline_target: ctoTarget, summary: ctoSummary, sub_note: null,
    },
    {
      id: 'legal', title: 'Legal', role: 'Entities & Filings', status: legalStatus, badge: badgeFor(legalStatus),
      headline_value: legalHeadline, headline_target: legalTarget, summary: legalSummary, sub_note: null,
    },
  ];
}

function summarizeProposal(p: ProposalRow): BoardPendingProposal {
  let hand = 'unknown';
  let method = 'POST';
  let path = '';
  let preview = p.reason;
  try {
    const payload = JSON.parse(p.action_payload) as Partial<ActionPayload>;
    if (typeof payload.hand === 'string') hand = payload.hand;
    if (typeof payload.method === 'string') method = payload.method;
    if (typeof payload.path === 'string') path = payload.path;
    if (hand === 'email' && isObj(payload.body)) {
      const to = Array.isArray(payload.body.to) ? payload.body.to.join(', ') : String(payload.body.to ?? '');
      const subject = asStr(payload.body.subject) ?? '';
      preview = `Email to ${to || 'recipient'}${subject ? `: ${subject}` : ''}`;
    } else if (hand === 'notes' && isObj(payload.body)) {
      const title = asStr(payload.body.title) ?? '';
      const summary = asStr(payload.body.summary) ?? '';
      preview = [title, summary].filter(Boolean).join(' — ') || p.reason;
    }
  } catch { /* keep reason */ }

  return {
    id: p.id,
    agent: p.agent,
    brand_id: p.brand_id,
    action_type: p.action_type,
    hand,
    method,
    path,
    reason: p.reason,
    preview: preview.slice(0, 260),
    cost_usd: p.cost_usd,
    reversible: p.reversible === 1,
    level_required: p.level_required,
    created_at: p.created_at,
    expires_at: p.expires_at,
    suppressed_card: p.telegram_chat_id === 'suppressed' || p.telegram_chat_id === null,
  };
}

function countStatuses(kpis: BoardKpiRow[]): Record<KpiStatus, number> {
  const counts: Record<KpiStatus, number> = { ok: 0, watch: 0, problem: 0, no_target: 0, not_measured: 0 };
  for (const r of kpis) counts[r.status] += 1;
  return counts;
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

async function loadUpstreams(deps: BoardDataDeps, nowIso: string, bypassCache: boolean): Promise<UpstreamBundle> {
  const nowMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);
  const cached = deps.upstreamCache?.get(nowMs, bypassCache) ?? null;
  if (cached) return cached;
  const fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = deps.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const fresh = await fetchUpstreams(deps.env, fetchImpl, timeoutMs, nowIso);
  deps.upstreamCache?.set(nowMs, fresh);
  return fresh;
}

/** Builds the full authenticated executive board payload (`team: false`). */
export async function buildExecutiveBoardData(
  deps: BoardDataDeps,
  opts: { bypassCache?: boolean } = {},
): Promise<ExecutiveBoardData> {
  const nowIso = deps.now();
  const nowMs = Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso);
  const upstream = await loadUpstreams(deps, nowIso, opts.bypassCache === true);

  // Source A: In-process SQLite `ops_*` + `proposals` (< 1 ms)
  const rev = getCurrentRev(deps.db);
  const allGoals = deps.db.prepare(
    'SELECT * FROM ops_goals ORDER BY priority_weight DESC, annual_impact_usd DESC, goal_id ASC',
  ).all() as OpsGoalRow[];
  const goalsById = new Map(allGoals.map((g) => [g.goal_id, g]));
  const activeGoals = allGoals.filter((g) => g.status === 'active');
  const pausedGoals = allGoals.filter((g) => g.status === 'paused');

  const rawThreads = deps.db.prepare(
    "SELECT * FROM ops_threads WHERE status NOT IN ('resolved','dropped') ORDER BY impact_usd DESC, thread_id ASC",
  ).all() as OpsThreadRow[];
  const activeThreads = rawThreads.filter((t) => {
    const g = goalsById.get(t.goal_id);
    return !g || (g.status !== 'paused' && g.status !== 'dropped');
  });
  const threadsById = new Map(rawThreads.map((t) => [t.thread_id, t]));

  const allFacts = deps.db.prepare(
    'SELECT * FROM ops_facts WHERE valid_until IS NULL ORDER BY pinned_tier0 DESC, fact_key ASC',
  ).all() as OpsFactRow[];
  const trustedFacts = allFacts.filter((f) => f.quarantined_at === null && f.review_after > nowIso);
  const quarantinedFacts: BoardQuarantinedFact[] = allFacts
    .filter((f) => f.quarantined_at !== null || f.review_after <= nowIso)
    .map((f) => ({
      fact_key: f.fact_key,
      category: f.category,
      value_display: f.value_display,
      reason: f.quarantine_reason ?? 'TTL_EXPIRED',
      verify_hint: f.verify_hint,
    }));

  const holds: BoardHoldItem[] = trustedFacts
    .filter((f) => f.category === 'hold' || f.category === 'authority' || f.category === 'policy' || f.category === 'rule')
    .map((f) => ({
      key: f.fact_key,
      category: f.category,
      authority_tier: f.authority_tier,
      display: f.value_display,
      thread_id: f.thread_id,
    }));
  for (const t of activeThreads) {
    if (t.hold_rule && t.hold_rule.trim()) {
      holds.push({
        key: t.thread_id,
        category: 'thread_hold',
        authority_tier: 'robert_direct',
        display: t.hold_rule.trim(),
        thread_id: t.thread_id,
      });
    }
  }

  const vacationFact = trustedFacts.find((f) =>
    f.category === 'hold' && /vacation/i.test(`${f.fact_key} ${f.value_display}`),
  );
  const vacationHold = {
    active: vacationFact !== undefined,
    note: vacationFact?.value_display ?? null,
  };

  // Pending gated Spine proposals
  const pendingProposals = listPendingProposals(deps.db).map(summarizeProposal);
  const pendingProposalActionIds = new Set(pendingProposals.map((p) => `act:spine-proposal-${p.id}`));

  // Ranked open actions partitioned cleanly into Focus Decisions, Board Questions, and Delegated Queue
  const rawActions = deps.db.prepare(
    "SELECT * FROM ops_actions WHERE status NOT IN ('done','dropped','quarantined') ORDER BY impact_usd DESC, action_id ASC",
  ).all() as OpsActionRow[];
  const scoredActions: BoardActionItem[] = rawActions
    .filter((a) => {
      const t = threadsById.get(a.thread_id);
      const g = t ? goalsById.get(t.goal_id) : undefined;
      return !g || (g.status !== 'paused' && g.status !== 'dropped');
    })
    .filter((a) => !pendingProposalActionIds.has(a.action_id))
    .map((a) => {
      const t = threadsById.get(a.thread_id);
      const g = t ? goalsById.get(t.goal_id) : undefined;
      return {
        action_id: a.action_id,
        thread_id: a.thread_id,
        thread_title: t?.title ?? null,
        goal_id: t?.goal_id ?? null,
        what: a.what,
        why_important: a.why_important,
        impact_usd: a.impact_usd,
        owner_type: a.owner_type,
        status: a.status,
        dedupe_key: a.dedupe_key,
        due_at: a.due_at,
        score: scoreAction(a, t, g, nowMs),
        already_asked: isNeedsRobertAlreadyAsked(a),
        is_board_question: isBoardQuestionAction(a),
      };
    })
    .sort((a, b) => b.score - a.score || b.impact_usd - a.impact_usd || a.action_id.localeCompare(b.action_id));

  const boardQuestions = scoredActions.filter((a) => a.is_board_question);
  const focusActions = scoredActions
    .filter((a) => !a.is_board_question && (a.owner_type === 'robert' || a.status === 'needs_robert'))
    .sort((a, b) => Number(a.already_asked) - Number(b.already_asked) || b.score - a.score || b.impact_usd - a.impact_usd || a.action_id.localeCompare(b.action_id));
  const delegatedActions = scoredActions.filter((a) =>
    !a.is_board_question && a.owner_type !== 'robert' && a.status !== 'needs_robert',
  );

  const threads: BoardThreadItem[] = activeThreads.map((t) => ({
    thread_id: t.thread_id,
    goal_id: t.goal_id,
    title: t.title,
    brand_id: t.brand_id,
    owner_seat: t.owner_seat,
    stage: t.stage,
    status: t.status,
    hold_rule: t.hold_rule,
    story_so_far: t.story_so_far,
    external_refs: parseJsonStringArray(t.external_refs_json),
    impact_usd: t.impact_usd,
    updated_at: t.updated_at,
  }));

  // Source D: Mac mini os_snapshot + accuracy fixes
  const snap = getLatestOsSnapshot(deps.db);
  const snapAgeMin = snap && Number.isFinite(Date.parse(snap.received_at))
    ? Math.max(0, Math.round((nowMs - Date.parse(snap.received_at)) / 60_000))
    : null;
  const rawKpis = extractSnapshotKpis(snap);
  const memCash = extractCashFactsFromMemory(trustedFacts, activeThreads);
  const { kpis, cash } = enrichAndFixKpis(rawKpis, upstream, memCash, nowIso);

  const seats = buildSeatSummaries({
    kpis,
    cash,
    threads,
    actions: scoredActions,
    snap,
    snapAgeMin,
    vacationHold,
    csStats: upstream.cs_stats,
    csShadow: upstream.cs_shadow,
    nowIso,
  });

  const snapStatus: 'ok' | 'stale' | 'missing' = !snap
    ? 'missing'
    : ((snapAgeMin !== null && snapAgeMin > 30) ? 'stale' : 'ok');

  return {
    ok: true,
    team: false,
    as_of: nowIso,
    rev,
    vacation_hold: vacationHold,
    sources: {
      ops_memory: { status: 'ok', rev },
      os_snapshot: {
        status: snapStatus,
        received_at: snap?.received_at ?? null,
        age_minutes: snapAgeMin,
        kpi_count: rawKpis.length,
      },
      quickbooks: { status: upstream.quickbooks_status, fetched_at: upstream.fetched_at },
      cs_agent: { status: upstream.cs_agent_status, fetched_at: upstream.fetched_at },
      cs_desk_shadow: { status: upstream.cs_desk_status, fetched_at: upstream.fetched_at },
    },
    pending_proposals: pendingProposals,
    focus_actions: focusActions,
    board_questions: boardQuestions,
    delegated_actions: delegatedActions,
    cash,
    goals: activeGoals.map((g) => ({
      goal_id: g.goal_id, kind: g.kind, title: g.title, target_metric: g.target_metric,
      annual_impact_usd: g.annual_impact_usd, cfo_gate: g.cfo_gate, owner_seat: g.owner_seat,
      brand_id: g.brand_id, status: g.status, priority_weight: g.priority_weight, deadline: g.deadline,
    })),
    paused_goals: pausedGoals.map((g) => ({
      goal_id: g.goal_id, kind: g.kind, title: g.title, target_metric: g.target_metric,
      annual_impact_usd: g.annual_impact_usd, cfo_gate: g.cfo_gate, owner_seat: g.owner_seat,
      brand_id: g.brand_id, status: g.status, priority_weight: g.priority_weight, deadline: g.deadline,
    })),
    seats,
    kpis,
    kpi_counts: countStatuses(kpis),
    cs_stats: upstream.cs_stats,
    cs_shadow: upstream.cs_shadow,
    threads,
    holds,
    quarantined_facts: quarantinedFacts,
  };
}

/**
 * Strictly redacted Team / Factory Floor TV view (`team: true`).
 * Never exposes Band 1 executive actions, Band 2 dollar cash/trough/bridge figures,
 * or confidential dollar KPIs (`cash_total`, `profit_ytd`, `overhead_ytd`, `po_unpaid_usd`,
 * `contract_billed_28d`, or any `unit === 'usd'` / `category === 'fin'` / `hidden` row).
 */
export async function buildTeamBoardData(
  deps: BoardDataDeps,
  opts: { bypassCache?: boolean } = {},
): Promise<TeamBoardData> {
  const nowIso = deps.now();
  const upstream = await loadUpstreams(deps, nowIso, opts.bypassCache === true);
  const snap = getLatestOsSnapshot(deps.db);
  const rawKpis = extractSnapshotKpis(snap);

  // Overlay only non-financial live CS / operational metrics + core_sizes_in_stock accuracy fix
  const safeDirectives = { ...upstream.directives };
  delete safeDirectives.cfo;
  const { kpis: enriched } = enrichAndFixKpis(
    rawKpis,
    {
      ...upstream,
      cash_forecast: null,
      finance_week: null,
      directives: safeDirectives,
    },
    {
      openingCash: null, troughUsd: null, troughWeek: null, bridgeUsd: null,
      normalizedProfitUsd: null, qboRawProfitUsd: null, cashFactText: null,
    },
    nowIso,
  );

  // Strict redaction filter: remove all confidential/dollar/finance/hidden rows completely
  const DOLLAR_FIGURE_RE = /\$\s*[0-9,]{2,}/;
  const safeKpis: BoardKpiRow[] = enriched
    .filter((r) =>
      !r.hidden
      && !TEAM_REDACTED_KPI_KEYS.has(r.key)
      && r.unit !== 'usd'
      && r.category !== 'fin',
    )
    .map((r) => ({
      ...r,
      // Scrub any real dollar figures from notes/extras defensively (preserving "$1" unit descriptions)
      sub_text: r.sub_text && DOLLAR_FIGURE_RE.test(r.sub_text) ? null : r.sub_text,
      extras: r.extras.filter(([, v]) => !DOLLAR_FIGURE_RE.test(v)),
      note: r.note && DOLLAR_FIGURE_RE.test(r.note) ? null : r.note,
      health_note: r.health_note && DOLLAR_FIGURE_RE.test(r.health_note) ? null : r.health_note,
    }));

  const byKey = new Map(safeKpis.map((r) => [r.key, r]));
  const heroKpis: BoardKpiRow[] = [];
  for (const key of TEAM_HERO_KEYS) {
    const hit = byKey.get(key);
    if (hit) heroKpis.push(hit);
  }

  return {
    ok: true,
    team: true,
    as_of: nowIso,
    snapshot_at: snap?.received_at ?? null,
    hero_kpis: heroKpis,
    kpis: safeKpis,
    kpi_counts: countStatuses(safeKpis),
    cs_public: upstream.cs_stats
      ? {
          csat_30d: upstream.cs_stats.csat_30d.avg,
          csat_7d: upstream.cs_stats.csat_7d.avg,
          agent_healthy: upstream.cs_stats.agent_healthy,
        }
      : null,
  };
}
