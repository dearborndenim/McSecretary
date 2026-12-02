/**
 * Checks on OPERATOR direct actions (spec 2026-10-27; Robert 2026-10-27: the
 * only hard limit is 25 units per SKU per transfer). A PO receipt is never
 * refused for its quantity: short and over lines run and each gets one
 * sentence for Robert. Pure: the caller reads the open PO first and passes it
 * in. A refusal reason is one plain sentence OPERATOR can relay as-is.
 */

import { isPlainObject as isObj } from '../spine/json-object.js';
import type { ActionLimits } from './catalogue.js';

export type LimitCheck =
  | { ok: true; flags: string[]; detail: Record<string, unknown> }
  | { ok: false; reason: string; detail: Record<string, unknown> };

/** 37, 2.5, 0.33: whole numbers bare, others to 2 places. */
export function fmtQty(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

export function checkPerSku(quantity: number, sku: string, l: NonNullable<ActionLimits['per_sku']>): LimitCheck {
  const detail = { sku, quantity, max_units: l.max_units };
  if (quantity <= l.max_units) return { ok: true, flags: [], detail };
  return { ok: false, reason: `${fmtQty(quantity)} × ${sku} is more than the ${fmtQty(l.max_units)} units per SKU allowed per request. Nothing was moved.`, detail };
}

/** A PO line as kanban-purchaser's GET /api/integration/pos?status=ordered lists it. */
export interface OpenPoLine {
  line_id: number | string;
  sku: string;
  name: string;
  unit: string | null;
  /** kanban's order unit code (`bag`, `roll`, …) and stock units per order unit; absent until kanban lists them. */
  order_unit?: string | null;
  units_per_order_unit?: number | null;
  quantity: number;
  received_quantity: number;
}
export interface OpenPo {
  id: number | string;
  po_number: number | string;
  lines: OpenPoLine[];
}
export interface ReceiptLine {
  /** kanban-purchaser's PO line id: a positive integer (it answers 400 to anything else). */
  line_id?: number;
  sku?: string;
  quantity: number;
  unit?: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The forms of each unit word, as kanban-purchaser's services/units.ts reads them. */
const UNIT_FORMS: Record<string, string[]> = {
  rolls: ['roll', 'rolls', 'rl', 'rls'],
  yards: ['yard', 'yards', 'yd', 'yds'],
  units: ['unit', 'units', 'ea', 'each', 'pc', 'pcs', 'piece', 'pieces'],
  boxes: ['box', 'boxes', 'bx'],
  cones: ['cone', 'cones', 'cn', 'spool', 'spools'],
  bags: ['bag', 'bags', 'bg'],
};

const unitKey = (u: string) => u.trim().toLowerCase().replace(/\.$/, '');

/** Does the unit word name the stored unit code? A word outside the table matches only itself. */
function unitIs(word: string, code: string | null | undefined): boolean {
  if (!code) return false;
  const w = unitKey(word);
  const c = unitKey(code);
  return (Object.hasOwn(UNIT_FORMS, w) ? UNIT_FORMS[w]! : [w]).includes(c);
}

/** The order unit when kanban gave both fields, else null. */
function orderUnitOf(line: OpenPoLine): { unit: string; per: number } | null {
  const per = line.units_per_order_unit;
  if (!line.order_unit || typeof per !== 'number' || !Number.isFinite(per) || per <= 0) return null;
  return { unit: line.order_unit, per };
}

/**
 * A receipt against the open PO: any quantity runs. Each line received short
 * of, or over, its open quantity (ordered − already received) yields one
 * sentence for Robert. A line named twice is summed. A line not on the PO, a
 * SKU on several lines, or a unit that is neither the line's stock unit nor its
 * order unit (yards are not rolls) is refused: those cannot be matched or
 * compared safely. A unit word matches kanban's unit codes as kanban reads
 * them (`yards` = yd, `units` = EA, `bags` = bag); a quantity in the order unit
 * is compared × units_per_order_unit. The body sent to kanban is unchanged.
 */
export function checkPoReceipt(po: OpenPo, lines: ReceiptLine[]): LimitCheck {
  const n = String(po.po_number);
  const totals = new Map<OpenPoLine, number>();
  /** Order units received per line, when any entry for it came in order units. */
  const packs = new Map<OpenPoLine, number>();
  for (const l of lines) {
    let hit: OpenPoLine | undefined;
    if (l.line_id !== undefined) {
      hit = po.lines.find((x) => String(x.line_id) === String(l.line_id));
      if (!hit) return { ok: false, reason: `Line ${l.line_id} is not on PO ${n}. Nothing was received.`, detail: { po_number: n } };
    } else {
      const sku = (l.sku ?? '').toLowerCase();
      const hits = po.lines.filter((x) => x.sku.toLowerCase() === sku);
      if (hits.length === 0) return { ok: false, reason: `No line on PO ${n} is SKU ${l.sku}. Nothing was received.`, detail: { po_number: n } };
      if (hits.length > 1) return { ok: false, reason: `SKU ${l.sku} is on ${hits.length} lines of PO ${n}; name the line_id. Nothing was received.`, detail: { po_number: n } };
      hit = hits[0]!;
    }
    // A unit word names the line's stock unit (as is) or, when kanban lists it, its order unit (× units per order unit).
    let stockQty = l.quantity;
    const ou = orderUnitOf(hit);
    if (l.unit !== undefined && !unitIs(l.unit, hit.unit)) {
      if (!ou || !unitIs(l.unit, ou.unit)) {
        const also = ou ? ` (or ${ou.unit} of ${fmtQty(ou.per)})` : '';
        return { ok: false, reason: `PO ${n} counts ${hit.name} in ${hit.unit ?? 'its own unit'}${also}, not ${l.unit}. Nothing was received.`, detail: { po_number: n } };
      }
      stockQty = round2(l.quantity * ou.per);
      packs.set(hit, round2((packs.get(hit) ?? 0) + l.quantity));
    }
    totals.set(hit, round2((totals.get(hit) ?? 0) + stockQty));
  }
  const flags: string[] = [];
  const checked: Record<string, unknown>[] = [];
  for (const [line, got] of totals) {
    const open = Math.max(0, round2(line.quantity - line.received_quantity));
    const inPacks = packs.get(line);
    checked.push({ line_id: line.line_id, sku: line.sku, ordered: line.quantity, received_before: line.received_quantity, open, receiving: got,
      ...(inPacks !== undefined ? { receiving_order_units: inPacks, order_unit: line.order_unit, units_per_order_unit: line.units_per_order_unit } : {}) });
    const still = line.received_quantity > 0 ? ` still open (${fmtQty(line.quantity)} ordered)` : ' ordered';
    const shown = line.received_quantity > 0 ? open : line.quantity;
    // A line received in order units shows the converted count in the stock unit, and the packs it came from.
    const u = inPacks !== undefined && line.unit ? ` ${line.unit}` : '';
    const from = inPacks !== undefined
      ? ` (${Math.abs(round2(inPacks * line.units_per_order_unit!) - got) < 0.01 ? '' : 'including '}${fmtQty(inPacks)} ${line.order_unit} of ${fmtQty(line.units_per_order_unit!)})`
      : '';
    if (got < open) flags.push(`We only got ${fmtQty(got)}${u}${from} of the ${fmtQty(shown)}${u} ${line.name}${still} on PO ${n}.`);
    if (got > open) flags.push(`We got ${fmtQty(got)}${u}${from} of the ${fmtQty(shown)}${u} ${line.name}${still} on PO ${n}.`);
  }
  return { ok: true, flags, detail: { po_number: n, lines: checked } };
}

/** The open PO with kanban id `poId` out of the PO list answer, or null. Lines with a bad shape are dropped. */
export function findOpenPo(body: unknown, poId: string): OpenPo | null {
  if (!isObj(body) || !Array.isArray(body.pos)) return null;
  const po = body.pos.find((p) => isObj(p) && String(p.id) === poId);
  if (!isObj(po) || !Array.isArray(po.lines)) return null;
  const lines: OpenPoLine[] = [];
  for (const l of po.lines) {
    if (!isObj(l) || typeof l.sku !== 'string' || typeof l.quantity !== 'number') continue;
    lines.push({
      line_id: l.line_id as number | string,
      sku: l.sku,
      name: typeof l.name === 'string' && l.name ? l.name : l.sku,
      unit: typeof l.unit === 'string' ? l.unit : null,
      order_unit: typeof l.order_unit === 'string' && l.order_unit ? l.order_unit : null,
      units_per_order_unit: typeof l.units_per_order_unit === 'number' ? l.units_per_order_unit : null,
      quantity: l.quantity,
      received_quantity: typeof l.received_quantity === 'number' ? l.received_quantity : 0,
    });
  }
  return { id: po.id as number | string, po_number: (po.po_number as number | string) ?? poId, lines };
}
