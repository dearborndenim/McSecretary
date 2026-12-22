import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/db/schema.js';
import { insertProposal, getProposalById } from '../../src/db/proposal-queries.js';
import { executeProposal, type ExecutorDeps } from '../../src/spine/executor.js';
import {
  sendHandEmail, validateEmailPayload, buildSendMailPayload, contentTypeFor, fromAddress, mailboxAddress, resolveRfqId,
  resolveVendorName, deriveVendorNameFromDomain,
  type EmailHandBody, type EmailHandDeps,
} from '../../src/spine/email-hand.js';
import { listRfqMessages } from '../../src/db/rfq-queries.js';
import type { BrandConfig } from '../../src/spine/brand-config.js';

const NOW = '2026-09-10T12:00:00.000Z';

const brand: BrandConfig = {
  brand_id: 'dearborn-denim', display_name: 'DD', inbox_user_id: 'robert-mcmillan',
  shopify_store: 's', meta_ad_account: 'm', silent_budget_usd: 500, exploration_share: 0.2,
  proposal_expiry_hours: 48,
  hands: { 'product-dev': { url_env: 'PD_URL', key_env: 'PD_KEY' } },
};

/** Same brand, but with a `design-module` hand registered — for the attachment-auth tests below. */
const brandWithDesignModule: BrandConfig = {
  ...brand,
  hands: { ...brand.hands, 'design-module': { url_env: 'DESIGN_MODULE_URL', key_env: 'DESIGN_MODULE_KEY' } },
};

const BODY = {
  to: 'sales@carrtextiles.example',
  subject: '[DD-RFQ-linen-spring27-carr-20260910] Fabric request — Dearborn Denim, Spring 27',
  text: 'We are after a mid-weight linen. Please reply with style number, price/yd, weight, width, content, minimum and lead time.',
  attachments: [{ url: 'https://design.example/files/concepts/linen-shirt.png', name: 'linen-shirt.png' }],
  rfq_id: 'linen-spring27-carr-20260910',
};

function normalized(over: Partial<Record<string, unknown>> = {}): EmailHandBody {
  const v = validateEmailPayload({ method: 'POST', path: '/send', body: { ...BODY, ...over } });
  if (!v.ok) throw new Error(v.error);
  return v.body;
}

describe('validateEmailPayload', () => {
  it('normalizes a single recipient into a list and defaults cc/attachments', () => {
    const v = validateEmailPayload({ method: 'POST', path: '/send', body: { to: 'a@b.com', subject: 's', text: 't' } });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.body.to).toEqual(['a@b.com']);
      expect(v.body.cc).toEqual([]);
      expect(v.body.attachments).toEqual([]);
      expect(v.body.rfq_id).toBeNull();
      expect(v.body.vendor_name).toBeNull();
    }
  });

  it('trims and accepts an explicit vendor_name', () => {
    const v = validateEmailPayload({ method: 'POST', path: '/send', body: { ...BODY, vendor_name: '  Carr Textile  ' } });
    expect(v.ok && v.body.vendor_name).toBe('Carr Textile');
  });

  it('accepts an array of recipients and a cc list', () => {
    const v = validateEmailPayload({
      method: 'POST', path: '/send',
      body: { to: ['a@b.com', 'c@d.com'], cc: 'rob@dearborndenim.com', subject: 's', text: 't' },
    });
    expect(v.ok && v.body.to).toEqual(['a@b.com', 'c@d.com']);
    expect(v.ok && v.body.cc).toEqual(['rob@dearborndenim.com']);
  });

  it.each([
    [{ method: 'GET' }, /must be POST/],
    [{ path: '/api/x' }, /must be '\/send'/],
    [{ body: { ...BODY, to: 'not-an-email' } }, /invalid email address/],
    [{ body: { ...BODY, to: [] } }, /at least one recipient/],
    [{ body: { ...BODY, subject: '' } }, /subject must be/],
    [{ body: { ...BODY, text: '   ' } }, /text must be/],
    [{ body: { ...BODY, attachments: [{ url: 'file:///etc/passwd', name: 'x' }] } }, /http\(s\) url/],
    [{ body: { ...BODY, attachments: Array.from({ length: 6 }, () => ({ url: 'https://x/y', name: 'n' })) } }, /at most 5/],
    [{ body: { ...BODY, rfq_id: 42 } }, /rfq_id must be/],
    [{ body: { ...BODY, vendor_name: '   ' } }, /vendor_name must be/],
    [{ body: { ...BODY, vendor_name: 'x'.repeat(201) } }, /vendor_name must be/],
  ])('refuses %j', (over, pattern) => {
    const v = validateEmailPayload({ method: 'POST', path: '/send', body: BODY, ...over } as never);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toMatch(pattern);
  });
});

describe('buildSendMailPayload', () => {
  it('sends plain text with no html, and Graph-shaped recipients', () => {
    const p = buildSendMailPayload(normalized(), []);
    expect(p.message.body).toEqual({ contentType: 'Text', content: BODY.text });
    expect(p.message.toRecipients).toEqual([{ emailAddress: { address: 'sales@carrtextiles.example' } }]);
    expect(p.message.ccRecipients).toEqual([]);
    expect(p.saveToSentItems).toBe(true);
  });

  it('prefers html when the agent supplied one', () => {
    const p = buildSendMailPayload(normalized({ html: '<p>hi</p>' }), []);
    expect(p.message.body).toEqual({ contentType: 'HTML', content: '<p>hi</p>' });
  });
});

describe('contentTypeFor', () => {
  it.each([
    ['swatch.png', null, 'image/png'],
    ['spec.pdf', 'application/octet-stream', 'application/pdf'],
    ['x.jpg', 'image/jpeg; charset=binary', 'image/jpeg'],
    ['mystery', null, 'application/octet-stream'],
  ])('%s → %s', (name, header, expected) => {
    expect(contentTypeFor(name, header)).toBe(expected);
  });
});

describe('mailboxAddress / fromAddress', () => {
  it('mailboxAddress is RFQ_MAILBOX, falling back to OUTLOOK_USER_EMAIL_1 then Robert', () => {
    expect(mailboxAddress({ RFQ_MAILBOX: 'sourcing-mailbox@dearborndenim.com' })).toBe('sourcing-mailbox@dearborndenim.com');
    expect(mailboxAddress({ OUTLOOK_USER_EMAIL_1: 'rob2@dearborndenim.com' })).toBe('rob2@dearborndenim.com');
    expect(mailboxAddress({})).toBe('rob@dearborndenim.com');
  });

  it('fromAddress is RFQ_FROM_ADDRESS, falling back to the sending mailbox', () => {
    expect(fromAddress({ RFQ_FROM_ADDRESS: 'sourcing@dearborndenim.com' })).toBe('sourcing@dearborndenim.com');
    expect(fromAddress({})).toBe('rob@dearborndenim.com');
    // No alias configured: from equals the mailbox, even when the mailbox itself is non-default.
    expect(fromAddress({ RFQ_MAILBOX: 'sourcing-mailbox@dearborndenim.com' })).toBe('sourcing-mailbox@dearborndenim.com');
    // Alias set on top of a non-default mailbox: from is the alias, mailbox stays the sender.
    expect(fromAddress({ RFQ_MAILBOX: 'sourcing-mailbox@dearborndenim.com', RFQ_FROM_ADDRESS: 'sourcing@dearborndenim.com' }))
      .toBe('sourcing@dearborndenim.com');
  });
});

describe('buildSendMailPayload with a sender override', () => {
  it('adds no from/replyTo when the alias equals the mailbox', () => {
    const p = buildSendMailPayload(normalized(), [], { mailbox: 'rob@dearborndenim.com', from: 'rob@dearborndenim.com' });
    expect(p.message.from).toBeUndefined();
    expect(p.message.replyTo).toBeUndefined();
  });

  it('stamps message.from/replyTo with the alias and a display name when it differs from the mailbox', () => {
    const p = buildSendMailPayload(normalized(), [], { mailbox: 'rob@dearborndenim.com', from: 'sourcing@dearborndenim.com' });
    const expected = { emailAddress: { address: 'sourcing@dearborndenim.com', name: 'Dearborn Denim Sourcing' } };
    expect(p.message.from).toEqual(expected);
    expect(p.message.replyTo).toEqual([expected]);
  });
});

describe('resolveRfqId', () => {
  it('takes the rfq id from the body, then evidence, then the subject tag', () => {
    expect(resolveRfqId(normalized(), {})).toBe('linen-spring27-carr-20260910');
    expect(resolveRfqId(normalized({ rfq_id: undefined }), { rfq_id: 'from-evidence' })).toBe('from-evidence');
    expect(resolveRfqId(normalized({ rfq_id: undefined }), {})).toBe('linen-spring27-carr-20260910');
    expect(resolveRfqId(normalized({ rfq_id: undefined, subject: 'no tag here' }), {})).toBe('');
  });
});

function handDeps(
  fetchImpl: EmailHandDeps['fetch'],
  env: Record<string, string | undefined> = {},
  brandOverride: BrandConfig = brand,
): EmailHandDeps {
  return {
    fetch: fetchImpl,
    getGraphToken: async () => 'graph-token',
    env: { RFQ_FROM_ADDRESS: 'rob@dearborndenim.com', ...env },
    now: () => NOW,
    requestId: () => 'req-1',
    loadBrand: () => brandOverride,
  };
}

describe('sendHandEmail', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); initializeSchema(db); });
  afterEach(() => db.close());

  it('fetches attachments by URL, base64s them into the Graph payload, and records rfq_messages', async () => {
    const png = Buffer.from('fake-png-bytes');
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://design.example/')) {
        return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('', { status: 202, headers: { 'request-id': 'graph-req-9' } });
    });

    const r = await sendHandEmail(db, {
      proposalId: 12, brandId: 'dearborn-denim',
      evidence: { rfq_id: 'linen-spring27-carr-20260910', intents: 'fi_1,fi_2', vendor: 'Carr Textiles' },
      body: normalized(),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.http_status).toBe(202);
    expect(r.body.notify).toBe(`Sent to sales@carrtextiles.example: ${BODY.subject}`);
    expect(r.body.attachments_sent).toBe(1);
    expect(r.body.graph_message_id).toBe('graph-req-9');

    const [sendUrl, init] = fetchMock.mock.calls[1]! as unknown as [string, RequestInit];
    expect(sendUrl).toBe('https://graph.microsoft.com/v1.0/users/rob%40dearborndenim.com/sendMail');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer graph-token');
    const payload = JSON.parse(init.body as string);
    expect(payload.message.attachments).toEqual([{
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'linen-shirt.png',
      contentType: 'image/png',
      contentBytes: png.toString('base64'),
    }]);

    const rows = listRfqMessages(db, 'linen-spring27-carr-20260910');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      vendor_email: 'sales@carrtextiles.example',
      vendor_domain: 'carrtextiles.example',
      subject: BODY.subject,
      graph_message_id: 'graph-req-9',
      sent_at: NOW,
      proposal_id: 12,
      brand_id: 'dearborn-denim',
      intents: 'fi_1,fi_2',
      conversation_id: null,
      vendor_slug: 'Carr Textiles',
      vendor_name: 'Carrtextiles',
    });
  });

  it('records the Graph conversation-id header on rfq_messages when Graph returns one', async () => {
    const fetchMock = vi.fn(async (url: string) => (
      url.startsWith('https://design.example/')
        ? new Response(Buffer.from('png'), { status: 200, headers: { 'content-type': 'image/png' } })
        : new Response('', { status: 202, headers: { 'request-id': 'graph-req-9', 'conversation-id': 'conv-123' } })
    ));
    await sendHandEmail(db, {
      proposalId: 12, brandId: 'dearborn-denim',
      evidence: { rfq_id: 'linen-spring27-carr-20260910', intents: 'fi_1,fi_2', vendor: 'Carr Textiles' },
      body: normalized(),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    const rows = listRfqMessages(db, 'linen-spring27-carr-20260910');
    expect(rows[0]!.conversation_id).toBe('conv-123');
  });

  it('records one rfq_messages row per recipient', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 202 }));
    await sendHandEmail(db, {
      proposalId: 1, brandId: 'dearborn-denim', evidence: { intents: ['fi_1'] },
      body: normalized({ to: ['a@one.example', 'b@two.example'], attachments: [] }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    const rows = listRfqMessages(db, 'linen-spring27-carr-20260910');
    expect(rows.map((r) => r.vendor_domain)).toEqual(['one.example', 'two.example']);
    expect(rows[0]!.intents).toBe('fi_1');
  });

  // --- Vendor attribution (2026-09 fix): a vendor's reply used to be filed
  // under whatever the sender signed the mail as — a self-test reply from
  // Robert's own mailbox created a vendor called "Robert McMillan", and a
  // reply from an individual at a real vendor would have created a vendor
  // named after that person instead of attaching to the vendor. Fix: the
  // display name is decided at *send* time and stored on the outbound row. ---

  it('records evidence.vendor as vendor_slug (traceability only) and derives vendor_name from the recipient domain when the body carries none', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 202 }));
    await sendHandEmail(db, {
      proposalId: 1, brandId: 'dearborn-denim',
      evidence: { rfq_id: 'r1', intents: ['fi_1'], vendor: 'carr-textile' },
      body: normalized({ rfq_id: 'r1', attachments: [] }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    const rows = listRfqMessages(db, 'r1');
    expect(rows[0]).toMatchObject({ vendor_slug: 'carr-textile', vendor_name: 'Carrtextiles' });
  });

  it('uses the body\'s own vendor_name verbatim over the domain fallback', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 202 }));
    await sendHandEmail(db, {
      proposalId: 1, brandId: 'dearborn-denim',
      evidence: { rfq_id: 'r1', intents: ['fi_1'], vendor: 'carr-textile' },
      body: normalized({ rfq_id: 'r1', attachments: [], vendor_name: 'Carr Textile' }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    const rows = listRfqMessages(db, 'r1');
    expect(rows[0]!.vendor_name).toBe('Carr Textile');
  });

  it('leaves vendor_slug null when evidence carries no vendor field', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 202 }));
    await sendHandEmail(db, {
      proposalId: 1, brandId: 'dearborn-denim', evidence: {},
      body: normalized({ attachments: [] }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    const rows = listRfqMessages(db, 'linen-spring27-carr-20260910');
    expect(rows[0]!.vendor_slug).toBeNull();
  });

  it('derives a distinct vendor_name per recipient domain when the body names none', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 202 }));
    await sendHandEmail(db, {
      proposalId: 1, brandId: 'dearborn-denim', evidence: { intents: ['fi_1'] },
      body: normalized({ to: ['sales@heritagelinen.example', 'orders@coastal-linen.example'], attachments: [] }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    const rows = listRfqMessages(db, 'linen-spring27-carr-20260910');
    expect(rows.map((r) => r.vendor_name)).toEqual(['Heritagelinen', 'Coastal-linen']);
  });

  it('skips an attachment that 404s and names it in notify, still sending the mail', async () => {
    const fetchMock = vi.fn(async (url: string) => (
      url.startsWith('https://design.example/')
        ? new Response('gone', { status: 404 })
        : new Response('', { status: 202 })
    ));
    const r = await sendHandEmail(db, {
      proposalId: 3, brandId: 'dearborn-denim', evidence: {}, body: normalized(),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.body.attachments_sent).toBe(0);
    expect(r.body.attachments_skipped).toEqual(['linen-shirt.png (HTTP 404)']);
    expect(r.body.notify).toMatch(/skipped 1 attachment\(s\): linen-shirt\.png \(HTTP 404\)/);
    const payload = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string);
    expect(payload.message.attachments).toEqual([]);
  });

  it('skips an attachment over 4 MB by its declared length without downloading it twice', async () => {
    const fetchMock = vi.fn(async (url: string) => (
      url.startsWith('https://design.example/')
        ? new Response('x', { status: 200, headers: { 'content-length': String(5 * 1024 * 1024) } })
        : new Response('', { status: 202 })
    ));
    const r = await sendHandEmail(db, {
      proposalId: 4, brandId: 'dearborn-denim', evidence: {}, body: normalized(),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    expect(r.ok && r.body.attachments_skipped).toEqual(['linen-shirt.png (over 4 MB)']);
  });

  it('returns the Graph failure and writes no rfq_messages row on a 4xx', async () => {
    const fetchMock = vi.fn(async (url: string) => (
      url.startsWith('https://design.example/')
        ? new Response('png', { status: 200 })
        : new Response(JSON.stringify({ error: { code: 'ErrorInvalidRecipients' } }), { status: 400 })
    ));
    const r = await sendHandEmail(db, {
      proposalId: 5, brandId: 'dearborn-denim', evidence: {}, body: normalized(),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.http_status).toBe(400);
    expect(r.error).toMatch(/ErrorInvalidRecipients/);
    expect(listRfqMessages(db, 'linen-spring27-carr-20260910')).toEqual([]);
  });

  it('never throws when Graph is unreachable', async () => {
    const r = await sendHandEmail(db, {
      proposalId: 6, brandId: 'dearborn-denim', evidence: {}, body: normalized({ attachments: [] }),
    }, handDeps(async () => { throw new Error('ECONNRESET'); }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/ECONNRESET/);
  });

  it('sends through RFQ_MAILBOX but stamps message.from/replyTo with RFQ_FROM_ADDRESS when they differ', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 202, headers: { 'request-id': 'g1' } }));
    const r = await sendHandEmail(db, {
      proposalId: 7, brandId: 'dearborn-denim', evidence: {}, body: normalized({ attachments: [] }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch'], {
      RFQ_MAILBOX: 'rob@dearborndenim.com', RFQ_FROM_ADDRESS: 'sourcing@dearborndenim.com',
    }));
    expect(r.ok).toBe(true);

    const [sendUrl, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(sendUrl).toBe('https://graph.microsoft.com/v1.0/users/rob%40dearborndenim.com/sendMail');
    const payload = JSON.parse(init.body as string);
    expect(payload.message.from).toEqual({ emailAddress: { address: 'sourcing@dearborndenim.com', name: 'Dearborn Denim Sourcing' } });
    expect(payload.message.replyTo).toEqual([{ emailAddress: { address: 'sourcing@dearborndenim.com', name: 'Dearborn Denim Sourcing' } }]);
  });

  it('sends no from/replyTo override when RFQ_MAILBOX and RFQ_FROM_ADDRESS are the same (or unset)', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 202 }));
    await sendHandEmail(db, {
      proposalId: 8, brandId: 'dearborn-denim', evidence: {}, body: normalized({ attachments: [] }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    const payload = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(payload.message.from).toBeUndefined();
    expect(payload.message.replyTo).toBeUndefined();
  });

  it('names the alias plainly when Graph rejects the send-from-alias with a 403/400 mentioning "from"', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { code: 'ErrorAccessDenied', message: 'The property From is invalid or the user lacks permission to send as that address.' } }),
      { status: 403 },
    ));
    const r = await sendHandEmail(db, {
      proposalId: 9, brandId: 'dearborn-denim', evidence: {}, body: normalized({ attachments: [] }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch'], {
      RFQ_MAILBOX: 'rob@dearborndenim.com', RFQ_FROM_ADDRESS: 'sourcing@dearborndenim.com',
    }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/alias sourcing@dearborndenim\.com through mailbox rob@dearborndenim\.com/);
    expect(r.error).toMatch(/send-from-alias enabled/);
  });

  it('does not add the alias explanation on a 4xx unrelated to the sender when no alias is configured', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'ErrorInvalidRecipients' } }), { status: 400 }));
    const r = await sendHandEmail(db, {
      proposalId: 10, brandId: 'dearborn-denim', evidence: {}, body: normalized({ attachments: [] }),
    }, handDeps(fetchMock as unknown as EmailHandDeps['fetch']));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).not.toMatch(/send-from-alias/);
  });

  describe('attachment fetches against the design-module hand', () => {
    const DM_ENV = { DESIGN_MODULE_URL: 'https://design.example', DESIGN_MODULE_KEY: 'dm-secret-key' };

    it("sends the design-module hand's own bearer when an attachment URL's host matches its base URL", async () => {
      const png = Buffer.from('fake-png-bytes');
      const fetchMock = vi.fn(async (url: string) => (
        url.startsWith('https://design.example/')
          ? new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
          : new Response('', { status: 202 })
      ));
      const r = await sendHandEmail(db, {
        proposalId: 20, brandId: 'dearborn-denim', evidence: {}, body: normalized(),
      }, handDeps(fetchMock as unknown as EmailHandDeps['fetch'], DM_ENV, brandWithDesignModule));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.attachments_sent).toBe(1);
      const [attUrl, attInit] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
      expect(attUrl).toBe(BODY.attachments[0]!.url);
      expect((attInit.headers as Record<string, string> | undefined)?.Authorization).toBe('Bearer dm-secret-key');
    });

    it('does not send the design-module bearer to an attachment on a foreign host', async () => {
      const png = Buffer.from('fake-png-bytes');
      const fetchMock = vi.fn(async (url: string) => (
        url.startsWith('https://cdn.example.com/')
          ? new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
          : new Response('', { status: 202 })
      ));
      const r = await sendHandEmail(db, {
        proposalId: 21, brandId: 'dearborn-denim', evidence: {},
        body: normalized({ attachments: [{ url: 'https://cdn.example.com/swatch.png', name: 'swatch.png' }] }),
      }, handDeps(fetchMock as unknown as EmailHandDeps['fetch'], DM_ENV, brandWithDesignModule));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.attachments_sent).toBe(1);
      const [attUrl, attInit] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
      expect(attUrl).toBe('https://cdn.example.com/swatch.png');
      expect((attInit.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
    });

    it('sends unauthenticated when no design-module hand is configured on the brand (backward compatible)', async () => {
      const png = Buffer.from('fake-png-bytes');
      const fetchMock = vi.fn(async (url: string) => (
        url.startsWith('https://design.example/')
          ? new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
          : new Response('', { status: 202 })
      ));
      const r = await sendHandEmail(db, {
        proposalId: 22, brandId: 'dearborn-denim', evidence: {},
        body: normalized({ attachments: [{ url: 'https://design.example/files/x.png', name: 'x.png' }] }),
      }, handDeps(fetchMock as unknown as EmailHandDeps['fetch'], DM_ENV /* brand has no design-module hand */));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.attachments_sent).toBe(1);
      const [, attInit] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
      expect((attInit.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
    });

    it('a 401 from design-module (bearer already sent) still just skips that attachment and names it in notify', async () => {
      const fetchMock = vi.fn(async (url: string) => (
        url.startsWith('https://design.example/')
          ? new Response('unauthorized', { status: 401 })
          : new Response('', { status: 202 })
      ));
      const r = await sendHandEmail(db, {
        proposalId: 23, brandId: 'dearborn-denim', evidence: {}, body: normalized(),
      }, handDeps(fetchMock as unknown as EmailHandDeps['fetch'], DM_ENV, brandWithDesignModule));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.body.attachments_sent).toBe(0);
      expect(r.body.attachments_skipped).toEqual(['linen-shirt.png (HTTP 401)']);
      expect(r.body.notify).toMatch(/skipped 1 attachment\(s\): linen-shirt\.png \(HTTP 401\)/);
      // The bearer was sent on the attempt even though Graph itself never sees it.
      const [, attInit] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
      expect((attInit.headers as Record<string, string> | undefined)?.Authorization).toBe('Bearer dm-secret-key');
      // Never surfaced anywhere in the response.
      expect(JSON.stringify(r.body)).not.toMatch(/dm-secret-key/);
    });
  });
});

describe('resolveVendorName / deriveVendorNameFromDomain', () => {
  it.each([
    ['carrtextile.com', 'Carrtextile'],
    ['CarrTextile.COM', 'Carrtextile'],
    ['coastal-linen.example', 'Coastal-linen'],
  ])('titles %s → %s', (domain, expected) => expect(deriveVendorNameFromDomain(domain)).toBe(expected));

  it('resolveVendorName prefers the body\'s vendor_name over the domain', () => {
    const body = normalized({ vendor_name: 'Carr Textile' });
    expect(resolveVendorName(body, 'someone@carrtextile.com')).toBe('Carr Textile');
  });

  it('resolveVendorName falls back to the recipient\'s own domain when the body carries none', () => {
    const body = normalized();
    expect(resolveVendorName(body, 'sales@heritagelinen.example')).toBe('Heritagelinen');
  });
});

describe('executeProposal with the built-in email hand', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); initializeSchema(db); });
  afterEach(() => db.close());

  function file(over: Partial<{ path: string; body: Record<string, unknown> }> = {}, action_type = 'rfq_send'): number {
    return insertProposal(db, {
      agent: 'sourcing', brand_id: 'dearborn-denim', action_type,
      action_payload: { hand: 'email', method: 'POST', path: '/send', body: BODY, ...over },
      reason: 'RFQ to Carr Textiles',
      evidence: { rfq_id: 'linen-spring27-carr-20260910', intents: 'fi_1,fi_2', vendor: 'Carr Textiles', family: 'linen' },
      cost_usd: 0, reversible: false, level_required: 1, expires_at: '2026-09-12T00:00:00.000Z',
    }, NOW).id;
  }

  function deps(sendEmail?: ExecutorDeps['sendEmail']): ExecutorDeps {
    return {
      fetch: async () => { throw new Error('the email hand must not make a hand HTTP call'); },
      env: {}, loadBrand: () => brand, now: () => NOW, sendEmail,
    };
  }

  it('routes to sendEmail with the normalized body and the proposal evidence, and marks executed', async () => {
    const sendEmail = vi.fn(async () => ({
      ok: true as const, http_status: 202,
      body: {
        ok: true as const, notify: 'Sent to sales@carrtextiles.example: subject',
        to: 'sales@carrtextiles.example', subject: 'subject', rfq_id: 'linen-spring27-carr-20260910',
        attachments_sent: 1, attachments_skipped: [], graph_message_id: 'g1',
      },
    }));
    const id = file();
    const r = await executeProposal(db, id, deps(sendEmail));
    expect(r.ok).toBe(true);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const req = sendEmail.mock.calls[0]![0] as { evidence: Record<string, unknown>; body: EmailHandBody };
    expect(req.evidence.intents).toBe('fi_1,fi_2');
    expect(req.body.to).toEqual(['sales@carrtextiles.example']);
    expect(getProposalById(db, id)!.status).toBe('executed');
  });

  it('sends only a sourcing request from the sourcing address; every other mail goes from the mailbox', async () => {
    const sent: Record<string, unknown> = {};
    for (const action_type of ['rfq_send', 'payroll_bonus_report', 'legal_attorney_email']) {
      const sendEmail = vi.fn(async () => ({
        ok: true as const, http_status: 202,
        body: { ok: true as const, notify: 'n', to: 't', subject: 's', rfq_id: 'r', attachments_sent: 0, attachments_skipped: [], graph_message_id: null },
      }));
      const id = file({}, action_type);
      await executeProposal(db, id, deps(sendEmail));
      sent[action_type] = (sendEmail.mock.calls[0]![0] as { plainSender?: boolean }).plainSender;
    }
    expect(sent).toEqual({ rfq_send: false, payroll_bonus_report: true, legal_attorney_email: true });
  });

  it('emits rfq_send_executed so Sourcing wakes on the chain', async () => {
    const id = file();
    await executeProposal(db, id, deps(async () => ({
      ok: true as const, http_status: 202,
      body: {
        ok: true as const, notify: 'n', to: 't', subject: 's', rfq_id: 'r',
        attachments_sent: 0, attachments_skipped: [], graph_message_id: null,
      },
    })));
    const events = db.prepare('SELECT event_type, urgent FROM spine_events').all() as { event_type: string; urgent: number }[];
    expect(events).toEqual([{ event_type: 'rfq_send_executed', urgent: 1 }]);
  });

  it('marks execution_failed when Graph answers 4xx', async () => {
    const id = file();
    const r = await executeProposal(db, id, deps(async () => ({
      ok: false as const, http_status: 400, body: 'bad recipients', error: 'Graph sendMail returned 400: bad recipients',
    })));
    expect(r.ok).toBe(false);
    const row = getProposalById(db, id)!;
    expect(row.status).toBe('failed');
    expect(JSON.parse(row.execution_result!)).toMatchObject({ http_status: 400 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM spine_events').get()).toEqual({ n: 0 });
  });

  it('fails a malformed payload before any send is attempted', async () => {
    const sendEmail = vi.fn();
    const id = file({ path: '/hands/email/send' });
    const r = await executeProposal(db, id, deps(sendEmail as unknown as ExecutorDeps['sendEmail']));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/must be '\/send'/);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(getProposalById(db, id)!.status).toBe('failed');
  });

  it('fails cleanly when the instance cannot send mail at all', async () => {
    const id = file();
    const r = await executeProposal(db, id, deps(undefined));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Email hand is not configured/);
    expect(getProposalById(db, id)!.status).toBe('failed');
  });
});
