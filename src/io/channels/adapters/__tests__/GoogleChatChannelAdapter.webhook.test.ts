/**
 * @file GoogleChatChannelAdapter.webhook.test.ts
 * An event reaches the host only with a token Google Chat sent to this app: an ID token for the endpoint's URL, of the
 * account that signs for the app, or a token of Chat's own account for the project's number. The `googleapis` package is
 * stubbed: its verifier knows a few tokens, and refuses one for another audience as Google's does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEvent, ChannelMessage } from '../../types.js';
import { GoogleChatChannelAdapter } from '../GoogleChatChannelAdapter.js';

const ENDPOINT = 'https://host.example/google-chat';
const PROJECT = '1234567890';
const CHAT = 'chat@system.gserviceaccount.com';
const ADD_ON = `service-${PROJECT}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`;

vi.mock('googleapis', () => {
  const idTokens: Record<string, { aud: string; email: string; email_verified: boolean }> = {
    chat: { aud: 'https://host.example/google-chat', email: 'chat@system.gserviceaccount.com', email_verified: true },
    addon: { aud: 'https://host.example/google-chat', email: 'service-1234567890@gcp-sa-gsuiteaddons.iam.gserviceaccount.com', email_verified: true },
    stranger: { aud: 'https://host.example/google-chat', email: 'someone@project.iam.gserviceaccount.com', email_verified: true },
    unverified: { aud: 'https://host.example/google-chat', email: 'chat@system.gserviceaccount.com', email_verified: false },
    elsewhere: { aud: 'https://other.example/', email: 'chat@system.gserviceaccount.com', email_verified: true },
  };
  class OAuth2 {
    async verifyIdToken({ idToken, audience }: { idToken: string; audience: string }) {
      const payload = idTokens[idToken];
      if (payload?.aud !== audience) throw new Error(`Wrong recipient: ${idToken}`);
      return { getPayload: () => payload };
    }
    async verifySignedJwtWithCertsAsync(jwt: string, certs: Record<string, string>, audience: string, issuers: string[]) {
      if (jwt !== 'project' || !certs.key1 || audience !== '1234567890' || issuers.join() !== 'chat@system.gserviceaccount.com') throw new Error(`Invalid token signature: ${jwt}`);
    }
  }
  const chat = () => ({ spaces: { list: async () => ({ data: { spaces: [] } }) } });
  return { google: { auth: { GoogleAuth: class {}, OAuth2 }, chat } };
});

const event = {
  type: 'MESSAGE',
  space: { name: 'spaces/A', type: 'DM' },
  user: { name: 'users/1', displayName: 'Ada', type: 'HUMAN' },
  message: { name: 'spaces/A/messages/1', text: 'Hello', argumentText: 'Hello', createTime: '2026-12-29T00:00:00Z', sender: { name: 'users/1', displayName: 'Ada', type: 'HUMAN' }, space: { name: 'spaces/A' } },
};

let warnings: string[];
let certificatesRead: string[];
beforeEach(() => {
  warnings = [];
  certificatesRead = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation((text: string) => void warnings.push(text));
  vi.stubGlobal('fetch', async (url: string) => {
    certificatesRead.push(url);
    return new Response(JSON.stringify({ key1: 'certificate' }));
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function connected(params: Record<string, string>): Promise<{ adapter: GoogleChatChannelAdapter; texts: string[] }> {
  const adapter = new GoogleChatChannelAdapter();
  const texts: string[] = [];
  adapter.on(async (one: ChannelEvent) => void texts.push((one.data as ChannelMessage).text), ['message']);
  await adapter.initialize({ platform: 'google-chat', credential: 'key.json', params });
  return { adapter, texts };
}
const NO_PARAMS: Record<string, string> = {};
const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

describe('an event posted to the endpoint', () => {
  it("is taken with an ID token for the endpoint's URL, of the account that signs for the app", async () => {
    const plain = await connected({ audience: ENDPOINT });
    await plain.adapter.processWebhookEvent(event, bearer('chat'));
    expect(plain.texts).toEqual(['Hello']);

    const addOn = await connected({ audience: ENDPOINT, serviceAccountEmail: ADD_ON });
    await addOn.adapter.processWebhookEvent(event, bearer('addon'));
    await addOn.adapter.processWebhookEvent(event, bearer('chat'));
    expect(addOn.texts).toEqual(['Hello']);
    expect(warnings).toEqual([expect.stringMatching(/another account/)]);
  });

  it("is taken with a token of Chat's own account for the project's number, reading its certificates once", async () => {
    const { adapter, texts } = await connected({ audience: PROJECT });
    await adapter.processWebhookEvent(event, bearer('project'));
    await adapter.processWebhookEvent(event, bearer('project'));
    await adapter.processWebhookEvent(event, bearer('chat'));
    expect(texts).toEqual(['Hello', 'Hello']);
    expect(certificatesRead).toEqual([`https://www.googleapis.com/service_accounts/v1/metadata/x509/${CHAT}`]);
  });

  it.each([
    ['nothing of the request', { audience: ENDPOINT }, undefined, /no bearer token/],
    ['no token', { audience: ENDPOINT }, { headers: {} }, /no bearer token/],
    ['a token nobody signed', { audience: ENDPOINT }, bearer('made-up'), /does not verify/],
    ['a token for another endpoint', { audience: ENDPOINT }, bearer('elsewhere'), /does not verify/],
    ["another account's token", { audience: ENDPOINT }, bearer('stranger'), /another account/],
    ['an address Google has not verified', { audience: ENDPOINT }, bearer('unverified'), /another account/],
    ['a good token but no audience set', NO_PARAMS, bearer('chat'), /audience is not set/],
  ])('is dropped with %s, and no token is written to the log', async (_what, params, request, reason) => {
    const { adapter, texts } = await connected(params);
    await adapter.processWebhookEvent(event, request);
    expect(texts).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(reason)]);
    expect(warnings.join()).not.toMatch(/made-up|elsewhere/);
  });

  it('is taken with no token where the host said it checks the sender itself', async () => {
    const { adapter, texts } = await connected({ verifySignature: 'false' });
    await adapter.processWebhookEvent(event);
    expect(texts).toEqual(['Hello']);
  });
});
