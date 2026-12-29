/**
 * @fileoverview Who a retrieved document may go to. The full runtime files conversation turns in a persona's data
 * source (`ingestionTriggers.onTurnSummary`), and one source can hold the turns of many people beside documents meant
 * for everybody, so a search gives a person their own turns and nobody else's.
 */
import type { MetadataFilter, QueryResult, RetrievedVectorDocument } from '../../core/vector-store/IVectorStore.js';
import { namedUser } from '../../core/conversation/conversationOwner.js';

/** The `type` in a filed turn's metadata, whose `userId` says who it belongs to. */
export const FILED_TURN_TYPE = 'conversation_turn_summary';

/** How many documents the second search asks for, to get past what belongs to other people. */
const WIDER_SEARCH = 200;

/** One search of a source, nearest first. */
export type SourceSearch = (topK: number, filter?: MetadataFilter) => Promise<QueryResult>;

/**
 * Searches a source for a person, leaving out the filed turns of everybody else. For nobody, or a visitor under a
 * placeholder id, it leaves out every filed turn.
 *
 * @param userSpecific - Whether every document that names a `userId` belongs to that user, as in a category the host
 *   marked `isUserSpecific`, and not a filed turn alone.
 * @returns At most `topK` documents. A source with nothing of other people's near the query is searched once.
 */
export async function searchForPerson(
  userId: string | undefined,
  search: SourceSearch,
  topK: number,
  filter?: MetadataFilter,
  userSpecific = false,
): Promise<QueryResult> {
  const person = namedUser(userId);
  const readable = ({ metadata }: RetrievedVectorDocument): boolean => {
    const personal = metadata?.type === FILED_TURN_TYPE || (userSpecific && metadata?.userId !== undefined);
    return !personal || (person !== undefined && metadata?.userId === person);
  };

  const found = await search(topK, filter);
  if (found.documents.every(readable)) return found;

  // Other people's documents took places in the answer. Look further, and for the person's own by name, since a busy
  // source can hold more of the others' than any wider search passes.
  const searches = [search(Math.max(topK, WIDER_SEARCH), filter)];
  if (person !== undefined && filter?.type === undefined && filter?.userId === undefined) {
    searches.push(search(topK, { ...filter, ...(userSpecific ? {} : { type: FILED_TURN_TYPE }), userId: person }));
  }
  const documents = new Map<string, RetrievedVectorDocument>();
  for (const result of await Promise.all(searches)) {
    for (const document of result.documents) if (readable(document)) documents.set(document.id, document);
  }
  const nearest = [...documents.values()].sort((a, b) => (b.similarityScore ?? 0) - (a.similarityScore ?? 0));
  return { ...found, documents: nearest.slice(0, topK) };
}
