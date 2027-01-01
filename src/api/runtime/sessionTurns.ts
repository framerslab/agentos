import { AsyncLocalStorage } from 'node:async_hooks';

/** How long a request waits for the turns of its session that came before it, in milliseconds. */
const TURN_WAIT_MS = 30_000;

/**
 * How long a turn that has ended keeps its place for a caller that asks for no further chunk, in milliseconds. Shorter
 * than the wait in line, so that a caller that went away delays the next request and does not cost it its turn.
 */
const READ_WAIT_MS = 10_000;

/** A session in which a turn runs, and the requests in line behind it. */
interface Session {
  /** One for each request in line, in the order they came: called with whether it may run. */
  waiting: Array<(admit: boolean) => void>;
  /** The metered operations that run or wait here. */
  operations: Set<string>;
}

/** The place a turn holds in its session, and the place of the turn whose code started it. */
interface Place {
  session: Session;
  holding: boolean;
  outer: Place | undefined;
}

/** The place of the turn whose code runs in the current async context. */
const places = new AsyncLocalStorage<Place>();

/** A request's turn on its session, until it gives its place to the next one. */
export class SessionTurn {
  private readonly place: Place;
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
    let outer = places.getStore();
    // A turn that has ended holds nothing back. Skipping it keeps a tool that schedules its next request from growing a chain.
    while (outer && !outer.holding) outer = outer.outer;
    this.place = { session, holding: true, outer };
  }

  /** Runs code of the turn, so that a request it makes on its own session is known as one. */
  drive<T>(run: () => T): T {
    return places.run(this.place, run);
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
    if (!this.unread || this.pulling) return;
    clearTimeout(this.gone);
    this.gone = setTimeout(() => this.end(), READ_WAIT_MS);
  }

  private end(): void {
    clearTimeout(this.gone);
    if (!this.place.holding) return;
    this.place.holding = false;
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
   *   from the code of a turn of this session, which would wait for itself.
   */
  async enter(sessionId: string, signal?: AbortSignal, operationId?: string): Promise<SessionTurn | 'busy' | 'in_flight'> {
    const held = this.sessions.get(sessionId);
    const session: Session = held ?? { waiting: [], operations: new Set() };
    // A request that names no session has none to wait for.
    if (!sessionId) return new SessionTurn(session, false, undefined, () => undefined);
    if (operationId && session.operations.has(operationId)) return 'in_flight';
    if (held && (insideTurnOf(held) || signal?.aborted)) return 'busy';
    if (!held) this.sessions.set(sessionId, session);
    if (operationId) session.operations.add(operationId);
    if (held && !(await admitted(held, signal))) {
      if (operationId) session.operations.delete(operationId);
      return 'busy';
    }
    const turn = new SessionTurn(session, held !== undefined, operationId, () => {
      const next = session.waiting.shift();
      if (next) next(true);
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
      for (const answer of waiting.splice(0)) answer(false);
    }
  }
}

/** Whether the calling code runs inside a turn that holds the session now. */
function insideTurnOf(session: Session): boolean {
  for (let place = places.getStore(); place; place = place.outer) {
    if (place.session === session && place.holding) return true;
  }
  return false;
}

/** Waits in line. A request that gives up leaves the line at once. */
function admitted({ waiting }: Session, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const answer = (admit: boolean): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', giveUp);
      resolve(admit);
    };
    const giveUp = (): void => {
      waiting.splice(waiting.indexOf(answer), 1);
      answer(false);
    };
    const timer = setTimeout(giveUp, TURN_WAIT_MS);
    signal?.addEventListener('abort', giveUp, { once: true });
    waiting.push(answer);
  });
}
