/**
 * @fileoverview Unit tests for TwiML/XML generation helpers.
 *
 * Tests cover all five XML generators:
 * - {@link twilioConversationTwiml} -- Twilio `<Connect><Stream>` for media streams.
 * - {@link twilioNotifyTwiml} -- Twilio `<Say>...<Hangup/>` for one-shot TTS.
 * - {@link telnyxStreamXml} -- Telnyx `<Stream>` XML acknowledgment.
 * - {@link plivoStreamXml} -- Plivo `<Stream>` with bidirectional + keepCallAlive.
 * - {@link plivoNotifyXml} -- Plivo `<Speak>...<Hangup/>` for one-shot TTS.
 *
 * Each generator is tested for:
 * - Correct XML structure (declaration, element hierarchy).
 * - Correct attribute/content embedding.
 * - XSS/injection prevention via XML entity escaping.
 */

import { describe, it, expect } from 'vitest';
import {
  twilioConversationTwiml,
  twilioNotifyTwiml,
  twilioGatherTwiml,
  twilioDialTwiml,
  twilioRecordTwiml,
  twilioPlayTwiml,
  telnyxStreamXml,
  plivoStreamXml,
  plivoNotifyXml,
  plivoGetInputXml,
  plivoDialXml,
  plivoRecordXml,
} from '../twiml.js';
import type { TwilioGatherOptions, TwilioRecordOptions, PlivoGetInputOptions } from '../twiml.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** All five XML-sensitive characters that must be escaped. */
const SPECIAL = '<>&"\'';
/** Expected entity-escaped form of the special characters. */
const SPECIAL_ESCAPED = '&lt;&gt;&amp;&quot;&apos;';

// ---------------------------------------------------------------------------
// twilioConversationTwiml
// ---------------------------------------------------------------------------

describe('twilioConversationTwiml', () => {
  it('should produce a valid XML declaration with Response/Connect/Stream structure', () => {
    const xml = twilioConversationTwiml('wss://example.com/stream');
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(xml).toContain('<Response>');
    expect(xml).toContain('<Connect>');
    expect(xml).toContain('<Stream');
    expect(xml).toContain('/>');
  });

  it('should embed the stream URL in the url attribute', () => {
    const url = 'wss://example.com/stream';
    const xml = twilioConversationTwiml(url);
    expect(xml).toContain(`url="${url}"`);
  });

  it('should append the token as a query parameter when provided', () => {
    const xml = twilioConversationTwiml('wss://example.com/stream', 'my-token');
    expect(xml).toContain('url="wss://example.com/stream?token=my-token"');
  });

  it('should not include a query string when no token is provided', () => {
    const xml = twilioConversationTwiml('wss://example.com/stream');
    expect(xml).not.toContain('?token=');
  });

  it('should XML-escape special characters in the URL to prevent injection', () => {
    // An ampersand in a query string must be entity-encoded in XML attributes.
    const xml = twilioConversationTwiml('wss://example.com/stream?a=1&b=2');
    expect(xml).toContain('&amp;');
    expect(xml).not.toMatch(/url="[^"]*&[^a]"?/); // Raw & should be encoded.
  });
});

// ---------------------------------------------------------------------------
// twilioNotifyTwiml
// ---------------------------------------------------------------------------

describe('twilioNotifyTwiml', () => {
  it('should produce a valid XML declaration with Response/Say/Hangup structure', () => {
    const xml = twilioNotifyTwiml('Hello caller');
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(xml).toContain('<Response>');
    expect(xml).toContain('<Say');
    expect(xml).toContain('<Hangup/>');
  });

  it('should include the text content inside the Say element', () => {
    const xml = twilioNotifyTwiml('Hello caller');
    expect(xml).toContain('>Hello caller<');
  });

  it('should add the voice attribute when a voice name is provided', () => {
    const xml = twilioNotifyTwiml('Hi', 'Polly.Joanna');
    expect(xml).toContain('voice="Polly.Joanna"');
  });

  it('should omit the voice attribute when no voice is provided', () => {
    const xml = twilioNotifyTwiml('Hi');
    expect(xml).not.toContain('voice=');
  });

  it('should XML-escape special characters in the text content to prevent injection', () => {
    const xml = twilioNotifyTwiml(SPECIAL);
    expect(xml).toContain(SPECIAL_ESCAPED);
    expect(xml).not.toContain(SPECIAL);
  });

  it('should XML-escape special characters in the voice attribute value', () => {
    const xml = twilioNotifyTwiml('Hi', 'voice"<>');
    expect(xml).not.toContain('voice"<>');
    expect(xml).toContain('&quot;');
  });
});

// ---------------------------------------------------------------------------
// telnyxStreamXml
// ---------------------------------------------------------------------------

describe('telnyxStreamXml', () => {
  it('should produce a valid XML declaration with Response/Stream structure', () => {
    const xml = telnyxStreamXml('wss://example.com/telnyx');
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(xml).toContain('<Response>');
    expect(xml).toContain('<Stream');
  });

  it('should embed the stream URL in the url attribute', () => {
    const xml = telnyxStreamXml('wss://example.com/telnyx');
    expect(xml).toContain('url="wss://example.com/telnyx"');
  });

  it('should XML-escape special characters in the URL to prevent injection', () => {
    const xml = telnyxStreamXml('wss://example.com/stream?a=1&b=2');
    expect(xml).toContain('&amp;');
  });
});

// ---------------------------------------------------------------------------
// plivoStreamXml
// ---------------------------------------------------------------------------

describe('plivoStreamXml', () => {
  it('should produce a valid XML declaration with Response/Stream structure', () => {
    const xml = plivoStreamXml('wss://example.com/plivo');
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(xml).toContain('<Response>');
    expect(xml).toContain('<Stream');
    expect(xml).toContain('</Stream>');
  });

  it('should set bidirectional="true" and keepCallAlive="true" attributes', () => {
    const xml = plivoStreamXml('wss://example.com/plivo');
    expect(xml).toContain('bidirectional="true"');
    expect(xml).toContain('keepCallAlive="true"');
  });

  it('should place the stream URL as element text content (not as an attribute)', () => {
    // Plivo's <Stream> element takes the URL as inner text, not an `url` attribute.
    const url = 'wss://example.com/plivo';
    const xml = plivoStreamXml(url);
    expect(xml).toContain(`>${url}<`);
  });

  it('should XML-escape special characters in the URL to prevent injection', () => {
    const xml = plivoStreamXml('wss://example.com/stream?a=1&b=2');
    expect(xml).toContain('&amp;');
  });
});

// ---------------------------------------------------------------------------
// plivoNotifyXml
// ---------------------------------------------------------------------------

describe('plivoNotifyXml', () => {
  it('should produce a valid XML declaration with Response/Speak/Hangup structure', () => {
    const xml = plivoNotifyXml('Hello from Plivo');
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(xml).toContain('<Response>');
    expect(xml).toContain('<Speak');
    expect(xml).toContain('<Hangup/>');
  });

  it('should include the text content inside the Speak element', () => {
    const xml = plivoNotifyXml('Hello from Plivo');
    expect(xml).toContain('>Hello from Plivo<');
  });

  it('should add the voice attribute when a voice name is provided', () => {
    const xml = plivoNotifyXml('Hi', 'WOMAN');
    expect(xml).toContain('voice="WOMAN"');
  });

  it('should omit the voice attribute when no voice is provided', () => {
    const xml = plivoNotifyXml('Hi');
    expect(xml).not.toContain('voice=');
  });

  it('should XML-escape special characters in the text content to prevent injection', () => {
    const xml = plivoNotifyXml(SPECIAL);
    expect(xml).toContain(SPECIAL_ESCAPED);
    expect(xml).not.toContain(SPECIAL);
  });

  it('should XML-escape special characters in the voice attribute value', () => {
    const xml = plivoNotifyXml('Hi', 'voice"<>');
    expect(xml).not.toContain('voice"<>');
    expect(xml).toContain('&quot;');
  });
});

// ---------------------------------------------------------------------------
// IVR builders: gather, dial, record and play
// ---------------------------------------------------------------------------

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** Hostile text: markup, a closing tag, an entity start, both quotes, a newline, and a control character XML forbids. */
const HOSTILE = '</Say><Hangup/> & "quoted" \'single\'\nnext line\u0001';
const HOSTILE_ESCAPED = '&lt;/Say&gt;&lt;Hangup/&gt; &amp; &quot;quoted&quot; &apos;single&apos;\nnext line';

/**
 * A small well-formedness check of a builder's document: after the declaration, the text is a run of tags and text
 * whose tags balance, whose attribute values hold no `<` or raw quote, whose every `&` starts an entity, and which
 * holds no character XML 1.0 forbids.
 */
function expectWellFormed(xml: string): void {
  expect(xml.startsWith(DECLARATION)).toBe(true);
  const body = xml.slice(DECLARATION.length);
  expect(body).not.toMatch(/&(?!(?:lt|gt|amp|quot|apos|#\d+);)/);
  for (const char of body) {
    const code = char.codePointAt(0)!;
    expect(code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0xfffe && code !== 0xffff)).toBe(true);
  }
  const stack: string[] = [];
  let consumed = 0;
  for (const match of body.matchAll(/<(\/?)([A-Za-z]+)((?:\s+[A-Za-z]+="[^"<]*")*)\s*(\/?)>|([^<]+)/g)) {
    expect(match.index).toBe(consumed);
    consumed += match[0].length;
    if (match[5] !== undefined) continue;
    if (match[1]) expect(stack.pop()).toBe(match[2]);
    else if (!match[4]) stack.push(match[2]!);
  }
  expect(consumed).toBe(body.length);
  expect(stack).toEqual([]);
}

/** The thrown error, for checks of its type and that its message names no value. */
function thrown(build: () => unknown): Error {
  try {
    build();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the builder to throw');
}

describe('twilioConversationTwiml action', () => {
  it('puts the action URL on <Connect> in the legacy profile, escaped', () => {
    expect(twilioConversationTwiml('wss://example.com/stream', undefined, { action: 'https://example.com/after?step=1&x=2' }))
      .toBe(`${DECLARATION}<Response><Connect action="https://example.com/after?step=1&amp;x=2"><Stream url="wss://example.com/stream" /></Connect></Response>`);
  });

  it('puts the action URL on <Connect> in the carrier profile, beside the token parameter', () => {
    expect(twilioConversationTwiml('wss://example.com/stream', 'tok', { protocol: 'carrier', action: 'https://example.com/after' }))
      .toBe(`${DECLARATION}<Response><Connect action="https://example.com/after"><Stream url="wss://example.com/stream"><Parameter name="token" value="tok" /></Stream></Connect></Response>`);
  });

  it('keeps <Connect> bare without an action', () => {
    expect(twilioConversationTwiml('wss://example.com/stream')).toContain('<Response><Connect><Stream');
  });

  it.each(['/after', 'javascript:alert(1)', 'ftp://example.com/after', 'not a url'])('refuses the action %j', (action) => {
    const error = thrown(() => twilioConversationTwiml('wss://example.com/stream', undefined, { action }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('invalid action URL');
  });
});

describe('twilioGatherTwiml', () => {
  it('builds a key gather whose action carries the gather marker and key, and asks for the action on empty input', () => {
    expect(twilioGatherTwiml({ action: 'https://example.com/ivr', eventKey: 'menu-1', numDigits: 1, prompt: { say: 'Press 1 for sales.' } }))
      .toBe(`${DECLARATION}<Response><Gather action="https://example.com/ivr?gather=1&amp;event_key=menu-1" actionOnEmptyResult="true" input="dtmf" numDigits="1"><Say>Press 1 for sales.</Say></Gather></Response>`);
  });

  it('writes every option in order, the prompt as <Say> then <Play>', () => {
    expect(twilioGatherTwiml({
      action: 'https://example.com/ivr?step=menu',
      eventKey: 'k',
      input: 'dtmf speech',
      numDigits: 4,
      finishOnKey: '#',
      timeoutSeconds: 6,
      language: 'es-MX',
      prompt: { say: 'Marque', play: 'https://cdn.example.com/menu.mp3' },
    })).toBe(`${DECLARATION}<Response><Gather action="https://example.com/ivr?step=menu&amp;gather=1&amp;event_key=k" actionOnEmptyResult="true" input="dtmf speech" numDigits="4" finishOnKey="#" timeout="6" language="es-MX"><Say>Marque</Say><Play>https://cdn.example.com/menu.mp3</Play></Gather></Response>`);
  });

  it('accepts an empty finishOnKey, which Twilio reads as no finishing key', () => {
    expect(twilioGatherTwiml({ action: 'https://example.com/ivr', eventKey: 'k', finishOnKey: '' })).toContain(' finishOnKey=""');
  });

  it('replaces the URL\'s own gather markers and keeps its single event key', () => {
    const xml = twilioGatherTwiml({ action: 'https://example.com/ivr?gather=0&gather=2&event_key=retry-safe' });
    const action = /action="([^"]*)"/.exec(xml)![1]!.replace(/&amp;/g, '&');
    const params = new URL(action).searchParams;
    expect(params.getAll('gather')).toEqual(['1']);
    expect(params.getAll('event_key')).toEqual(['retry-safe']);
  });

  it('gives each gather built without a key its own random key', () => {
    const key = (xml: string) => new URL(/action="([^"]*)"/.exec(xml)![1]!.replace(/&amp;/g, '&')).searchParams.get('event_key');
    const first = key(twilioGatherTwiml({ action: 'https://example.com/ivr' }));
    const second = key(twilioGatherTwiml({ action: 'https://example.com/ivr' }));
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(first).not.toBe(second);
    const several = key(twilioGatherTwiml({ action: 'https://example.com/ivr?event_key=a&event_key=b' }));
    expect(several).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('escapes hostile prompt text and URLs into well-formed XML', () => {
    const xml = twilioGatherTwiml({
      action: 'https://example.com/a"b<c>?q=\'x\'&r=</Gather>',
      eventKey: '"><Hangup/>',
      prompt: { say: HOSTILE, play: 'https://cdn.example.com/a"b<c>.mp3' },
    });
    expectWellFormed(xml);
    expect(xml).toContain(`<Say>${HOSTILE_ESCAPED}</Say>`);
    expect(xml).not.toContain('<Hangup/>');
    expect(xml).not.toContain('\u0001');
  });

  const refusals: Array<[string, Partial<TwilioGatherOptions>, ErrorConstructor]> = [
    ['numDigits 0', { numDigits: 0 }, RangeError],
    ['numDigits 1.5', { numDigits: 1.5 }, RangeError],
    ['numDigits NaN', { numDigits: Number.NaN }, RangeError],
    ['timeoutSeconds 0', { timeoutSeconds: 0 }, RangeError],
    ['finishOnKey ##', { finishOnKey: '##' }, TypeError],
    ['finishOnKey a', { finishOnKey: 'a' }, TypeError],
    ['input keys', { input: 'keys' as never }, TypeError],
    ['language with a quote', { language: 'en"US' }, TypeError],
    ['eventKey empty', { eventKey: '' }, TypeError],
    ['eventKey too long', { eventKey: 'k'.repeat(257) }, TypeError],
    ['eventKey with a lone high surrogate', { eventKey: 'menu-\uD800' }, TypeError],
    ['eventKey with a lone low surrogate', { eventKey: '\uDC00-menu' }, TypeError],
    ['relative play URL', { prompt: { play: '/menu.mp3' } }, TypeError],
  ];
  it.each(refusals)('refuses %s', (_name, options, type) => {
    expect(thrown(() => twilioGatherTwiml({ action: 'https://example.com/ivr', ...options }))).toBeInstanceOf(type);
  });
});

describe('twilioDialTwiml', () => {
  it('dials an E.164 number with <Number>, normalised, with every option', () => {
    expect(twilioDialTwiml({ to: '+1 (555) 010-0199', callerId: '+15550100100', timeoutSeconds: 20, action: 'https://example.com/dial-done' }))
      .toBe(`${DECLARATION}<Response><Dial action="https://example.com/dial-done" callerId="+15550100100" timeout="20"><Number>+15550100199</Number></Dial></Response>`);
  });

  it('dials a SIP address with <Sip>', () => {
    expect(twilioDialTwiml({ to: 'sip:agent@pbx.example.com' }))
      .toBe(`${DECLARATION}<Response><Dial><Sip>sip:agent@pbx.example.com</Sip></Dial></Response>`);
  });

  it('writes a caller id as its E.164 number and refuses anything else without naming it', () => {
    expect(twilioDialTwiml({ to: '+15550100199', callerId: '+1 (555) 010-0100' })).toContain(' callerId="+15550100100"');
    expect(plivoDialXml({ to: '+15550100199', callerId: '+1 555 010 0100' })).toContain(' callerId="+15550100100"');
    for (const callerId of [HOSTILE, '5550100100', 'sip:desk@pbx.example.com', '']) {
      for (const build of [() => twilioDialTwiml({ to: '+15550100199', callerId }), () => plivoDialXml({ to: '+15550100199', callerId })]) {
        const error = thrown(build);
        expect(error).toBeInstanceOf(TypeError);
        expect(error.message).toBe('invalid callerId');
      }
    }
  });

  it('keeps an event key with U+FFFD or a surrogate pair as it is', () => {
    const key = (eventKey: string) => new URL(/action="([^"]*)"/.exec(twilioGatherTwiml({ action: 'https://example.com/ivr', eventKey }))![1]!.replace(/&amp;/g, '&')).searchParams.get('event_key');
    expect(key('menu-\uFFFD')).toBe('menu-\uFFFD');
    expect(key('menu-\uD83D\uDE00')).toBe('menu-\uD83D\uDE00');
  });

  it.each(['sip:pbx.example.com', 'sip:desk@pbx.example.com;transport=tls', 'sips:desk@[2001:db8::1]:5061', 'sip:+15550100199@10.0.0.1:5060', 'sip:desk@pbx.example.com?x-team=a&b', 'sip:alice@pbx.example.com.', 'sip:alice@pbx.example.com.:5060'])(
    'dials the SIP address %j',
    (to) => {
      expect(twilioDialTwiml({ to })).toContain('<Sip>');
      expect(plivoDialXml({ to })).toContain('<User>');
    },
  );

  it.each(['555-0199', '', 'sip:agent@pbx.example.com\n<Hangup/>', 'sip:agent pbx', 'tel:+15550100199', 'sip:alice@', 'sip:', 'sip:@pbx.example.com', 'sip:desk@pbx.example.com,5550100', 'sip:alice@pbx..example.com', 'sip:alice@.', 'sip:alice@pbx.example.com..', 'sip:desk@[:::]', 'sip:desk@[1::2::3]', 'sip:desk@[2001:db8::g]'])(
    'refuses the target %j without naming it',
    (to) => {
      const error = thrown(() => twilioDialTwiml({ to }));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe('invalid dial target');
    },
  );

  it('refuses a timeout outside Twilio\'s 5 to 600 seconds and a relative action', () => {
    expect(thrown(() => twilioDialTwiml({ to: '+15550100199', timeoutSeconds: 4 }))).toBeInstanceOf(RangeError);
    expect(thrown(() => twilioDialTwiml({ to: '+15550100199', timeoutSeconds: 601 }))).toBeInstanceOf(RangeError);
    expect(twilioDialTwiml({ to: '+15550100199', timeoutSeconds: 5 })).toContain(' timeout="5"');
    expect(twilioDialTwiml({ to: '+15550100199', timeoutSeconds: 600 })).toContain(' timeout="600"');
    expect(thrown(() => twilioDialTwiml({ to: '+15550100199', action: '/done' }))).toBeInstanceOf(TypeError);
  });
});

describe('twilioRecordTwiml', () => {
  it('records with every option and never asks for a transcription', () => {
    const xml = twilioRecordTwiml({ action: 'https://example.com/rec', maxLengthSeconds: 120, playBeep: false, finishOnKey: '#*' });
    expect(xml).toBe(`${DECLARATION}<Response><Record action="https://example.com/rec" maxLength="120" playBeep="false" finishOnKey="#*"/></Response>`);
    expect(xml).not.toContain('transcribe');
  });

  it('keeps Twilio\'s defaults when only the action is given', () => {
    expect(twilioRecordTwiml({ action: 'https://example.com/rec' }))
      .toBe(`${DECLARATION}<Response><Record action="https://example.com/rec"/></Response>`);
  });

  const refusals: Array<[string, Partial<TwilioRecordOptions>, ErrorConstructor]> = [
    ['maxLengthSeconds 1', { maxLengthSeconds: 1 }, RangeError],
    ['maxLengthSeconds 86401', { maxLengthSeconds: 86_401 }, RangeError],
    ['an empty finishOnKey', { finishOnKey: '' }, TypeError],
    ['finishOnKey none', { finishOnKey: 'none' }, TypeError],
  ];
  it.each(refusals)('refuses %s', (_name, options, type) => {
    expect(thrown(() => twilioRecordTwiml({ action: 'https://example.com/rec', ...options }))).toBeInstanceOf(type);
  });
});

describe('twilioPlayTwiml', () => {
  it('plays a URL, looping when asked', () => {
    expect(twilioPlayTwiml({ url: 'https://cdn.example.com/hold.mp3', loop: 0 }))
      .toBe(`${DECLARATION}<Response><Play loop="0">https://cdn.example.com/hold.mp3</Play></Response>`);
    expect(twilioPlayTwiml({ url: 'https://cdn.example.com/a.mp3?x=1&y=2' }))
      .toBe(`${DECLARATION}<Response><Play>https://cdn.example.com/a.mp3?x=1&amp;y=2</Play></Response>`);
  });

  it('refuses a loop of 10 and a relative URL', () => {
    expect(thrown(() => twilioPlayTwiml({ url: 'https://cdn.example.com/hold.mp3', loop: 10 }))).toBeInstanceOf(RangeError);
    expect(thrown(() => twilioPlayTwiml({ url: 'hold.mp3' }))).toBeInstanceOf(TypeError);
  });
});

describe('plivoGetInputXml', () => {
  it('builds a key gather and a redirect to the same action for the call that gives no input', () => {
    expect(plivoGetInputXml({ action: 'https://example.com/ivr', eventKey: 'menu-1', numDigits: 1, speak: 'Press 1.' }))
      .toBe(`${DECLARATION}<Response><GetInput action="https://example.com/ivr?gather=1&amp;event_key=menu-1" inputType="dtmf" numDigits="1"><Speak>Press 1.</Speak></GetInput><Redirect>https://example.com/ivr?gather=1&amp;event_key=menu-1</Redirect></Response>`);
  });

  it('writes every option in order', () => {
    expect(plivoGetInputXml({
      action: 'https://example.com/ivr',
      eventKey: 'k',
      inputType: 'speech',
      numDigits: 32,
      finishOnKey: 'none',
      executionTimeoutSeconds: 5,
      language: 'en-GB',
    })).toBe(`${DECLARATION}<Response><GetInput action="https://example.com/ivr?gather=1&amp;event_key=k" inputType="speech" numDigits="32" finishOnKey="none" executionTimeout="5" language="en-GB"></GetInput><Redirect>https://example.com/ivr?gather=1&amp;event_key=k</Redirect></Response>`);
  });

  it('escapes hostile speech text and URLs into well-formed XML', () => {
    const xml = plivoGetInputXml({ action: 'https://example.com/a"b<c>?q=</GetInput>', speak: HOSTILE });
    expectWellFormed(xml);
    expect(xml).toContain(`<Speak>${HOSTILE_ESCAPED}</Speak>`);
    expect(xml).not.toContain('<Hangup/>');
  });

  const refusals: Array<[string, Partial<PlivoGetInputOptions>, ErrorConstructor]> = [
    ['numDigits 33', { numDigits: 33 }, RangeError],
    ['executionTimeoutSeconds 4', { executionTimeoutSeconds: 4 }, RangeError],
    ['executionTimeoutSeconds 61', { executionTimeoutSeconds: 61 }, RangeError],
    ['an empty finishOnKey', { finishOnKey: '' }, TypeError],
    ['inputType keys', { inputType: 'keys' as never }, TypeError],
  ];
  it.each(refusals)('refuses %s', (_name, options, type) => {
    expect(thrown(() => plivoGetInputXml({ action: 'https://example.com/ivr', ...options }))).toBeInstanceOf(type);
  });
});

describe('plivoDialXml', () => {
  it('dials a number with <Number> and a SIP address with <User>', () => {
    expect(plivoDialXml({ to: '+15550100199', callerId: '+15550100100', timeoutSeconds: 25, action: 'https://example.com/dial-done' }))
      .toBe(`${DECLARATION}<Response><Dial action="https://example.com/dial-done" callerId="+15550100100" timeout="25"><Number>+15550100199</Number></Dial></Response>`);
    expect(plivoDialXml({ to: 'sip:agent@pbx.example.com' }))
      .toBe(`${DECLARATION}<Response><Dial><User>sip:agent@pbx.example.com</User></Dial></Response>`);
  });

  it('refuses an unusable target without naming it', () => {
    const error = thrown(() => plivoDialXml({ to: '0100199' }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('invalid dial target');
  });
});

describe('plivoRecordXml', () => {
  it('records with every option', () => {
    expect(plivoRecordXml({ action: 'https://example.com/rec', maxLengthSeconds: 300, playBeep: true, finishOnKey: '#' }))
      .toBe(`${DECLARATION}<Response><Record action="https://example.com/rec" maxLength="300" playBeep="true" finishOnKey="#"/></Response>`);
  });

  it('refuses a maxLength of 0 and more than one finishing key', () => {
    expect(thrown(() => plivoRecordXml({ action: 'https://example.com/rec', maxLengthSeconds: 0 }))).toBeInstanceOf(RangeError);
    expect(thrown(() => plivoRecordXml({ action: 'https://example.com/rec', finishOnKey: '#*' }))).toBeInstanceOf(TypeError);
  });
});
