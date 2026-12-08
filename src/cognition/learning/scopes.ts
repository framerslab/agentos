/**
 * @module learning/scopes
 *
 * The written form of every scope id a learning layer files and reads. A learner's own scopes are `user:<u>`
 * and `persona:<u>::<personaId>`: `<u>` is `<namespace>/<userId>` with both parts percent-encoded when the learner's
 * namespace is set, and the user id in its plain form when it is `''`. A turn with no learner files under its
 * session's scopes, whose `<s>` takes a form no user id takes: `/` and the session id with no namespace, and
 * `<namespace>//<session>`, both parts encoded, with one. A turn's own conversation and session ids are written in
 * `thread` in that same form. Every other plain id (a persona id, a memory owner id, a GMI id) keeps its form unless it
 * holds a `/`, a `%` or a `:`, which is percent-encoded (`scopeIdForm.ts`). No plain form holds a `/`, every namespaced
 * form holds exactly one between two non-empty parts, and every session form starts with `/` or holds `//`, so the
 * forms never collide. The bridge, the memory tools, the standalone retriever and sink, `hydrateScope`,
 * `deleteScope` and `forgetUser` take every scope id from here.
 */
import { decodePlainId, decodeScopeIdPart, encodePlainId, encodeScopeIdPart } from '../memory/retrieval/store/scopeIdForm.js';

/** A user and persona scope id pair. */
export interface ScopeIdPair {
  userScopeId: string;
  personaScopeId: string;
}

/** Any plain id in its written form: unchanged unless it holds a `/`, a `%` or a `:`. */
export function scopeIdOf(id: string): string {
  return encodePlainId(id);
}

/** A learner's `<u>`. */
export function learnerUserScopeId(key: { namespace: string; userId: string }): string {
  return key.namespace ? `${encodeScopeIdPart(key.namespace)}/${encodeScopeIdPart(key.userId)}` : scopeIdOf(key.userId);
}

/** A learner's two scope ids. */
export function learnerScopeIds(key: { namespace: string; userId: string }, personaId: string): ScopeIdPair {
  const userScopeId = learnerUserScopeId(key);
  return { userScopeId, personaScopeId: `${userScopeId}::${scopeIdOf(personaId)}` };
}

/** A turn's own `thread` id (its conversation or session id) in the session form. */
export function taggedScopeId(id: string, namespace: string): string {
  return namespace ? `${encodeScopeIdPart(namespace)}//${encodeScopeIdPart(id)}` : `/${scopeIdOf(id)}`;
}

/** The two scope ids of a turn with no learner: its session's, in the session form, under the turn's namespace. */
export function sessionScopeIds(sessionId: string, namespace: string, personaId: string): ScopeIdPair {
  const userScopeId = taggedScopeId(sessionId, namespace);
  return { userScopeId, personaScopeId: `${userScopeId}::${scopeIdOf(personaId)}` };
}

/** Whether an owner id could equal a session form (it begins with `/` or holds `//`): the bridge leaves it out of `thread`. */
export function couldBeSessionForm(id: string): boolean {
  return id.startsWith('/') || id.includes('//');
}

/** The person or the session a `user`, `persona` or `thread` scope id is filed for, with the namespace its form names. */
export interface ScopeSubject {
  kind: 'user' | 'session';
  id: string;
  namespace: string;
}

/** A session form (`/<s>`, `<namespace>//<s>`) read back; undefined for an id in no session form. */
function sessionOfForm(owner: string): Omit<ScopeSubject, 'kind'> | 'unreadable' | undefined {
  if (owner.startsWith('/')) {
    const id = decodePlainId(owner.slice(1));
    return id ? { id, namespace: '' } : 'unreadable';
  }
  const at = owner.indexOf('//');
  if (at < 0) return undefined;
  const namespace = decodeScopeIdPart(owner.slice(0, at));
  const id = decodeScopeIdPart(owner.slice(at + 2));
  return namespace && id ? { id, namespace } : 'unreadable';
}

/**
 * The person or the session a `user`, `persona` or `thread` scope id is filed for, read back from the forms above, in
 * a Brain that holds the encoded form (`encoded`, the form a learning layer re-files a Brain in): session forms first
 * (an id that begins with `/` or holds `//` is a session's, never a user's), then a learner's `<u>`, `<namespace>/<userId>`
 * with exactly one `/` between two parts or a plain user id. A `persona` id is read by its part before `::`, and a
 * `thread` id is the session or conversation it names. In a Brain that holds the plain form, a `user` id is a plain
 * user id and a `persona` id's part before its last `::` is one.
 *
 * @returns Undefined for an id that is no learner's or session's: another scope, a `persona` id with no `::` (an
 *   agent's own persona memory), a `thread` id in no session form (a plain one, as a Brain in the plain form holds and
 *   a re-file leaves); `'unreadable'` for an id in one of the forms above that does not read back.
 */
export function parseScopeSubject(scope: string, scopeId: string, encoded: boolean): ScopeSubject | 'unreadable' | undefined {
  if (scope !== 'user' && scope !== 'persona' && scope !== 'thread') return undefined;
  if (scope === 'persona' && !scopeId.includes('::')) return undefined;
  if (!encoded) {
    if (scope === 'thread') return undefined;
    const at = scope === 'persona' ? scopeId.lastIndexOf('::') : scopeId.length;
    const id = scopeId.slice(0, at);
    return id === '' ? 'unreadable' : { kind: 'user', id, namespace: '' };
  }
  let owner = scopeId;
  if (scope === 'persona') {
    const at = scopeId.indexOf('::');
    if (at === 0 || decodePlainId(scopeId.slice(at + 2)) === undefined) return 'unreadable';
    owner = scopeId.slice(0, at);
  }
  const session = sessionOfForm(owner);
  if (session === 'unreadable') return 'unreadable';
  if (session !== undefined) return { kind: 'session', ...session };
  if (scope === 'thread') return undefined;
  const slash = owner.indexOf('/');
  if (slash < 0) {
    const id = decodePlainId(owner);
    return id ? { kind: 'user', id, namespace: '' } : 'unreadable';
  }
  if (owner.indexOf('/', slash + 1) >= 0) return 'unreadable';
  const namespace = decodeScopeIdPart(owner.slice(0, slash));
  const id = decodeScopeIdPart(owner.slice(slash + 1));
  return namespace && id ? { kind: 'user', id, namespace } : 'unreadable';
}
