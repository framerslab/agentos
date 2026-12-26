import { describe, it, expect, vi } from 'vitest';
import { harness } from './manager-harness.js';
import { COMPLETION_HOOK_LEASE_MS } from '../MeetingManager.js';
import { FencedError } from '../stores/types.js';
import { MockMeetingBotProvider, mockEventContext } from '../providers/mock.js';

async function joined(h: ReturnType<typeof harness>, key = 'k1', keep: 'none' | 'account' = 'none', onParticipantStop?: 'purge' | 'leave') {
  const r = await h.manager.sendBot({ ...h.request, idempotencyKey: key, keep, onParticipantStop });
  const runId = r.ok ? r.run.runId : '';
  await h.manager.tick();
  await h.report(runId, 'joining');
  await h.report(runId, 'in_call', { participantCount: 2 });
  await h.report(runId, 'notice_posted');
  await h.report(runId, 'monitor_heartbeat', {}, h.clock.now() + 1); // the monitor's first observation after the notice opens capture
  return runId;
}

describe('the stop command and the purge sequence', () => {
  it('fences, suspends, leaves, purges every store, deletes the room and leaves a content-free record', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.stores.transcript.append({ runId, seq: 1, turnId: `${runId}:1`, at: 1, text: 'a sentence' });
    const purged: string[] = [];
    h.manager.addPurgeHook(async (id) => { purged.push(id); });
    await h.report(runId, 'chat_message', { text: 'STOP TAKING NOTES!', sender: 'Sam' });
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
    await expect(h.stores.transcript.append({ runId, seq: 2, turnId: `${runId}:2`, at: 2, text: 'late' })).rejects.toBeInstanceOf(FencedError);
    expect((await h.stores.runs.get(runId))?.state).toBe('purging');
    await h.report(runId, 'left', { reason: 'stopped_by_participant', seconds: 90 });
    await h.report(runId, 'done', { seconds: 90 });
    await h.manager.tick();
    const run = await h.stores.runs.get(runId);
    expect(run).toMatchObject({ state: 'done', reason: 'stopped_by_participant', meetingUrl: '', botName: '', stopPhrase: '', billedSeconds: 90 });
    // the room, the worker and the provider's reference go; the token's hash stays, so the worker's late report verifies
    expect(run?.dispatch).toEqual({ workerTokenHash: MockMeetingBotProvider.hash(h.provider.tokenOf(runId)) });
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect((await h.stores.events.read(runId, 0)).filter((e) => e.type === 'bot:chat_message')[0]).toMatchObject({ purged: true });
    expect(purged).toEqual([runId]);
    expect(h.rooms.deleted).toEqual([`bot-${runId}`]);
    expect(h.entitlement.settled).toEqual([['res-1', 90]]);
    expect(h.seen.map((e) => e.type).slice(-2)).toEqual(['bot:purged', 'bot:done']);
    const late = await h.report(runId, 'chat_message', { text: 'after', sender: 'x' }, 999);
    expect(late.applied).toBe(0);
  });
  it('kills a bot that does not leave, and retries a purge step until it resolves', async () => {
    const h = harness();
    const runId = await joined(h);
    let tries = 0;
    h.manager.addPurgeHook(async () => { tries += 1; if (tries < 3) throw new Error('not yet'); });
    await h.manager.purgeRun(runId, 'stopped_by_owner');
    h.clock.advance(30_001);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'kill' });
    for (let i = 0; i < 3; i++) await h.manager.tick(); // the hook fails twice, then resolves
    expect(tries).toBe(3);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'stopped_by_owner' });
  });
  it('kills a bot that does not leave when another manager, or this one after a restart, runs the limits', async () => {
    const h = harness();
    const purged = await joined(h);
    const leaving = await joined(h, 'k2');
    await h.manager.purgeRun(purged, 'stopped_by_owner');
    await h.manager.leaveBot(leaving, 'stopped_by_owner');
    const restarted = h.peer('m2'); // nothing of the first manager's memory
    h.clock.advance(30_001);
    await restarted.tick();
    expect(h.provider.commands.get(purged)?.at(-1)).toEqual({ name: 'kill' });
    expect(h.provider.commands.get(leaving)?.at(-1)).toEqual({ name: 'kill' });
    await restarted.tick();
    expect(await h.stores.runs.get(purged)).toMatchObject({ state: 'done', reason: 'stopped_by_owner', botName: '' });
    expect(await h.stores.runs.get(leaving)).toMatchObject({ state: 'done', reason: 'stopped_by_owner' });
  });
});

describe("a participant's stop on a run sent to leave and keep", () => {
  it('keeps what was said up to the stop, the words still on their way to the transcript included, and takes nothing once the bot has left', async () => {
    const h = harness();
    const runId = await joined(h, 'k1', 'account', 'leave');
    const purged: string[] = [];
    h.manager.addPurgeHook(async (id) => { purged.push(id); });
    const sink = h.manager.transcriptSink(runId);
    await sink.appendNext({ runId, at: 1, text: 'said before the stop' });
    await h.report(runId, 'chat_message', { text: 'stop taking notes', sender: 'Sam' });
    // capture is closed, so no later sound is heard; the transcriber still held the sentence being said when it closed
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
    expect(await sink.appendNext({ runId, at: 2, text: 'being said when the stop came' })).toMatchObject({ seq: 2 });
    await h.report(runId, 'left', { reason: 'stopped_by_participant', seconds: 90 });
    await h.report(runId, 'done', { seconds: 90 });
    expect(await sink.appendNext({ runId, at: 3, text: 'after the bot left' })).toBeUndefined();
    expect((await h.stores.transcript.read(runId, 0)).map((turn) => turn.text)).toEqual(['said before the stop', 'being said when the stop came']);
    const run = await h.stores.runs.get(runId);
    expect(run).toMatchObject({ state: 'done', reason: 'stopped_by_participant', keep: 'account', onParticipantStop: 'leave', botName: "Dana's notes", billedSeconds: 90 });
    expect(run?.purgedAt).toBeUndefined();
    expect(purged).toEqual([]);
    expect(h.seen.map((e) => e.type)).not.toContain('bot:purged');
    // who asked stays with the kept chat
    expect((await h.stores.events.read(runId, 0)).find((e) => e.type === 'bot:chat_message')?.data).toEqual({ text: 'stop taking notes', sender: 'Sam', stop: true });
    expect(h.entitlement.settled).toEqual([['res-1', 90]]);
    expect(h.rooms.deleted).toEqual([`bot-${runId}`]);
  });
  it('ends with nothing on a run that keeps nothing', async () => {
    const h = harness();
    const runId = await joined(h, 'k1', 'none', 'leave');
    await h.manager.transcriptSink(runId).appendNext({ runId, at: 1, text: 'said before the stop' });
    await h.report(runId, 'chat_message', { text: 'stop taking notes', sender: 'Sam' });
    await h.report(runId, 'left', { reason: 'stopped_by_participant', seconds: 30 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'stopped_by_participant', botName: '', stopPhrase: '' });
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect((await h.stores.events.read(runId, 0)).find((e) => e.type === 'bot:chat_message')).toMatchObject({ purged: true });
  });
  it('is still deleted whole when its owner deletes it, after the stop and while the bot is on its way out', async () => {
    const h = harness();
    const kept = await joined(h, 'k1', 'account', 'leave');
    await h.manager.transcriptSink(kept).appendNext({ runId: kept, at: 1, text: 'said before the stop' });
    await h.report(kept, 'chat_message', { text: 'stop taking notes', sender: 'Sam' });
    await h.report(kept, 'left', { reason: 'stopped_by_participant', seconds: 30 });
    expect(await h.manager.purgeRun(kept)).toBe(true);
    expect(await h.stores.transcript.read(kept, 0)).toEqual([]);
    expect(await h.stores.runs.get(kept)).toMatchObject({ state: 'done', onParticipantStop: 'leave', purgedAt: expect.any(Number) });
    const leaving = await joined(h, 'k2', 'account', 'leave');
    await h.report(leaving, 'chat_message', { text: 'stop taking notes', sender: 'Sam' });
    expect(await h.manager.purgeRun(leaving, 'stopped_by_owner')).toBe(true);
    expect((await h.stores.runs.get(leaving))?.state).toBe('purging');
  });
  it("closes capture before the leave when the host carries a participant's stop with leaveBot, and only then", async () => {
    const h = harness();
    const byLink = await joined(h, 'k1', 'account', 'leave');
    await h.manager.leaveBot(byLink, 'stopped_by_participant');
    expect(h.provider.commands.get(byLink)?.slice(1)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
    const byOwner = await joined(h, 'k2', 'account', 'leave');
    await h.manager.leaveBot(byOwner, 'stopped_by_owner');
    expect(h.provider.commands.get(byOwner)?.slice(1)).toEqual([{ name: 'leave', reason: 'stopped_by_owner' }]);
  });
});

describe('the limits, the meter and the ends', () => {
  it('leaves after ten minutes in the waiting room, unbilled', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    await h.manager.tick();
    await h.report(runId, 'joining');
    await h.report(runId, 'waiting_room');
    h.clock.advance(600_001);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)).toEqual([{ name: 'leave', reason: 'not_admitted' }]);
    await h.report(runId, 'left', { reason: 'not_admitted', seconds: 601 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'not_admitted', billedSeconds: 0 });
    expect(h.entitlement.released).toEqual(['res-1']);
    expect(h.entitlement.settled).toEqual([]);
  });
  it('counts the waiting room from the bot\'s arrival in it, not from the dispatch', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    await h.manager.tick();
    await h.report(runId, 'joining');
    h.clock.advance(60_000); // the bot takes a minute to reach the waiting room
    await h.report(runId, 'waiting_room');
    h.clock.advance(540_001); // ten minutes after the dispatch, nine in the waiting room
    await h.manager.tick();
    expect(h.provider.commands.get(runId) ?? []).toEqual([]);
    h.clock.advance(60_000);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)).toEqual([{ name: 'leave', reason: 'not_admitted' }]);
  });
  it('suspends capture when the monitor goes quiet, resumes on a heartbeat, and ends when it stays quiet', async () => {
    const h = harness();
    const runId = await joined(h);
    h.clock.advance(30_001);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'suspendCapture' });
    await h.report(runId, 'monitor_heartbeat');
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'startCapture' });
    h.clock.advance(30_001);
    await h.manager.tick();
    h.clock.advance(30_001);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'leave', reason: 'stop_monitor_failed' });
  });
  it('ends a run whose stop monitor never reports after the notice, once the window and the recovery wait have passed', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    await h.manager.tick();
    await h.report(runId, 'joining');
    await h.report(runId, 'in_call', { participantCount: 2 });
    await h.report(runId, 'notice_posted'); // no heartbeat follows: capture stays closed
    h.clock.advance(60_000);
    await h.manager.tick();
    expect(h.provider.commands.get(runId) ?? []).toEqual([]);
    h.clock.advance(1);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)).toEqual([{ name: 'leave', reason: 'stop_monitor_failed' }]);
    await h.report(runId, 'left', { seconds: 61 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'stop_monitor_failed', billedSeconds: 0 });
  });
  it('a second leave keeps the first one\'s reason and kill deadline: a leave for a failed stop monitor stays unbilled', async () => {
    const h = harness();
    const runId = await joined(h);
    h.clock.advance(30_001);
    await h.manager.tick(); // the monitor is quiet: capture suspended
    h.clock.advance(30_001);
    await h.manager.tick(); // still quiet: the bot is told to leave, unbilled
    const leaving = await h.stores.runs.get(runId);
    expect(leaving).toMatchObject({ state: 'leaving', reason: 'stop_monitor_failed' });
    h.clock.advance(10_000);
    expect(await h.manager.leaveBot(runId, 'stopped_by_owner')).toBe(true);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'leaving', reason: 'stop_monitor_failed', leaveCommandedAt: leaving?.leaveCommandedAt });
    await h.report(runId, 'left', { seconds: 70 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'stop_monitor_failed', billedSeconds: 0 });
    expect(h.entitlement.settled).toEqual([]);
  });
  it('a capture one manager suspended is resumed by the manager that hears the monitor recover, after a restart too', async () => {
    const h = harness();
    const runId = await joined(h);
    h.clock.advance(30_001);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'suspendCapture' });
    const other = h.peer('m2'); // another process, or this one restarted: nothing of the suspension in its memory
    await other.processProviderEvent('mock', mockEventContext(runId, 'monitor_heartbeat', {}, h.clock.now(), h.provider.tokenOf(runId)));
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'startCapture' });
    h.clock.advance(30_001);
    await h.manager.tick(); // quiet again: suspended again, not ended on the clock of the first suspension
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'suspendCapture' });
  });
  it('leaves when alone for five minutes, at four hours, and when the page is away', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.report(runId, 'participant_left', { participantRef: 'p', participantCount: 0 });
    h.clock.advance(300_001);
    await h.report(runId, 'monitor_heartbeat');
    await h.manager.tick();
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'leave', reason: 'alone' });
    const r2 = await h.manager.sendBot({ ...h.request, idempotencyKey: 'k2', limits: { pageAwayMs: 120_000 } });
    const id2 = r2.ok ? r2.run.runId : '';
    await h.manager.tick();
    await h.report(id2, 'joining');
    await h.report(id2, 'in_call', { participantCount: 2 });
    await h.report(id2, 'notice_posted');
    await h.report(id2, 'monitor_heartbeat', {}, h.clock.now() + 1);
    h.clock.advance(120_001);
    await h.report(id2, 'monitor_heartbeat');
    await h.manager.tick();
    expect(h.provider.commands.get(id2)?.at(-1)).toEqual({ name: 'leave', reason: 'page_away' });
    await h.manager.pageSeen(id2);
    const r3 = await h.manager.sendBot({ ...h.request, idempotencyKey: 'k3' });
    const id3 = r3.ok ? r3.run.runId : '';
    await h.manager.tick();
    await h.report(id3, 'joining');
    await h.report(id3, 'in_call', { participantCount: 2 });
    await h.report(id3, 'notice_posted');
    await h.report(id3, 'monitor_heartbeat', {}, h.clock.now() + 1);
    h.clock.advance(14_400_001);
    await h.report(id3, 'monitor_heartbeat');
    await h.manager.tick();
    expect(h.provider.commands.get(id3)?.at(-1)).toEqual({ name: 'leave', reason: 'cap' });
  });
  it('the alone limit is the run\'s: a restarted manager ends a run left alone, and a manager that missed a participant joining does not', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.report(runId, 'participant_left', { participantRef: 'p', participantCount: 0 });
    const restarted = h.peer('m2');
    h.clock.advance(300_001);
    await h.report(runId, 'monitor_heartbeat');
    await restarted.tick();
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'leave', reason: 'alone' });
    const id2 = await joined(h, 'k2');
    await h.report(id2, 'participant_left', { participantRef: 'p', participantCount: 0 });
    // the report that someone joined reaches the other manager
    await restarted.processProviderEvent('mock', mockEventContext(id2, 'participant_joined', { participantRef: 'q', participantCount: 1 }, h.clock.now(), h.provider.tokenOf(id2)));
    h.clock.advance(300_001);
    await h.report(id2, 'monitor_heartbeat');
    await h.manager.tick();
    expect(h.provider.commands.get(id2)?.some((c) => c.name === 'leave')).toBe(false);
  });
  it('a report that no one is left, overtaken by one that someone joined, does not bring back an alone timer that had run out', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.report(runId, 'participant_left', { participantRef: 'p1', participantCount: 0 }); // alone from now
    h.clock.advance(300_001); // the alone limit has passed, and no pass has run since
    const append = h.stores.events.append.bind(h.stores.events);
    vi.spyOn(h.stores.events, 'append').mockImplementationOnce(async (event) => {
      // a participant joins while the next report's event is being stored
      await h.report(runId, 'participant_joined', { participantRef: 'p2', participantCount: 1 }, h.clock.now() + 1);
      return append(event);
    });
    await h.report(runId, 'participant_left', { participantRef: 'p3', participantCount: 0 });
    await h.report(runId, 'monitor_heartbeat');
    await h.manager.tick();
    expect(h.provider.commands.get(runId)?.some((c) => c.name === 'leave')).toBe(false);
    expect((await h.stores.runs.get(runId))?.aloneSince).toBe(h.clock.now());
  });
  it('a page seen after its run is over writes nothing to the terminal row', async () => {
    const h = harness();
    const r = await h.manager.sendBot({ ...h.request, limits: { pageAwayMs: 120_000 } });
    const runId = r.ok ? r.run.runId : '';
    await h.manager.leaveBot(runId); // cancelled before its dispatch: the run fails, content-free
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'failed' });
    h.clock.advance(1_000);
    await h.manager.pageSeen(runId);
    expect((await h.stores.runs.get(runId))?.pageSeenAt).toBeUndefined();
  });
  it('meters usage, settles at done, drops the turns of a run that is not kept, and bills a crash after capture', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.report(runId, 'usage', { seconds: 60 });
    await h.report(runId, 'usage', { seconds: 120 }, h.clock.now() + 1);
    expect(h.entitlement.metered).toEqual([['res-1', 60], ['res-1', 120]]);
    await h.stores.transcript.append({ runId, seq: 1, turnId: `${runId}:1`, at: 1, text: 'kept while live' });
    await h.report(runId, 'crashed', { seconds: 130 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'crashed', billedSeconds: 130 });
    expect(h.entitlement.settled).toEqual([['res-1', 130]]);
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
  });
  it('a left report the worker sends again after done does not lower the seconds a purge bills', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.manager.purgeRun(runId, 'stopped_by_owner');
    const left = mockEventContext(runId, 'left', { reason: 'stopped_by_owner', seconds: 20 }, h.clock.now(), h.provider.tokenOf(runId));
    await h.manager.processProviderEvent('mock', left);
    await h.report(runId, 'done', { seconds: 30 });
    await h.manager.processProviderEvent('mock', left); // the worker's retry of its first report
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', billedSeconds: 30 });
    expect(h.entitlement.settled).toEqual([['res-1', 30]]);
  });
  it('a crash reported after the bot left keeps the time it left and the seconds it counted', async () => {
    const h = harness();
    const runId = await joined(h);
    let fails = 1;
    h.entitlement.settleThrows = () => fails-- > 0;
    await h.report(runId, 'left', { reason: 'ended', seconds: 30 });
    const left = await h.stores.runs.get(runId);
    expect(left).toMatchObject({ state: 'left', cleanupPending: true, reportedSeconds: 30 });
    h.clock.advance(5_000);
    await h.report(runId, 'crashed', { seconds: 99 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'ended', leftAt: left?.leftAt, billedSeconds: 30 });
    expect(h.entitlement.settled).toEqual([['res-1', 30]]);
    expect(h.seen.filter((e) => e.type === 'bot:left')).toHaveLength(1);
  });
  it('reconciles: a dispatched run whose worker has no container is ended as crashed', async () => {
    const h = harness();
    const runId = await joined(h);
    h.provider.alive.clear();
    h.clock.advance(60_000);
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'crashed' });
  });
  it('a done report after a left the manager completed is taken and applies nothing', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.report(runId, 'left', { reason: 'ended', seconds: 30 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', billedSeconds: 30 });
    // the worker's last report, sent after its left with the run's own token
    expect(await h.report(runId, 'done', { seconds: 30 })).toEqual({ accepted: true, applied: 0 });
    const run = await h.stores.runs.get(runId);
    expect(run).toMatchObject({ state: 'done', billedSeconds: 30, reportedSeconds: 30 });
    expect(run?.dispatch).toEqual({ workerTokenHash: MockMeetingBotProvider.hash(h.provider.tokenOf(runId)) });
    expect(h.entitlement.settled).toEqual([['res-1', 30]]);
    // another token is still refused
    expect(await h.manager.processProviderEvent('mock', mockEventContext(runId, 'done', { seconds: 30 }, h.clock.now(), 'not-the-run-token'))).toMatchObject({ accepted: false });
  });
  it('a done report after the owner purged a run that had completed is still taken and applies nothing', async () => {
    const h = harness();
    const runId = await joined(h, 'k1', 'account');
    await h.report(runId, 'left', { reason: 'ended', seconds: 30 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', billedSeconds: 30 });
    await h.manager.purgeRun(runId, 'stopped_by_owner');
    const purged = await h.stores.runs.get(runId);
    expect(purged).toMatchObject({ state: 'done', billedSeconds: 30, botName: '', purgedAt: expect.any(Number) });
    expect(purged?.dispatch).toEqual({ workerTokenHash: MockMeetingBotProvider.hash(h.provider.tokenOf(runId)) });
    expect(await h.report(runId, 'done', { seconds: 30 })).toEqual({ accepted: true, applied: 0 });
    expect(await h.manager.processProviderEvent('mock', mockEventContext(runId, 'done', { seconds: 30 }, h.clock.now(), 'not-the-run-token'))).toMatchObject({ accepted: false });
  });
  it('the worker\'s left and done after the manager ended its run as crashed are taken and apply nothing', async () => {
    const h = harness();
    const runId = await joined(h);
    h.provider.alive.clear();
    h.clock.advance(60_000);
    await h.manager.tick();
    const ended = await h.stores.runs.get(runId);
    expect(ended).toMatchObject({ state: 'done', reason: 'crashed' });
    expect(await h.report(runId, 'left', { reason: 'ended', seconds: 30 })).toEqual({ accepted: true, applied: 0 });
    expect(await h.report(runId, 'done', { seconds: 30 })).toEqual({ accepted: true, applied: 0 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'crashed', billedSeconds: ended?.billedSeconds });
  });
  it('leaveBot leaves and keeps the data; a scheduled run can be cancelled before dispatch', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.stores.transcript.append({ runId, seq: 1, turnId: `${runId}:1`, at: 1, text: 'kept' });
    await h.manager.leaveBot(runId, 'stopped_by_owner');
    await h.report(runId, 'left', { reason: 'stopped_by_owner', seconds: 10 });
    expect((await h.stores.transcript.read(runId, 0)).length).toBe(0); // keep: 'none' drops at done
    const r = await h.manager.sendBot({ ...h.request, idempotencyKey: 'k2', keep: 'account', joinAt: h.clock.now() + 100_000 });
    const id2 = r.ok ? r.run.runId : '';
    await h.manager.purgeRun(id2, 'stopped_by_owner');
    expect(await h.stores.jobs.cancel(id2)).toBe('missing');
    expect((await h.stores.runs.get(id2))?.state).toBe('done');
  });
  it('a cancel that lands while the dispatch is in flight becomes a leave with the cancel\'s reason', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    h.provider.beforeDispatch = async () => {
      await h.manager.leaveBot(runId, 'stopped_by_owner');
    };
    await h.manager.tick();
    expect(h.provider.commands.get(runId)).toEqual([{ name: 'leave', reason: 'stopped_by_owner' }]);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'leaving', reason: 'stopped_by_owner' });
  });
  it('a dispatch that fails for a moment is tried again after the pause, never in the same tick', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    h.provider.dispatchError = new Error('worker unreachable');
    await h.manager.tick();
    expect(h.provider.dispatched.size).toBe(0);
    expect((await h.stores.runs.get(runId))?.state).toBe('dispatching');
    h.provider.dispatchError = undefined;
    await h.manager.tick();
    expect(h.provider.dispatched.size).toBe(0); // not due again yet
    h.clock.advance(15_000);
    await h.manager.tick();
    expect(h.provider.dispatched.size).toBe(1);
    expect((await h.stores.runs.get(runId))?.state).toBe('dispatching');
  });
  it('a run left in dispatching by a dead manager is recovered: the bot is out, or it is dispatched again', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    // a manager that died after the provider started the bot and before markDispatched: the run says dispatching, the job's lease has expired
    await h.stores.runs.update(runId, { state: 'dispatching', dispatchedAt: h.clock.now(), dispatch: { roomName: `bot-${runId}`, workerTokenHash: MockMeetingBotProvider.hash('t') } }, 'requested');
    await h.stores.jobs.lease('dead-manager', h.clock.now(), 1);
    h.clock.advance(10);
    h.provider.alive.set(runId, 5);
    await h.manager.tick();
    expect((await h.stores.jobs.get(runId))?.dispatched).toBe(true);
    expect(h.provider.dispatched.size).toBe(0); // the bot was out: not dispatched a second time
    const r2 = await h.manager.sendBot({ ...h.request, idempotencyKey: 'k2' });
    const id2 = r2.ok ? r2.run.runId : '';
    await h.stores.runs.update(id2, { state: 'dispatching', dispatchedAt: h.clock.now(), dispatch: { roomName: `bot-${id2}`, workerTokenHash: MockMeetingBotProvider.hash('t') } }, 'requested');
    await h.stores.jobs.lease('dead-manager', h.clock.now(), 1);
    h.clock.advance(10);
    await h.manager.tick();
    expect(h.rooms.deleted).toContain(`bot-${id2}`); // the old room gone
    expect(h.provider.dispatched.has(id2)).toBe(true); // dispatched again
    expect((await h.stores.jobs.get(id2))?.dispatched).toBe(true);
  });
  it('a kept run that is done can be purged later: the content goes, the row stays content-free', async () => {
    const h = harness();
    const runId = await joined(h, 'k1', 'account');
    await h.stores.transcript.append({ runId, seq: 1, turnId: `${runId}:1`, at: 1, text: 'kept' });
    await h.manager.leaveBot(runId, 'stopped_by_owner');
    await h.report(runId, 'left', { reason: 'stopped_by_owner', seconds: 10 });
    expect((await h.stores.transcript.read(runId, 0)).length).toBe(1);
    expect((await h.stores.runs.get(runId))?.botName).toBe("Dana's notes");
    expect(await h.manager.purgeRun(runId)).toBe(true);
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
    expect(h.seen.at(-1)?.type).toBe('bot:purged');
  });
  it('a run that ends for want of permission is purged whatever its Keep, unbilled', async () => {
    const h = harness();
    const runId = await joined(h, 'k1', 'account');
    await h.stores.transcript.append({ runId, seq: 1, turnId: `${runId}:1`, at: 1, text: 'heard before the refusal' });
    const purged: string[] = [];
    h.manager.addPurgeHook(async (id) => { purged.push(id); });
    await h.report(runId, 'left', { reason: 'permission_denied', seconds: 40 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'permission_denied', botName: '', billedSeconds: 0, purgedAt: expect.any(Number) });
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect(purged).toEqual([runId]);
    expect(h.entitlement.released).toEqual(['res-1']);
    expect(h.seen.map((e) => e.type).slice(-3)).toEqual(['bot:left', 'bot:purged', 'bot:done']);
  });
  it('purges a run that failed before it joined: the host\'s purge hooks run and the answer is true', async () => {
    const h = harness();
    const r = await h.manager.sendBot({ ...h.request, joinAt: h.clock.now() + 100_000 });
    const runId = r.ok ? r.run.runId : '';
    h.clock.advance(100_000);
    h.entitlement.revalidateAnswer = false;
    await h.manager.tick();
    expect((await h.stores.runs.get(runId))?.state).toBe('failed');
    const purged: string[] = [];
    h.manager.addPurgeHook(async (id) => { purged.push(id); });
    expect(await h.manager.purgeRun(runId)).toBe(true);
    expect(purged).toEqual([runId]);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'failed', purgedAt: expect.any(Number) });
    expect(h.seen.at(-1)?.type).toBe('bot:purged');
  });
  it('a settle that throws keeps the run in left and is retried on the next tick; done is written after it', async () => {
    const h = harness();
    const runId = await joined(h);
    let fails = 1;
    h.entitlement.settleThrows = () => fails-- > 0;
    await h.report(runId, 'left', { reason: 'ended', seconds: 30 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'left', cleanupPending: true });
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', billedSeconds: 30 });
    expect(h.entitlement.settled).toEqual([['res-1', 30]]);
  });
  it('a content report that arrives behind the fence is stored nowhere and forwarded to no one', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.manager.purgeRun(runId, 'stopped_by_owner');
    const before = (await h.stores.events.read(runId, 0)).length;
    const late = await h.report(runId, 'chat_message', { text: 'late words', sender: 'x' });
    expect(late.applied).toBe(0);
    expect((await h.stores.events.read(runId, 0)).length).toBe(before);
    expect(h.seen.some((e) => e.type === 'bot:chat_message' && e.data?.text === 'late words')).toBe(false);
  });
  it('a cancel during a failing dispatch ends the run and frees its reservation', async () => {
    const h = harness();
    const sent = await h.manager.sendBot(h.request);
    const runId = sent.ok ? sent.run.runId : '';
    h.provider.beforeDispatch = async () => {
      await h.manager.leaveBot(runId, 'stopped_by_owner');
      throw new Error('reply failed');
    };
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'failed', reason: 'stopped_by_owner' });
    expect(await h.stores.jobs.get(runId)).toBeUndefined();
    expect(h.entitlement.released).toEqual(['res-1']);
  });
  it('crash cannot overwrite a purge between its read and update', async () => {
    const h = harness();
    const runId = await joined(h, 'k1', 'account');
    const update = h.stores.runs.update.bind(h.stores.runs);
    let raced = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!raced && patch.state === 'left') {
        raced = true;
        await h.manager.purgeRun(id);
      }
      return update(id, patch, expected);
    });
    await h.report(runId, 'crashed', { seconds: 30 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'purging', reason: 'stopped_by_owner' });
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '' });
  });
  it('fail cannot overwrite a purge between its read and update', async () => {
    const h = harness();
    const sent = await h.manager.sendBot(h.request);
    const runId = sent.ok ? sent.run.runId : '';
    const update = h.stores.runs.update.bind(h.stores.runs);
    let raced = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!raced && patch.cleanupPending && patch.state === undefined) {
        raced = true;
        await update(id, { state: 'purging', reason: 'declined' }, 'requested');
        await h.stores.transcript.fence(id);
        await h.stores.events.fence(id);
        await h.stores.outbox.purgeContent(id);
      }
      return update(id, patch, expected);
    });
    await h.manager.leaveBot(runId);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'purging', reason: 'declined' });
  });
  it('done from leaving passes through left, fences late finals and drops unkept content', async () => {
    const h = harness();
    const runId = await joined(h);
    const sink = h.manager.transcriptSink(runId);
    await sink.appendNext({ runId, at: 1, text: 'before' });
    await h.manager.leaveBot(runId);
    await h.report(runId, 'done', { seconds: 5 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done' });
    expect(h.seen.map((e) => e.type).slice(-2)).toEqual(['bot:left', 'bot:done']);
    expect(await sink.appendNext({ runId, at: 2, text: 'late' })).toBeUndefined();
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect(await h.stores.transcript.isFenced(runId)).toBe(true);
  });
  it('sink instances continue one run sequence and emit every transcript once', async () => {
    const h = harness();
    const runId = await joined(h);
    const first = h.manager.transcriptSink(runId);
    expect((await first.appendNext({ runId, at: 1, text: 'one' }))?.turnId).toBe(`${runId}:1`);
    const second = h.manager.transcriptSink(runId);
    expect((await second.appendNext({ runId, at: 2, text: 'two' }))?.turnId).toBe(`${runId}:2`);
    expect((await h.stores.transcript.read(runId, 0)).map((t) => t.seq)).toEqual([1, 2]);
    expect(h.seen.filter((e) => e.type === 'bot:transcript').map((e) => e.data?.seq)).toEqual([1, 2]);
  });
  it('the outbox refuses new content as soon as purge is fenced, before the bot leaves', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.manager.purgeRun(runId);
    await h.stores.outbox.enqueue({ id: 'late', runId, eventId: 'late', type: 'bot:transcript', destinationRef: 'h', payload: 'late' }, h.clock.now());
    expect(await h.stores.outbox.listByRun(runId)).toEqual([]);
    expect((await h.stores.runs.get(runId))?.state).toBe('purging');
  });
  it('forgets unkept and purged terminal stores only after the grace, while kept runs remain', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.report(runId, 'left', { seconds: 2 });
    const kept = await joined(h, 'k2', 'account');
    await h.report(kept, 'left', { seconds: 2 });
    const purged = await joined(h, 'k3', 'account');
    await h.manager.purgeRun(purged);
    await h.report(purged, 'left', { seconds: 2 });
    await h.manager.tick();
    h.clock.advance(172_799_999);
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toBeDefined();
    h.clock.advance(1);
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toBeUndefined();
    expect(await h.stores.runs.get(purged)).toBeUndefined();
    expect(await h.stores.events.read(runId, 0)).toEqual([]);
    expect(await h.stores.transcript.isFenced(runId)).toBe(false);
    expect(await h.stores.jobs.get(runId)).toBeUndefined();
    expect(await h.stores.outbox.listByRun(runId)).toEqual([]);
    expect(await h.stores.runs.get(kept)).toBeDefined();
    expect(await h.manager.transcriptSink(runId).appendNext({ runId, at: 3, text: 'late after eviction' })).toBeUndefined();
  });
  it('drops a turn for a run whose capture has not started: the interlock does not rest on the provider alone', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    await h.manager.tick();
    await h.report(runId, 'joining');
    await h.report(runId, 'in_call', { participantCount: 2 });
    await h.report(runId, 'notice_posted'); // no heartbeat yet: capture is closed
    const sink = h.manager.transcriptSink(runId);
    expect(await sink.appendNext({ runId, at: 1, text: 'heard before capture opened' })).toBeUndefined();
    expect(await h.manager.recordTranscript({ runId, seq: 7, turnId: `${runId}:7`, at: 1, text: 'stored by a caller' })).toBe(false);
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect(h.seen.some((e) => e.type === 'bot:transcript')).toBe(false);
    await h.report(runId, 'monitor_heartbeat', {}, h.clock.now() + 1); // capture opens
    expect((await sink.appendNext({ runId, at: 2, text: 'heard once capture opened' }))?.seq).toBe(1);
  });
  it('keeps a final heard while startCapture is on its way to the bot, before the start is written on the run', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    await h.manager.tick();
    await h.report(runId, 'joining');
    await h.report(runId, 'in_call', { participantCount: 2 });
    await h.report(runId, 'notice_posted');
    let answer: () => void = () => {};
    let reached: () => void = () => {};
    const commandReached = new Promise<void>((resolve) => { reached = resolve; });
    const command = h.provider.command.bind(h.provider);
    vi.spyOn(h.provider, 'command').mockImplementation(async (id, cmd) => {
      if (cmd.name === 'startCapture') {
        // the bot starts publishing as the command reaches it; its answer comes back later
        reached();
        await new Promise<void>((resolve) => { answer = resolve; });
      }
      return command(id, cmd);
    });
    const heartbeat = h.report(runId, 'monitor_heartbeat', {}, h.clock.now() + 1); // the interlock holds: startCapture goes
    await commandReached;
    expect((await h.stores.runs.get(runId))?.captureStartedAt).toBeUndefined();
    const sink = h.manager.transcriptSink(runId);
    expect((await sink.appendNext({ runId, at: 2, text: 'the first words after the start' }))?.seq).toBe(1);
    expect(h.seen.filter((e) => e.type === 'bot:transcript')).toHaveLength(1);
    answer();
    await heartbeat;
    expect((await h.stores.runs.get(runId))?.captureStartedAt).toBeDefined();
  });
  it('lists the terminal runs for eviction when the first can go and at least once a minute, not on every pass', async () => {
    const h = harness();
    const list = vi.spyOn(h.stores.runs, 'list');
    const terminalListings = () => list.mock.calls.filter(([filter]) => filter.states?.includes('done')).length;
    await h.manager.tick();
    await h.manager.tick();
    h.clock.advance(59_999);
    await h.manager.tick();
    expect(terminalListings()).toBe(1);
    h.clock.advance(1);
    await h.manager.tick();
    expect(terminalListings()).toBe(2);
  });
  it('the transcript sink writes the turn and the manager records bot:transcript; behind the fence it drops the turn', async () => {
    const h = harness();
    const runId = await joined(h);
    const sink = h.manager.transcriptSink(runId);
    await sink.appendNext({ runId, at: 5, text: 'we start at nine' });
    expect((await h.stores.transcript.read(runId, 0)).map((t) => t.text)).toEqual(['we start at nine']);
    expect(h.seen.at(-1)).toMatchObject({ type: 'bot:transcript', data: { seq: 1, text: 'we start at nine' } });
    await h.manager.purgeRun(runId, 'stopped_by_owner');
    await sink.appendNext({ runId, at: 6, text: 'late' });
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect(h.seen.filter((e) => e.type === 'bot:transcript').length).toBe(1);
  });
});

describe('a step that fails, or a race, on the way out', () => {
  it('a run whose purge keeps failing holds back neither the limits nor the reconcile of the other runs', async () => {
    const h = harness();
    const first = await joined(h, 'k1'); // the oldest: the limits reach it last, the reconcile first
    h.clock.advance(1);
    const failing = await joined(h, 'k2');
    h.clock.advance(1);
    const last = await joined(h, 'k3'); // the newest: the limits reach it first, the reconcile last
    await h.manager.purgeRun(failing);
    await h.report(failing, 'left', { reason: 'stopped_by_owner', seconds: 5 });
    const remove = h.stores.jobs.remove.bind(h.stores.jobs);
    vi.spyOn(h.stores.jobs, 'remove').mockImplementation(async (id) => {
      if (id === failing) throw new Error('job store unavailable');
      return remove(id);
    });
    h.provider.alive.delete(last); // its container is gone
    h.clock.advance(60_000); // every stop monitor quiet, and a reconcile due
    await expect(h.manager.tick()).rejects.toThrow('job store unavailable');
    expect(h.provider.commands.get(first)?.at(-1)).toEqual({ name: 'suspendCapture' });
    expect(await h.stores.runs.get(last)).toMatchObject({ state: 'done', reason: 'crashed' });
    expect((await h.stores.runs.get(failing))?.state).toBe('purging');
  });
  it('a purge that lands as a dispatcher takes the run still tells the bot that is out to leave, and kills it', async () => {
    const h = harness();
    const sent = await h.manager.sendBot(h.request);
    const runId = sent.ok ? sent.run.runId : '';
    const update = h.stores.runs.update.bind(h.stores.runs);
    let raced = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!raced && patch.state === 'purging') {
        raced = true;
        // between the purge's read and its fence a dispatcher took the run, wrote its dispatch record and started the bot
        await update(id, { state: 'dispatching', dispatchedAt: h.clock.now(), dispatch: { roomName: `bot-${id}`, workerTokenHash: MockMeetingBotProvider.hash('t') } }, 'requested');
      }
      return update(id, patch, expected);
    });
    await h.manager.purgeRun(runId, 'stopped_by_owner');
    expect(h.provider.commands.get(runId)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_owner' }]);
    h.clock.advance(30_001);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'kill' });
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'stopped_by_owner', botName: '' });
    expect(h.rooms.deleted).toContain(`bot-${runId}`);
  });
  it('a purge whose commands do not reach the bot still kills it after the wait and ends with its room deleted', async () => {
    const h = harness();
    const runId = await joined(h);
    const command = vi.spyOn(h.provider, 'command').mockRejectedValue(new Error('worker unreachable'));
    expect(await h.manager.purgeRun(runId, 'stopped_by_owner')).toBe(true);
    expect((await h.stores.runs.get(runId))?.state).toBe('purging');
    h.clock.advance(30_001);
    await h.manager.tick();
    expect(command).toHaveBeenLastCalledWith(runId, { name: 'kill' });
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'stopped_by_owner', botName: '' });
    expect(h.rooms.deleted).toContain(`bot-${runId}`);
  });
  it('a leave whose command does not reach the bot is followed by the kill', async () => {
    const h = harness();
    const runId = await joined(h);
    vi.spyOn(h.provider, 'command').mockRejectedValueOnce(new Error('worker unreachable'));
    expect(await h.manager.leaveBot(runId)).toBe(true);
    h.clock.advance(30_001);
    await h.manager.tick();
    expect(h.provider.commands.get(runId)?.at(-1)).toEqual({ name: 'kill' });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'stopped_by_owner' });
  });
  it('a leave that a report overtakes is made from the state the report moved the run to', async () => {
    const h = harness();
    const r = await h.manager.sendBot(h.request);
    const runId = r.ok ? r.run.runId : '';
    await h.manager.tick();
    await h.report(runId, 'joining');
    const update = h.stores.runs.update.bind(h.stores.runs);
    let raced = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!raced && patch.state === 'leaving') {
        raced = true;
        await h.report(id, 'waiting_room'); // the bot's report lands between the owner's read and the leave's write
      }
      return update(id, patch, expected);
    });
    expect(await h.manager.leaveBot(runId, 'stopped_by_owner')).toBe(true);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'leaving', reason: 'stopped_by_owner' });
    expect(h.provider.commands.get(runId)).toEqual([{ name: 'leave', reason: 'stopped_by_owner' }]);
  });
  it('a cancel that finds the run already dispatched is a leave from the state the run is in now', async () => {
    const h = harness();
    const sent = await h.manager.sendBot(h.request);
    const runId = sent.ok ? sent.run.runId : '';
    const cancel = h.stores.jobs.cancel.bind(h.stores.jobs);
    vi.spyOn(h.stores.jobs, 'cancel').mockImplementationOnce(async (id) => {
      await h.manager.tick(); // a dispatcher takes the run between the owner's read and the cancel, and the bot is out
      return cancel(id);
    });
    expect(await h.manager.leaveBot(runId, 'stopped_by_owner')).toBe(true);
    expect(h.provider.commands.get(runId)).toEqual([{ name: 'leave', reason: 'stopped_by_owner' }]);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'leaving', reason: 'stopped_by_owner' });
  });
  it('a cancel during a dispatch whose manager stopped is a leave once the lease has run out, whether or not the bot has reported', async () => {
    const h = harness();
    const ids: string[] = [];
    for (const key of ['k1', 'k2']) {
      const sent = await h.manager.sendBot({ ...h.request, idempotencyKey: key });
      const id = sent.ok ? sent.run.runId : '';
      // a manager that stopped after the provider started the bot and before it recorded the dispatch
      await h.stores.runs.update(id, { state: 'dispatching', dispatchedAt: h.clock.now(), dispatch: { roomName: `bot-${id}`, workerTokenHash: MockMeetingBotProvider.hash('t') } }, 'requested');
      await h.stores.jobs.lease('stopped-manager', h.clock.now(), 1);
      ids.push(id);
    }
    h.clock.advance(10);
    for (const id of ids) expect(await h.manager.leaveBot(id, 'stopped_by_owner')).toBe(true);
    // the bot that manager started for the first run reports, and its run moves on; the second run's bot never does
    await h.manager.processProviderEvent('mock', mockEventContext(ids[0], 'joining', {}, h.clock.now(), 't'));
    await h.manager.tick();
    for (const id of ids) {
      expect(h.provider.commands.get(id)).toEqual([{ name: 'leave', reason: 'stopped_by_owner' }]);
      expect(await h.stores.runs.get(id)).toMatchObject({ state: 'leaving', reason: 'stopped_by_owner' });
    }
    h.clock.advance(30_001);
    await h.manager.tick();
    for (const id of ids) expect(await h.stores.runs.get(id)).toMatchObject({ state: 'done', reason: 'stopped_by_owner', billedSeconds: 0 });
  });
  it('a purge whose last write to the run store fails leaves no done row holding the run\'s content', async () => {
    const h = harness();
    const runId = await joined(h);
    await h.manager.purgeRun(runId, 'stopped_by_owner');
    await h.report(runId, 'left', { reason: 'stopped_by_owner', seconds: 20 });
    // the purge's last write is the update from purging to done: it fails once
    const update = h.stores.runs.update.bind(h.stores.runs);
    let failed = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!failed && patch.state === 'done') {
        failed = true;
        throw new Error('run store unavailable');
      }
      return update(id, patch, expected);
    });
    await expect(h.manager.tick()).rejects.toThrow('run store unavailable'); // a pass that throws is the next pass's to retry
    expect(failed).toBe(true);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'purging', meetingUrl: h.request.meetingUrl });
    expect(await h.manager.purgeRun(runId)).toBe(true); // the product's one purge path, tried again
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', meetingUrl: '', botName: '', stopPhrase: '', notice: { text: '', lateArrivalText: '' }, purgedAt: expect.any(Number) });
    expect(h.seen.filter((e) => e.type === 'bot:purged')).toHaveLength(1);
  });
});

describe('a report whose application fails, and the worker\'s retry of it', () => {
  it('a stop whose purge fails is carried out on the retry of its report, and the message reaches the handlers once', async () => {
    const h = harness();
    const runId = await joined(h);
    const update = h.stores.runs.update.bind(h.stores.runs);
    let refused = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!refused && patch.state === 'purging') {
        refused = true;
        throw new Error('run store unavailable');
      }
      return update(id, patch, expected);
    });
    const stop = mockEventContext(runId, 'chat_message', { text: 'Stop taking notes.', sender: 'participant-1' }, h.clock.now(), h.provider.tokenOf(runId));
    await expect(h.manager.processProviderEvent('mock', stop)).rejects.toThrow('run store unavailable');
    expect((await h.stores.runs.get(runId))?.state).toBe('in_call');
    expect(await h.manager.processProviderEvent('mock', stop)).toEqual({ accepted: true, applied: 1 });
    expect((await h.stores.runs.get(runId))?.state).toBe('purging');
    expect(h.provider.commands.get(runId)?.slice(-2)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
    expect(h.seen.filter((e) => e.type === 'bot:chat_message')).toHaveLength(1);
  });
  it('a stop goes ahead when the message\'s delivery fails, and the delivery\'s error is still raised', async () => {
    let failing = false;
    const h = harness({
      destinationsFor: async () => {
        if (failing) throw new Error('destinations unavailable');
        return ['hook-1'];
      },
    });
    const runId = await joined(h);
    failing = true;
    await expect(h.report(runId, 'chat_message', { text: 'stop taking notes', sender: 'participant-1' })).rejects.toThrow('destinations unavailable');
    expect((await h.stores.runs.get(runId))?.state).toBe('purging');
    expect(h.provider.commands.get(runId)?.slice(-2)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
  });
  it('a report whose delivery failed reaches the handlers once, and is enqueued for its destination when the worker sends it again', async () => {
    let failing = false;
    const h = harness({
      destinationsFor: async () => {
        if (failing) throw new Error('destinations unavailable');
        return ['hook-1'];
      },
    });
    const runId = await joined(h);
    const message = mockEventContext(runId, 'chat_message', { text: 'the agenda first', sender: 'participant-1' }, h.clock.now(), h.provider.tokenOf(runId));
    failing = true;
    await expect(h.manager.processProviderEvent('mock', message)).rejects.toThrow('destinations unavailable');
    expect(h.seen.filter((e) => e.type === 'bot:chat_message')).toHaveLength(1); // the handlers had it before the destinations failed
    failing = false;
    expect(await h.manager.processProviderEvent('mock', message)).toEqual({ accepted: true, applied: 0 });
    expect(h.seen.filter((e) => e.type === 'bot:chat_message')).toHaveLength(1);
    const deliveries = (await h.stores.outbox.listByRun(runId)).filter((d) => d.type === 'bot:chat_message');
    expect(deliveries).toHaveLength(1);
    expect(JSON.parse(deliveries[0].payload)).toMatchObject({ type: 'bot:chat_message', data: { text: 'the agenda first', sender: 'participant-1' } });
  });
});

describe('a participant who joins after the notice', () => {
  it('is given the short notice even when the count\'s write or the event\'s delivery fails, and once, whatever the worker\'s retry', async () => {
    let failing = false;
    const h = harness({
      destinationsFor: async () => {
        if (failing) throw new Error('destinations unavailable');
        return ['hook-1'];
      },
    });
    const runId = await joined(h);
    const notices = () => (h.provider.commands.get(runId) ?? []).filter((c) => c.name === 'postChat');
    failing = true;
    await expect(h.report(runId, 'participant_joined', { participantRef: 'p2', participantCount: 2 })).rejects.toThrow('destinations unavailable');
    expect(notices()).toEqual([{ name: 'postChat', text: 'the short notice' }]);
    failing = false;
    // the next arrival's report fails at the run store's write of the count, and the worker sends it again
    vi.spyOn(h.stores.runs, 'update').mockRejectedValueOnce(new Error('run store unavailable'));
    const arrival = mockEventContext(runId, 'participant_joined', { participantRef: 'p3', participantCount: 3 }, h.clock.now(), h.provider.tokenOf(runId));
    await expect(h.manager.processProviderEvent('mock', arrival)).rejects.toThrow('run store unavailable');
    expect(notices()).toHaveLength(2);
    await h.manager.processProviderEvent('mock', arrival);
    expect(notices()).toHaveLength(2);
  });
});

describe('the purge\'s last events', () => {
  it('a purge whose last events fail to go out stays purging, and the next pass sends them and writes done', async () => {
    let failing = false;
    const h = harness({
      destinationsFor: async () => {
        if (failing) throw new Error('destinations unavailable');
        return ['hook-1'];
      },
    });
    const runId = await joined(h);
    await h.manager.purgeRun(runId, 'stopped_by_owner');
    await h.report(runId, 'left', { reason: 'stopped_by_owner', seconds: 20 });
    failing = true;
    await expect(h.manager.tick()).rejects.toThrow('destinations unavailable');
    expect((await h.stores.runs.get(runId))?.state).toBe('purging');
    failing = false;
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', billedSeconds: 20, purgedAt: expect.any(Number) });
    const ids = (await h.stores.outbox.listByRun(runId)).map((d) => d.id);
    expect(ids).toEqual(expect.arrayContaining([`${runId}:bot:purged@hook-1`, `${runId}:bot:done@hook-1`]));
    // each reached the handlers once: bot:purged before its destinations failed, bot:done on the next pass
    expect(h.seen.filter((e) => e.type === 'bot:purged')).toHaveLength(1);
    expect(h.seen.filter((e) => e.type === 'bot:done')).toHaveLength(1);
  });
});

describe('an event on its way when the fence goes up', () => {
  it('a transcript stored behind a fence that went up on its way reaches the handlers without its words', async () => {
    const h = harness();
    const runId = await joined(h);
    const append = h.stores.events.append.bind(h.stores.events);
    vi.spyOn(h.stores.events, 'append').mockImplementation(async (event) => {
      // the purge's fence goes up between the manager's check of the run and the store's write of the event
      if (event.type === 'bot:transcript') await h.manager.purgeRun(runId, 'stopped_by_owner');
      return append(event);
    });
    expect(await h.manager.recordTranscript({ runId, seq: 1, turnId: `${runId}:1`, at: 5, text: 'words after the stop' })).toBe(true);
    const transcript = h.seen.find((e) => e.type === 'bot:transcript');
    expect(transcript).toBeDefined();
    expect(transcript?.data).toBeUndefined();
    expect((await h.stores.events.read(runId, 0)).find((e) => e.type === 'bot:transcript')).toMatchObject({ purged: true });
  });
});

describe('the completion hook', () => {
  /** A run in the call with its notice up and two turns stored. */
  async function heard(h: ReturnType<typeof harness>, keep: 'none' | 'account') {
    const r = await h.manager.sendBot({ ...h.request, keep, idempotencyKey: `hook-${keep}` });
    const runId = r.ok ? r.run.runId : '';
    await h.manager.tick();
    await h.report(runId, 'joining');
    await h.report(runId, 'in_call', { participantCount: 2 });
    await h.report(runId, 'notice_posted');
    await h.report(runId, 'monitor_heartbeat', {}, h.clock.now() + 1);
    await h.stores.transcript.append({ runId, seq: 1, turnId: `${runId}:1`, at: 1, text: 'first' });
    await h.stores.transcript.append({ runId, seq: 2, turnId: `${runId}:2`, at: 2, text: 'second' });
    return runId;
  }

  it('runs before the scrub with every turn of a run not kept, and the run still ends done with nothing kept', async () => {
    const seen: Array<{ runId: string; state: string; texts: string[] }> = [];
    const h = harness({
      beforeComplete: async (run, turns) => {
        seen.push({ runId: run.runId, state: run.state, texts: turns.map((t) => t.text) });
      },
    });
    const runId = await heard(h, 'none');
    await h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    await h.manager.tick();
    expect(seen).toEqual([{ runId, state: 'left', texts: ['first', 'second'] }]);
    expect((await h.stores.runs.get(runId))?.state).toBe('done');
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
  });

  it('a hook that throws is logged by its name alone and the run still ends done', async () => {
    const warned: string[] = [];
    const h = harness({
      beforeComplete: async () => {
        throw new Error('the address is secret');
      },
      logger: { info: () => undefined, warn: (m) => warned.push(m), error: () => undefined },
    });
    const runId = await heard(h, 'account');
    await h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    await h.manager.tick();
    expect((await h.stores.runs.get(runId))?.state).toBe('done');
    expect(warned.some((m) => m.includes('beforeComplete') && m.includes(runId))).toBe(true);
    expect(warned.every((m) => !m.includes('secret'))).toBe(true);
  });

  it('does not run for a run the stop phrase purged, nor for a run that failed before it was dispatched', async () => {
    const calls: string[] = [];
    const h = harness({ beforeComplete: async (run) => void calls.push(run.runId) });
    const stopped = await heard(h, 'none');
    await h.report(stopped, 'chat_message', { text: 'STOP TAKING NOTES!', sender: 'Sam' });
    await h.report(stopped, 'left', { reason: 'stopped_by_participant', seconds: 30 });
    await h.report(stopped, 'done', { seconds: 30 });
    await h.manager.tick();
    expect((await h.stores.runs.get(stopped))?.purgedAt).toBeDefined();
    const requested = await h.manager.sendBot({ ...h.request, idempotencyKey: 'hook-failed', joinAt: h.clock.now() + 3_600_000 });
    const requestedId = requested.ok ? requested.run.runId : '';
    expect(await h.manager.leaveBot(requestedId)).toBe(true);
    await h.manager.tick();
    expect((await h.stores.runs.get(requestedId))?.state).toBe('failed');
    expect(calls).toEqual([]);
  });

  it('runs for a run the stop phrase left, with the turns the stop kept', async () => {
    const calls: Array<[string, string[]]> = [];
    const h = harness({ beforeComplete: async (run, turns) => void calls.push([run.runId, turns.map((turn) => turn.text)]) });
    const runId = await joined(h, 'k1', 'account', 'leave');
    await h.manager.transcriptSink(runId).appendNext({ runId, at: 1, text: 'said before the stop' });
    await h.report(runId, 'chat_message', { text: 'stop taking notes', sender: 'Sam' });
    await h.report(runId, 'left', { reason: 'stopped_by_participant', seconds: 30 });
    expect(calls).toEqual([[runId, ['said before the stop']]]);
  });

  it('runs once when the cleanup after it fails and is tried again, and the run still ends done', async () => {
    const calls: string[] = [];
    const h = harness({ beforeComplete: async (run) => void calls.push(run.runId) });
    const runId = await heard(h, 'account');
    const deleteRoom = h.rooms.deleteRoom.bind(h.rooms);
    let failed = false;
    h.rooms.deleteRoom = async (name: string) => {
      if (!failed) {
        failed = true;
        throw new Error('the room service is down');
      }
      await deleteRoom(name);
    };
    // the left report runs the cleanup itself: the step runs, the room's delete fails, and the run waits for the next tick
    await h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    expect((await h.stores.runs.get(runId))).toMatchObject({ state: 'left', cleanupPending: true });
    expect((await h.stores.runs.get(runId))?.completionHookAt).toBeDefined();
    await h.manager.tick();
    expect((await h.stores.runs.get(runId))?.state).toBe('done');
    expect(calls).toEqual([runId]);
  });

  it('runs once when a tick overlaps the report that ended the run: the tick leaves the run to the step, and the scrub comes after it', async () => {
    const calls: string[] = [];
    let begun!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { begun = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({
      beforeComplete: async (run) => {
        calls.push(run.runId);
        begun();
        await gate; // the host's model takes its time
      },
    });
    const runId = await heard(h, 'none');
    const ended = h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    await started;
    await h.manager.tick();
    expect((await h.stores.runs.get(runId))).toMatchObject({ state: 'left', cleanupPending: true });
    expect((await h.stores.transcript.read(runId, 0)).map((t) => t.text)).toEqual(['first', 'second']);
    release();
    await ended;
    expect((await h.stores.runs.get(runId))?.state).toBe('done');
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect(calls).toEqual([runId]);
  });

  it('a total a done report gives while the step runs is the one settled and kept', async () => {
    let begun!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { begun = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ beforeComplete: async () => { begun(); await gate; } });
    const runId = await heard(h, 'none');
    const ended = h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    await started;
    await h.report(runId, 'done', { seconds: 180 }); // its cleanup finds the step claimed and leaves its total on the row
    expect((await h.stores.runs.get(runId))).toMatchObject({ state: 'left', reportedSeconds: 180 });
    release();
    await ended;
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reportedSeconds: 180, billedSeconds: 180 });
    expect(h.entitlement.settled).toEqual([['res-1', 180]]);
  });

  it('a claim another cleanup left holds the step for the lease, and is taken over once it is that old', async () => {
    const calls: string[] = [];
    const h = harness({ beforeComplete: async (run) => void calls.push(run.runId) });
    const runId = await heard(h, 'account');
    // a claim written a moment ago by a process that stopped mid-step: this cleanup leaves the run to it
    await h.stores.runs.update(runId, { completionHookClaimedAt: h.clock.now() - 1_000 });
    await h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    expect((await h.stores.runs.get(runId))).toMatchObject({ state: 'left', cleanupPending: true });
    expect(calls).toEqual([]);
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    expect((await h.stores.runs.get(runId))?.state).toBe('done');
    expect(calls).toEqual([runId]);
  });

  it("is waited for by a purge that comes while it runs, so the host's purge hooks delete what it saved", async () => {
    type Harness = ReturnType<typeof harness>;
    const purges: Array<[string, (h: Harness, runId: string) => Promise<unknown>]> = [
      ["the owner's deletion", (h, runId) => h.manager.purgeRun(runId)],
      ['a stop the platform revoked', (h, runId) => h.report(runId, 'stop_command', { revoked: true })],
    ];
    for (const [by, purge] of purges) {
      const order: string[] = [];
      let begun!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => { begun = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const h = harness({
        beforeComplete: async () => {
          begun();
          await gate; // the host's model takes its time
          order.push('saved');
        },
        purgeHooks: [async () => void order.push('deleted')],
      });
      const runId = await heard(h, 'account');
      const ended = h.report(runId, 'left', { reason: 'ended', seconds: 120 });
      await started;
      await purge(h, runId);
      await h.manager.tick(); // a pass that finds the step at work leaves the hooks to a later one
      // what the library holds goes at once, whatever the step does
      expect({ by, turns: await h.stores.transcript.read(runId, 0) }).toEqual({ by, turns: [] });
      release();
      await ended;
      await h.manager.tick();
      expect({ by, order }).toEqual({ by, order: ['saved', 'deleted'] });
      expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
      expect(h.entitlement.settled).toEqual([['res-1', 120]]);
      expect(h.seen.map((e) => e.type).slice(-2)).toEqual(['bot:purged', 'bot:done']);
    }
  });

  it('has what it saved deleted too when it returns after a purge stopped waiting for it', async () => {
    const order: string[] = [];
    let begun!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { begun = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({
      beforeComplete: async () => {
        begun();
        await gate; // the host's model takes longer than a claim holds
        order.push('saved');
      },
      purgeHooks: [async () => void order.push('deleted')],
    });
    const runId = await heard(h, 'account');
    const ended = h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    await started;
    await h.report(runId, 'stop_command', { revoked: true });
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', purgedAt: expect.any(Number) });
    expect(order).toEqual(['deleted']);
    release();
    await ended;
    expect(order).toEqual(['deleted', 'saved', 'deleted']);
    // the run is over all the same: billed once, its end announced once
    expect(h.entitlement.settled).toEqual([['res-1', 120]]);
    expect(h.seen.filter((e) => e.type === 'bot:purged' || e.type === 'bot:done').map((e) => e.type)).toEqual(['bot:purged', 'bot:done']);
  });

  it('holds a purge no longer than the claim of a process that stopped in the middle of it', async () => {
    const purged: string[] = [];
    const h = harness({ beforeComplete: async () => undefined, purgeHooks: [async (id) => void purged.push(id)] });
    const runId = await heard(h, 'account');
    // the process that claimed the step a moment ago is gone: the report's cleanup leaves the run to the claim
    await h.stores.runs.update(runId, { completionHookClaimedAt: h.clock.now() - 1_000 });
    await h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    expect(await h.manager.purgeRun(runId)).toBe(true);
    await h.manager.tick();
    expect(purged).toEqual([]);
    expect((await h.stores.runs.get(runId))?.state).toBe('purging');
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    expect(purged).toEqual([runId]);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', purgedAt: expect.any(Number) });
  });

  /**
   * A kept run whose bot has left, with the host's step at work on it. `release` lets the step save something and return,
   * which each test does once the step's claim has run out; `ended` resolves when the cleanup that ran the step is over.
   * `order` says when the step saved and when the host's purge hook deleted. The hook runs `deleting` first, so a test can
   * let it fail.
   */
  async function outlived(deleting: () => void = () => undefined) {
    const order: string[] = [];
    let begun!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { begun = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const h = harness({
      beforeComplete: async () => {
        calls += 1;
        if (calls > 1) return; // run again by a cleanup that took the claim over: this time it saves nothing
        begun();
        await gate; // the host's model takes longer than a claim holds
        order.push('saved');
      },
      purgeHooks: [async () => {
        deleting();
        order.push('deleted');
      }],
    });
    const runId = await heard(h, 'account');
    const ended = h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    await started;
    return { h, runId, order, release, ended };
  }
  /** The step returns while the provider deletes its copies, which a purge asks for between its hooks and its last write. */
  function returnsInsideAPurge({ h, release, ended }: Awaited<ReturnType<typeof outlived>>): void {
    vi.spyOn(h.provider, 'deleteRun').mockImplementationOnce(async () => {
      release();
      await ended;
      return { deleted: false };
    });
  }

  it("has what it saved deleted too when it returns between a purge's hooks and the purge's last write", async () => {
    const late = await outlived();
    const { h, runId, order } = late;
    await h.report(runId, 'stop_command', { revoked: true });
    h.clock.advance(COMPLETION_HOOK_LEASE_MS); // the purge waits for the step no longer than its claim holds
    returnsInsideAPurge(late);
    await h.manager.tick();
    await h.manager.tick();
    expect(order).toEqual(['deleted', 'saved', 'deleted']);
    // the run is over all the same: billed once, its end announced once
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
    expect(h.entitlement.settled).toEqual([['res-1', 120]]);
    expect(h.seen.filter((e) => e.type === 'bot:purged' || e.type === 'bot:done').map((e) => e.type)).toEqual(['bot:purged', 'bot:done']);
  });

  it('has what it saved deleted too when it returns while a run that another cleanup completed is being deleted', async () => {
    const late = await outlived();
    const { h, runId, order } = late;
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick(); // takes the claim over and completes the run, which its owner then deletes
    expect((await h.stores.runs.get(runId))?.state).toBe('done');
    h.clock.advance(1_000);
    returnsInsideAPurge(late);
    expect(await h.manager.purgeRun(runId)).toBe(true);
    expect(order).toEqual(['deleted', 'saved', 'deleted']);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
    expect(h.seen.filter((e) => e.type === 'bot:purged')).toHaveLength(1);
  });

  it('has what it saved after the purge deleted by whichever manager runs next, when the hooks fail or its own process stops', async () => {
    let down = false;
    const { h, runId, order, release, ended } = await outlived(() => {
      if (down) throw new Error('the session store is down');
    });
    await h.report(runId, 'stop_command', { revoked: true });
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', purgedAt: expect.any(Number) });
    down = true;
    release();
    await ended;
    expect(order).toEqual(['deleted', 'saved']);
    // the process that ran the step makes no pass from here: another one, on the same stores, asks the hooks until they pass
    const other = h.peer('m2');
    other.on((e) => void h.seen.push(e)); // counted with the first one's events below
    h.clock.advance(60_000);
    await other.tick();
    expect(order).toEqual(['deleted', 'saved']);
    down = false;
    h.clock.advance(60_000);
    await other.tick();
    expect(order).toEqual(['deleted', 'saved', 'deleted']);
    h.clock.advance(60_000);
    await other.tick();
    expect(order).toEqual(['deleted', 'saved', 'deleted']);
    expect(h.seen.filter((e) => e.type === 'bot:purged')).toHaveLength(1);
  });

  it('has what it saved after the purge deleted when the run store fails as it returns', async () => {
    const { h, runId, order, release, ended } = await outlived();
    await h.report(runId, 'stop_command', { revoked: true });
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', purgedAt: expect.any(Number) });
    const update = h.stores.runs.update.bind(h.stores.runs);
    let failed = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!failed && patch.completionHookAt !== undefined) {
        failed = true;
        throw new Error('run store unavailable');
      }
      return update(id, patch, expected);
    });
    release();
    await ended;
    expect(failed).toBe(true);
    await h.manager.tick();
    expect(order).toEqual(['deleted', 'saved', 'deleted']);
  });

  it('has what it saved after the purge deleted when its process stops before it returns', async () => {
    const order: string[] = [];
    const h = harness({ beforeComplete: async () => undefined, purgeHooks: [async () => void order.push('deleted')] });
    const runId = await heard(h, 'account');
    // the claim of another process, whose step is at work on the run and saves what it makes as it goes
    await h.stores.runs.update(runId, { completionHookClaimedAt: h.clock.now() });
    await h.report(runId, 'left', { reason: 'ended', seconds: 120 });
    await h.report(runId, 'stop_command', { revoked: true });
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', purgedAt: expect.any(Number) });
    order.push('saved'); // and then that process stops: the step never returns, and nothing says that it saved something
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    expect(order).toEqual(['deleted', 'saved', 'deleted']);
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    expect(order).toEqual(['deleted', 'saved', 'deleted']);
    expect(h.seen.filter((e) => e.type === 'bot:purged' || e.type === 'bot:done').map((e) => e.type)).toEqual(['bot:purged', 'bot:done']);
  });

  it('keeps what it saved when it returns to a run that another cleanup completed and nobody deleted', async () => {
    const { h, runId, order, release, ended } = await outlived();
    h.clock.advance(COMPLETION_HOOK_LEASE_MS);
    await h.manager.tick();
    h.clock.advance(1_000);
    release();
    await ended;
    h.clock.advance(60_000);
    await h.manager.tick();
    expect(order).toEqual(['saved']);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: h.request.botName });
    expect((await h.stores.runs.get(runId))?.purgedAt).toBeUndefined();
    expect(await h.stores.jobs.get(runId)).toBeUndefined();
  });
});
