/**
 * Mobile-first server-rendered HTML for the Executive Report Card (`/board`)
 * and Factory Floor Team TV Wall (`/board/tv/<token>`).
 *
 * Every interpolation goes through the XSS-escaping `html` tagged template
 * from `src/staff/ui/render.ts`. Zero external JS frameworks; every 1-tap
 * executive action is a standard CSRF-protected HTML `<form method="post">`.
 */

import { chicago, csrfField, html, Safe } from '../staff/ui/render.js';
import {
  formatCompactUsd,
  formatUsd,
  type BoardActionItem,
  type BoardKpiRow,
  type BoardPendingProposal,
  type BoardSeatStatus,
  type ExecutiveBoardData,
  type KpiStatus,
  type TeamBoardData,
} from './data.js';
import type { Notice } from '../staff/ui/auth.js';

const CATEGORY_LABELS: Record<string, string> = {
  sales: 'Sales & Marketing',
  ops: 'Operations & Sewing',
  cust: 'Customers & Fulfillment',
  fin: 'Finance & Cash',
  people: 'People & Attendance',
};

const CATEGORY_ORDER = ['ops', 'cust', 'sales', 'fin', 'people'] as const;

function kpiTone(status: KpiStatus): string {
  if (status === 'ok') return 'ok';
  if (status === 'watch') return 'watch';
  if (status === 'problem') return 'bad';
  return 'mute';
}

function kpiLabel(status: KpiStatus): string {
  if (status === 'ok') return 'ON TRACK';
  if (status === 'watch') return 'WATCH';
  if (status === 'problem') return 'PROBLEM';
  if (status === 'not_measured') return 'UNMEASURED';
  return 'INFO';
}

function seatTone(status: BoardSeatStatus): string {
  if (status === 'ok') return 'ok';
  if (status === 'watch') return 'watch';
  if (status === 'paused') return 'paused';
  return 'bad';
}

function shortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  return iso.slice(0, 10);
}

const EXEC_CSS = `
:root{
  --bg:#f4f5f8;--card:#ffffff;--fg:#111318;--mute:#5c6170;--rule:#dfe3ec;--soft:#eef1f6;--accent:#2346c4;
  --ok-bg:#dcfce7;--ok-fg:#14532d;--ok-bd:#86efac;
  --bad-bg:#fee2e2;--bad-fg:#991b1b;--bad-bd:#fca5a5;
  --watch-bg:#fef3c7;--watch-fg:#92400e;--watch-bd:#fcd34d;
  --paused-bg:#e2e8f0;--paused-fg:#334155;--paused-bd:#cbd5e1;
  --mute-bg:#eceff4;--mute-fg:#475569;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#0e1015;--card:#171a22;--fg:#eef1f7;--mute:#99a1b3;--rule:#292e3b;--soft:#202531;--accent:#7da2ff;
    --ok-bg:#113521;--ok-fg:#86efac;--ok-bd:#1e623a;
    --bad-bg:#421518;--bad-fg:#fca5a5;--bad-bd:#7f2328;
    --watch-bg:#422c0c;--watch-fg:#fcd34d;--watch-bd:#784f14;
    --paused-bg:#1f2937;--paused-fg:#cbd5e1;--paused-bd:#374151;
    --mute-bg:#242936;--mute-fg:#aeb6c8;
  }
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
nav.top{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;padding:10px 14px;background:var(--card);border-bottom:1px solid var(--rule)}
nav.top a{color:var(--fg);text-decoration:none;font-size:14px;padding:2px 0}
nav.top a.on{font-weight:700;color:var(--accent);border-bottom:2px solid var(--accent)}
nav.top .right{margin-left:auto;display:flex;gap:8px;align-items:center}
nav.top form{margin:0}
.tell-wrap{position:sticky;top:0;z-index:20;background:var(--card);border-bottom:1px solid var(--rule);padding:8px 14px;box-shadow:0 2px 8px rgba(0,0,0,.05)}
.tell-form{max-width:1120px;margin:0 auto;display:flex;gap:8px;align-items:center}
.tell-form input[type=text]{flex:1;min-width:0;font:inherit;padding:9px 12px;border:1px solid var(--rule);border-radius:8px;background:var(--bg);color:var(--fg)}
.tell-form button{padding:9px 16px;border-radius:8px;border:0;background:var(--accent);color:#fff;font-weight:700;cursor:pointer;white-space:nowrap}
main{max-width:1120px;margin:0 auto;padding:12px 14px 48px}
.head-bar{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:baseline;justify-content:space-between;margin:4px 0 12px}
.head-bar h1{font-size:21px;margin:0;letter-spacing:-0.01em}
.meta{font-size:12px;color:var(--mute);display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center}
.notice{padding:10px 14px;border-radius:8px;border:1px solid var(--ok-bd);background:var(--ok-bg);color:var(--ok-fg);font-weight:600;margin:0 0 12px}
.notice.err{border-color:var(--bad-bd);background:var(--bad-bg);color:var(--bad-fg)}
.band{margin:16px 0 22px}
.band-head{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;justify-content:space-between;margin:0 0 10px}
.band-head h2{font-size:16px;text-transform:uppercase;letter-spacing:0.04em;color:var(--mute);margin:0}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.02em;white-space:nowrap}
.pill.ok{background:var(--ok-bg);color:var(--ok-fg);border:1px solid var(--ok-bd)}
.pill.bad{background:var(--bad-bg);color:var(--bad-fg);border:1px solid var(--bad-bd)}
.pill.watch{background:var(--watch-bg);color:var(--watch-fg);border:1px solid var(--watch-bd)}
.pill.paused{background:var(--paused-bg);color:var(--paused-fg);border:1px solid var(--paused-bd)}
.pill.mute{background:var(--mute-bg);color:var(--mute-fg)}
.card{background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:12px 14px}
.stack{display:flex;flex-direction:column;gap:10px}
.prop-card{border-left:4px solid var(--bad-fg)}
.act-card{border-left:4px solid var(--accent)}
.card-top{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;justify-content:space-between;margin-bottom:4px}
.card-title{font-weight:700;font-size:15px}
.card-sub{font-size:13px;color:var(--mute);margin:3px 0 0}
.btn-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;align-items:center}
.btn-row form{margin:0}
button.btn{font:inherit;font-size:13px;font-weight:700;padding:7px 14px;border-radius:7px;border:1px solid var(--rule);background:var(--soft);color:var(--fg);cursor:pointer;min-height:36px}
button.btn-ok{background:var(--ok-fg);color:#fff;border-color:var(--ok-fg)}
button.btn-bad{background:transparent;color:var(--bad-fg);border-color:var(--bad-bd)}
button.btn-mute{background:var(--soft);color:var(--mute)}
.pulse-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.pulse-card{background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:12px 14px}
.pulse-k{font-size:12px;font-weight:600;color:var(--mute);text-transform:uppercase;letter-spacing:0.03em}
.pulse-v{font-size:24px;font-weight:800;margin:4px 0 2px;letter-spacing:-0.02em}
.pulse-sub{font-size:12px;color:var(--mute);line-height:1.35}
.seat-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.seat-card{background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:5px}
.seat-card.bad{border-top:3px solid var(--bad-fg)}
.seat-card.watch{border-top:3px solid var(--watch-fg)}
.seat-card.ok{border-top:3px solid var(--ok-fg)}
.seat-card.paused{border-top:3px solid var(--paused-fg)}
.seat-head{display:flex;justify-content:space-between;align-items:center;gap:6px}
.seat-name{font-weight:800;font-size:14px}
.seat-role{font-size:11px;color:var(--mute)}
.seat-val{font-size:19px;font-weight:800;letter-spacing:-0.01em}
.seat-tgt{font-size:12px;color:var(--mute)}
.seat-sum{font-size:12.5px;color:var(--fg);line-height:1.38}
details.drawer{background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:10px 14px;margin-top:10px}
details.drawer summary{cursor:pointer;font-weight:700;font-size:14px;color:var(--fg)}
.drawer-body{margin-top:10px}
table.kpi{width:100%;border-collapse:collapse;font-size:13.5px}
table.kpi th,table.kpi td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--rule);vertical-align:top}
table.kpi th{font-size:11.5px;text-transform:uppercase;color:var(--mute);font-weight:700}
.kpi-val{font-weight:700;white-space:nowrap}
.kpi-sub{display:block;font-size:11.5px;color:var(--mute);font-weight:500}
.thread-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.hold-list{list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:8px}
.hold-item{background:var(--card);border:1px solid var(--rule);border-radius:8px;padding:9px 12px;font-size:13px}
footer{margin-top:28px;padding-top:12px;border-top:1px solid var(--rule);font-size:13px;color:var(--mute)}
.btn-sm{font:inherit;font-size:12px;padding:4px 10px;border-radius:6px;border:1px solid var(--rule);background:var(--soft);color:var(--fg);cursor:pointer;text-decoration:none}
@media (max-width:900px){
  .pulse-grid,.seat-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .thread-grid{grid-template-columns:1fr}
}
@media (max-width:560px){
  .pulse-grid,.seat-grid{grid-template-columns:1fr}
  table.kpi thead{display:none}
  table.kpi tr{display:block;padding:8px 0;border-bottom:1px solid var(--rule)}
  table.kpi td{display:block;border:0;padding:2px 0}
}
`;

function renderProposalCard(p: BoardPendingProposal, csrf: string): Safe {
  const costText = p.cost_usd > 0 ? formatUsd(p.cost_usd) : '$0';
  return html`<div class="card prop-card" data-proposal-id="${p.id}">
    <div class="card-top">
      <div class="card-title">Proposal #${p.id} · ${p.agent} · ${p.action_type}</div>
      <div>
        <span class="pill bad">APPROVAL NEEDED</span>
        <span class="pill mute">${costText}</span>
        ${p.suppressed_card ? html` <span class="pill paused">Silent Queue</span>` : ''}
      </div>
    </div>
    <div class="card-sub">${p.preview}</div>
    <div class="card-sub">Brand: ${p.brand_id} · Hand: ${p.hand} · ${p.reversible ? 'Reversible' : 'NOT reversible'} · Expires ${chicago(p.expires_at)}</div>
    <div class="btn-row">
      <form method="post" action="/board/action">
        ${csrfField(csrf)}
        <input type="hidden" name="op" value="approve_proposal">
        <input type="hidden" name="proposal_id" value="${p.id}">
        <button class="btn btn-ok">Approve</button>
      </form>
      <form method="post" action="/board/action">
        ${csrfField(csrf)}
        <input type="hidden" name="op" value="reject_proposal">
        <input type="hidden" name="proposal_id" value="${p.id}">
        <button class="btn btn-bad">Reject</button>
      </form>
    </div>
  </div>`;
}

function renderActionCard(a: BoardActionItem, csrf: string, compact = false): Safe {
  const impact = a.impact_usd > 0 ? formatCompactUsd(a.impact_usd) : null;
  return html`<div class="card ${compact ? '' : 'act-card'}" data-action-id="${a.action_id}">
    <div class="card-top">
      <div class="card-title">${a.what}</div>
      <div>
        ${a.due_at ? html`<span class="pill watch">Due ${shortDate(a.due_at)}</span> ` : ''}
        ${impact ? html`<span class="pill mute">${impact}</span> ` : ''}
        <span class="pill ${a.status === 'needs_robert' ? 'bad' : 'mute'}">${a.owner_type}</span>
      </div>
    </div>
    ${a.why_important ? html`<div class="card-sub">${a.why_important}</div>` : ''}
    <div class="card-sub">${a.thread_title ? `${a.thread_title} · ` : ''}<code>${a.action_id}</code></div>
    <div class="btn-row">
      <form method="post" action="/board/action">
        ${csrfField(csrf)}
        <input type="hidden" name="op" value="done">
        <input type="hidden" name="action_id" value="${a.action_id}">
        ${a.dedupe_key ? html`<input type="hidden" name="item_id" value="${a.dedupe_key}">` : ''}
        <button class="btn btn-ok">Done</button>
      </form>
      <form method="post" action="/board/action">
        ${csrfField(csrf)}
        <input type="hidden" name="op" value="not_mine">
        <input type="hidden" name="action_id" value="${a.action_id}">
        ${a.dedupe_key ? html`<input type="hidden" name="item_id" value="${a.dedupe_key}">` : ''}
        <button class="btn btn-mute">Not Mine</button>
      </form>
    </div>
  </div>`;
}

function renderKpiTable(kpis: BoardKpiRow[]): Safe {
  const byCat = new Map<string, BoardKpiRow[]>();
  for (const r of kpis) {
    const arr = byCat.get(r.category) ?? [];
    arr.push(r);
    byCat.set(r.category, arr);
  }
  const sections: Safe[] = [];
  for (const cat of CATEGORY_ORDER) {
    const rows = byCat.get(cat);
    if (!rows || rows.length === 0) continue;
    sections.push(html`
      <h3 style="margin:14px 0 6px;font-size:14px">${CATEGORY_LABELS[cat] ?? cat} (${rows.length})</h3>
      <table class="kpi">
        <thead><tr><th>Metric</th><th>Actual</th><th>Target</th><th>Status</th><th>Notes</th></tr></thead>
        <tbody>
          ${rows.map((r) => html`<tr data-kpi-key="${r.key}" data-kpi-status="${r.status}">
            <td><strong>${r.label}</strong>${r.period ? html`<span class="kpi-sub">${r.period}</span>` : ''}</td>
            <td class="kpi-val">${r.value_text}${r.sub_text ? html`<span class="kpi-sub">${r.sub_text}</span>` : ''}</td>
            <td>${r.target_text}</td>
            <td><span class="pill ${kpiTone(r.status)}">${kpiLabel(r.status)}</span></td>
            <td class="card-sub">${r.health_note ?? r.note ?? ''}</td>
          </tr>`)}
        </tbody>
      </table>
    `);
  }
  return html`${sections}`;
}

export function renderExecutiveBoard(
  data: ExecutiveBoardData,
  opts: { csrf: string; notice?: Notice | null; tvPath?: string | null },
): string {
  const northStar = data.goals.find((g) => g.kind === 'north_star') ?? data.goals[0] ?? null;
  const problemKpis = data.kpis.filter((k) => k.status === 'problem' || k.status === 'watch');

  const sourceBadges = html`
    <span class="pill ok">Mem rev ${data.rev}</span>
    <span class="pill ${data.sources.os_snapshot.status === 'ok' ? 'ok' : (data.sources.os_snapshot.status === 'stale' ? 'watch' : 'mute')}">
      Snap ${data.sources.os_snapshot.received_at ? chicago(data.sources.os_snapshot.received_at) : 'none'}
    </span>
    ${data.sources.quickbooks.status !== 'unconfigured'
      ? html`<span class="pill ${data.sources.quickbooks.status === 'ok' ? 'ok' : 'watch'}">QB ${data.sources.quickbooks.status}</span>`
      : ''}
    ${data.sources.cs_agent.status !== 'unconfigured'
      ? html`<span class="pill ${data.sources.cs_agent.status === 'ok' ? 'ok' : 'watch'}">CS ${data.sources.cs_agent.status}</span>`
      : ''}
    ${data.sources.cs_desk_shadow.status !== 'unconfigured'
      ? html`<span class="pill ${data.sources.cs_desk_shadow.status === 'ok' ? 'ok' : 'watch'}">Shadow ${data.sources.cs_desk_shadow.status}</span>`
      : ''}
  `;

  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>Executive Report Card · McSecretary</title>
  <style>${new Safe(EXEC_CSS)}</style>
</head>
<body>
  <nav class="top">
    <a href="/board" class="on">Board</a>
    <a href="/staff">People</a>
    <a href="/staff/activity">Activity</a>
    <a href="/staff/agents">Agents</a>
    <a href="/staff/catalogue">Catalogue</a>
    <div class="right">
      <a href="/board?refresh=1" class="btn-sm">Refresh</a>
      <form method="post" action="/staff/logout">${csrfField(opts.csrf)}<button class="btn-sm">Sign out</button></form>
    </div>
  </nav>

  <div class="tell-wrap">
    <form method="post" action="/board/action" class="tell-form">
      ${csrfField(opts.csrf)}
      <input type="hidden" name="op" value="tell">
      <input type="text" name="quote" maxlength="1500" placeholder="Tell Machine Operator… (e.g. Pause Long Ryder · Paid CST $1,000 · Hold PO 1052)" required>
      <button type="submit">Send</button>
    </form>
  </div>

  <main>
    ${opts.notice ? html`<div class="notice ${opts.notice.error ? 'err' : ''}">${opts.notice.text}</div>` : ''}

    <div class="head-bar">
      <h1>Executive Report Card</h1>
      <div class="meta">
        <span>Updated ${chicago(data.as_of)}</span>
        ${sourceBadges}
      </div>
    </div>

    ${data.vacation_hold.active ? html`<div class="card" style="margin-bottom:12px;border-left:4px solid var(--paused-fg)">
      <span class="pill paused">PAUSED (VACATION)</span>
      <span style="margin-left:8px;font-size:13.5px">${data.vacation_hold.note ?? 'Vacation hold active.'}</span>
    </div>` : ''}

    <!-- BAND 1: Focus Decisions for Robert -->
    <section class="band" id="band-1">
      <div class="band-head">
        <h2>Band 1 · Focus Decisions for Robert</h2>
        <span class="meta">${data.pending_proposals.length} gated proposal(s) · ${data.focus_actions.length} focus action(s)</span>
      </div>

      <div class="stack">
        ${data.pending_proposals.map((p) => renderProposalCard(p, opts.csrf))}
        ${data.focus_actions.map((a) => renderActionCard(a, opts.csrf))}
        ${data.pending_proposals.length === 0 && data.focus_actions.length === 0
          ? html`<div class="card"><span class="pill ok">ALL CLEAR</span> <span style="margin-left:8px">No unasked decisions or gated proposals waiting on Robert right now.</span></div>`
          : ''}
      </div>

      ${data.board_questions.length > 0 ? html`
        <details class="drawer" id="board-questions-drawer">
          <summary>Already-Asked Open Board Questions (${data.board_questions.length}) — collapsed</summary>
          <div class="drawer-body stack">
            ${data.board_questions.map((q) => renderActionCard(q, opts.csrf, true))}
          </div>
        </details>
      ` : ''}

      ${data.delegated_actions.length > 0 ? html`
        <details class="drawer" id="delegated-drawer">
          <summary>Delegated Staff &amp; AI Frontier (${data.delegated_actions.length})</summary>
          <div class="drawer-body stack">
            ${data.delegated_actions.map((a) => renderActionCard(a, opts.csrf, true))}
          </div>
        </details>
      ` : ''}
    </section>

    <!-- BAND 2: Cash & 2027 Goal Pulse -->
    <section class="band" id="band-2">
      <div class="band-head">
        <h2>Band 2 · Cash &amp; 2027 Goal Pulse</h2>
        <span class="meta">Source: ${data.cash.source}</span>
      </div>

      <div class="pulse-grid">
        <div class="pulse-card">
          <div class="pulse-k">Cash on Hand</div>
          <div class="pulse-v">${data.cash.cash_total_usd !== null ? formatUsd(data.cash.cash_total_usd) : '—'}</div>
          <div><span class="pill ${kpiTone(data.cash.cash_status)}">${data.cash.cash_status === 'problem' ? 'ACTION' : (data.cash.cash_status === 'watch' ? 'WATCH' : 'ON TRACK')}</span> <span class="pulse-sub">floor ${formatUsd(data.cash.cash_floor_usd)}</span></div>
          ${data.cash.cash_note ? html`<div class="pulse-sub" style="margin-top:6px">${data.cash.cash_note}</div>` : ''}
        </div>

        <div class="pulse-card">
          <div class="pulse-k">13-Week Trough / Bridge</div>
          <div class="pulse-v">${data.cash.trough_usd !== null ? formatUsd(data.cash.trough_usd) : '—'}</div>
          <div class="pulse-sub">
            ${data.cash.bridge_needed_usd !== null ? html`Bridge needed: <strong>${formatUsd(data.cash.bridge_needed_usd)}</strong>` : 'No breach projected'}
            ${data.cash.trough_week ? html` · Low ${data.cash.trough_week}` : ''}
          </div>
          ${data.cash.first_breach_week ? html`<div class="pulse-sub" style="margin-top:4px;color:var(--bad-fg)">First below floor: ${data.cash.first_breach_week}</div>` : ''}
        </div>

        <div class="pulse-card">
          <div class="pulse-k">2026 P&amp;L (Normalized)</div>
          <div class="pulse-v">${data.cash.profit_normalized_label}</div>
          <div><span class="pill ${data.cash.profit_normalized_usd !== null && data.cash.profit_normalized_usd >= 0 ? 'ok' : 'bad'}">${data.cash.profit_normalized_usd !== null && data.cash.profit_normalized_usd >= 0 ? 'ON TRACK' : 'PROBLEM'}</span></div>
          ${data.cash.profit_qbo_raw_label ? html`<div class="pulse-sub" style="margin-top:6px">${data.cash.profit_qbo_raw_label}</div>` : ''}
        </div>

        <div class="pulse-card">
          <div class="pulse-k">2027 North Star</div>
          <div class="pulse-v">${northStar ? formatCompactUsd(northStar.annual_impact_usd) : '$500k'}</div>
          <div class="pulse-sub">${northStar ? northStar.title : '2027 Net Profit Target'}</div>
          <div class="pulse-sub" style="margin-top:4px">${data.goals.length} active goal(s)${data.paused_goals.length > 0 ? ` · ${data.paused_goals.length} paused` : ''}</div>
        </div>
      </div>

      ${data.goals.length > 1 ? html`
        <details class="drawer">
          <summary>Active Goals &amp; Initiatives (${data.goals.length})</summary>
          <div class="drawer-body stack">
            ${data.goals.map((g) => html`<div class="hold-item">
              <strong>${g.title}</strong> <span class="pill mute">${g.owner_seat}</span> ${g.annual_impact_usd > 0 ? html`<span class="pill mute">${formatCompactUsd(g.annual_impact_usd)}/yr</span>` : ''}
              <div class="card-sub">${g.target_metric}${g.deadline ? ` · due ${g.deadline}` : ''}</div>
            </div>`)}
          </div>
        </details>
      ` : ''}
    </section>

    <!-- BAND 3: 8-Seat Report Card + Full KPI Scorecard -->
    <section class="band" id="band-3">
      <div class="band-head">
        <h2>Band 3 · 8-Seat Executive Report Card</h2>
        <span class="meta">
          <span class="pill bad">${data.kpi_counts.problem} Problem</span>
          <span class="pill watch">${data.kpi_counts.watch} Watch</span>
          <span class="pill ok">${data.kpi_counts.ok} On Track</span>
        </span>
      </div>

      <div class="seat-grid">
        ${data.seats.map((s) => html`<div class="seat-card ${seatTone(s.status)}" data-seat="${s.id}" data-seat-status="${s.status}">
          <div class="seat-head">
            <div>
              <div class="seat-name">${s.title}</div>
              <div class="seat-role">${s.role}</div>
            </div>
            <span class="pill ${seatTone(s.status)}">${s.badge}</span>
          </div>
          <div class="seat-val">${s.headline_value}</div>
          <div class="seat-tgt">${s.headline_target}</div>
          <div class="seat-sum">${s.summary}</div>
        </div>`)}
      </div>

      <details class="drawer" id="kpi-scorecard-drawer" ${problemKpis.length > 0 ? 'open' : ''}>
        <summary>Full KPI Scorecard (${data.kpis.length} metrics · ${data.kpi_counts.problem} red, ${data.kpi_counts.watch} amber, ${data.kpi_counts.ok} green)</summary>
        <div class="drawer-body">
          ${data.kpis.length > 0
            ? renderKpiTable(data.kpis)
            : html`<p class="card-sub">No KPI rows available yet — awaiting Mac mini snapshot or QuickBooks directive.</p>`}
        </div>
      </details>
    </section>

    <!-- BAND 4: Active Workstream Stories & Standing Holds -->
    <section class="band" id="band-4">
      <div class="band-head">
        <h2>Band 4 · Active Workstreams &amp; Standing Holds</h2>
        <span class="meta">${data.threads.length} workstream(s) · ${data.holds.length} hold(s)/policy rule(s)</span>
      </div>

      ${data.threads.length > 0 ? html`
        <div class="thread-grid">
          ${data.threads.map((t) => html`<div class="card">
            <div class="card-top">
              <div class="card-title">${t.title}</div>
              <div>
                <span class="pill ${t.status === 'on_hold' ? 'paused' : (t.status === 'blocked' ? 'bad' : 'mute')}">${t.stage}</span>
                ${t.impact_usd > 0 ? html` <span class="pill mute">${formatCompactUsd(t.impact_usd)}</span>` : ''}
              </div>
            </div>
            <div class="card-sub">${t.story_so_far}</div>
            ${t.external_refs.length > 0 ? html`<div class="card-sub" style="margin-top:5px">Refs: ${t.external_refs.join(', ')}</div>` : ''}
          </div>`)}
        </div>
      ` : html`<div class="card">No active workstream threads.</div>`}

      ${data.holds.length > 0 ? html`
        <h3 style="margin:16px 0 8px;font-size:14px;text-transform:uppercase;letter-spacing:0.04em;color:var(--mute)">Standing Holds &amp; Ownership Boundaries</h3>
        <ul class="hold-list">
          ${data.holds.map((h) => html`<li class="hold-item">
            <span class="pill ${h.category === 'hold' || h.category === 'thread_hold' ? 'watch' : 'paused'}">${h.category.toUpperCase()}</span>
            <strong style="margin-left:6px">${h.key}</strong>: ${h.display}
          </li>`)}
        </ul>
      ` : ''}

      ${data.quarantined_facts.length > 0 ? html`
        <details class="drawer">
          <summary>Quarantined Facts Requiring Re-Verification (${data.quarantined_facts.length})</summary>
          <div class="drawer-body">
            <ul class="hold-list">
              ${data.quarantined_facts.map((q) => html`<li class="hold-item">
                <span class="pill watch">${q.reason}</span> <strong>${q.fact_key}</strong>: ${q.value_display}
              </li>`)}
            </ul>
          </div>
        </details>
      ` : ''}
    </section>

    <footer>
      ${opts.tvPath ? html`
        <details>
          <summary>Factory Floor TV Wall Link (read-only · redacted)</summary>
          <p style="margin:8px 0 0">Open on shop TV or tablet (no sign-in, auto-refreshes every 60s, hides all cash/P&amp;L/executive items):
            <a href="${opts.tvPath}"><code>${opts.tvPath}</code></a>
          </p>
        </details>
      ` : html`<span>TV Wall link unavailable until SPINE_ADMIN_TOKEN is set.</span>`}
    </footer>
  </main>
</body>
</html>`.s;
}

// ---------------------------------------------------------------------------
// Read-Only Factory Floor TV Wall View (`/board/tv/<token>`)
// ---------------------------------------------------------------------------

const TV_CSS = `
*{box-sizing:border-box}
body{margin:0;background:#0b0f17;color:#f1f5f9;font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px;padding:14px 20px;background:#111827;border-bottom:1px solid #1f2937}
header h1{margin:0;font-size:22px;letter-spacing:-0.01em}
.stamp{font-size:13px;color:#94a3b8}
main{max-width:1400px;margin:0 auto;padding:18px 20px 36px}
.hero-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:14px;margin-bottom:24px}
.tile{background:#151c2c;border:1px solid #263147;border-radius:12px;padding:16px}
.tile.ok{border-top:4px solid #22c55e}
.tile.watch{border-top:4px solid #f59e0b}
.tile.bad{border-top:4px solid #ef4444}
.tile.mute{border-top:4px solid #64748b}
.tile-k{font-size:13px;color:#94a3b8;font-weight:600}
.tile-v{font-size:34px;font-weight:800;margin:6px 0 4px;letter-spacing:-0.02em}
.tile-t{font-size:13px;color:#cbd5e1}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:700;margin-top:6px}
.pill.ok{background:#14532d;color:#86efac}
.pill.watch{background:#78350f;color:#fde68a}
.pill.bad{background:#7f1d1d;color:#fecaca}
.pill.mute{background:#334155;color:#cbd5e1}
h2{font-size:15px;text-transform:uppercase;letter-spacing:0.05em;color:#94a3b8;margin:20px 0 10px}
.cat-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:10px}
.row-card{background:#111827;border:1px solid #1f2937;border-radius:8px;padding:10px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px}
.row-val{font-size:20px;font-weight:800;text-align:right}
`;

export function renderTeamTvBoard(data: TeamBoardData): string {
  const byCat = new Map<string, BoardKpiRow[]>();
  for (const r of data.kpis) {
    const arr = byCat.get(r.category) ?? [];
    arr.push(r);
    byCat.set(r.category, arr);
  }

  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta http-equiv="refresh" content="60">
  <title>Team Floor Board · Dearborn Denim &amp; MMI</title>
  <style>${new Safe(TV_CSS)}</style>
</head>
<body>
  <header>
    <h1>Dearborn Denim · McMillan Manufacturing — Floor Board</h1>
    <div class="stamp">
      Updated ${chicago(data.as_of)}
      ${data.snapshot_at ? html` · Snapshot ${chicago(data.snapshot_at)}` : ''}
      · Auto-refresh 60s
    </div>
  </header>
  <main>
    ${data.hero_kpis.length > 0 ? html`
      <div class="hero-grid">
        ${data.hero_kpis.map((k) => html`<div class="tile ${kpiTone(k.status)}" data-kpi-key="${k.key}">
          <div class="tile-k">${k.label}</div>
          <div class="tile-v">${k.value_text}</div>
          <div class="tile-t">${k.target_text}</div>
          ${k.sub_text ? html`<div class="tile-t" style="margin-top:2px;color:#94a3b8">${k.sub_text}</div>` : ''}
          <span class="pill ${kpiTone(k.status)}">${kpiLabel(k.status)}</span>
        </div>`)}
      </div>
    ` : html`<p class="stamp">Waiting for operational scorecard snapshot.</p>`}

    ${(['ops', 'cust', 'people', 'sales'] as const).map((cat) => {
      const rows = byCat.get(cat);
      if (!rows || rows.length === 0) return html``;
      return html`
        <h2>${CATEGORY_LABELS[cat] ?? cat}</h2>
        <div class="cat-grid">
          ${rows.map((r) => html`<div class="row-card" data-kpi-key="${r.key}">
            <div>
              <div style="font-weight:700;font-size:14px">${r.label}</div>
              <div style="font-size:12px;color:#94a3b8">${r.target_text}</div>
            </div>
            <div>
              <div class="row-val">${r.value_text}</div>
              <div style="text-align:right"><span class="pill ${kpiTone(r.status)}">${kpiLabel(r.status)}</span></div>
            </div>
          </div>`)}
        </div>
      `;
    })}
  </main>
</body>
</html>`.s;
}
