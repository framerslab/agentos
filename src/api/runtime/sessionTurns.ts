import { AsyncLocalStorage } from 'node:async_hooks';

/** How long a request waits for the turns of its session that came before it, in milliseconds. */
const TURN_WAIT_MS = 30_000;

/**
 * How long a turn that has ended keeps its place for a caller that asks for no further chunk, in milliseconds. Shorter
 * than the wait in line, so that a caller that went away delays the next request and does not cost it its turn.
 */
const READ_WAIT_MS = 10_000;

type Admission = 'admit' | 'busy' | 'paused';

/** A session in which a turn runs, and the requests in line behind it. */
interface Session {
  /** One answer for each request in line, in arrival order. */
  waiting: Array<{ conversationId: string; answer: (answer: Admission) => void }>;
  /** The metered operations that run or wait here. */
  operations: Set<string>;
  /** The place of the turn that came last. */
  holder?: Place;
}

/** The place a turn holds in its session, and the place of the turn whose code started it. */
interface Place {
  session: Session;
  holding: boolean;
  pausedConversation?: string;
  outer: Place | undefined;
  /** The sessions that requests from the turn's code stand in line for. */
  waitsFor: Session[];
}

/** What the running code belongs to. */
interface Frame {
  /** The place of the turn whose code runs. */
  place?: Place;
  /** The request that turn answers, when {@link asRequest} named it. */
  answering?: object;
  /** The request that is being made or continued here. */
  making?: object;
}

/** The frame of the current async context. */
const frames = new AsyncLocalStorage<Frame>();

/** The request that the running code makes, continues or answers, when {@link asRequest} named it. */
export function requestHere(): object | undefined {
  const frame = frames.getStore();
  return frame?.making ?? frame?.answering;
}

/**
 * Runs code that makes or continues `request`, which {@link requestHere} then names in the code of its turn. A request
 * that this turn's code makes is another one.
 */
export function asRequest<T>(request: object, run: () => T): T {
  return frames.run({ ...frames.getStore(), making: request }, run);
}

/**
 * Runs a function of the host for `request`, outside of its turn. It finds the tools of `request`, as the turn's code
 * does, and a request that it makes is another one.
 */
export function onBehalfOf<T>(request: object, run: () => T): T {
  return frames.run({ place: frames.getStore()?.place, answering: request }, run);
}

/** Reads the stream of a request as {@link asRequest} runs its code. */
export async function* readAs<T>(request: object, stream: AsyncIterable<T>): AsyncGenerator<T, void, undefined> {
  const reader = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await asRequest(request, () => reader.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await asRequest(request, () => reader.return?.());
  }
}

/** Before an unguarded turn finishes, remember which conversation stopped. */
export function pauseCurrentTurn(conversationId: string): void {
  const place = frames.getStore()?.place;
  if (place?.holding) place.pausedConversation = conversationId;
}

/** A request's turn on its session, until it gives its place to the next one. */
export class SessionTurn {
  private readonly place: Place;
  private readonly frame: Frame;
  private followed = false;
  /** The turn's work has ended, and its place waits for the caller to read the reply. */
  private unread = false;
  private wasRead = false;
  /** The caller waits for a chunk, which the output guards can still be judging. */
  private pulling = false;
  private gone: ReturnType<typeof setTimeout> | undefined;

  constructor(
    session: Session,
    /** Whether the request stood in line: what was checked before that may have changed since. */
    readonly waited: boolean,
    private operationId: string | undefined,
    private readonly leave: () => void,
  ) {
    const caller = frames.getStore();
    let outer = caller?.place;
    // A turn that has ended holds nothing back. Skipping it keeps a tool that schedules its next request from growing a chain.
    while (outer && !outer.holding) outer = outer.outer;
    this.place = { session, holding: true, outer, waitsFor: [] };
    this.frame = { place: this.place, answering: caller?.making };
    session.holder = this.place;
  }

  /** Runs code of the turn, so that a request it makes on its own session is known as one. */
  drive<T>(run: () => T): T {
    return frames.run(this.frame, run);
  }

  /** Reads a stream that runs code of the turn, such as the output guards, as {@link drive} runs it. */
  async *read<T>(stream: AsyncIterable<T>): AsyncGenerator<T, void, undefined> {
    const reader = stream[Symbol.asyncIterator]();
    try {
      for (;;) {
        this.pulling = true;
        clearTimeout(this.gone);
        const next = await this.drive(() => reader.next());
        this.pulling = false;
        if (next.done) return;
        this.waitForCaller();
        yield next.value;
      }
    } finally {
      this.pulling = false;
      this.waitForCaller();
      await this.drive(() => reader.return?.());
    }
  }

  /**
   * Gives the place up once `work` has ended. With `untilRead` the caller reads the reply first: what the output
   * guards leave of it is stored as the caller reads. An ended turn waits for that as long as the caller reads, and
   * 10 seconds for one that asks for nothing more.
   */
  follow(work: Promise<unknown>, untilRead: boolean): void {
    this.followed = true;
    void work
      .catch(() => undefined)
      .then(() => {
        this.forgetOperation();
        this.unread = untilRead && !this.wasRead;
        if (this.unread) this.waitForCaller();
        else this.end();
      });
  }

  /**
   * Comes before each chunk the caller gets, since the caller may not come back after it. Without work to follow the
   * chunk is a refusal, and the place is given up. With the last chunk the caller has the whole reply, whose guarded
   * text is stored by then.
   */
  handOver(last: boolean): void {
    if (!this.followed) {
      this.end();
    } else if (last) {
      this.wasRead = true;
      if (this.unread) this.end();
    }
  }

  /** The caller has read to the end or stopped reading. */
  close(): void {
    this.handOver(true);
  }

  private waitForCaller(): void {
    if (!this.unread || this.pulling || !this.place.holding) return;
    clearTimeout(this.gone);
    this.gone = setTimeout(() => this.end(), READ_WAIT_MS);
  }

  /** Record the outcome once the output guards have judged the request. */
  pausedFor(conversationId: string | undefined): void {
    this.place.pausedConversation = conversationId;
  }

  private end(): void {
    clearTimeout(this.gone);
    if (!this.place.holding) return;
    this.place.holding = false;
    const { session, pausedConversation } = this.place;
    if (pausedConversation) {
      for (const entry of [...session.waiting]) {
        if (entry.conversationId !== pausedConversation) continue;
        session.waiting.splice(session.waiting.indexOf(entry), 1);
        entry.answer('paused');
      }
    }
    this.forgetOperation();
    this.leave();
  }

  /**
   * From here on a repeat of the operation waits in line and then asks the meter, which knows how this one ended: the
   * turn is over, or an output guard has blocked its reply and the meter gives the charge back.
   */
  forgetOperation(): void {
    if (this.operationId) this.place.session.operations.delete(this.operationId);
    this.operationId = undefined;
  }
}

/** Runs the turns of a session one after the other, in the order their requests came. */
export class SessionTurns {
  private readonly sessions = new Map<string, Session>();

  /**
   * Waits for the turns of the session that came before.
   *
   * @param signal - Ends the wait.
   * @param operationId - The metered operation the request runs under.
   * @returns The turn. Or `'in_flight'`, at once, when the session already runs or holds in line a request of the same
   *   operation. Or `'busy'`: 30 seconds have passed, `signal` has aborted, the runtime shut down, or the request comes
   *   from the code of a turn that would wait for itself, in this session or through the turns this one waits for. Or
   *   `'paused'`: the turn ahead stopped for the host.
   */
  async enter(sessionId: string, signal?: AbortSignal, operationId?: string, conversationId = sessionId): Promise<SessionTurn | 'busy' | 'paused' | 'in_flight'> {
    const held = this.sessions.get(sessionId);
    const session: Session = held ?? { waiting: [], operations: new Set() };
    // A request that names no session has none to wait for.
    if (!sessionId) return new SessionTurn(session, false, undefined, () => undefined);
    if (operationId && session.operations.has(operationId)) return 'in_flight';
    if (held && (waitsForCaller(held) || signal?.aborted)) return 'busy';
    if (!held) this.sessions.set(sessionId, session);
    if (operationId) session.operations.add(operationId);
    if (held) {
      const callers = callingTurns();
      for (const place of callers) place.waitsFor.push(held);
      const answer = await admitted(held, conversationId, signal, () => {
        for (const place of callers) place.waitsFor.splice(place.waitsFor.indexOf(held), 1);
      });
      if (answer !== 'admit') {
        if (operationId) session.operations.delete(operationId);
        return answer;
      }
    }
    const turn = new SessionTurn(session, held !== undefined, operationId, () => {
      const next = session.waiting.shift();
      if (next) next.answer('admit');
      // After a shutdown the map can hold a newer line under this id.
      else if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    });
    if (!held || !signal?.aborted) return turn;
    // Stopped as its turn came.
    turn.close();
    return 'busy';
  }

  /** Refuses every request in line and forgets the turns that run: the runtime shuts down. */
  reset(): void {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const { waiting } of sessions) {
      for (const { answer } of waiting.splice(0)) answer('busy');
    }
  }
}

/** The places of the turns whose code is calling, the innermost first. */
function callingTurns(): Place[] {
  const calling: Place[] = [];
  for (let place = frames.getStore()?.place; place; place = place.outer) if (place.holding) calling.push(place);
  return calling;
}

/**
 * Whether a request of the calling code would wait for the turn it comes from: that turn holds the session, or the
 * turn that holds it waits, itself or through others, for a session the calling turn holds.
 */
function waitsForCaller(session: Session): boolean {
  const own = new Set(callingTurns().map((place) => place.session));
  const seen = new Set<Session>();
  const blocked = (at: Session): boolean => {
    if (own.has(at)) return true;
    if (seen.has(at) || !at.holder?.holding) return false;
    seen.add(at);
    return at.holder.waitsFor.some(blocked);
  };
  return own.size > 0 && blocked(session);
}

/** Waits in line. A request that gives up leaves the line at once, and `left` hears of either end right then. */
function admitted({ waiting }: Session, conversationId: string, signal: AbortSignal | undefined, left: () => void): Promise<Admission> {
  return new Promise((resolve) => {
    const answer = (admit: Admission): void => {
      left();
      clearTimeout(timer);
      signal?.removeEventListener('abort', giveUp);
      resolve(admit);
    };
    const entry = { conversationId, answer };
    const giveUp = (): void => {
      waiting.splice(waiting.indexOf(entry), 1);
      answer('busy');
    };
    const timer = setTimeout(giveUp, TURN_WAIT_MS);
    signal?.addEventListener('abort', giveUp, { once: true });
    waiting.push(entry);
  });
}
