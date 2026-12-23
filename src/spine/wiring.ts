import path from 'node:path';
import type Database from 'better-sqlite3';
import { getUserById } from '../db/user-queries.js';
import { getProposalById } from '../db/proposal-queries.js';
import { loadBrandConfig, listBrandIds } from './brand-config.js';
import { executeProposal } from './executor.js';
import { sendHandEmail, validateEmailPayload, type EmailHandRequest, type EmailHandResult } from './email-hand.js';
import { fileProposal } from './router.js';
import { seedCsAlertTrust } from './cs-agent-alerts.js';
import { seedPayrollDeskTrust } from './payroll-desk.js';
import {
  renderProposalCard, parseCallbackData, handleProposalCallback, handleEditReply, relayProposalDecision, type CardDeps, type InboxTransport,
} from './telegram-card.js';
import { createChiefDecisionHandler, DECIDED_BY } from './chief-digest.js';
import { createSpineRouter } from './api-routes.js';
import { parsePromoteCommand, runPromoteCommand } from './promote-command.js';
import type { ProposalInput } from './types.js';
import type { DedupeMode } from '../db/proposal-queries.js';
import type { AgentPolicy } from './agent-policy.js';
import { notifyRequester } from '../staff/notify.js';
import { makeWaker, parseWakeHooks } from './wake-hooks.js';
import { spineFilesDir } from './files.js';
import { createGrokActionHandler } from '../staff/grok-action.js';
import { getCatalogue } from '../staff/catalogue.js';
import { applyMemoryBatch } from '../memory/store.js';

export interface SpineBuildDeps {
  db: Database.Database;
  /** Telegram today; Teams or a web inbox later. Swapping it touches nothing else. */
  transport: InboxTransport;
  now: () => string;
  env: Record<string, string | undefined>;
  brandsDir: string;
  agentKeys: Map<string, string>;
  /** Per-agent restrictions (AGENT_POLICY); absent = every agent unrestricted. */
  agentPolicy?: AgentPolicy;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Abort a hand call after this long so a hung hand can't wedge a callback. Default 20 s. */
  handTimeoutMs?: number;
  /** Microsoft Graph app token for the built-in `email` hand. Omit to disable sending. */
  getGraphToken?: () => Promise<string>;
  /** Root of the built-in `feedback` hand's store. Default: `FEEDBACK_DIR`, else `inputs/` beside `DB_PATH`. */
  feedbackRoot?: string;
}

const DEFAULT_HAND_TIMEOUT_MS = 20_000;
/** The first brand, whose defaults every brand-less command has always meant. */
const LEGACY_BRAND_ID = 'dearborn-denim';

export function buildSpine(d: SpineBuildDeps) {
  // The CS bot's outage alert auto-runs from its first filing (level 2, only when its key exists).
  if (seedCsAlertTrust(d.db, d.agentKeys.values(), d.now())) console.log('spine: cs-agent-alerts cs_agent_alert seeded at trust level 2');
  // payroll-desk's three emails auto-run the same way (level 2, only when its key exists).
  const payrollSeeded = seedPayrollDeskTrust(d.db, d.agentKeys.values(), d.now());
  if (payrollSeeded > 0) console.log(`spine: payroll-desk ${payrollSeeded} action type(s) seeded at trust level 2`);
  const handTimeoutMs = d.handTimeoutMs ?? DEFAULT_HAND_TIMEOUT_MS;
  const fetchWithTimeout = (url: string, init: RequestInit) =>
    d.fetch(url, { ...init, signal: AbortSignal.timeout(handTimeoutMs) });
  const loadBrand = (brandId: string) => loadBrandConfig(d.brandsDir, brandId);
  const chatFor = (brandId: string): string => {
    const user = getUserById(d.db, loadBrand(brandId).inbox_user_id);
    if (!user?.telegram_chat_id) throw new Error(`No Telegram chat for inbox user of ${brandId}`);
    return user.telegram_chat_id;
  };
  const getGraphToken = d.getGraphToken;
  const sendEmail = getGraphToken
    ? (req: EmailHandRequest): Promise<EmailHandResult> =>
        sendHandEmail(d.db, req, { fetch: fetchWithTimeout, getGraphToken, env: d.env, now: d.now, loadBrand })
    : undefined;
  const feedbackRoot = d.feedbackRoot
    ?? (d.env.FEEDBACK_DIR || path.join(path.dirname(d.env.DB_PATH || '/data/secretary.db'), 'inputs'));
  const execute = (id: number) => executeProposal(d.db, id, {
    fetch: fetchWithTimeout, env: d.env, loadBrand, now: d.now, sendEmail, feedbackRoot,
  });
  const replyTo = (chatId: string) => async (text: string) => { await d.transport.sendText(chatId, text); };

  const telegramCardsOff = (d.env.SPINE_TELEGRAM_CARDS ?? '').trim().toLowerCase() === 'off';

  const file = (input: ProposalInput, opts: { dedupe?: DedupeMode } = {}) => fileProposal(d.db, input, {
    now: d.now,
    execute,
    silentBudgetUsd: (brandId) => loadBrand(brandId).silent_budget_usd,
    report: async (text) => {
      if (telegramCardsOff) return;
      await d.transport.sendText(chatFor(input.brand_id), text);
    },
    sendCard: async (id) => {
      const p = getProposalById(d.db, id)!;
      if (telegramCardsOff) {
        try {
          const nowIso = d.now();
          const hasGoal = d.db.prepare('SELECT goal_id FROM ops_goals WHERE status = ? ORDER BY priority_weight DESC LIMIT 1').get('active') as { goal_id: string } | undefined;
          const goalId = hasGoal?.goal_id ?? 'goal:2027-profit-500k';
          const mutations: Array<Record<string, unknown>> = [];
          if (!hasGoal) {
            mutations.push({
              op: 'upsert_goal',
              goal_id: goalId,
              kind: 'north_star',
              title: '$500k 2027 Net Operating Profit',
              target_metric: '$500k net profit in 2027 ($50k cash floor)',
              annual_impact_usd: 500000,
              owner_seat: 'robert',
              brand_id: 'all',
              status: 'active',
              priority_weight: 2.0,
            });
          }
          mutations.push(
            {
              op: 'upsert_thread',
              thread_id: 'thread:spine-pending-proposals',
              goal_id: goalId,
              title: 'Gated Spine Proposals (Silent Queue — Telegram Cards Off)',
              brand_id: p.brand_id,
              owner_seat: 'robert',
              stage: 'awaiting_decision',
              status: 'active',
              anchor_sentence: 'Owner-gated spine proposals queued silently without Telegram approval cards.',
              external_refs: [`proposal:${p.id}`, `agent:${p.agent}`, `brand:${p.brand_id}`],
              impact_usd: p.cost_usd || 0,
            },
            {
              op: 'upsert_action',
              action_id: `act:spine-proposal-${p.id}`,
              thread_id: 'thread:spine-pending-proposals',
              what: `[Spine #${p.id}] ${p.agent} ${p.action_type}: ${(p.reason || '').replace(/\s+/g, ' ').trim().slice(0, 110)}`,
              why_important: `Gated proposal ($${(p.cost_usd || 0).toFixed(2)}, level_required=${p.level_required}) held silently because Telegram approval cards are off.`,
              impact_usd: p.cost_usd || 0,
              owner_type: 'robert',
              status: 'needs_robert',
              dedupe_key: `spine:proposal:${p.id}`,
              source_ref: `proposal:${p.id}`,
            },
          );
          applyMemoryBatch(d.db, {
            actor: `spine:${p.agent}`,
            surface: 'spine_api',
            idempotency_key: `spine-card-suppressed-${p.id}`,
            mutations: mutations as unknown as Parameters<typeof applyMemoryBatch>[1]['mutations'],
          }, nowIso);
        } catch (err) {
          console.error('spine: failed to mirror suppressed card to ops_actions', id, err);
        }
        return { chatId: 'suppressed', messageId: 0 };
      }
      const chatId = chatFor(p.brand_id);
      const sent = await d.transport.sendCard(chatId, renderProposalCard(p, getUserById(d.db, p.agent) !== undefined), id);
      return { chatId, messageId: sent.message_id };
    },
  }, opts);

  /** Staff access §7.3: the staff member who filed a proposal hears how it ended. Never throws. */
  const notifyRequesterOf = (id: number) => notifyRequester(d.db, d.transport, id);

  const cardDeps = (chatId: string): CardDeps => ({
    now: d.now, execute, reply: replyTo(chatId), onDecided: notifyRequesterOf,
  });

  /** Returns the toast text for answerCallbackQuery. */
  const onCallback = async (data: string, chatId: string, by: string): Promise<string> => {
    const cb = parseCallbackData(data);
    if (!cb) return 'Unknown button';
    const r = await handleProposalCallback(d.db, cb, chatId, by, cardDeps(chatId));
    return r.ok ? `#${cb.id} ${r.message}` : r.message;
  };

  /** True when the text was consumed (edit reply or promote command). */
  const onText = async (chatId: string, text: string, by: string): Promise<boolean> => {
    if (await handleEditReply(d.db, chatId, text, by, cardDeps(chatId))) return true;
    const cmd = parsePromoteCommand(text);
    if (!cmd) return false;
    const brands = listBrandIds(d.brandsDir);
    // A bare promote means the legacy brand, as it does on the admin CLI and
    // POST /spine/trust/promote; the reply names the brand it wrote. Only when
    // the legacy brand is absent is a bare promote across several brands ambiguous.
    const hasLegacy = brands.includes(LEGACY_BRAND_ID);
    if (cmd.brand_id === undefined && brands.length > 1 && !hasLegacy) {
      await d.transport.sendText(chatId, 'Several brands configured — add brand=<id>.');
      return true;
    }
    const defaultBrand = hasLegacy ? LEGACY_BRAND_ID : (brands[0] ?? LEGACY_BRAND_ID);
    const brandExists = (id: string) => brands.includes(id);
    await d.transport.sendText(chatId, runPromoteCommand(d.db, cmd, defaultBrand, brandExists, by, d.now()));
    return true;
  };

  const wake = makeWaker(parseWakeHooks(d.env.SPINE_WAKE_HOOKS), d.fetch);
  const grokAction = createGrokActionHandler({
    db: d.db, now: d.now, env: d.env, loadBrand, handFetch: d.fetch, catalogue: getCatalogue, wake, agentPolicy: d.agentPolicy, log: console.log,
  });
  // Chief digest decisions: a proposal takes the card's own path, its replies going to the card's chat.
  const chiefDecision = createChiefDecisionHandler({
    db: d.db, env: d.env, now: d.now, wake, log: console.log,
    graphFetch: fetchWithTimeout,
    token: getGraphToken ?? (async () => { throw new Error('Graph is not configured'); }),
    relay: async (id, decision, editText) => {
      const p = getProposalById(d.db, id);
      const chatId = p?.telegram_chat_id ?? (p ? chatFor(p.brand_id) : '');
      // An edit relayed from Chief must still be a sendable email.
      const validate = (payload: { method: unknown; path: unknown; body: unknown }) => {
        const v = validateEmailPayload(payload);
        return v.ok ? null : v.error;
      };
      return relayProposalDecision(d.db, id, decision, DECIDED_BY, cardDeps(chatId), editText ?? undefined, validate);
    },
  });
  const handleHttp = createSpineRouter({
    db: d.db, now: d.now, agentKeys: d.agentKeys, brandsDir: d.brandsDir, file, handFetch: fetchWithTimeout, env: d.env,
    agentPolicy: d.agentPolicy, feedbackRoot, filesDir: spineFilesDir(d.env), wake, grokAction, chiefDecision,
  });

  /**
   * Direct executive approve/reject from /board (no Telegram card reply spam
   * when SPINE_TELEGRAM_CARDS=off or the proposal card was suppressed).
   */
  const decideProposal = async (
    id: number,
    decision: 'approve' | 'reject',
    by: string,
  ) => {
    const p = getProposalById(d.db, id);
    const chatId = p?.telegram_chat_id;
    const reply = (!telegramCardsOff && chatId && chatId !== 'suppressed')
      ? replyTo(chatId)
      : async () => {};
    return relayProposalDecision(d.db, id, decision, by, {
      now: d.now,
      execute,
      reply,
      onDecided: notifyRequesterOf,
    });
  };

  return {
    file, onCallback, onText, handleHttp, execute, decideProposal, handFetch: fetchWithTimeout, loadBrand, notifyRequester: notifyRequesterOf, wake,
  };
}

export type Spine = ReturnType<typeof buildSpine>;
