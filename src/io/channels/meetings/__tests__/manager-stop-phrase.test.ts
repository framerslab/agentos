/**
 * Which chat messages stop a run, and what a stop does to it. A bot's notice tells people to type the stop phrase, so it
 * holds the phrase, and in a meeting with two bots each one reads the other's notices in the chat. Only a message that is
 * the phrase is a stop. The stop purges the run, or leaves and keeps, by the rule the run was sent with.
 */
import { describe, it, expect, vi } from 'vitest';
import { harness } from './manager-harness.js';
import { mockEventContext } from '../providers/mock.js';
import type { SendBotRequest } from '../types.js';

type Harness = ReturnType<typeof harness>;

/** A stop phrase in mixed case, as a product names it after itself. */
const STOP_PHRASE = 'Notetaker stop';

/** A person's bot's notice and its short form, written as a product writes them: both tell people to type the phrase. */
function noticeFor(person: string) {
  const link = `https://notes.example/n/${person.toLowerCase()}`;
  return {
    text: `${person} is using Notetaker to take notes in this call. The bot records nothing: the sound is turned into text and dropped at once. Nothing of the call is kept after it ends. Type ${STOP_PHRASE} and I'll leave and delete everything I took. Open ${link} to stop it.`,
    version: '1',
    lateArrivalText: `${person}'s Notetaker is taking notes in this call; type ${STOP_PHRASE} or open ${link} to make it leave and delete everything it took.`,
  };
}

/** Sends a person's bot, with any other field of the send a test gives, and takes its run into the call with its capture open. */
async function joined(h: Harness, person: string, sending: Partial<SendBotRequest> = {}): Promise<string> {
  const sent = await h.manager.sendBot({ ...h.request, idempotencyKey: person, stopPhrase: STOP_PHRASE, notice: noticeFor(person), ...sending });
  if (!sent.ok) throw new Error(`the send for ${person} was refused`);
  const runId = sent.run.runId;
  await h.manager.tick();
  await h.report(runId, 'joining');
  await h.report(runId, 'in_call', { participantCount: 2 });
  await h.report(runId, 'notice_posted');
  await h.report(runId, 'monitor_heartbeat', {}, h.clock.now() + 1); // the monitor's first observation after the notice opens capture
  return runId;
}

async function stateOf(h: Harness, runId: string): Promise<string | undefined> {
  return (await h.stores.runs.get(runId))?.state;
}

/** Whether the bot was told to leave. */
function toldToLeave(h: Harness, runId: string): boolean {
  return (h.provider.commands.get(runId) ?? []).some((command) => command.name === 'leave');
}

describe('the stop phrase in the chat', () => {
  it('stops the run on a message that is the phrase, whatever its case, the whitespace around and inside it, and its closing punctuation', async () => {
    for (const text of ['Notetaker stop', '  notetaker STOP!', 'Notetaker stop.', 'NOTETAKER  stop?!', '\tNotetaker stop \n']) {
      const h = harness();
      const runId = await joined(h, 'Dana');
      await h.report(runId, 'chat_message', { text, sender: 'Sam' });
      expect({ text, state: await stateOf(h, runId) }).toEqual({ text, state: 'purging' });
      expect(h.provider.commands.get(runId)?.slice(1)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
    }
  });

  it("leaves the run in the call on another bot's notice, which holds the phrase inside a longer message", async () => {
    const h = harness();
    const runId = await joined(h, 'Dana');
    await h.report(runId, 'chat_message', { text: noticeFor('Sam').text, sender: "Sam's Notetaker" });
    expect(await stateOf(h, runId)).toBe('in_call');
    expect(toldToLeave(h, runId)).toBe(false);
    // the notice is an ordinary chat message: stored and handed to the handlers
    expect(h.seen.filter((e) => e.type === 'bot:chat_message' && e.runId === runId)).toHaveLength(1);
  });

  it("leaves the run in the call on another bot's short notice to a late arrival", async () => {
    const h = harness();
    const runId = await joined(h, 'Dana');
    await h.report(runId, 'chat_message', { text: noticeFor('Sam').lateArrivalText, sender: "Sam's Notetaker" });
    expect(await stateOf(h, runId)).toBe('in_call');
    expect(toldToLeave(h, runId)).toBe(false);
  });

  it('leaves the run in the call on a message that holds the phrase among other words', async () => {
    for (const text of ['Notetaker stop please', 'ok, Notetaker stop', 'Notetaker stopped taking notes?']) {
      const h = harness();
      const runId = await joined(h, 'Dana');
      await h.report(runId, 'chat_message', { text, sender: 'Sam' });
      expect({ text, state: await stateOf(h, runId), left: toldToLeave(h, runId) }).toEqual({ text, state: 'in_call', left: false });
    }
  });

  it("keeps two bots in one chat running when each reads the other's notices, and the phrase still stops both", async () => {
    const h = harness();
    const dana = await joined(h, 'Dana');
    const sam = await joined(h, 'Sam');
    // each bot reads the other's notice, and the short form each one posts when the other arrives
    await h.report(dana, 'chat_message', { text: noticeFor('Sam').text, sender: "Sam's Notetaker" });
    await h.report(sam, 'chat_message', { text: noticeFor('Dana').lateArrivalText, sender: "Dana's Notetaker" });
    await h.report(sam, 'chat_message', { text: noticeFor('Dana').text, sender: "Dana's Notetaker" });
    await h.report(dana, 'chat_message', { text: noticeFor('Sam').lateArrivalText, sender: "Sam's Notetaker" });
    expect([await stateOf(h, dana), await stateOf(h, sam)]).toEqual(['in_call', 'in_call']);
    expect([toldToLeave(h, dana), toldToLeave(h, sam)]).toEqual([false, false]);
    // a participant who types the phrase stops every bot that reads it
    await h.report(dana, 'chat_message', { text: 'Notetaker stop', sender: 'Lee' });
    await h.report(sam, 'chat_message', { text: 'Notetaker stop', sender: 'Lee' });
    expect([await stateOf(h, dana), await stateOf(h, sam)]).toEqual(['purging', 'purging']);
  });

  it('stops the run on a stop_command, which carries no text', async () => {
    const h = harness();
    const runId = await joined(h, 'Dana');
    await h.report(runId, 'stop_command', { sender: 'Sam' });
    expect(await stateOf(h, runId)).toBe('purging');
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
  });
});

describe('what a stop does, by the rule the run was sent with', () => {
  const STOP_COMMANDS = [{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }];

  it("makes a run sent with 'leave' go without a fence: capture closes first, then the bot is told to leave", async () => {
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.report(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Sam' });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'leaving', reason: 'stopped_by_participant' });
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual(STOP_COMMANDS);
    expect(await h.stores.transcript.isFenced(runId)).toBe(false);
  });

  it('follows a stop_command by the same rule', async () => {
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.report(runId, 'stop_command', { sender: 'Sam' });
    expect(await stateOf(h, runId)).toBe('leaving');
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual(STOP_COMMANDS);
  });

  it("purges a run whose platform revoked what it took, whatever its rule, and one already leaving on an earlier stop", async () => {
    for (const sending of [{ onParticipantStop: 'leave' as const }, { onParticipantStop: 'purge' as const }, {}]) {
      const h = harness();
      const runId = await joined(h, 'Dana', { keep: 'account', ...sending });
      await h.report(runId, 'stop_command', { revoked: true });
      expect({ sending, state: await stateOf(h, runId) }).toEqual({ sending, state: 'purging' });
      expect(await h.stores.transcript.isFenced(runId)).toBe(true);
    }
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.report(runId, 'stop_command');
    expect(await stateOf(h, runId)).toBe('leaving');
    h.clock.advance(1_000);
    await h.report(runId, 'stop_command', { revoked: true });
    expect(await stateOf(h, runId)).toBe('purging');
  });

  it("purges a run sent with 'purge', and one sent with no rule", async () => {
    for (const sending of [{ onParticipantStop: 'purge' as const }, {}]) {
      const h = harness();
      const runId = await joined(h, 'Dana', { keep: 'account', ...sending });
      await h.report(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Sam' });
      expect({ sending, state: await stateOf(h, runId) }).toEqual({ sending, state: 'purging' });
      expect(await h.stores.transcript.isFenced(runId)).toBe(true);
    }
  });

  it("gives the host's handlers who typed the stop before the run leaves or is purged, on the message marked as the stop", async () => {
    for (const onParticipantStop of ['leave', 'purge'] as const) {
      const h = harness();
      const runId = await joined(h, 'Dana', { onParticipantStop, keep: 'account' });
      const asked: Array<{ data: unknown; state: string }> = [];
      h.manager.on((e) => {
        if (e.type === 'bot:chat_message') asked.push({ data: e.data, state: e.run.state });
      });
      await h.report(runId, 'chat_message', { text: 'Can everyone hear me?', sender: 'Lee' });
      await h.report(runId, 'chat_message', { text: `${STOP_PHRASE}.`, sender: 'Sam' });
      expect(asked).toEqual([
        { data: { text: 'Can everyone hear me?', sender: 'Lee' }, state: 'in_call' },
        { data: { text: `${STOP_PHRASE}.`, sender: 'Sam', stop: true }, state: 'in_call' },
      ]);
    }
  });

  it('follows each run by its own rule when two bots in one chat read one stop', async () => {
    const h = harness();
    const dana = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    const sam = await joined(h, 'Sam', { onParticipantStop: 'purge', keep: 'account' });
    for (const runId of [dana, sam]) await h.report(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Lee' });
    expect([await stateOf(h, dana), await stateOf(h, sam)]).toEqual(['leaving', 'purging']);
  });

  it('takes a second stop on a run that is leaving as said: no second command, and the first one\'s kill deadline', async () => {
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.report(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Sam' });
    const first = await h.stores.runs.get(runId);
    h.clock.advance(5_000);
    // the worker reports the phrase as a stop command too, and another person types it
    await h.report(runId, 'stop_command', { sender: 'Sam' });
    await h.report(runId, 'chat_message', { text: 'notetaker stop!', sender: 'Lee' });
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual(STOP_COMMANDS);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'leaving', leaveCommandedAt: first?.leaveCommandedAt });
  });

  it('leaves on the retry of a stop whose leave the first attempt could not write', async () => {
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    const update = h.stores.runs.update.bind(h.stores.runs);
    let refused = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!refused && patch.state === 'leaving') {
        refused = true;
        throw new Error('run store unavailable');
      }
      return update(id, patch, expected);
    });
    const stop = mockEventContext(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Sam' }, h.clock.now(), h.provider.tokenOf(runId));
    await expect(h.manager.processProviderEvent('mock', stop)).rejects.toThrow('run store unavailable');
    expect(await stateOf(h, runId)).toBe('in_call');
    expect(await h.manager.processProviderEvent('mock', stop)).toEqual({ accepted: true, applied: 1 });
    expect(await stateOf(h, runId)).toBe('leaving');
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual(STOP_COMMANDS);
  });
});
