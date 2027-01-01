# Library Index

A library of sources over any vector store. A source, such as a kept transcript or a document, is held as one unit: its passages are indexed under a tenant and access groups, filed in a folder, tagged and titled; it is replaced whole, re-scoped or removed; and a search reads only what its scope may see.

```typescript
import { embedText } from '@framers/agentos';
import { InMemoryVectorStore } from '@framers/agentos/cognition/rag';
import { LibraryIndex, chunkTurns, lexicalTokens, snippetAround } from '@framers/agentos/cognition/library';

const store = new InMemoryVectorStore();
await store.initialize({ id: 'library', type: 'in_memory' });
await store.createCollection('library', 1536);

const index = new LibraryIndex({
  store,
  collection: 'library',
  embed: async (texts, options) =>
    (await embedText({ provider: 'openai', model: 'text-embedding-3-small', input: texts, abortSignal: options?.signal }))
      .embeddings,
});

const turns = [
  { seq: 1, itemId: 'item_1', text: 'The budget grows by ten percent next quarter.', startMs: 0, endMs: 4200 },
  { seq: 2, itemId: 'item_2', text: 'Hiring opens in May.', startMs: 4200, endMs: 6100 },
];

await index.indexSource({
  sourceId: 'session:s1',
  kind: 'session',
  tenantId: 'org1',
  aclGroups: ['acct:ann'],
  tags: ['q3'],
  title: 'Budget review',
  passages: chunkTurns(turns).map((chunk) => ({
    text: chunk.text,
    metadata: { firstSeq: chunk.firstSeq, lastSeq: chunk.lastSeq },
  })),
});

const [hit] = await index.search({
  text: 'budget',
  scope: { tenantId: 'org1', aclGroups: ['acct:ann', 'org:org1'] },
  topK: 3,
});
if (hit) console.log(hit.title, snippetAround(hit.text, lexicalTokens('budget')).text);
```

The module is `@framers/agentos/cognition/library`; its names are also exported from `@framers/agentos/cognition/rag` and the package root. Nothing in it imports a Node module but `SqlSourceDerivationStore`, which imports `node:crypto`; a page imports the [browser entry](#on-a-device).

### Tag evidence

Both library entries export `findTagQuotes(text, quotes)`, `tagLabelHeld(label, quotes)` and the `TagQuote` type. Pass the complete source text to `findTagQuotes` to verify the supplied quotes and get their original source offsets. For a new label, pass the verified quote texts to `tagLabelHeld` to check its words and negation. See [Checking evidence](TAG_SUGGESTIONS.md#checking-evidence).

Both entries also export `tagLanguageOf(text)`, which returns the detector's top language code or `und` for undetermined text.

`refusalOf(label, evidence)` and the `TagRefusal` type are available from both entries. Pass the source evidence with a proposed new label to check it against the sensitive-topic list and names in the evidence.

### Vocabulary candidates

Both entries export `extractTagCandidates(item, vocabulary, options?)` and its input, options, candidate and span types. It reads bounded prefixes of `text`, `title`, `headings` and `path` and returns existing vocabulary labels with the key, stem or one-edit match that found them. Each half-open span uses UTF-16 offsets into the NFC form of its named field. Use the complete body text when verifying a proposal's quote.

### Tag suggestions

Both entries export `suggestTags(item, vocabulary, options?)` and the `TagProposal`, `TagSuggestion` and `TagSuggestionOptions` types. Pass the same item and vocabulary accepted by the extractor and optional `heldKeys` and `declinedKeys`. The suggester returns at most five verified proposals. Existing labels rank first. Pass `proposals` to supply labels and quotes in place of the candidates from `extractTagKeywords` and [`extractTagPhrases`](TAG_SUGGESTIONS.md#ranking-phrases). `TAG_ENGINE_REVISION` identifies the engine used to produce the fixture scores.

The library entry exports `modelTagProposer(call)`, `tagModelInput(item, vocabulary)`, `TagModelCall` and `TagModelProposer`. The [model proposer](TAG_SUGGESTIONS.md#proposing-tags-with-a-host-model) calls the host with a JSON input capped at 4,000 UTF-8 bytes and checks the returned labels and quotes before offering suggestions.

## Sources

A source is an id unique in the collection (`session:<id>`, `document:<id>`), a kind, a tenant, the access groups that may see it, an optional folder, tags and title, metadata copied onto every passage, and its passages.

`indexSource(source)` embeds the passages `batchSize` at a time (64 unless given), so a failed embedding leaves the stored source as it was, then deletes whatever the collection holds under the source's id and writes the passages `batchSize` at a time. The delete and the writes run under the store's lock on the source where it has one, in one transaction on `PostgresVectorStore`, so a plan applied while the passages were embedded is replaced whole. On a store without transactions a failed batch leaves the passages written before it; indexing the source again replaces them. A delete or a write the store reports as failed in its result (`failedCount` or `errors`), instead of throwing, fails the call as well, and so does an embedding function that answers a different number of vectors than the batch has passages, before that batch is written. A source with no tenant or no access group is refused. The index makes no collection: create it on the store first.

Every passage carries these metadata keys:

| Key | Value |
|---|---|
| `tenantId` | The source's tenant. |
| `aclGroups` | The groups that may see it. |
| `status` | `'active'`, the status `scopeToMetadataFilter` asks for unless told otherwise. |
| `sourceId` | The source's id. |
| `kind` | The source's kind. |
| `index` | The passage's number in the source, from 0. The passage's id is `<sourceId>#<index>`. |
| `folderId` | The folder, when the source has one. |
| `tags` | The source's tags, `[]` when it has none. |
| `title` | The title, when the source has one. |

The keys in this table come from the source's own fields: they win over the same keys in the source's `metadata` and in a passage's, and a `folderId` or `title` held only there is dropped, so a source indexed without a folder is in none. The source's `metadata` wins over a passage's own.

`setSourceScope(sourceId, { aclGroups, folderId, tags, title })` writes the keys it is given onto every passage of the source through the store's `updateMetadata` and answers how many passages changed. `folderId: null` takes the source out of its folder; an empty `aclGroups` is refused. `removeSource(sourceId)` and `removeTenant(tenantId)` delete by filter and answer the store's `deletedCount`: how many passages went on a store that counts a delete by filter, and the store's own value on one that does not (see [Stores](#stores)). A delete the store reports as failed throws.

### Indexing by content

`indexSource` embeds every passage of a source each time. `planSource` and `applySourcePlan` embed only the passages whose embedding input is new, and a change of access, folder, title or place embeds nothing:

```ts
const plan = await index.planSource(source, { embedding: { model: 'text-embedding-3-small', dimensions: 1536 }, inputs });
// inputs: the exact text the embedder is sent for each passage, in order, after your own redaction and cut
const made = plan.toEmbed.length === 0 ? [] : await embed([...plan.toEmbed]);
await index.applySourcePlan(plan, made); // inside your storage transaction, when other writes commit with it
// plan.counts: { embed, reuse, rewrite, remove }
const vectors = await index.passageVectors(ids, scope, { model: 'text-embedding-3-small', dimensions: 1536 });
```

Each passage's metadata gains `inputHash` (the SHA-256 of the model, a NUL, the dimensions, a NUL and the input), `textHash` (of the stored text), `embedModel` and `embedDimensions`. A passage takes the vector of a stored passage of the source with the same `inputHash`. When the text is the same too, the row is kept and its metadata is rewritten only where it differs; when only the input is the same (two texts that redact to one input), the row keeps its vector and its text and metadata are rewritten, so a lexical search never answers the old words. Every other passage gets a new row, `<sourceId>#<newId()>`, with a random UUID unless `newId` is given, so an id never comes from content; a `newId` that gives an id twice, the id of a stored row, or a suffix holding a `#` (which could make another source's id) throws. Stored rows no passage takes are removed. A plan trusts each row's `inputHash` and `textHash` to describe its vector and its text, as every row the index writes does, and reads neither the text nor the vector: a writer that replaces a row's text or vector under the same id through the store, keeping its old metadata, is not detected, so write a source through the index alone. A stored row without an `inputHash` (one `indexSource` wrote) counts as absent, so the first plan embeds every passage once, and another model or size embeds every passage again. `indexSource` drops `inputHash`, `textHash`, `embedModel` and `embedDimensions` from the metadata it is given, so its rows never carry them. With `dimensions` in its options the index refuses an embedding of any other size, so a new size needs a new collection. A new model of the same size re-embeds every passage of a source when the source is planned again; until every source is, a search compares the new model's query vector with rows of the old model, so a new model takes a new collection too, filled before searches move to it.

`applySourcePlan` takes the store's lock on the source (on Postgres `pg_advisory_xact_lock`, held to the end of the transaction, the caller's on a view from `withStorageTransaction`), reads the source's rows again, and throws `LibraryPlanStale`, writing nothing, when any row's id or metadata differs from what the plan was made from: plan the source again. Then it rewrites, removes and adds rows, in that order; a row nothing changed is not written. When the store rewrites fewer rows than the plan keeps, as a writer that does not take the lock can cause, it throws `LibraryPlanStale` before it removes or adds a row, and on Postgres the transaction undoes the rewrites. It throws when the vectors are not one per input of the plan's size, and when the plan was made by content and its own store cannot plan by content, since replacing the source whole would lose the rows the plan keeps. `removeSource` and `setSourceScope` take the same lock where the store has one, so they wait for a plan that is writing the source and a group revoked meanwhile stays revoked. `applySourcePlan` and `indexSource` also hold the source's tenant's lock in shared mode (on Postgres `pg_advisory_xact_lock_shared`), and `removeTenant` holds it exclusively through the store's `withTenantLock`: a tenant's removal waits for every plan and index of the tenant that is writing, a plan for a source the tenant has no rows of included, and none of them writes until the removal ends. A plan or an index that starts after the removal writes as asked, since the index cannot tell a removed tenant from a new one with the same id: stop a tenant's writes (end its account in your own records, and have your jobs check it) before `removeTenant`.

`passageVectors(ids, scope, embedding)` answers the stored vectors, by id, of the passages the scope may see that the model and size made. The store reads them with the scope, the model and the size in its own filter (on Postgres, in the statement, comparing JSON values, so a numeric tenant id never matches a text one), and the index checks each row again.

These need the store's optional `listSourcePassages`, `patchPassages` and `withSourceLock`, and `passageVectors` its `fetchVectors`; `PostgresVectorStore` and `InMemoryVectorStore` have them. On another store a plan embeds and writes every passage, replacing the source as `indexSource` does (its delete and its writes under one hold of the source's lock where the store has `withSourceLock`), and `passageVectors` answers nothing.

## Search

`search({ text, scope, mode, topK, kinds, folderId, folderIds, tags, sourceIds, anyOf, match, prefix, signal, vector })` answers passages, at most `topK` (10 unless given).

| `mode` | What runs | The store member it calls |
|---|---|---|
| `lexical` | The store's lexical index alone, with no embedding. | `lexicalSearch` |
| `hybrid` (the default) | One embedding of the query; the store fuses its dense and lexical legs. | `hybridSearch`, or `query` (the dense search alone) on a store without it |
| `dense` | One embedding of the query; the nearest passages. | `query` |

A search with `anyOf` calls the store's legs apart and ranks them itself: see [Several narrowings at once](#several-narrowings-at-once).

A `dense` or `hybrid` search asks the embedding function for one vector, the query's, and needs exactly one back: an answer of any other count, an empty list included, fails the search after that one call and before the store is asked anything, with the error `indexSource` throws for a miscounted batch (`LibraryIndex: the embedder answered a different number of vectors than texts.`). A search whose `signal` aborted while the query was embedded rejects with the signal's `reason` instead, whatever the embedding function answered.

`vector` is the text's embedding when the caller holds it already, made by the index's embedding model, such as a host that embeds a question once under its own cost reservation and then reads further with a larger `topK`: a `dense` or `hybrid` search, with `anyOf` too, sends nothing to the embedder and searches with it, and a `lexical` search reads no vector. It is refused, before the embedder or the store is asked anything, when it is empty, holds a value that is not a finite number (a missing place of a sparse array among them), or, with the index's `dimensions`, has another size.

`match` asks for any word of the query (`'any'`, the default) or every word (`'all'`), and `prefix` (false by default) lets a stored word match when it begins with a query word; both go to the lexical leg of a `lexical` or `hybrid` search.

`signal`, an `AbortSignal`, cancels a search. The index checks it when the search starts, right before and right after it embeds the query, and right before and after each call to the store; once it has aborted, the search starts no further call and rejects with the signal's `reason`. A search with `anyOf` therefore stops between its legs, a search whose embedding function ignores the signal asks the store nothing after the abort, and an answer the store gives after the abort is dropped. The embedding function receives the signal as its second argument, `embed([text], { signal })`, and an `embed` that forwards it to its request, as the example above does with `embedText`'s `abortSignal`, cancels a request in flight with the search, which then rejects with the embedding function's error (`embedText` rejects with the signal's reason). A search with `anyOf` hands the signal to its one embedding. Indexing, and a search with no signal, call `embed(texts)` with no second argument. The store's members take no signal, so a store call that has started runs to its end.

Every search names its scope, `{ tenantId, aclGroups }`. A scope with no tenant or no group is refused before the embedder or the store is asked. The filter the store receives keeps the passages of that tenant whose `aclGroups` hold at least one of the scope's groups and whose `status` is `active`. The narrowing options add to it, each joined to the others with "and": `kinds` keeps any of those kinds, `folderId` that folder, `folderIds` any of those folders, `tags` passages that hold every one of those tags, and `sourceIds` any of those sources. Given `folderId` and `folderIds` together, both apply. An empty `kinds` or `tags` narrows nothing; an empty `sourceIds` or `folderIds` finds nothing, as does a `folderId` that is not in `folderIds`, and the index answers these without asking the embedder or the store. The index then checks every passage the store answers against the same tenant, groups, status and narrowing, and drops any that fails them: a store whose filter drops or ignores a condition cannot widen a search, and on such a store a search can answer fewer than `topK` passages.

Each passage found has `id`, `sourceId`, `kind`, `index`, `text`, `score` (the store's, for the mode, read as a number; a hybrid search with `anyOf` on a store with `lexicalSearch` answers the index's fused score instead), `title` and `folderId` when the passage holds them, `tags`, and its whole `metadata`.

### Several narrowings at once

`anyOf` joins several narrowings with "or": a passage is found when any one of them holds. Each entry takes `kinds`, `folderId`, `folderIds`, `tags` and `sourceIds`, which replace the search's own options of the same name; the text, the scope and the other options are the search's for every entry. A person who chose two folders and one document as the sources of a search, and turned past sessions on, is searched as:

```typescript
const passages = await index.search({
  text: 'when does hiring open',
  scope: { tenantId: 'org1', aclGroups: ['acct:ann', 'org:org1'] },
  topK: 8,
  anyOf: [
    { kinds: ['document'], folderIds: ['folder:plans', 'folder:budget'] },
    { kinds: ['document'], sourceIds: ['document:d7'] },
    { kinds: ['session'] },
  ],
});
```

A choice is ranked as one search. A `dense` or `hybrid` choice embeds the text once, and that one embedding serves every entry. Each entry is searched under the scope leg by leg, the dense leg with the store's `query` and the lexical leg with its `lexicalSearch`; the store's `hybridSearch` is not called. A passage that two entries find is kept once. Each leg ranks its passages across every entry by their own score, the similarity to the text or the lexical rank of the text's words in the passage, and keeps as many as it asked of each entry: three times `topK` when a hybrid search runs both legs, `topK` otherwise. A hybrid search that runs both legs then fuses the two rankings once by reciprocal rank fusion, and each passage's `score` is `1/(60 + its dense rank) + 1/(60 + its lexical rank)`, a leg that did not rank it adding nothing; a search that runs one leg keeps the store's score. `PostgresVectorStore`'s own hybrid score is a rank among the passages one filter leaves (it ranks each leg within the filter, then fuses the ranks), so with each entry fused by itself, the best passage of one short document would rank level with the best passage of a large folder. Ranked as one search, a narrow entry's weak passage does not outrank a wide entry's stronger ones.

An empty `anyOf` finds nothing, as does one whose every entry finds nothing by its own narrowing (an empty `sourceIds` or `folderIds`, or a `folderId` outside its `folderIds`), without a call to the embedder or the store. On a store without `lexicalSearch`, which is every store in `@framers/agentos/cognition/rag` but `PostgresVectorStore`, a `hybrid` search with `anyOf` runs the dense leg alone, even on a store that has `hybridSearch`, and a `lexical` one throws. A choice of three entries asks the store at most six times.

## Grouped search

`searchGroups` is one search over item lists the caller hands, in named groups. A product that decides by its own rule which sources a person may open hands those sources group by group (sessions, documents, mail threads), and each group answers the count of its items that match, a ranked page of them, a cursor for the next page and whether anything was left out. It runs on the store's lexical index, embeds nothing, and reads no passage outside the scope and the items handed: not for a match, a count, a rank or a word to widen to.

```typescript
import type { LibraryGroupSearch } from '@framers/agentos/cognition/library';

// A list's fingerprint is the caller's: any text that changes whenever the list, a date or an item's passages change.
const sessionsFingerprint = 'sessions@41';
const documentsFingerprint = 'documents@7';

const search: LibraryGroupSearch = {
  text: 'budget revew',
  scope: { tenantId: 'org1', aclGroups: ['acct:ann', 'org:org1'] },
  groups: [
    {
      id: 'sessions',
      fingerprint: sessionsFingerprint,
      items: [
        { sourceId: 'session:s1', date: '2026-03-01T09:30:00.000Z' },
        { sourceId: 'session:s2', date: null },
      ],
      partKinds: ['summary', 'decisions'],
    },
    { id: 'documents', fingerprint: documentsFingerprint, items: [{ sourceId: 'document:d7', date: '2026-02-11T08:00:00.000Z' }] },
  ],
  profile: { fields: { title: 100, summary: 10, decisions: 10, turn: 1, text: 1 }, fallback: 'text' },
  typo: 'one-edit',
  pageSize: 20,
};

const { groups } = await index.searchGroups(search);
for (const group of groups) {
  console.log(group.id, group.total, group.hits.map((hit) => [hit.sourceId, hit.field, hit.matchKind, hit.passage.score]));
}

const [sessions] = groups;
if (sessions.cursor) {
  const later = await index.searchGroups({ ...search, cursor: sessions.cursor });
  if (later.groups[0].state === 'restart') {
    // The sessions' list changed between the two pages: search again from the first page.
  }
}
```

### What a search takes

| Option | Meaning |
|---|---|
| `text` | The query. Its words are read by `lexicalTokens`, each once, the first 32. With no word the search is a [listing](#a-listing-with-no-word). |
| `scope` | `{ tenantId, aclGroups }`, as in `search`: a scope with no tenant or no group is refused before the store is asked. |
| `groups` | One group or more: `{ id, items, fingerprint, partKinds? }`. `items` is the list the search may read, `{ sourceId, date }` each, a source listed once; `sourceId` holds no NUL, which a Postgres text cannot hold; `date` is an ISO 8601 instant with its zone, or `null`. The date names a day that exists from the year 1, an hour to 23, a minute and a second to 59 and a zone at most 14:59 from UTC, with at most six digits of a second, as Postgres keeps a timestamp to the microsecond ([PostgreSQL: date/time types](https://www.postgresql.org/docs/current/datatype-datetime.html)) and two instants finer than that would stand level. Any other date, `2026-02-30T00:00:00Z` or `2026-03-01T09:30:00.0000001Z`, is refused before the store is asked. `fingerprint` is any text that is not empty, the caller's name for the list as it stands. `partKinds` keeps the passages whose `partKind` metadata key is one of `transcript`, `summary`, `decisions`, `action_items` and `next_steps`; an empty list narrows nothing. |
| `profile` | How an item ranks: `{ fields, fallback, title? }` ([the rank](#the-rank)). |
| `order` | `'rank'` (the default) or `'date'` ([the order](#the-order-and-the-callers-dates)). |
| `typo` | `'one-edit'` or `'none'` (the default) ([one edit](#one-edit)). |
| `expansionMax` | The most stored words one edit away that a word is widened to: a whole number from 1 to 64, and 64 unless given. A search asking for more throws before the store is asked anything. |
| `pageSize` | The most hits a group answers on a page: a whole number, 1 or more. |
| `cursor` | A later page of one group ([pages](#pages-and-the-cursor)). |
| `signal` | Stops the search between the store's statements ([what is left out](#what-is-left-out)). |

Each group is searched on its own, one after another in the order handed: its count, its page and the stored words it is widened to are its own items' alone. A group whose `items` is empty answers a count of 0 and no hit, and the store is not asked: an empty list is empty, never unrestricted. The answer is `{ groups }`, one result a group in the order handed: `{ id, state, total, incomplete, cursor, hits, anyWord }`.

The store's statements keep the passages of the scope's tenant whose `aclGroups` hold at least one of the scope's groups, whose `status` is `active` and whose `sourceId` is one of the group's items, narrowed by `partKinds`. They compare these values as the index does, by type: a passage written past the index with the number 7 as its tenant, a group or its source id is not a passage of the text `"7"`, and is never matched, counted, ranked, widened to or listed. The index then checks each passage the store answers against the same scope, items and part kinds, and a search whose store answers a passage outside them throws: a count that holds what the scope does not is no answer.

### A match is an item's

An item is a source: the passages indexed under its `sourceId`. Each word is tested on every passage on its own, and an item matches when every word matches in at least one of its passages, the same passage or different ones. A session whose title passage is "Press" and one of whose turns holds "list" matches `press list`; two items never add up to one match. A word matches a stored word that is the same, that it begins, or, under `typo: 'one-edit'`, that is one edit away.

`total` counts the distinct items that match every word, whatever the page and the page size. `hits` holds a page of them, each as:

| Field | Value |
|---|---|
| `passage` | The item's passage that holds the most of the words, then the one of the strongest field, then the earliest, as `search` answers a passage; its `score` is the item's rank. |
| `sourceId`, `date` | The item, and the date the caller handed for it. |
| `field` | The passage's field as the rank read it, or the title's when only a title read from the metadata matched. |
| `matchKind` | `same`, `start` or `edit`: how the first word the passage holds matched, or the first the item holds when the passage holds none. |
| `marks`, `at` | Where the passage's text holds the words, `{ start, end }` in UTF-16 units, in order, and where the first begins, or -1 with none. |
| `partKind` | The passage's `partKind`, or `null`. |
| `anyWord` | `false` in `hits`. |

When a search of two words or more finds no item that holds them all, the first page's `anyWord` holds the items that hold some of them, in the same order, at most `pageSize`, each with `anyWord: true`. They are outside `total` and have no cursor. A word the store's text search configuration reads as no word, such as a stop word of `english`, is left out of the rule: the other words decide, and a search whose every word is one finds nothing.

The marks are placed by the word rule on the passage's text: every word of it that is a query word the passage holds, begins with one, or is one of the stored words that query word was widened to. Postgres cuts a text into words by its own parser and, under a configuration that stems, matches by stems, so a passage can match by a word that the word rule cuts otherwise (`e-mail`) or by a stem alone, and such a match carries no mark.

### The rank

The rank is explicit and reads no `ts_rank`. For each word, the best of its matches over the item's passages: the weight of the passage's field times 1 for the same word, 0.75 for a word it begins and 0.5 for a word one edit away. The item's rank is the sum over the words, in exact decimal arithmetic, and `passage.score` reads it as a number. A stronger field outranks a weaker one, and the kind of match orders within a field.

`profile.fields` gives each field's weight, a finite number above 0, read by a passage's `field` metadata key, which the caller writes when it indexes the source (`passages: [{ text: title, metadata: { field: 'title' } }, { text: summary, metadata: { field: 'summary', partKind: 'summary' } }]`). A passage with no `field`, or one `fields` does not name, takes the weight of `fallback`, which `fields` must name. With `title: 'metadata'` an item's title is read as well from its passages' `title` metadata key, the source's title that `indexSource` writes on every passage, and ranks as the field `title` (at the weight of `fallback` when `fields` names no `title`): a source indexed with a title and no title passage, such as a mail thread whose subject is its title, then ranks its title above its text, and a word of the title is widened as any other. An item that matched by that title alone is shown by its first passage, with nothing marked and `field: 'title'`.

### The order and the caller's dates

Under `order: 'rank'` a group's items stand by rank, the highest first. Under `order: 'date'` they stand by the dates the caller handed, the newest first, items of one instant by rank, and an item with no date after every dated one, in rank order. Items still level stand in the byte order of their source ids, so the order is complete and a page never depends on the store's row order. Two dates that name one instant in two zones are level. No date is read from a passage: the dates, and any bound on them, are the caller's, which hands the items inside the bound.

### One edit

With `typo: 'one-edit'` each word of four letters or more is widened to the stored words, of four letters or more, that are one edit away: a letter added, dropped or changed, or two side by side swapped, by `withinOneEdit`. The stored words are read from the passages the search admits and no other, so a word that only another tenant's, another group's or an unshared passage holds is never matched and never takes a place of the limit. On `PostgresVectorStore` they come from `ts_stat` over those passages' `tsv` column ([PostgreSQL: gathering document statistics](https://www.postgresql.org/docs/current/textsearch-features.html#TEXTSEARCH-STATISTICS)): every stored word within one letter of the query word's length, the word held by the most passages first, read 1,000 at a time and held to one edit in process, with no limit before that check, so frequent words of the right length never crowd out the one that is one edit away. The first `expansionMax` that pass are kept for each word, 64 at most, and only while the statement's one tsquery holds them beside the search's own words: each kept word at most 2046 bytes of UTF-8, and the kept words with the search's words, each query word counted twice (as itself and as a prefix) and every word with one byte more, at most 1,048,575 bytes, as Postgres refuses a joined tsquery past that ("tsquery is too large", [commit 84b6a7a061](https://github.com/postgres/postgres/commit/84b6a7a061)). A word with more, or with a stored word left out for room, marks its group `incomplete`, and the hits then match the ones kept. The cap of 64 holds the tsquery's length as well as its bytes: the store joins every word's stored words into it one `|` after another, and Postgres reads, joins and matches a tsquery by recursion over its tree (`findoprnd_recurse`, `QT2QTN` and `TS_execute_recurse` in [its `utils/adt`](https://github.com/postgres/postgres/tree/REL_16_STABLE/src/backend/utils/adt)), each step held to `max_stack_depth` (2 MB by default, [PostgreSQL: resource consumption](https://www.postgresql.org/docs/current/runtime-config-resource.html)). At 32 words and 64 stored words a word, a tsquery holds at most 2,112 words, which CI runs on Postgres at the most bytes the room admits. `expansionMax` bounds the stored words kept, not the stored words read: a first page with the rule reads every stored word of those lengths that the group's admitted passages hold, so its cost grows with the group's passages and their vocabulary ([the figures](#measured-in-ci)).

### Pages and the cursor

A group with more items than the page answers a `cursor`, and the same search with that cursor answers the next page of that group alone. A cursor is opaque. It is bound to the words, the order, the profile, the part kinds, the typo rule, the expansion limit and the group, and it carries the stored words the first page found, so a later page matches the same words and reads none again. The page size is not part of it: a later page may ask for more or fewer.

A cursor also keeps the fingerprint of the list its page was made under, and the scope it was read under. A later page whose group carries another fingerprint, or that is asked under another tenant or other access groups, answers `{ state: 'restart', total: 0, hits: [], cursor: null }` and reads nothing: what the search may read changed between the pages, and the caller searches again from the first one. The same groups handed in another order are the same scope. The index compares fingerprints and never computes one, so the fingerprint must change whenever the list, an item's date or what the index holds for an item changes; under one fingerprint and one scope, every item is listed once across the pages and none is skipped.

`searchGroups` throws a `LibraryCursorError` for a cursor it refuses: a text the index did not make, a cursor of a group the search does not hand, one made under other words, another order, profile, `partKinds`, typo rule or expansion limit, one that carries a stored word no word of the search reaches as the store draws one (each carried word is held again to being one edit from its query word, neither that word nor a word it begins, which match as such and are never carried, and each once), so a cursor never adds a word to a search, one that carries more stored words for a word than the expansion limit (64 at most), one that carries more than one tsquery holds beside the search's own words (a stored word of more than 2046 bytes of UTF-8, or stored words that with the search's words come to more than a mebibyte, by `MAXSTRLEN` and `MAXSTRPOS` in [Postgres's `ts_type.h`](https://github.com/postgres/postgres/blob/REL_16_STABLE/src/include/tsearch/ts_type.h); a word of 2047 bytes is refused too, as Postgres releases before [commit 1fc1b82b2f](https://github.com/postgres/postgres/commit/1fc1b82b2f) will not read one in a tsquery), and one whose key names no place in the order: a rank with more digits than a numeric holds (131072 before the point, leading zeros aside, and 16383 after it, by [PostgreSQL: numeric types](https://www.postgresql.org/docs/16/datatype-numeric.html)), a date that is not an instant as an item's must be, or a source id holding NUL. Each is refused before any statement runs, so an edited cursor never surfaces as a database error. Any value but a cursor's text is refused the same way: the `null` a group answers after its last page is not read as a first page, which would start a pager over.

A cursor is not signed, and the index holds no secret to sign one with. A caller that edits its own cursor can move where its next page starts or drop stored words the first page found, and so lose items from its own later pages; it reads nothing a first page of the same search under the same scope and items would not read. A product that must hold a person to the pages it served keeps the cursor on its side or signs it there.

### A listing with no word

With no word in `text`, a group lists every item that holds a passage, a passage of one of `partKinds` where it names any: counted in `total`, paged by the cursor, in the date order under either `order`, since no match ranks them. Each hit is the item's first such passage, with nothing marked, `matchKind: 'none'` and a `score` of 0.

### What is left out

`incomplete` is true for a group when a word had more stored words one edit away than `expansionMax`, or than the store's query has room for, on the page that read them and on every page after it, or when `signal` stopped the search. The index checks the signal before each group and the store checks it between its statements; once it has aborted, the store is asked nothing more, the group being read and every group after it answer `incomplete: true` with no hit, and a statement that had started runs to its end with its answer dropped. A group with no item is complete either way. A grouped search does not reject on its signal.

### What a store needs

`searchGroups` calls the store's optional `lexicalGroupSearch`, one call a group, and throws `LibraryIndex: the store has no lexicalGroupSearch.` without it. A store of your own serves a grouped search by implementing that member; its options and its answer are `LexicalGroupSearchOptions` and `LexicalGroupSearchResult`, exported from `@framers/agentos/cognition/rag`. The stored words a store answers in `expansion` on a first page are what the cursor carries, and the index holds them to the rule the store must keep when a later page hands them back; a later page's store echoes the `expansion` it was handed, and that page's cursor carries the lists the index handed, never the store's answer, so a store answering other lists there drops no item from the pages after it. The rule: one list a word, on a first page empty for a word under `oneEdit.minLength` letters and for every word without `oneEdit`; each stored word one edit from its word, of `oneEdit.minLength` letters or more, never the word itself or a word that begins with it; each once, at most `oneEdit.max` (64 at most) a word; each at most 2046 bytes of UTF-8 and all of them within the room beside the query's words. A store that leaves a word out for room or past `max` answers `incomplete`. A store answering `[['budgets', 'budgte']]` for `budget` on a first page has its own next page's cursor refused, as `budgets` begins with the word. `PostgresVectorStore` has it; the store reads the metadata keys `sourceId`, `field`, `partKind`, `title` and `index`. For each group it runs the read of the stored words (first page, `typo: 'one-edit'`) in a transaction, then one statement that answers the count, the page, the any-word items and each item's passage together, so they describe one state of the table. Every value reaches Postgres as a parameter; the query `ts_stat` takes as text is built by Postgres's own `format()` with `%I` and `%L` ([PostgreSQL: format](https://www.postgresql.org/docs/current/functions-string.html#FUNCTIONS-STRING-FORMAT)). The statements select by `metadata_json->>'sourceId'`, which the store's GIN index on `metadata_json` does not serve: on a large collection, an index of your own on that expression keeps them from reading every row.

The types (`LibraryGroupSearch`, `LibraryGroup`, `LibraryGroupItem`, `LibraryPartKind`, `LibraryRankProfile`, `LibraryGroupAnswer`, `LibraryGroupResult`, `LibraryGroupHit`) are exported from `@framers/agentos/cognition/library` and, as types alone, from its [browser entry](#on-a-device); `LibraryCursorError` is exported from `@framers/agentos/cognition/library`.

### Measured in CI

The suite `LibraryIndex.groups.postgres.test.ts` measures the search on a seeded table: 10,000 passages of twelve words each, from a vocabulary of 2,000 words, in 9,880 items across fifty groups, beside the few hundred passages of its other cases. It runs on GitHub's hosted runner against the `pgvector/pgvector:pg16` service of the "Test & Lint" job and prints its figures. In [run 42750762488](https://github.com/framerslab/agentos/actions/runs/42750762488):

| Search | Time | Statements | Stored words read |
|---|---|---|---|
| A group of 1,000 items, one word with `typo: 'one-edit'`, the first page of ten | 29.5 ms | 8 | 2,000, in 16.5 ms |
| The same search, the second page | 10.3 ms | 1 | none |
| A group of 1,000 items, no word, the first page of twenty | 9.6 ms | 1 | none |
| A group of 5,000 items, one word with `typo: 'one-edit'`, the first page of ten | 78.7 ms | 8 | 2,001, in 48.4 ms |
| The same search, the second page | 25.2 ms | 1 | none |
| A group of 5,000 items, no word, the first page of twenty | 57.4 ms | 1 | none |
| The fifty groups in one search, one word with `typo: 'one-edit'`, five a page | 624.5 ms | 305 | 49,531, in 294.3 ms |

The eight statements of a first page with the typo rule are the transaction's `BEGIN` and `COMMIT`, the `DECLARE` of the cursor over the stored words, three `FETCH` from it and its `CLOSE`, and the search's one statement. These are one run's figures on a small table, the client and the database on one machine. They show how the work grows with a group's size and with the number of groups, and say nothing of a production table's speed. The first page of a search with the typo rule pays for the read of the stored words, a statement over the group's passages inside a transaction; a later page, and a search without the rule, runs one statement.

## Stores

The index asks the store's own filter for the scope and the narrowing, checks what the store answers, and replaces and removes sources with `delete` by `DeleteOptions.filter`. A store serves it fully when it honours these `MetadataFilter` rules:

- a plain value and `$eq` (`tenantId`, `folderId`, and the `sourceId` or `tenantId` of a removal);
- `$in`, which on an array field keeps a passage whose field holds at least one of the values (the scope's `aclGroups`), and on a plain field one whose value is among them (`status`, `kinds`, `folderIds`, `sourceIds`);
- `$all` on an array field, which keeps a passage whose field holds every value (`tags`);
- `delete` by `DeleteOptions.filter`, answering how many passages went.

`PostgresVectorStore`, `InMemoryVectorStore` and `SqlVectorStore` honour these rules for the index's fields. Native Postgres searches and deletes compare a plain value with the whole field as text. Use `$in` for list membership. In string `$contains`, `_` and `%` are wildcards and can widen a delete.

A filter value of `undefined` matches nothing locally. Pinecone rejects it, as do Qdrant searches and deletes. A delete by `{ tags: { $all: [] } }` alone removes every passage with a tag list, even an empty one. Qdrant and Pinecone remove none.

| Store | Limit | Effect on the index |
|---|---|---|
| `HnswlibVectorStore` | It applies all the rules but checks only the nearest `3 * topK` candidates. | A filtered search can return fewer than `topK` passages. |
| `Neo4jVectorStore` | It applies all the rules but checks only the nearest `3 * topK` candidates per dense search. In hybrid search it also checks the best `3 * lexicalTopK` full-text hits. | A filtered search can return fewer than `topK` passages. |
| `PineconeVectorStore` | Lists hold text. `$contains` and a single value in `$all` also match an equal text field. An empty `$in` matches nothing. An empty `$nin` or `$all` requires the field when another condition stands beside it, and is left out otherwise. | Store tags as lists. `removeSource` and `removeTenant` return -1. |
| `QdrantVectorStore` | Searches let missing fields pass `$ne` and `$nin`, count empty lists as absent and can match a scalar for one required tag. Scans check rows locally. Only plain values and `$in` can delete directly. | `removeSource` and `removeTenant` return 0 even when they remove passages. [Other deletes](../memory/RAG_MEMORY_CONFIGURATION.md#qdrant-provider-remote-or-self-hosted) check ids and filter together. |

For [datetime ranges](https://qdrant.tech/documentation/search/filtering/), Qdrant 1.8.0 or later compares instants. The local scan compares text. Write dates and bounds in UTC using the same format and precision.

- `PostgresVectorStore` has every member the index calls, the optional ones included: `lexicalSearch`, `hybridSearch` with `match` and `prefix`, `lexicalGroupSearch`, `updateMetadata`, `delete` by filter, and `listSourcePassages`, `patchPassages`, `fetchVectors`, `withSourceLock` and `withTenantLock` for [indexing by content](#indexing-by-content). Its options, its text search configuration and its filter rules are in [Postgres + pgvector Backend](../memory/POSTGRES_BACKEND.md). `listSourcePassages` finds a source's rows by a containment, `metadata_json @> jsonb_build_object('sourceId', $1)`, which the store's GIN index on `metadata_json` serves, so a plan reads only that source's rows. `removeSource`, `removeTenant` and `setSourceScope` filter on `metadata_json->>'sourceId'` or `metadata_json->>'tenantId'`, which that index does not serve: without an index of your own on that expression, each reads every row of the collection.
- `InMemoryVectorStore` honours `delete` by filter and runs `dense` and `hybrid` searches, the latter as its dense search. It has no `lexicalSearch`, no `lexicalGroupSearch` and no `updateMetadata`, so a `lexical` search, `searchGroups` or `setSourceScope` throws on it. It has `listSourcePassages`, `patchPassages`, `fetchVectors`, `withSourceLock` and `withTenantLock` (locks in the process, with no transaction; a tenant's lock has no shared mode, so one tenant's plans write one at a time), so it plans by content.

## A transcript's passages

`chunkTurns(turns, { maxChars, overlapTurns })` cuts a transcript's turns, in order, into passages of consecutive turns joined by one line feed. A turn is never cut: a passage holds at most `maxChars` characters (1,200 unless given), unless one turn alone is longer, which then has a passage of its own. Each next passage opens with up to `overlapTurns` turns (1 unless given) from the end of the passage before, never its first turn, and keeps only as many of them as fit within `maxChars` together with the next new turn. Every passage after the first therefore holds at least one turn the passage before did not, and the last passage is the one that holds the last turn. Turns that are empty or white space alone are left out.

Each passage has `index` (from 0), `text`, `firstSeq`, `lastSeq`, `itemIds`, `startMs` (the first turn's start) and `endMs` (the last turn's end), `null` when not known, and `turns`: each turn's `seq`, `itemId`, and its `start` and `end` in `text`. A quote that lies inside one turn's place in a passage is a verbatim span of that turn.

## Words and snippets

`lexicalTokens(text)` answers a text's words: the text read in NFC and in lower case, each word a letter or a digit followed by letters, digits and combining marks, in order, in any script, nothing stemmed. `lexicalTokens("Q3's budget: 1,200 units")` is `['q3', 's', 'budget', '1', '200', 'units']`. A mark stays inside its word, so an accent written as a combining mark or a Devanagari vowel sign does not split one, and a text reads the same words composed or decomposed: `lexicalTokens('Re\u0301sume\u0301')` is `['résumé']`, as `lexicalTokens('Résumé')` is. A mark with no letter or digit before it starts no word. `PostgresVectorStore` builds its lexical query from runs of letters and digits in lower case; on a text in NFC that holds no combining mark once in lower case, as precomposed Latin, Greek and Cyrillic, Chinese and Japanese are written, it reads the same words. A capital I with a dot (U+0130) is the exception: lower case turns it into an i and a combining dot, which the word rule keeps in its word and the store's runs split at.

`snippetAround(text, words, { before, after })` finds the first word of `text`, by the same rule, that begins with one of `words`, each word and query word compared in NFC and in lower case, and answers `{ at, text }`. `at` is where that word starts in the text as given, or -1 when no word matches. `text` is the snippet in whole words, with white space collapsed: it runs from just after the last white space (a space, a tab or a line break, such as the one between two turns of a passage) at or before `before` characters (80 unless given) ahead of the word, or from the text's start, to the first white space at or after `after` characters (120 unless given) past the word's start, or to the text's end. A text with no white space, as Chinese and Japanese are written, comes back whole. With no match, the snippet is the text's start.

`stemWord(word)` and `isUnspacedScript(word)` are the word module's two rules for matching words, from `@framers/agentos/cognition/library/tokens`. `stemWord` drops a word's ending: `-ing` past five letters, `-ed` and `-es` past four, `-s` past three unless the word ends in `-ss`, letters counted as code points and the endings matched as written, so a word is passed in lower case, as the word rule reads it. It joins `plans` with `plan`, `boxes` with `box` and `glasses` with `glass`, and keeps `university` and `universe` apart, which the Porter algorithm stems alike. Its limits are the rule's: `planning` and `planned` share the stem `plann`, which `plan` does not; `planes` joins `plan`; `cities` and `city` stay apart. `isUnspacedScript` answers whether a word holds a character of a script written without spaces between words: Thai, the kana, the CJK ideographs and Hangul, each read by its Unicode Script property, with the kana's and the ideographs' letters and marks that the property files under Common or Inherited named beside it (the prolonged sound mark and its half-width form, the voiced and semi-voiced marks, the vertical repeat marks, the ideographic tone marks, 〆 and 〼). So the half-width kana, the prolonged sound mark, the compatibility and the supplementary ideographs, the jamo and a number in Thai digits all count, every character of a kana word on its own, and a word of Latin, Devanagari or Arabic letters does not, whatever combining mark or modifier letter it holds: `lʼhomme` reads as spaced. Whole words of an unspaced script cannot be compared and one edit says nothing, so a caller matches them as substrings instead. Lao, Khmer, Burmese and Tibetan are also written without spaces and are not named: a word of one reads as spaced. The ideographic numerals written in the Common script (the parenthesized and circled numbers) are not named either: a number is neither script.

`foldText(text)` folds a text for matching and maps the folded text back to the source. Each character is decomposed (NFD), its combining marks are dropped and a curly apostrophe (U+2019) is made straight, then the whole is lower-cased, so a capital sigma takes its final form by its neighbours, as `toLowerCase` gives it: `foldText('Résumé').text` is `'resume'` and `foldText('ΟΔΟΣ').text` is `'οδος'`. It answers `{ text, map }`, where `map` holds, for each UTF-16 unit of `text`, the half-open interval `[start, end)` of the source it came from. The units one character yields share its interval (a Hangul syllable's three jamo, the two units of a character beyond the Basic Multilingual Plane), and a mark dropped after a character widens that character's interval over it: `foldText('Re\u0301sume\u0301').map[1]` is `[1, 3]`. The fold changes a text's length, so a match found in the folded text is placed in the source through `map`, never by its offsets in the folded text. `countWords(text)` counts the segments `Intl.Segmenter` cuts at the `word` granularity and marks word-like, so `countWords('Q3 revenue was 1.2M, up 18 percent.')` is 7, with `don't` and `1.2M` one word each and punctuation none. Chinese and Japanese are cut by a dictionary, so two runtimes can differ by a word or two on such a text. Where the runtime has no `Intl.Segmenter`, it counts the runs between white space. Both are exported from `@framers/agentos/cognition/library` and from its browser entry, `@framers/agentos/cognition/library/browser`.

## Results from private sources

```typescript
import { canDeliverSourceDerivation, createSourceDerivation } from '@framers/agentos/cognition/library';

const read = {
  tenantId: 'tenant-1',
  ownerId: 'account-1',
  connectionId: 'connection-1',
  generation: 4,
  sourceId: 'source-1',
  messageIds: ['message-7', 'message-9'],
  version: 'v-2f6c',
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
};

// The answer's record: one entry for every private input, quoted in the answer or not.
const answer = createSourceDerivation([read]);

// At delivery, against the sources' state read in the same transaction that delivers.
const current = [{ ...read, connected: true, paused: false, searchAskEnabled: true, liveEnabled: false }];
const deliverable = canDeliverSourceDerivation(
  answer,
  { tenantId: 'tenant-1', ownerId: 'account-1', surface: 'ask', liveOptIn: false },
  current,
  Date.now(),
);
// true; with surface 'share', or once the source is paused, removed or expired, false
```

A result made from private sources, such as an answer drawn from the documents of a connected account, keeps a record of every source version it was made from, and goes only to its owner's private use while each of those sources is unchanged and unexpired.

`createSourceDerivation(dependencies)` makes the record. Each dependency names a tenant, an owner, a connection and its `generation`, a source, the `messageIds` of the source that the result used, the source's `version` and `expiresAt`, when the source's copy expires. Identifiers are opaque keys, never display text; `generation` and `expiresAt` are nonnegative safe integers, `expiresAt` in UTC epoch milliseconds. Pass one dependency for every private input of the result, whether or not the result quotes it. Dependencies on the same tenant, owner, connection and source are merged into one: their message ids are joined and sorted, and the earlier expiry is kept. The record is `{ tenantId, ownerId, visibility: 'personal', expiresAt, dependencies }`. Its `expiresAt` is the earliest of its dependencies', its dependencies are in a fixed order, sorted by the JSON text of each one's `[tenantId, ownerId, connectionId, sourceId]` compared by UTF-16 code units, and the record, each dependency and each list of message ids are frozen copies, which later changes to the arrays passed in do not reach. It throws a `RangeError` with the message `invalid_source_dependency` for an empty list; a dependency with an empty identifier, version or message id, no message ids, or a `generation` or `expiresAt` that is not a nonnegative safe integer; dependencies of more than one tenant or owner; and two dependencies on one source with different generations or versions.

`canDeliverSourceDerivation(derivation, context, current, now)` answers whether the record's result may be delivered at `now`, in UTC epoch milliseconds. `context` names the receiver's `tenantId` and `ownerId`, the destination `surface`, and `liveOptIn`, whether the receiving live session chose these sources. `current` holds each source's state now: a dependency's fields with `connected`, `paused`, `searchAskEnabled` and `liveEnabled`. It answers true only when all of these hold:

- the receiver is the record's tenant and owner;
- the surface is `search` or `ask`, or `live` with `liveOptIn` true. `team`, `guest`, `share`, `export` and `outbound` refuse the whole result, however little of it a private source made;
- `now` is before the record's expiry and before each dependency's, and the record's expiry is the earliest of its dependencies';
- each dependency has one row in `current`, matched by tenant, owner, connection and source, and that row is connected, not paused and unexpired, holds the dependency's generation, version and every one of its message ids, and has the surface's switch on: `liveEnabled` for `live`, `searchAskEnabled` for `search` and `ask`.

A record, row or dependency with a malformed field, a source given twice in `current` or in the record, a dependency of another tenant or owner than the record's, a record with no dependencies and a `now` that is not a nonnegative safe integer each answer false. Where a check meets a `null` or `undefined` record, context, row or dependency, a record whose `dependencies` is missing or cannot be iterated, or a `current` that cannot be iterated, it throws a `TypeError` instead; either way nothing is delivered. A source read again with a later expiry does not extend a record made before: the record keeps its own expiry.

`canDeliverSourceDerivation` reads no database and takes no lock. Read `current` in the transaction that commits or delivers the result, serialized with disconnection, pausing, removal, expiry and changes to the switches: a check against rows read earlier can deliver a result whose source is gone. `SqlSourceDerivationStore`, below, does this on PostgreSQL.

## Stored results and deletion fences

```typescript
import { createPostgresAdapter } from '@framers/sql-storage-adapter';
import {
  SqlSourceDerivationStore,
  createSourceDerivation,
  sourceDerivationSchema,
} from '@framers/agentos/cognition/library';

const db = createPostgresAdapter({ connectionString: process.env.DATABASE_URL });
await db.open();
// Once, from your migration: the store never creates its tables.
for (const statement of sourceDerivationSchema()) await db.exec(statement);

// Your own functions, each working on the transaction it is given.
const store = new SqlSourceDerivationStore(db, {
  bindings: {
    readCurrent: (tx, derivation) => readSourceStates(tx, derivation),
    purgeResults: (tx, owner, resultIds) => deleteSavedCopies(tx, owner, resultIds),
    purgeSources: (tx, owner, affected) => deleteSourceContent(tx, owner, affected),
  },
});

const owner = { tenantId: 'tenant-1', ownerId: 'account-1' };
await store.activateOwner(owner, (tx) => accountIsActive(tx, owner));

const ticket = await store.capture(owner); // before the model call
const text = await answer(question, passages); // outside the store
const context = { ...owner, surface: 'ask', liveOptIn: false } as const;
if (ticket && await store.commit(ticket, 'answer-1', createSourceDerivation(reads), text, context)) {
  await store.deliver('answer-1', context, (payload) => {
    outbox.push(payload);
    return true;
  });
}

// Disconnecting a connection: the fence first, then the purge.
await store.blockOwner(owner, (tx) => markDisconnecting(tx, owner));
await store.invalidate(owner, { kind: 'connection', connectionId: 'connection-1' }, (tx) => markDisconnected(tx, owner));
```

`SqlSourceDerivationStore` keeps results made from private sources in PostgreSQL, with the sources each one depends on, and serializes committing and delivering them with the removal of those sources. It takes a PostgreSQL `StorageAdapter` with transactions; any other adapter throws `derivations_require_postgres_transactions`. `sourceDerivationSchema(prefix)` answers the statements that create its tables, which your migration runs: the store never does. The prefix is `agentos_source_derivation` unless given, and is a lower-case letter followed by at most 39 lower-case letters, digits or underscores; another throws `invalid_derivation_table_prefix`. Give the store the same prefix as `tablePrefix`, and `clock` when its time is not `Date.now`.

Each call that reads or writes an owner's state runs in a transaction of its own that first locks the owner's row, so one owner's commits, deliveries, removals and expiry run one at a time, and different owners run independently but for one shared row, locked last and briefly, while a deletion record is written. A store made on a transaction view, the adapter a `transaction` callback receives, runs each call inside that caller's transaction instead, since the view's own `transaction` runs a callback in the transaction it belongs to: the owner's row, and after a deletion record the shared row, stay locked until the caller commits or rolls back, and the caller's rollback undoes the call. The three bindings run inside that transaction and must work only on the adapter they are given:

- `readCurrent(tx, derivation)` answers the current state of the derivation's sources, read now from your own rows: generation, version, held message ids, expiry, `connected`, `paused` and the two use switches. It leaves out a source that is gone, and answers none for an account you are deleting. An answer from a cache defeats the fence.
- `purgeResults(tx, owner, resultIds)` deletes every copy you hold of those results, such as a saved mark or a summary, whole.
- `purgeSources(tx, owner, affected)` deletes the source content in the affected scope: text, metadata, passages and vectors.

Reads from a provider, parsing, embedding, model calls and revocation never run inside a binding or a callback the store runs.

An owner starts inactive and is active once `activateOwner(owner, authorize)` runs `authorize` in the transaction and it answers true; check there that the account is active and has no deletion pending. Each owner has an epoch: activating an inactive owner, `blockOwner`, an applied `invalidate` and a replayed deletion each advance it.

- `capture(owner)` answers a ticket holding the current epoch, or null while the owner is inactive. Capture it before the work outside the store begins.
- `commit(ticket, id, derivation, payload, context)` stores the whole result and its dependencies only while the owner is active at the ticket's epoch, `context` and the record name the ticket's tenant and owner, the record is personal with the earliest expiry of its dependencies, and `canDeliverSourceDerivation` allows it for `context` against what `readCurrent` reads in the same transaction. It answers whether it stored the result: an id the owner already holds and a payload longer than 1,048,576 UTF-16 code units answer false.
- `deliver(id, context, enqueue)` reads the stored result and its sources' state under the lock and, while the owner is active and `canDeliverSourceDerivation` allows `context`, calls `enqueue(payload)` before the lock is released. `enqueue` hands the payload on at once and answers a boolean: any other answer throws `source_delivery_must_be_synchronous`, and when `enqueue` throws, `deliver` rejects with its error. `deliver` answers what `enqueue` answered, or false, and never returns the payload. Each separately generated part of an answer is committed and delivered on its own.
- `apply(ticket, work)` runs short storage work in the transaction while the owner is active at the ticket's epoch, and answers `{ kind: 'applied', value, ticket }`; otherwise it answers `{ kind: 'stale' }` without calling `work`. It is for installing first content and job records, not for changing content results depend on.
- `invalidate(owner, affected, mutate, { expected, disableOwner })` advances the epoch, deletes every whole result that depends on the affected owner, connection or source (with your copies, through `purgeResults`) and the source content (through `purgeSources`), runs `mutate`, and writes a deletion record, all in one transaction: a binding or `mutate` that throws undoes all of it. With `expected`, it changes nothing and answers `stale` unless the owner is active at that ticket's epoch. `disableOwner` leaves the owner inactive and needs `{ kind: 'owner' }`. Replacing or removing a source's content goes through `invalidate`, so results made from the old content go with it.
- `blockOwner(owner, mutate)` makes the owner inactive with a new epoch, runs `mutate` and writes an owner-wide deletion record. Commit it before a purge: if the purge then fails, nothing of the owner's is committed or delivered until `activateOwner` succeeds again. After a purge of one connection, `activateOwner` makes the owner's other sources deliverable again.
- `expireResults(owner, limit)` removes at most `limit` expired results (1 to 1,000, 100 unless given), earliest first, with your copies, and answers how many it removed. A result is never delivered past its expiry, whether this runs or not.

A deletion record holds its sequence and id, the owner, the affected scope's kind and opaque keys, the epoch it set, when it was written and whether it left the owner inactive: never a result, a payload, a message id or any other property of the scope object passed to `invalidate` or `replayTombstones`. `readTombstones(afterSequence, limit)` pages through the records in the order they committed, after `afterSequence` (0 for the first page), at most `limit` at a time (1 to 1,000, 100 unless given). It reads every owner's records, for an operator's recovery: never hand it to an account's session. After a database is restored, `replayTombstones(records)` with every record newer than the backup makes each affected owner inactive and purges all of that owner's results and source content, whatever the record's scope; replaying the same records again is harmless, and the owner needs `activateOwner` again. The records live in the same database as the results, so a backup holds only the records older than itself: keep a copy of them outside it to replay from.

## On a device

```typescript
import { LexicalIndex, chunkTurns, lexicalTokens } from '@framers/agentos/cognition/library/browser';

const turns = [
  { seq: 1, itemId: 'item_1', text: 'The chapters on the budget review come first.' },
  { seq: 2, itemId: 'item_2', text: 'Hiring opens in May.' },
];

const index = new LexicalIndex({ tokenize: lexicalTokens });
for (const chunk of chunkTurns(turns)) {
  index.addDocument(`session:s1#${chunk.index}`, chunk.text, { firstSeq: chunk.firstSeq });
}

const [hit] = index.search('chap budg', 10, { prefix: true, match: 'all' });
// hit.id === 'session:s1#0'

const saved = JSON.stringify(index.toJSON());
const restored = LexicalIndex.fromJSON(JSON.parse(saved), { tokenize: lexicalTokens });
restored.search('hiring', 5); // the same passage
```

`LexicalIndex` is the BM25 engine with no import, so a page can hold a search index of its own. It reads text with the tokenizer it is given; with `lexicalTokens` it reads words by the rule of [Words and snippets](#words-and-snippets). Its scores are BM25 with `k1` 1.2 and `b` 0.75 unless given. Adding a document under an id the index holds replaces it, `removeDocument(id)` answers whether the id was there, and `getStats()` answers `documentCount`, `termCount` and `avgDocLength`. A hit is `{ id, score, metadata }`: the index keeps no text, so the page keeps its passages' texts and places a snippet with `snippetAround`.

`search(query, topK, { match, prefix })` answers at most `topK` documents (10 unless given), highest score first:

- `match: 'any'` (the default) ranks every document that holds at least one of the query's words; `match: 'all'` keeps only the documents that hold every one of them.
- `prefix: true` lets a stored word match when it begins with a query word, so `chapter` finds `chapters`. When several stored words begin with one query word, a document scores by the best of them for that word. With `prefix` left out, a word matches only itself.

`toJSON()` answers the index as plain JSON, version 1: `k1`, `b`, each document's id, its length in tokens and its metadata, and each term's postings. `LexicalIndex.fromJSON(json, { tokenize })` restores it. A saved index holds terms, not texts, so give it the tokenizer it was made with. `lexicalTokens` reads a text in NFC and keeps a combining mark inside its word from 0.13.143 on, where it used to read the text as given and end a word at a mark. An index that an earlier version saved with it can hold other words than the rule reads now in a text that holds a combining mark once in lower case (an accent written as a letter and a mark, a Devanagari vowel sign, a capital I with a dot) or that NFC changes, such as the pieces between the marks, and a search for the words the rule reads now does not find that text by them. Build such an index again from its texts. A saved index of another version throws, and so does one that `toJSON()` could not have written, with an error that names what is wrong: a part out of shape or with more parts than `toJSON()` writes, an empty id, an id, a term or a position given twice, a term with no postings, a count under 1, or a document whose counts over all terms do not add up to its length. Metadata is saved as given, so keep it to values JSON can hold.

`BM25Index`, in `@framers/agentos/cognition/rag`, is a `LexicalIndex` with AgentOS's tokenizer: `tokenize` when its options give one, else its `pipeline`, else the built-in tokenizer, which reads its stop words on first use. It is saved with `toJSON()` and restored with `BM25Index.fromJSON(json, config)`, which takes `k1` and `b` from the saved index and the tokenizer from `config`. Its module reaches `node:module`, which loads `natural`, so a page imports `LexicalIndex` instead.

`@framers/agentos/cognition/library/browser` is the entry a page imports. It exports `LexicalIndex`, `FuzzyIndex`, `withinOneEdit`, `lexicalTokens`, `snippetAround`, `countWords`, `foldText` and `chunkTurns`, with the types `LexicalIndexConfig`, `LexicalIndexJSON`, `LexicalSearchOptions`, `BM25Result`, `BM25Stats`, `FuzzyIndexConfig`, `FuzzyIndexJSON`, `FuzzySearchOptions`, `FuzzyDocument`, `FuzzyHit`, `FuzzyToken`, `FuzzyTokenizer`, `Marked`, `Snippet`, `FoldedText`, `ChunkTurnsOptions`, `LibraryTurn` and `TurnChunk`, and everything `@framers/agentos/core/storage/browser` exports: the page's key-value store over IndexedDB, in memory or over a SQL table (`createSqlKeyValueStore`), the outbox and `reconcileList` ([A Page's Own Records](../memory/CLIENT_SIDE_STORAGE.md#a-pages-own-records)). It also exports the tag grammar, `normalizeTag`, `tagKey`, `canonicalTag`, `isTag`, `classifyLegacyTag`, `compareCodePoints`, `tagKeysOf`, `tagVocabulary`, `preferredTagOrder`, `resolveTag`, `renameTag`, `mergeTags`, `TAG_MAX_CHARS`, `TAGS_MAX` and `TAG_SUGGESTIONS_MAX`, with the types `TagDocument`, `TagUse`, `TagResolution` and `LegacyTagClass`, which `@framers/agentos/cognition/library` exports too. It also exports the readers of transcript files, `readTranscript`, `readWordTranscript`, `transcriptFormatOf` and `TranscriptReadError`, with the types `ReadTranscript`, `TranscriptFileTurn`, `TranscriptFileLabel`, `TranscriptFormat`, `ExtractRawText` and `ReadWordTranscriptOptions` ([Transcript files from other notetakers](#transcript-files-from-other-notetakers)), `planEntries` and `sha256Hex`, with the types `PlanEntryInput`, `PlanRules`, `PlannedEntry`, `PlannedKind` and `PlanSkipReason` ([An archive's plan](#an-archives-plan)), and the readers of a web page and a sheet, `readHtml` and `readCsv`, with the types `HtmlRead`, `ReadHtmlOptions`, `HtmlNodeLike`, `HtmlDocumentLike`, `CsvRead`, `ReadCsvOptions` and `CsvSeparator` ([A web page and a sheet](#a-web-page-and-a-sheet)). Nothing it reaches imports a Node module, and the one package it reaches is `@framers/sql-storage-adapter/kv`, the library's key-value module, from the storage entry alone; a test holds both by walking its import graph, and walks that module's published files to hold that it imports no adapter, so neither sql.js nor pg. None of it uses the DOM but for IndexedDB, which it reaches only when a page opens a store or calls `idb()`; `readHtml` reads the parsed document a page hands it. `LibraryIndex` is not in it: it stays in `@framers/agentos/cognition/library`.

## Fuzzy search on a device

```typescript
import { FuzzyIndex } from '@framers/agentos/cognition/library/browser';

const index = new FuzzyIndex({ fields: { title: 100, keywords: 10, body: 1 } });
index.addDocuments([
  {
    id: 'n1',
    fields: {
      title: 'Enclosure samples',
      keywords: ['enclosure', 'factory'],
      body: 'The samples leave the factory on Friday; the moulds are confirmed on Wednesday.',
    },
  },
  {
    id: 'n2',
    fields: {
      title: 'Project Atlas status',
      keywords: ['atlas', 'launch'],
      body: 'Beta ships 3 Oct. Two open blockers: the billing webhook and load testing.',
    },
  },
]);

const [hit] = index.search('factory firday');
// hit.id === 'n1' and hit.score === 10.5: "factory" is a keyword (1 times 10), and "firday" is the body's "Friday"
// with two letters swapped (0.5 times 1).
// hit.fields.keywords: [{ text: 'enclosure', marks: [] }, { text: 'factory', marks: [{ start: 0, end: 7 }] }]
// hit.passages: [{ text: 'The samples leave the factory on Friday; the moulds are confirmed on Wednesday.',
//                  marks: [{ start: 22, end: 29 }, { start: 33, end: 39 }] }]

const saved = JSON.stringify(index.toJSON());
const restored = FuzzyIndex.fromJSON(JSON.parse(saved));
```

`FuzzyIndex` is a search box's index over a page's own records, such as a person's notes: it finds a word typed with a typo or only begun, ranks a match by the field it is in, and answers each hit with its matched words marked and the sentences that hold them. A document is `{ id, fields }`, each field a text or a list of short texts such as keywords, and the index is made with each field's weight, a finite number above 0. A query is read in NFC and cut into words by the library's word rule with an apostrophe inside a word kept, so "Professor's" is one word. Each word, in lower case with the accents of the Combining Diacritical Marks block (U+0300 to U+036F) dropped, so that `resume` finds `résumé`, matches a word of a document that is:

| The stored word | Counts |
|---|---|
| The same word | 1 |
| A word the query word begins: `fact` finds `factory` | 0.75 |
| One edit away, where both words have `editMinLength` letters or more (4 unless given): a letter added, dropped or changed, or two letters side by side swapped, a [Damerau-Levenshtein distance](https://en.wikipedia.org/wiki/Damerau%E2%80%93Levenshtein_distance) of 1. `firday` finds `Friday`; `teh` finds nothing, since `the` has three letters | 0.5 |

A document's score is, for each query word, its best match's count times the weight of the field it is in, summed over the query's words: `score = sum over query words q of max over fields f and their words t of weight(f) * count(q, t)`, each query word counted once. With the weights above, a match in the title outranks one in the keywords, which outranks one in the body, and within a field the same word outranks a word it begins, which outranks a word an edit away. `search(query, { topK, match })` answers at most `topK` hits (10 unless given, `Infinity` for every hit), highest score first, a tie in the order the documents were added. `match: 'all'` (the default) keeps the documents in which every query word matches somewhere; `match: 'any'` keeps those in which at least one does. A query with no word in it finds nothing.

A hit is `{ id, score, fields, passages }`. `fields` holds each field of the document with its matched words marked: a `Marked`, `{ text, marks }`, for a text and a list of them for a list. A mark is a whole word, `{ start, end }` in UTF-16 units of the text as the index holds it, in NFC; a text's marks are in order and never overlap. `passages` holds up to `passages` (3 unless given) sentences or lines of the passage fields that hold a match: those that hold the most query words, then the earliest, shown in the order of the text, each clipped to about `passageWidth` characters (160 unless given) around its first match, at white space, with `…` where text was left out. A document matched only in another field shows the opening of its text, unmarked. The passage fields are those `passageFields` names, in its order, or else the fields of the lowest weight. A sentence ends at a run of full stops, question marks or exclamation marks (or of the Devanagari danda, the Arabic question mark or the Urdu full stop) before white space, or at an ideographic full stop or a full-width exclamation or question mark, and every line break ends one.

`withinOneEdit(a, b)` is the one-edit test alone: true when two words are at most one edit apart, letter by letter over code points, compared as given.

Adding a document under an id the index holds replaces it, and it then counts as added last; a document that is refused leaves the index as it was. A field the index was not made with is neither searched nor kept. `removeDocument(id)` answers whether the id was there. `tokenize` takes the place of the word rule: it answers each word of a text with its `start` and `end`, and the index hands it every text and query in NFC.

A search reads the words near each query word's, not every word the index holds. It keeps the index's words in two orders, by how they begin and by how they end, which the first search after a document is added brings up to date. The query word itself and the words it begins stand together in the first order. A word one edit from the query word keeps one of its halves whole, letter by letter: an edit in the second half leaves the first half as the word's start, and an edit in the first half leaves the second half as its end, but for the two letters on either side of the middle swapped, which makes one more word to look up. So a query word of `editMinLength` letters or more reads the words that begin with its first half or end with its second, and the word with its middle letters swapped; a shorter one reads only the words it begins, and one of a single letter, with an `editMinLength` of 1, reads every word. The search then reads the fields of the hits it answers again to mark them.

`toJSON()` answers the index as plain JSON, version 1: its settings and each document's id and fields, in the order they were added. `FuzzyIndex.fromJSON(json, { tokenize })` restores it and reads the texts again with the tokenizer given, the word rule unless one is. A saved index of another version throws, and so does one that `toJSON()` could not have written, with an error that names what is wrong.

## Transcript files from other notetakers

```typescript
import mammoth from 'mammoth';
import { readTranscript, readWordTranscript, transcriptFormatOf } from '@framers/agentos/cognition/library/browser';

// A file a person picked in a page: its name and its bytes.
const bytes = new Uint8Array(await file.arrayBuffer());
const format = transcriptFormatOf(file.name, bytes);

const read =
  format === 'docx'
    ? await readWordTranscript(bytes, { extractRawText: mammoth.extractRawText })
    : format === null
      ? null
      : readTranscript(bytes, format);

// read.turns:  [{ seq: 1, startMs: 1000, endMs: 4200, text: 'Good morning. Shall we start with the budget?' }, ...]
// read.labels: [{ seq: 1, label: 'Ana Silva' }, { seq: 2, label: 'Leo Park' }, ...]
// read.durationMs: 28900
```

`readTranscript(input, format)` reads a transcript file's text, or its bytes, in one of five formats, and `readWordTranscript(bytes, { extractRawText })` reads a Word file. Each answers `{ format, turns, labels, durationMs }`:

- `turns`: the turns in the file's order, numbered from 1, each `{ seq, startMs, endMs, text }`. Times are milliseconds from the recording's start where the file gives them, else `null`. A turn's text has its white space collapsed and no speaker's name in it. A turn with no words is left out.
- `labels`: `{ seq, label }` for each turn whose speaker the file names, kept apart from the turns, so a page can keep the names on the device and send only the turns.
- `durationMs`: the last turn's end, `null` when the last turn has none.

Bytes are read as UTF-16 when they open with its byte order mark, in either byte order, and as UTF-8 otherwise. A leading byte order mark is dropped and CRLF line ends are read as line feeds, so a file saved on Windows reads the same. A file with no turn reads as none. The readers set no bound on a file's length: that bound is the caller's.

| `format` | What is read |
|---|---|
| `srt` | SubRip. A cue is a timing line, `00:00:01,000 --> 00:00:04,200`, and the lines after it up to a blank line or the next timing line, so cues written with no blank line between them read as cues. A line of digits just before a timing line is that cue's number, unless it is the only line of the cue before it, and the lines of a block before its first timing line, a cue's number among them, are left out. A cue's text is its lines joined with spaces, with the `<b>`, `<i>`, `<u>` and `<font>` tags removed. Speakers by the `Name: words` rule below. |
| `vtt` | WebVTT. The first line is `WEBVTT`, else `TranscriptReadError`. The header, the lines after the first up to a blank line or the first timing line, is left out, and so are the blocks that are no cue (`NOTE`, `STYLE`, `REGION`). A cue is a timing line and the lines after it up to a blank line or the next timing line, as [WebVTT's parser](https://www.w3.org/TR/webvtt1/#file-parsing) cuts cues, so a cue written with no blank line before it is a cue; a block's lines before its first timing line, such as a cue's identifier, are left out. Cue settings are ignored, and a time may leave out its hours. A cue's speaker is its [voice span](https://www.w3.org/TR/webvtt1/#webvtt-cue-voice-span), `<v Ana Silva>` or `<v.loud Ana Silva>`, and two voice spans in one cue are two turns with the cue's times. Every other tag (class, italics, bold, underline, ruby, language, timestamp) is removed with its words kept. `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&nbsp;`, `&lrm;`, `&rlm;` and the numeric references are decoded once; any other reference stays as written. A file with no voice span anywhere, as a tool writes that puts the speaker's name into the cue text, is read by the `Name: words` rule. |
| `otter` | Otter's text export. A turn is a header line, then its paragraph up to the next header. Otter's export can be made without the speakers' names, without the times or with neither, and a header holds what it was made with: the speaker's name, two spaces or more and the time the turn starts (`Ana Silva  0:01`, or `1:02:10` past the hour); the time alone, with the two spaces Otter writes after each part of a header (`0:01  `), or without them in a text whose lines lost the spaces at their ends (`0:01`); or the name alone with the two spaces after it (`Ana Silva  `), since a name with no spaces after it is a paragraph. Otter's export of a voice note writes the name, one space and the time, with nothing after it (`Unknown 0:00`). A name holds at most forty characters and no colon and starts with a letter of either case, so a speaker typed in lower case, `john  0:01`, heads a turn too. An export has one kind of header, the kind most of its headers are, a tie going to the name and the time, so a paragraph that is a time alone in an export of names is words. A header other than a name, two spaces and a time heads a turn only in an export that opens with one, so in an export made with neither, a paragraph further down that is a time alone is words too. Otter ends a paragraph's line with one space at most, so a header with the two spaces after it heads a turn wherever it stands, straight after a header with no words too, and a time without them, `2:30`, is words in an export whose headers have them. A line of words can take the form of a time without the spaces (`2:30`) and of a voice note's header (`We meet at 10:30`), so in an export of such headers a header heads a turn only where Otter writes one, and the line straight after a header is that header's words, whatever it holds, so a header with no words straight above the next header takes that header as its words. Otter writes a header's words on the line straight after it and a blank line after each turn's words, the last turn's before the closing line, so each header starts a block, on the text's first line or after a blank line, with its words on the line straight after it. Otter also gives every header of a voice note the same label: each public export of one found gives `Unknown` on every header, a talk between two people's too, and a speaker Otter tells apart but cannot name is labelled by a number, `Speaker 1` or `Speaker 2`. So a voice note's header heads a turn where a block starts, and elsewhere, with words on the line straight after it, when it gives a label a header that starts a block gives. A later line of a turn that ends in a time gives a label no header gives and is words, however many such lines the turn holds and whether the blank lines between the turns are there or not: `Unknown 0:00`, `Good morning.`, `We meet at 10:30`, a blank line, `Unknown 0:09`, `Shall we start?`, a blank line and the closing line read as two turns, the first `Good morning. We meet at 10:30`, and so does a Word file of those lines with no empty paragraph; `Unknown 0:00`, `Good morning.`, `We meet at 10:30`, `Then leave at 11:30`, `See you there.`, a blank line and the closing line read as one turn. A header whose blank line before it is missing heads its turn by its label: a Word file of `Unknown 0:00`, `Good morning.`, `Unknown 0:09`, `Shall we start?`, an empty paragraph and the closing line reads as two turns, while a one-turn export whose lines stand the same way, `Unknown 0:00`, `Good morning.`, `We meet at 10:30`, `in the hall.`, a blank line and the closing line, reads as one. The order of the times tells nothing, since a header's words can end in an earlier time: in a Word file with no empty paragraphs, `Unknown 10:30` with the words `The bus left at 9:09` and `Shall we start?` heads its turn by its label. A header that starts no block and gives a label no header that starts a block gives is not told from a line of words, and reads as words: in a Word file with no empty paragraphs, where the first header alone starts a block, `Speaker 1 0:00`, `Good morning.`, `Speaker 2 0:05`, `Hello.` and the closing line read as one turn by `Speaker 1`. A time alone gives no label, so a text of times alone is told by its blank lines alone: in a text laid out in blocks, its headers standing after a blank line at least as often as after a line of words, a time heads a turn only where a block starts, and a text whose only blank line is the one before the closing line is one block, as Otter's export of one turn is, so `0:04`, `What time?`, `2:30`, `3:30`, `Good.`, a blank line and the closing line read as one turn, and so does a Word file of `0:04`, `Hello.`, `0:09`, `Good.`, an empty paragraph and the closing line; in a text of times alone with no blank line between its turns, as a Word file with no empty paragraphs is, any line of a time's form but the one straight after a header heads a turn. An export of either header opens with a header whose words stand on the line straight after it, and each paragraph of an export made with neither has a blank line after it, so an export made with neither that opens with a paragraph of such a form, `We meet at 10:30` or `2:30`, reads as its paragraphs; a Word file of it with no empty paragraphs holds no blank line to tell them by, and reads by those headers. A voice note's header heads a turn only in a text that closes with `Transcribed by https://otter.ai`, so a voice note's export made with Otter's branding turned off reads as plain lines. The lines before the first header, a header with no words, and a closing `Transcribed by https://otter.ai` are left out. A header gives a start and no end, so `endMs` and `durationMs` are `null`. A text with no header, as an export made with neither is, reads as plain lines, the closing line left out. |
| `fireflies` | Fireflies's JSON: the `sentences` of an object, each with `text`, `speaker_name`, `start_time` and `end_time`, the fields of a [Sentence](https://docs.fireflies.ai/schema/sentence) in Fireflies's API, the times read as seconds from a number or a numeric text; or a list at the top, each entry with `sentence`, `speaker_name`, and `startTime` and `endTime` as clocks (`00:04`, `75:30`, `01:15:32`). An entry with no words, or one that is no object, is left out. A text that is not JSON throws `TranscriptReadError`; JSON of another shape has no turns. |
| `lines` | Plain text: one turn a line, no times, speakers by the `Name: words` rule. |

In both caption formats, a line that holds `-->` but not two times is a line of words.

The `Name: words` rule finds a speaker at the start of a turn's text: the name before the first colon, trimmed, of at most forty characters, starting with a capital letter or a letter of a script with no case, such as Chinese. An ASCII colon is followed by white space and words, so `At 10:30 we met` names no one; the full-width colon `：` of Chinese and Japanese text is followed by words, with or without a space, so `张伟：你好` is `你好` said by `张伟`. It holds for a file only when at least four turns in five open with such a name and the names are at most twelve; otherwise no turn has a speaker and every text stays whole, so a caption that says `Note: the budget` keeps its words.

`transcriptFormatOf(name, head)` names a file's format from its name's extension and its bytes or its text, and the bytes must be what the name claims: a `.srt` holds a timing line, a `.vtt` opens with `WEBVTT`, a `.json` opens with `{` or `[` and holds a `"sentences"` or `"speaker_name"` key, a `.docx` opens as a ZIP archive, and a `.txt` or `.md` is `otter` when it is laid out as Otter's export and `lines` otherwise. It answers `null` for anything else: a PDF under any name, a ZIP archive under a text file's name, a text with a NUL character, a file with no extension. Bytes are read as `readTranscript` reads them, so a file saved as UTF-16 with its byte order mark is named too. Give it the whole file where you can: a Word file, SubRip and WebVTT are named from their first 4 KB, but Fireflies's JSON can hold its sentences, and Otter's export its second turn or its closing line, past any head of the file.

A text is laid out as Otter's export when it closes with `Transcribed by https://otter.ai`, or when at least two of its headers of a name and a time have words under them. A turn's words may run over several lines, and the lines before the first header are not weighed. So one line that looks like a header in other text, such as `Break  10:30` in an agenda, does not make the text Otter's, nor does a column of names and times with no words under them. Times or names alone on lines of their own are not told from an agenda or a page of headings, and a voice note's header, a name, one space and a time, ends as a line of words can, so an export made without the names or without the times, like one made with neither and one of a voice note, is told by its closing line. Without that line, as when Otter's branding is turned off, such an export and an export of one turn are not told apart from other text: read it with `otter`, or, for a Word file, pass `layout: 'otter'`. A voice note's export reads by its headers only with that line. The first bytes of a file can stop inside a line, so a head's last line with no line feed after it is read as words, never as a header: a whole export of two turns with no line feed at its end is Otter's, and so is a head cut inside its next header.

A Word file's text comes from the extractor the caller passes, so the browser entry imports no package. A page passes mammoth's browser build, whose `extractRawText` reads `{ arrayBuffer }`. In Node, mammoth reads `{ buffer }`: pass `({ arrayBuffer }) => mammoth.extractRawText({ buffer: Buffer.from(arrayBuffer) })`. The extractor is handed a copy of the file's own bytes. The text it answers is read with each paragraph a line and an empty paragraph a blank line, since mammoth's text follows each paragraph with a blank line, so a Word file laid out as Otter's export reads as the export's text does. mammoth writes nothing for a manual line break inside a paragraph, so a line break adds no line feed to its text and the words it parts run together: `We meet at 10:30`, two line breaks and `in the hall.` read as `We meet at 10:30in the hall.`, and a header parted from its words by a line break runs into them and heads no turn. It is read with the format `docx`, by the `layout` the caller names (`otter` for Otter's headers, `lines` for the `Name: words` rule), or, with none, by Otter's headers when it is laid out as Otter's export, a header and its words in paragraphs of their own, and as plain lines otherwise. A Word file with no text reads as no turns. When the extractor throws, `readWordTranscript` throws `TranscriptReadError` with what it threw as `cause`, and when it answers something other than a text, an object with no `value` string, `TranscriptReadError` too.

`TranscriptReadError` has the `format` the input was read as, and its message opens with it: `vtt: the first line is not WEBVTT`. It is thrown for a WebVTT text whose first line is not `WEBVTT`, a Fireflies text that is not JSON, a Word file the extractor could not read or answered no text for, and `readTranscript` called with `docx`, since a Word file is read from its bytes by `readWordTranscript`.

A time is milliseconds from a clock, `M:SS` or `H:MM:SS` with a fraction of a second after a full stop or a comma. Its leading part may run past 59, as Fireflies's `75:30` does, but the minutes and seconds after it run to 59 at most, and a time past the largest safe integer of milliseconds is no time: a caption's timing line with such a clock is a line of words, an Otter header with one is no header, and a Fireflies sentence with one has no time.

To search a transcript on the device, give each turn an `itemId` and cut the turns into passages with `chunkTurns`, which records where each turn sits in its passage, so a hit's words lead back to their turn and its label ([On a device](#on-a-device)). [`examples/transcript-files.mjs`](../../examples/transcript-files.mjs) reads one call written as SubRip, WebVTT, Otter's text, Fireflies's JSON and plain lines into the same turns, searches its passages with `LexicalIndex` and names the speaker of a hit from the labels, plans an archive's entries and finds two copies of one text with `sha256Hex`. Name files to read those instead: `node examples/transcript-files.mjs call.vtt notes.docx`.

## An archive's plan

```typescript
import { planEntries, sha256Hex } from '@framers/agentos/cognition/library/browser';

const plan = await planEntries(
  [
    { path: 'Notes/Plan 0123456789abcdef0123456789abcdef.md', size: 2_048 },
    { path: 'Calls/standup.vtt', size: 9_000 },
    { path: 'Calls/voice.m4a', size: 8_000_000 },
    { path: 'Calls/weird.xyz', size: 10 },
    { path: 'Notes/Scan.pdf', size: 12_000_000 },
    { path: '../outside.md', size: 100 },
  ],
  {
    documentTypes: { '.md': 'text/markdown', '.pdf': 'application/pdf' },
    transcriptExtensions: ['.srt', '.vtt'],
    recordingExtensions: ['.m4a', '.mp3'],
    maxBytes: (kind) => (kind === 'recording' ? 500_000_000 : 10_000_000),
  },
);
// plan[0]: { path: 'Notes/Plan 0123…cdef.md', within: null, title: 'Plan', folder: 'Notes',
//            becomes: 'document', mediaType: 'text/markdown', reason: null }
// plan[1].becomes === 'transcript', plan[2].becomes === 'recording'
// plan[3], plan[4], plan[5]: becomes 'skipped' with the reasons 'type', 'size' and 'path'

await sha256Hex('a\n'); // '87428fc522803d31065e7bce3cf03fe475096631e5e07bbd7a0fde60c4cf25c7'
```

`planEntries(entries, rules)` says what each entry of a ZIP archive or a folder becomes before anything is read or sent: a document of a type the caller reads, a transcript, a recording, or skipped with its reason. It holds no rule of its own about types or sizes, and reads no file: the caller passes its rules and the entries as it lists them, each `{ path, size }` with `/` between the parts of a path and the size in bytes. The rules are:

- `documentTypes`: a document's extension, in lower case with its dot, to its media type.
- `transcriptExtensions` and `recordingExtensions`: the extensions read as transcripts and as recordings.
- `maxBytes(kind)`: the most bytes an entry of the kind `document`, `transcript` or `recording` may hold, and, for the kind `archive`, the most a nested archive may hold for the plan to open it.
- `archiveExtensions`: the extensions of an archive, `['.zip']` unless given.
- `openArchive(path)`: lists a nested archive's entries, which the plan places where the archive stood, each with the archive's path as `within`. Without it, a nested archive is skipped with the reason `nested`, and an archive inside a nested archive is always skipped so, so the plan opens one level. What `openArchive` throws rejects the plan.
- `maxEntries`: the most entries planned, skipped ones and a nested archive's entries included; the entries past it are skipped with the reason `count`.

A `maxEntries` below 0, `NaN` or no number at all rejects the plan with a `RangeError`, and so does a `maxBytes` that answers one for a kind it is asked about, since such a bound would let every entry past it. `null`, a numeric text such as `'5'` and `true` are no numbers, though JavaScript compares them as 0, 5 and 1, so a count or a bound read from JSON is refused as it is given: a count of `null` would plan every entry, and a bound of `null` would skip every file that holds a byte. The error names what was given without running any of its code: a text in quotes, a bigint with its `n`, an object or a function by its kind alone, so an object whose `toString` throws is refused with the same `RangeError`. 0, any positive number and `Infinity` are bounds; `maxEntries` left out is `Infinity`.

Each entry of the plan is `{ path, within, title, folder, becomes, mediaType, reason }`, in the order of the entries. Its title is the file's name with its extension dropped, and its folder the parts of the path before the name, `null` at the top; both drop a Notion export's trailing 32-character id, so `Notes/Plan 0123456789abcdef0123456789abcdef.md` is `Plan` in `Notes`. `mediaType` is a document's type from `documentTypes`, `null` for anything else. The checks run in this order, and the first that fails gives the reason: the count (`count`); a path that leaves its archive or folder, absolute, on a drive (`C:/` or `C:`), with a backslash, a `..` part or an empty part (`path`); an archive the plan does not open (`nested`) or one past `maxBytes('archive')`, left unopened (`size`); an extension in none of the rules (`type`); and the size (`size`), which must be a finite number of bytes, 0 or more, within the kind's bound. A folder's own entry, a path that ends with `/` as a ZIP archive lists one, is left out.

Two copies of one text are planned alike, since the plan reads no file. `sha256Hex(input)` answers the SHA-256 of a text's UTF-8 bytes, or of bytes, in lower-case hexadecimal, by which a caller finds two copies of one text once it reads them. It uses the platform's `crypto.subtle` where there is one, and the library's own SHA-256 where there is none, as in a page outside a secure context, with the same digest.

## A web page and a sheet

```typescript
import { readCsv, readHtml } from '@framers/agentos/cognition/library/browser';

const page = new DOMParser().parseFromString(
  '<title>Field notes</title><h2>Gear</h2><ul><li>Tent<ul><li>Poles</li></ul></li></ul><p>Pack <b>water</b>.</p>',
  'text/html',
);
readHtml(page);
// { title: 'Field notes', markdown: '## Gear\n\n- Tent\n  - Poles\n\nPack **water**.', images: 0, cut: false }

readCsv('Name,Note\r\n"Smith, Ana","Line one\r\nline two"\r\n');
// markdown:
// | Name       | Note              |
// | ---------- | ----------------- |
// | Smith, Ana | Line one line two |
// rows: 2, columns: 2, separator: ',', cut: false, breaksMadeSpaces: true, empty: false
```

Both readers write Markdown in a line-based profile, one block a line: a paragraph, a heading of level one to three, a bulleted, numbered or checklist item nested by indentation, a quote's line, a divider, a fenced code block's line or a table's row, with bold, italic, struck words (two tildes each side) and inline code in a line. A typed character that would read as a block or a mark gets a backslash before it, so `# not a heading` is written `\# not a heading` (and so with up to six hashes, which CommonMark reads as a heading), `1. not a list` `1\. not a list`, `2*3` `2\*3`, `~draft~` `\~draft\~` (GFM reads one tilde each side of words as struck words, as it reads two), `_draft_` `\_draft\_` (an underscore inside a word, as in `snake_case`, stays as it is), a line that would read as a table's separator line `\| --- |`, and a line of equals signs or of dashes, which CommonMark reads as the underline of a heading after a line, `\===` and `\--`. The profile reads none of these characters as anything but itself after its backslash, and the escapes also cover what CommonMark reads as markup, so `[note](url)` is written `\[note](url)`, `&copy;` `\&copy;`, `<b>` `\<b>` and an email address in angle brackets `\<3@example.com>`, whatever character it starts with (a `<` before bold words or inline code keeps its backslash too, since their delimiters can start one: `\<**3@example.com>**`), and a heading whose words end in a run of hashes after a space, which CommonMark reads as the heading's closing hashes, keeps them with a backslash before the run: `## Version \#`. A code block's fence is longer than any run of backticks a code line starts with, up to three spaces in. A table's column is padded to its widest cell, up to 40 characters, so its bars line up in plain text.

`readHtml(document, { maxCharacters, maxTableRows, maxTableColumns })` reads a parsed page, as a page's own `DOMParser` gives it, or an element of one, into `{ title, markdown, images, cut }`. It reads the document by the properties it walks (`HtmlNodeLike`: `nodeType`, `nodeName`, `childNodes`, `textContent`, `getAttribute` and `hasAttribute`, with `textContent` read from text and CDATA nodes alone, so an element may answer `null`), so the package needs no DOM types and a DOM parsed outside a page passes as well; it reads the nodes it is given and fetches nothing.

- `title` is the text of `<title>`, else of the first `h1`, which is then left out of the body, with a quote that holds nothing else; a first `h1` with the words of `<title>` is left out too, and a page with neither has the title `null`. A `<title>` inside SVG or MathML is not the page's, also when the `svg` or `math` element is the one handed over.
- The body keeps headings, `h4` to `h6` as the third level; paragraphs, a line for each `br`; lists, a numbered one from its `start` (from 1 when its last item's number would take more than the nine digits CommonMark reads as an item's), a list written straight inside a list under the item before it (under an empty item when it opens the list), and a checkbox before an item's words as a checklist item; quotes; `pre` as fenced code, with the language of a `language-` or `lang-` class on the `pre` or its `code`; dividers; and tables. Bold comes from `b` and `strong`, italic from `i` and `em`, struck words from `del`, `s` and `strike`, each on every word inside the element, the items of a list inside it among them, and inline code from `code`, `kbd`, `samp` and `tt`, one code span for those written straight after one another, so `<code>a</code><kbd>b</kbd>` writes `` `ab` ``. A link keeps its words and loses its address. White space collapses as a browser shows it, the no-break space with it. An element's name is read in upper case, as an HTML document gives it, and in lower case, as an XHTML document gives it.
- A list item is one line of words and the lists under it: words written after a list inside an item join the item's line, ahead of that list, a space after the words before it, so `<li>Before<ul><li>Nested</li></ul>After</li>` writes `- Before After` with the nested item under it. A code block inside an item is inline code in its line, a space apart from the words on either side. A numbered list keeps an item with no words, an image's alone, so the numbers after it stay the page's; a bulleted list keeps one only for its checkbox or the lists under it.
- Left out with all they hold: the head, `script`, `style`, `template`, `noscript`, `nav`, `search`, the page's own `header`, `footer` and `aside`, frames, a `form` that holds no page (below), the controls of a form that hold words of their own (`button`, `select` with its options, `textarea`) and a `datalist` with its choices, which [HTML renders as nothing](https://html.spec.whatwg.org/multipage/form-elements.html#the-datalist-element), embedded media, SVG, MathML, a `dialog` that is not open, which [HTML does not draw](https://html.spec.whatwg.org/multipage/rendering.html#flow-content-3), and any element marked `hidden`, `aria-hidden="true"` or styled `display: none`. A [`search`](https://html.spec.whatwg.org/multipage/grouping-content.html#the-search-element) holds the controls of a search and the words that serve it, so it is left out as a `nav` is. Every block keeps the words on either side of it apart, also one that writes nothing: a block left out, such as `nav`, the page's `aside`, a form of controls, a closed `dialog` or a hidden `div`, a table with no words, or a first `h1` whose words gave the title. The words stay in paragraphs of their own, a space apart in a list item's line or a table's cell, and on lines of their own in code. Comments are not read. `images` counts the `img` elements of the rest, which are not read, those in rows or text a bound left out among them.
- A `header`, `footer` or `aside` is the page's own when no `article` or `section` holds it. Inside one it is that article's or section's, as HTML's [sectioning content](https://html.spec.whatwg.org/multipage/dom.html#sectioning-content) defines the scope of a header and a footer, and it is read with it, so `<article><header><h1>Ten days in Lyon</h1></header><p>We arrived.</p></article>` keeps its heading; an `article` or `section` handed over holds its own the same way. A `nav` is left out wherever it sits. A `section` that holds the page's main content, a `main` element or an element whose role is `main`, wraps the page as a `div` would and holds no header, footer or aside of its own, so the ones inside it, outside any other article or section, are the page's: the Read the Docs theme puts its content column, `<div role="main">`, and the site's `<footer>` in one `section`, and that footer is left out. A `section` handed over that holds the page's main content wraps the page the same way. An `article` is a composition of its own, so one that holds the main element keeps its header, footer and aside. A `header` inside the page's main content that holds an `h1` introduces that content: its headings, `hgroup`s and paragraphs are read, as the title an archive or a search page writes there, `<main><header><h1>Category: Travel</h1></header>`, is, and the rest of it, an `aside` in it among them, is the page's own and left out, since HTML's [header](https://html.spec.whatwg.org/multipage/sections.html#the-header-element) holds "introductory or navigational aids": Wikipedia's title bar sits in `<main>` and holds, beside an article's `h1`, a menu of the article in other languages, and that menu is left out. A header there that holds no `h1` is left out whole, as a GitHub repository page's bar of tabs and its title bar, which holds the narrow layout's About box, are; a `footer` or an `aside` there is the page's.
- A `form` that holds a page is read as the blocks it holds, as a `div` is: one that holds a heading, an `article`, `aside`, `nav` or `section`, the page's main content, a `header`, a `footer` or a table's [header cell](https://html.spec.whatwg.org/multipage/tables.html#the-th-element) (`th`), as a table of data holds, such as the list of a category's articles Joomla writes in a form; one that is the page's main content itself, `<form role="main">`; and one that is the one element the body holds, with no words of the body's own beside it, as a page whose whole body sits in one form, an ASP.NET Web Forms page's, does, with a heading or none. Any other form, a set of notes, labels and controls such as a blog post's comment form or a search box, is left out with all it holds, so `<p>We arrived.</p><form><p>Your email address will not be published.</p><label>Comment</label> <textarea></textarea></form>` writes `We arrived.`, and so is a form laid out in a table of plain cells, `td`s with no `th`, as a hotel search is, or in a table with a row that puts a label's `th` beside a `td` that holds a control and no words, as a contact form often is: that table's header cells mark no page, a header row that names a group of its fields among them. What is hidden or left out by its name marks no page, but a `nav` does. An `input` writes nothing, but a checkbox before a list item's words.
- A heading whose words all sit in its one `button` is read for that button's words, as the headers of an accordion hold their titles (the [WAI-ARIA accordion pattern](https://www.w3.org/WAI/ARIA/apg/patterns/accordion/) puts each header's title in a button that is the only element in its heading), so `<h2><button>What does it cost?</button></h2>` writes `## What does it cost?`. A heading with words of its own, or with more than one button, leaves its buttons out.
- A form's control (`input`, `button`, `select`, `textarea`) and HTML's [embedded content](https://html.spec.whatwg.org/multipage/dom.html#embedded-content-2) (`img`, `iframe`, `embed`, `object`, `video`, `audio`, `canvas`, SVG and MathML), read or left out, are each a space between the words on either side of them, as a block's edges are, so `<label>Name</label><input><label>Email</label><input>` writes `Name Email` and `See<img src="map.png">below` writes `See below`. Code keeps its characters as written, with nothing added for one.
- A table of data is one table block, its first row the header: a cell spanning columns or rows keeps its words in its first place and leaves the others empty, and spans rows within its head, body or foot alone, a cell's line breaks are spaces and its bars slashes, a row with no words is left out, and so are the columns after the last that holds one. A table laid out for the page, marked `role="presentation"` or `role="none"`, of one cell, or with a cell that holds a heading, a table, a quote, code or a divider, is read as the blocks its cells hold. Either kind keeps `maxTableRows` rows, a table of data its header row among them, and the cells that start within `maxTableColumns` columns: 500 and 30 unless given. A row that writes nothing is not counted, and a row or a cell past a bound is still read for its images.
- `maxCharacters` cuts the Markdown at the last whole block that fits. Past it, a paragraph keeps its words up to a space that fits, a code block the lines that fit with its closing fence, a list the lines that fit, a table its header and the rows that fit, and a quote, however deep, the blocks that fit with the next one cut by its own rule, each line's quote marks counted. A block whose words alone pass the bound is cut without being written whole. Left out, the Markdown has no bound.
- `cut` is true when anything was left out to keep within a bound: characters, or a table's rows or columns.

`readCsv(text, { separator, maxRows, maxColumns })` reads a CSV or TSV text into `{ markdown, rows, columns, separator, cut, breaksMadeSpaces, empty }`: one table, its first row the header. It reads fields as [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180) writes them, a quoted field holding the separator, line breaks and doubled quotes, and a record ends at a CRLF, a line feed or a carriage return. A quote inside a field that does not open with one is kept, and so are the words after a closing quote. With no `separator`, Excel's line naming a sheet's separator, `sep=` and a comma, a semicolon or a tab alone on the text's first line, names it; with no such line, the text's first line that holds more than white space names it: a tab, else a semicolon with no comma, else a comma. The `sep=` line is no row of the table, also when `separator` is given, which wins over it, and a `sep=` line that names any other character is read as a row. So `readCsv('sep=;\r\nName;Amount\r\nAnn;12')` reads the header Name, Amount and one row, Ann, 12, with the separator `;`.

- A byte order mark is dropped before the `sep=` line is read, a row whose every cell is empty is skipped, a short row is filled with empty cells, and the columns after the last that holds a word are left out.
- A cell is one line: a line break inside it, with the spaces beside it, is one space, and `breaksMadeSpaces` is true when one between words was; a bar is a slash; the cell's ends are trimmed.
- The table keeps `maxRows` rows, its header row among them, and `maxColumns` columns: 500 and 30 unless given. `cut` is true when rows or columns were left out, and `empty` is true for a text with no row.

Both readers refuse a bound below 0, `NaN` or no number at all with a `RangeError`, as `planEntries` does; 0, any positive number and `Infinity` are bounds. `readCsv` refuses a separator other than a comma, a semicolon or a tab with a `RangeError` too.
