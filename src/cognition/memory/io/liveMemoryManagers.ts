/**
 * @module memory/io/liveMemoryManagers
 *
 * The cognitive memory managers open in this process over a Brain, found by the Brain's coordination token. A
 * deletion that erases a person from a Brain its agent did not open reaches, through them, what each keeps in process
 * memory of the person (a cached copy of a trace, its vector, its graph node), as a souled agent's deletion reaches its
 * own mind's. A manager is listed from its build until its close begins.
 *
 * @internal
 */
import type { ICognitiveMemoryManager } from '../CognitiveMemoryManager.js';

/** A reference that lets a manager nobody closed go once nothing else holds it. */
type Held = { deref(): ICognitiveMemoryManager | undefined };

const hold = (manager: ICognitiveMemoryManager): Held =>
  typeof WeakRef === 'function' ? new WeakRef(manager) : { deref: () => manager };

/** The managers of each Brain, by its coordination token. */
const live = new WeakMap<object, Set<Held>>();

/**
 * Lists `manager` as open over the Brain whose coordination token is `token`.
 *
 * @returns Takes it off the list; call it when the manager's close begins.
 * @internal
 */
export function registerLiveMemoryManager(manager: ICognitiveMemoryManager, token: object): () => void {
  let held = live.get(token);
  if (!held) {
    held = new Set();
    live.set(token, held);
  }
  const reference = hold(manager);
  held.add(reference);
  return () => {
    live.get(token)?.delete(reference);
  };
}

/**
 * The managers open in this process over the Brain whose coordination token is `token`; none for no token.
 *
 * @internal
 */
export function liveMemoryManagersOn(token: object | undefined): ICognitiveMemoryManager[] {
  if (token === undefined) return [];
  const held = live.get(token);
  if (!held) return [];
  const managers: ICognitiveMemoryManager[] = [];
  for (const reference of [...held]) {
    const manager = reference.deref();
    if (manager) managers.push(manager);
    else held.delete(reference);
  }
  return managers;
}
