/**
 * @file WhatsAppChannelAdapter.webhook.test.ts
 * A WhatsApp message reaches the host only from a webhook Twilio or Meta signed, and is read from what they signed. The
 * signatures are made here with Node's HMAC, as each platform documents its own. The `twilio` package and the Graph API
 * are stubbed.
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEvent, ChannelMessage } from '../../types.js';
import { WhatsAppChannelAdapter } from '../WhatsAppChannelAdapter.js';

vi.mock('twilio', () => ({
  default: class {
    api = { accounts: () => ({ fetch: async () => ({ friendlyName: 'Test' }) }) };
  },
}));

const ADDRESS = 'https://host.example/whatsapp?tenant=7';
const TOKEN = 'twilio-auth-token';
const SECRET = 'meta-app-secret';

let warnings: string[];
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation((text: string) => void warnings.push(text));
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ verified_name: 'Test' }))));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A connected adapter, and the texts of the messages it gave the host. */
async function connected(params: Record<string, string>): Promise<{ adapter: WhatsAppChannelAdapter; texts: string[]; senders: string[] }> {
  const adapter = new WhatsAppChannelAdapter();
  const texts: string[] = [];
  const senders: string[] = [];
  adapter.on(async (event: ChannelEvent) => {
    const message = event.data as ChannelMessage;
    texts.push(message.text);
    senders.push(message.sender.id);
  }, ['message']);
  await adapter.initialize({ platform: 'whatsapp', credential: TOKEN, params });
  warnings.length = 0;
  return { adapter, texts, senders };
}

describe('a message Twilio posts', () => {
  const params = { provider: 'twilio', accountSid: 'AC1', phoneNumber: '+15550100', webhookUrl: ADDRESS };
  const form = { From: 'whatsapp:+15550199', To: 'whatsapp:+15550100', Body: 'Hello', MessageSid: 'SM1', NumMedia: '0' };
  const sign = (fields: Record<string, string>, url = ADDRESS, token = TOKEN) =>
    createHmac('sha1', token).update(url + Object.keys(fields).sort().map((name) => name + fields[name]).join('')).digest('base64');

  it('is taken with its signature, over the configured address or the one passed on', async () => {
    const { adapter, texts, senders } = await connected(params);
    adapter.handleIncomingWebhook(form, undefined, { headers: { 'x-twilio-signature': sign(form) } });
    const other = 'https://host.example/other';
    adapter.handleIncomingWebhook({ ...form, Body: 'Again' }, undefined, { url: other, headers: { 'X-Twilio-Signature': [sign({ ...form, Body: 'Again' }, other)] } });
    expect(texts).toEqual(['Hello', 'Again']);
    expect(senders).toEqual(['+15550199', '+15550199']);
  });

  it.each([
    ['no request at all', form, undefined, /no X-Twilio-Signature header/],
    ['no signature', form, { headers: {} }, /no X-Twilio-Signature header/],
    ['a signature made with another token', form, { headers: { 'x-twilio-signature': sign(form, ADDRESS, 'guess') } }, /does not match/],
    ['another sender put in after it was signed', { ...form, From: 'whatsapp:+15550111' }, { headers: { 'x-twilio-signature': sign(form) } }, /does not match/],
    ['a signature for another address', form, { headers: { 'x-twilio-signature': sign(form, 'https://host.example/other') } }, /does not match/],
  ])('is dropped with %s', async (_what, body, request, reason) => {
    const { adapter, texts } = await connected(params);
    adapter.handleIncomingWebhook(body, undefined, request);
    expect(texts).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(reason)]);
  });

  it('is dropped when a field repeats with different values, whose order nobody signed', async () => {
    const { adapter, texts } = await connected(params);
    const signature = createHmac('sha1', TOKEN)
      .update(`${ADDRESS}BodyHelloBodyOtherFrom${form.From}MessageSidSM1NumMedia0To${form.To}`)
      .digest('base64');
    adapter.handleIncomingWebhook({ ...form, Body: ['Other', 'Hello'] }, undefined, { headers: { 'x-twilio-signature': signature } });
    expect(texts).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/repeats with different values/)]);
  });

  it('is dropped once the adapter is shut down, and taken unsigned only where the host said so', async () => {
    const { adapter, texts } = await connected(params);
    await adapter.shutdown();
    adapter.handleIncomingWebhook(form, undefined, { headers: { 'x-twilio-signature': sign(form) } });
    expect(texts).toEqual([]);

    const open = await connected({ ...params, verifySignature: 'false' });
    open.adapter.handleIncomingWebhook(form);
    expect(open.texts).toEqual(['Hello']);
  });
});

describe('a message Meta posts', () => {
  const params = { provider: 'cloud-api', phoneNumberId: '1', verifyToken: 'verify-me', appSecret: SECRET };
  const event = (body: string) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ from: '15550199', id: 'wamid.1', type: 'text', text: { body } }] } }] }],
  });
  const raw = JSON.stringify(event('Hello'));
  const sign = (body: string, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  it('is taken with its signature, and read from the bytes Meta signed', async () => {
    const { adapter, texts } = await connected(params);
    adapter.handleIncomingWebhook(event('Hello'), undefined, { rawBody: raw, headers: { 'X-Hub-Signature-256': sign(raw) } });
    // Whatever parsed object comes with it, the signed bytes are what counts.
    adapter.handleIncomingWebhook(event('Forged'), undefined, { rawBody: new TextEncoder().encode(raw), headers: { 'x-hub-signature-256': sign(raw) } });
    expect(texts).toEqual(['Hello', 'Hello']);
  });

  it.each([
    ['no signature', { rawBody: raw, headers: {} }, /no X-Hub-Signature-256 header/],
    ['no raw body', { headers: { 'x-hub-signature-256': sign(raw) } }, /raw body/],
    ['a signature made with another secret', { rawBody: raw, headers: { 'x-hub-signature-256': sign(raw, 'guess') } }, /does not match/],
    ['another body', { rawBody: raw.replace('Hello', 'Other'), headers: { 'x-hub-signature-256': sign(raw) } }, /does not match/],
  ])('is dropped with %s', async (_what, request, reason) => {
    const { adapter, texts } = await connected(params);
    adapter.handleIncomingWebhook(event('Hello'), undefined, request);
    expect(texts).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(reason)]);
  });

  it('is dropped while the host has not given the app secret, which connecting already warns about', async () => {
    const adapter = new WhatsAppChannelAdapter();
    const taken = vi.fn();
    adapter.on(taken, ['message']);
    const { appSecret: _withheld, ...rest } = params;
    await adapter.initialize({ platform: 'whatsapp', credential: TOKEN, params: rest });
    adapter.handleIncomingWebhook(event('Hello'), undefined, { rawBody: raw, headers: { 'x-hub-signature-256': sign(raw, '') } });
    expect(taken).not.toHaveBeenCalled();
    expect(warnings).toEqual([expect.stringMatching(/appSecret is not set/), expect.stringMatching(/appSecret is not set/)]);
  });

  it('still answers the verification request Meta sends first', async () => {
    const { adapter } = await connected(params);
    const ask = (token: string) => adapter.handleIncomingWebhook({}, { 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': '42' });
    expect(ask('verify-me')).toBe('42');
    expect(ask('guess')).toBeUndefined();
  });
});
