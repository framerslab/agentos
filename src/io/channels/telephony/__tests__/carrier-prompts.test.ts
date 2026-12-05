/**
 * @fileoverview Prompts spoken into a live call: Twilio's TwiML carries the language and a `<Redirect>` that keeps the
 * call going; Telnyx's and Plivo's requests carry the language; every carrier's refusal rejects in either profile.
 */

import { describe, expect, it, vi } from 'vitest';

import type { PlayTtsInput } from '../index.js';
import { PlivoVoiceProvider } from '../providers/plivo.js';
import { TelnyxVoiceProvider } from '../providers/telnyx.js';
import { TwilioVoiceProvider } from '../providers/twilio.js';

const ok = (body: unknown = {}): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const refused = (): Response => new Response('{"errors":[]}', { status: 500 });

/** The TwiML a Twilio request carried. */
const twimlOf = (fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>, index = 0): string | null =>
  new URLSearchParams(String((fetchImpl.mock.calls[index]![1] as RequestInit).body)).get('Twiml');

describe('carrier prompts', () => {
  it('accepts the prompt fields beside the call id and the text, and the old input alone', () => {
    const full: PlayTtsInput = { providerCallId: 'call', text: 'Hola', voice: 'Polly.Lupe', language: 'es-MX', continuationUrl: 'https://example.test/voice/next' };
    const old: PlayTtsInput = { providerCallId: 'call', text: 'Hello' };
    expect([full.language, old.language]).toEqual(['es-MX', undefined]);
  });

  it('Twilio speaks in the language and continues at the continuation URL', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => ok());
    const provider = new TwilioVoiceProvider({ accountSid: 'account', authToken: 'fixture', fetchImpl });
    await provider.playTts({ providerCallId: 'CA1', text: 'Un momento', language: 'es-MX', continuationUrl: 'https://example.test/voice/next?step=2&x=1' });
    expect(twimlOf(fetchImpl)).toBe('<Response><Say language="es-MX">Un momento</Say><Redirect method="POST">https://example.test/voice/next?step=2&amp;x=1</Redirect></Response>');
  });

  it("Twilio continues a conversation call it dialled at the call's answer URL, which starts its stream again", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => (String(input).endsWith('/Calls.json') ? ok({ sid: 'CA2' }) : ok()));
    const provider = new TwilioVoiceProvider({ accountSid: 'account', authToken: 'fixture', fetchImpl });
    await provider.initiateCall({ callId: 'local', fromNumber: '+15550000001', toNumber: '+15550000002', mode: 'conversation', webhookUrl: 'https://example.test/voice/webhook/twilio' });
    await provider.playTts({ providerCallId: 'CA2', text: 'One moment' });
    expect(twimlOf(fetchImpl, 1)).toBe('<Response><Say>One moment</Say><Redirect method="POST">https://example.test/voice/webhook/twilio</Redirect></Response>');

    // A notify call, or one it did not dial, ends when the prompt's TwiML runs out, as before.
    await provider.initiateCall({ callId: 'notify', fromNumber: '+15550000001', toNumber: '+15550000002', mode: 'notify', message: 'Hi', webhookUrl: 'https://example.test/voice/webhook/twilio' });
    await provider.playTts({ providerCallId: 'CA-other', text: 'Goodbye' });
    expect(twimlOf(fetchImpl, 3)).toBe('<Response><Say>Goodbye</Say></Response>');
  });

  it("Twilio forgets a dialled call's answer URL once a status reports the call ended", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => (String(input).endsWith('/Calls.json') ? ok({ sid: 'CA3' }) : ok()));
    const provider = new TwilioVoiceProvider({ accountSid: 'account', authToken: 'fixture', fetchImpl });
    await provider.initiateCall({ callId: 'local', fromNumber: '+15550000001', toNumber: '+15550000002', mode: 'conversation', webhookUrl: 'https://example.test/voice/webhook/twilio' });
    provider.parseWebhookEvent({ method: 'POST', url: 'https://example.test/voice/status/twilio', headers: {}, body: 'CallSid=CA3&CallStatus=completed' });
    await provider.playTts({ providerCallId: 'CA3', text: 'Late' });
    expect(twimlOf(fetchImpl, 1)).toBe('<Response><Say>Late</Say></Response>');
  });

  it('Telnyx and Plivo send the language, and default to en-US', async () => {
    const telnyxFetch = vi.fn<typeof fetch>(async () => ok());
    const telnyx = new TelnyxVoiceProvider({ apiKey: 'KEY', connectionId: 'conn', fetchImpl: telnyxFetch });
    await telnyx.playTts({ providerCallId: 'v3:ctrl', text: 'Hallo', language: 'de-DE' });
    await telnyx.playTts({ providerCallId: 'v3:ctrl', text: 'Hello' });
    const telnyxBodies = telnyxFetch.mock.calls.map(([, init]) => JSON.parse(String(init!.body)) as { language: string });
    expect(telnyxBodies.map(({ language }) => language)).toEqual(['de-DE', 'en-US']);

    const plivoFetch = vi.fn<typeof fetch>(async () => ok());
    const plivo = new PlivoVoiceProvider({ authId: 'MA', authToken: 'fixture', fetchImpl: plivoFetch });
    await plivo.playTts({ providerCallId: 'uuid', text: 'Bonjour', language: 'fr-FR' });
    await plivo.playTts({ providerCallId: 'uuid', text: 'Hello' });
    const plivoBodies = plivoFetch.mock.calls.map(([, init]) => JSON.parse(String(init!.body)) as { language: string });
    expect(plivoBodies.map(({ language }) => language)).toEqual(['fr-FR', 'en-US']);
  });

  it.each(['legacy', 'carrier'] as const)('rejects a refused prompt on every carrier in the %s profile', async (protocol) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => refused());
    await expect(new TwilioVoiceProvider({ accountSid: 'account', authToken: 'fixture', protocol, fetchImpl }).playTts({ providerCallId: 'CA1', text: 'x' })).rejects.toThrow('Twilio speech failed: 500');
    await expect(new TelnyxVoiceProvider({ apiKey: 'KEY', connectionId: 'conn', protocol, fetchImpl }).playTts({ providerCallId: 'v3:ctrl', text: 'x' })).rejects.toThrow('Telnyx speak failed: 500');
    await expect(new PlivoVoiceProvider({ authId: 'MA', authToken: 'fixture', protocol, fetchImpl }).playTts({ providerCallId: 'uuid', text: 'x' })).rejects.toThrow('Plivo speech failed: 500');
  });
});
