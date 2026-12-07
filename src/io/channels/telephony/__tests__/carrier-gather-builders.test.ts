/**
 * @fileoverview The gather builders' documents on the webhook path.
 *
 * The URL a gather builder writes is the URL the carrier requests. Each test builds a document, reads that URL back
 * out of it, and posts the carrier's signed callbacks to it through {@link CallManager}, so the provider's
 * verification and parser and the manager's delivery read every outcome of the gather: keys, and the end of a gather
 * that collected nothing (Twilio's `actionOnEmptyResult`, Plivo's `<Redirect>` after `<GetInput>`).
 */

import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { CallManager } from '../CallManager.js';
import { TwilioVoiceProvider } from '../providers/twilio.js';
import { PlivoVoiceProvider, computePlivoV3Signature } from '../providers/plivo.js';
import { twilioGatherTwiml, plivoGetInputXml } from '../twiml.js';

const AUTH_TOKEN = 'fixture';
/** No request leaves the test: a provider call answers with an empty body. */
const fetchImpl = async (): Promise<Response> => new Response('{}');

/** Twilio's request signature: the URL and the sorted fields, HMAC-SHA1 with the auth token, base64. */
function twilioSignature(url: string, body: string): string {
  const params = new URLSearchParams(body);
  let data = url;
  for (const key of [...new Set(params.keys())].sort()) {
    for (const value of [...new Set(params.getAll(key))].sort()) data += key + value;
  }
  return createHmac('sha1', AUTH_TOKEN).update(data).digest('base64');
}

/** An attribute value or element text as a parser reads it. */
function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_entity, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&');
}

/** The first capture of `pattern` in `xml`, unescaped. */
function read(xml: string, pattern: RegExp): string {
  const match = pattern.exec(xml);
  expect(match).not.toBeNull();
  return unescapeXml(match![1]!);
}

describe('gather builders on the webhook path', () => {
  it.each(['legacy', 'carrier'] as const)(
    'delivers a Twilio gather\'s keys, a carrier retry once and an empty gather as none, in %s mode',
    (mode) => {
      const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open', eventHandling: mode });
      manager.registerProvider(new TwilioVoiceProvider({ accountSid: 'account', authToken: AUTH_TOKEN, protocol: mode, fetchImpl }));
      expect(manager.handleInboundCall({
        provider: 'twilio', providerCallId: 'leg', fromNumber: '+15550000001', toNumber: '+15550000002',
      })).toBeDefined();
      const gathers: unknown[] = [];
      manager.on((event) => {
        if (event.type === 'call:gather') gathers.push(event.data);
      });
      const post = (url: string, body: string) => manager.processWebhook('twilio', {
        method: 'POST', url, body, headers: { 'x-twilio-signature': twilioSignature(url, body) },
      });

      try {
        const menu = twilioGatherTwiml({ action: 'https://example.test/ivr?step=menu', numDigits: 2, prompt: { say: 'Enter your code.' } });
        expect(menu).toContain('actionOnEmptyResult="true"');
        const menuAction = read(menu, /<Gather action="([^"]*)"/);
        post(menuAction, 'CallSid=leg&Digits=42');
        // A carrier retries an action request with the same URL; the carrier profile delivers it once.
        if (mode === 'carrier') post(menuAction, 'CallSid=leg&Digits=42');

        // The next gather has its own key; Twilio requests its action with no input fields when nothing was pressed.
        const retryAction = read(twilioGatherTwiml({ action: 'https://example.test/ivr?step=menu' }), /<Gather action="([^"]*)"/);
        expect(new URL(retryAction).searchParams.get('event_key')).not.toBe(new URL(menuAction).searchParams.get('event_key'));
        post(retryAction, 'CallSid=leg&CallStatus=in-progress');

        expect(gathers).toEqual([{ input: 'dtmf', digits: '42' }, { input: 'none' }]);
      } finally {
        manager.dispose();
      }
    },
  );

  it.each(['legacy', 'carrier'] as const)(
    'delivers a Plivo GetInput\'s keys and its redirect after no input as none, in %s mode',
    (mode) => {
      const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open', eventHandling: mode });
      manager.registerProvider(new PlivoVoiceProvider({ authId: 'account', authToken: AUTH_TOKEN, protocol: mode, fetchImpl }));
      expect(manager.handleInboundCall({
        provider: 'plivo', providerCallId: 'leg', fromNumber: '+15550000001', toNumber: '+15550000002',
      })).toBeDefined();
      const gathers: unknown[] = [];
      manager.on((event) => {
        if (event.type === 'call:gather') gathers.push(event.data);
      });
      let nonce = 0;
      const post = (url: string, body: string) => {
        nonce += 1;
        const signature = computePlivoV3Signature('POST', url, `nonce-${nonce}`, AUTH_TOKEN, Object.fromEntries(new URLSearchParams(body)));
        manager.processWebhook('plivo', {
          method: 'POST', url, body, headers: { 'x-plivo-signature-v3-nonce': `nonce-${nonce}`, 'x-plivo-signature-v3': signature },
        });
      };

      try {
        const menu = plivoGetInputXml({ action: 'https://example.test/ivr', numDigits: 1, speak: 'Press 1 for sales.' });
        const menuAction = read(menu, /<GetInput action="([^"]*)"/);
        expect(read(menu, /<Redirect>([^<]*)<\/Redirect>/)).toBe(menuAction);
        post(menuAction, 'CallUUID=leg&InputType=dtmf&Digits=1&Speech=');

        // With no input, Plivo runs the <Redirect>: a request to the same URL with the call's standard fields only.
        const quiet = plivoGetInputXml({ action: 'https://example.test/ivr', numDigits: 1 });
        post(read(quiet, /<Redirect>([^<]*)<\/Redirect>/), 'CallUUID=leg&CallStatus=in-progress&Direction=inbound');

        expect(gathers).toEqual([{ input: 'dtmf', digits: '1' }, { input: 'none' }]);
      } finally {
        manager.dispose();
      }
    },
  );
});
