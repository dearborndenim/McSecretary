import { describe, it, expect } from 'vitest';
import { validateLine, linesOf } from '../../scripts/apply-authority.js';

const good = { agent: 'finance', brand_id: 'dearborn-denim', action_type: 'cash_position', level: 2 };

describe('apply-authority line validation', () => {
  it('accepts a good line', () => {
    expect(validateLine(good)).toBeNull();
  });
  it('refuses a pinned type above level 1, allows it at 1', () => {
    expect(validateLine({ ...good, action_type: 'po_fast_lane' })).toMatch(/pinned human gate/);
    expect(validateLine({ ...good, action_type: 'po_fast_lane', level: 1 })).toBeNull();
  });
  it('refuses bad slugs, wildcards and levels', () => {
    expect(validateLine({ ...good, agent: 'Finance' })).toMatch(/agent/);
    expect(validateLine({ ...good, agent: '*' })).toMatch(/agent/);
    expect(validateLine({ ...good, brand_id: 'dearborn denim' })).toMatch(/brand_id/);
    expect(validateLine({ ...good, action_type: 'cash-position' })).toMatch(/action_type/);
    expect(validateLine({ ...good, level: 4 })).toMatch(/level/);
    expect(validateLine({ ...good, level: '2' })).toMatch(/level/);
  });
  it('takes the promote array or the whole authority-diff object', () => {
    expect(linesOf([good])).toEqual([good]);
    expect(linesOf({ promote: [good], mismatch: [] })).toEqual([good]);
    expect(() => linesOf({ rows: [] })).toThrow();
  });
});
