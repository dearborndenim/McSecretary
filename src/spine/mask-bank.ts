/**
 * Hides bank routing and account numbers in text that is posted to a bot
 * (OP-20261213-001): a run of 9 or more digits with the word "routing" or
 * "account" (or ABA, IBAN, acct) close by, on either side or on a neighbouring line.
 * Digits may be grouped by single spaces or dashes. A 3-3-4 phone number is left alone, and so is a
 * number whose own label says it is something else ("invoice 123456789", "payout #…", "ref …").
 */
export const BANK_MASK = '[bank number masked]';

const NEAR_CHARS = 120;
const LABEL = /\b(?:routing|accounts?|acct|aba|iban)(?![a-z])/i;
const DIGIT_RUN = /\d(?:[  -]?\d){8,}/g;
const PHONE = /^(?:1[ -])?\d{3}[ -]\d{3}[ -]\d{4}$/;
const OTHER_LABEL = /\b(?:invoice|payout|transaction|ref|reference|tracking|order|confirmation)(?: (?:number|no\.?|id))?[ :(#]*$/i;

export function maskBankNumbers(text: string): string {
  return text.replace(DIGIT_RUN, (run: string, at: number) => {
    if (PHONE.test(run) || OTHER_LABEL.test(text.slice(Math.max(0, at - 40), at))) return run;
    const around = `${text.slice(Math.max(0, at - NEAR_CHARS), at)} # ${text.slice(at + run.length, at + run.length + NEAR_CHARS)}`;
    return LABEL.test(around) ? BANK_MASK : run;
  });
}

/** Every string inside `v`, masked; the shape, keys and other values are unchanged. */
export function maskBankNumbersDeep<T>(v: T): T {
  if (typeof v === 'string') return maskBankNumbers(v) as T;
  if (Array.isArray(v)) return v.map((x) => maskBankNumbersDeep(x)) as T;
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskBankNumbersDeep(x)])) as T;
  }
  return v;
}
