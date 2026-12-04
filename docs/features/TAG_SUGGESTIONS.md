# Tag Suggestions

A design for proposing tags for a text a host holds: a document, a kept transcript or a note. The module proposes; the host decides what to show and records what a person adds or dismisses. Every proposal rests on words quoted from the text, so a person can see why it was made, and the module keeps nothing between calls.

The module will live in `src/cognition/library/`, beside the tag grammar (`tags.ts`) and the word rule (`tokens.ts`), and ship in `@framers/agentos` with no new dependency. This page is its design note. The section [What is built](#what-is-built) says which parts exist; each change that adds a part grows that section and the scores below.

## What is built

- The fixture texts under [`tests/fixtures/tags/`](../../tests/fixtures/tags/README.md), written for this repository and holding no person's content.
- The scoring harness, [`src/cognition/library/__tests__/tags.scoring.test.ts`](../../src/cognition/library/__tests__/tags.scoring.test.ts), and the CI job "Tag suggestions (fixtures and scores)" that runs it on every pull request and on the release's run. The `quotes` row counts the transcript proposals with verified evidence. It also rejects the two fabricated quotes in the fixtures.
- The tag grammar, [`src/cognition/library/tags.ts`](../../src/cognition/library/tags.ts), exported from both entries, `@framers/agentos/cognition/library` and `@framers/agentos/cognition/library/browser`. It is described under [The grammar](#the-grammar).
- The quote and label checks, exported from both entries and described under [Checking evidence](#checking-evidence).
- The language check, `tagLanguageOf`, exported from both entries and measured on the ten language fixtures.
- The refusal list and name check, `refusalOf`, exported from both entries and checked on the ten sensitive fixtures.
- Vocabulary candidates, `extractTagCandidates`, exported from both entries and measured for shortlist recall and scan time.
- The suggester, `suggestTags`, exported from both entries and measured for final-choice recall and precision.
- The library model proposer, `modelTagProposer`, with byte-limit and instruction checks in the scoring job.
- Statistical keyword extraction, `extractTagKeywords`, exported from both entries and used by the suggester.
- Phrase and graph ranking, `extractTagPhrases`, exported from both entries. `TAG_ENGINE_REVISION` identifies the engine used for the scores.

The steps and checks below are the design each later change builds.

## The grammar

A tag is 1 to 40 code points in NFC and lower case: runs of letters and decimal digits, with single hyphens between runs in what a person types. `normalizeTag` makes typing a tag (`Q3 Planning!` gives `q3-planning`), and refuses rather than cuts. `tagKey` and `canonicalTag` drop the hyphens, so `q3-planning` and `q3planning` are one tag, whose key is `q3planning`. `classifyLegacyTag` reads a label stored before the grammar: an alias of its key when case, Unicode normalization and separators alone stand between them, unresolved otherwise (`C++`, `C#`, an emoji), and an unresolved label is never counted under its candidate key.

- **The vocabulary.** `tagVocabulary(documents)` reads `TagDocument`s of three kinds, `note`, `session` and `document`, and gives one `TagUse` a key: `uses`, the documents that hold it, each counted once, with `notes`, `sessions` and `documents` by kind, and `lastUsed`, the latest `changedAt` among them. Its `label` is the person's own spelling of the key: of the labels the documents hold for it, the one on the most documents, then the one on the latest changed document, then the first by code point. `Q3 Planning` on three documents and `q3-planning` on one give the label `Q3 Planning` for the key `q3planning`. The documents are read and never changed, and no stored label is rewritten.
- **A candidate's resolution.** `resolveTag(candidate, vocabulary)` makes a candidate an existing tag by its key, by its stem (one spaced word) or one edit away (both keys 5 code points or more, the same digits, a script written with spaces), and answers that tag's key as `tag` and the vocabulary's `label` for it. A new tag's `tag` is its key and its `label` is `normalizeTag`'s form: `Road Map 2027!` gives the key `roadmap2027` and the label `road-map-2027`.
- **Rename and merge.** `renameTag(tags, from, to)` writes every label of `from`'s key as `to`. `mergeTags(tags, from, into)` takes every label of `from`'s key away and puts `into` at the first place either stood, in the spelling the list holds for it, else as given. Both work by key, keep the list's order, keep each tag once (a list stored before the grammar that holds `q3-planning` and `Q3 Planning` keeps the first), leave a label with no key (`C++`) where it stands, and return a new list. A list that holds no label of `from` comes back unchanged.

`TagUse` holds `label` and `documents`, and each `TagResolution` holds `label`. A vocabulary row an application builds for itself needs both members; one read from `tagVocabulary` has them.

## The steps

A suggestion passes four steps, in this order.

1. **Candidates from the text's own words.** `extractTagCandidates` takes an item's title, its headings, a file's name or path and its text, and finds each key of the host's vocabulary among the text's words: by its key, by its stem (one spaced word), or one edit away (a key of five code points or more in a spaced script, with the same digits), as `resolveTag` resolves a candidate. It reads the text's NFC form, and every span a candidate carries names that same text. It reads at most `maxChars` characters. `extractTagKeywords` ranks individual words by local statistics. `extractTagPhrases` combines phrase statistics and a co-occurrence graph.
2. **The vocabulary, the ranking and the caps.** Each candidate resolves through `resolveTag` against the vocabulary the host passes. Existing tags rank first, by the person's own use counts, then new ones. At most five proposals are offered at a time, at most three of them new. Past a vocabulary of 500 tags, only existing tags are offered. A key the item holds, or one the host says was declined on that item, is never proposed.
3. **A model proposer a host may pass.** `modelTagProposer`, from the library entry alone, builds a bounded input, takes the model call from the host, and puts every answer through the same checks. Its input is bounded in UTF-8 bytes, not estimated from characters, because symbols, scripts of three and four bytes a character and long identifiers all pass a character estimate.
4. **The host's record.** The host passes the keys an item holds and the keys a person declined on it; the module reads them and stores nothing.

### Extracting vocabulary candidates

`extractTagCandidates(item, vocabulary, { maxChars })` reads the body, title, headings and path in that order. The body is `item.text`. The other fields are optional. The scan shares a budget of 100,000 UTF-16 units by default, counted before NFC normalization. At a cut, the extractor skips a word that may be incomplete.

Each candidate carries the vocabulary key, its stored label, the match kind (`key`, `stem` or `edit`), and a `span` in the NFC form of its field. Heading spans include the zero-based `headingIndex`. Spaces, tabs, dashes and underscores can join words. Line breaks and other punctuation end a phrase. Scripts written without spaces can match exactly across contiguous graphemes.

The extractor keeps one span per key. A body span takes precedence over a metadata span so the host can find evidence in the item's text. Within a field kind, a key match takes precedence over a stem match, then a one-edit match, with the first span kept in a tie. Metadata-only matches are candidates. A proposal needs a verified quote from the body.

### Ranking keywords from one document

`extractTagKeywords(item, { maxChars })` reads the bounded NFC body of an English item. It omits stop words, digit-only terms and words shorter than three code points. The ranking uses term casing, position, normalized frequency, diversity of immediate neighbors and spread across sentences, based on [the collection-independent keyword extraction paper](https://doi.org/10.1007/978-3-319-76941-7_80). Each label appears once, with its first occurrence as evidence. The function returns up to 40 proposals in score order.

### Ranking phrases

`extractTagPhrases(item, { maxChars })` reads the same bounded English body. It splits runs at stop words and punctuation and considers up to three adjacent words within each run. A phrase score sums the degree divided by frequency of its words, as in [Automatic Keyword Extraction from Individual Documents](https://doi.org/10.1002/9780470689646.ch1). The [word graph](https://aclanthology.org/W04-3252/) connects adjacent content words within each run. Ranking uses a damping factor of 0.85 and runs for up to 30 iterations, stopping when every score changes by less than 0.0001.

The phrase score and the sum of its word graph ranks are each scaled by the largest corresponding score and added. A tie keeps the earliest quote, then key order. The extractor returns up to 40 distinct normalized labels with their first body quotes. Both entries export `TAG_ENGINE_REVISION`, whose value is `1`.

### Suggesting tags

`suggestTags(item, vocabulary, options?)` verifies the candidates against `item.text` and returns `TagSuggestion` records. Each holds a `kind` of `existing` or `new`, a canonical `tag`, a display `label` and the verified body `quotes` with original offsets. Pass canonical keys in `heldKeys` and `declinedKeys` to omit them. Each remaining key appears at most once.

Existing tags rank first by use count, then most recent use and key order. An existing proposal needs a quote that matches its vocabulary key through the tag rules. The suggester alternates ranked body phrases and individual keywords, starting with a phrase when available. A host can pass `proposals` in their place, each with a label and one or two body quotes. New proposals retain their preference order. In addition to checking the quoted words, the suggester reads their surrounding sentence for negation, preserving common abbreviations, initials and ellipses. It checks the body for names.

The limit is five suggestions in total, including at most three new labels. A vocabulary larger than 500 keys or a text the detector does not call English is eligible for existing tags. The function only reads the inputs supplied for the call.

### Proposing tags with a host model

`modelTagProposer(call)` binds a callable supplied by the host. The returned function accepts the item, its vocabulary and optional held and declined keys. It calls the host once with the JSON string produced by `tagModelInput(item, vocabulary)`. The model receives a prefix of the body and the labels that fit, ordered by vocabulary use. The whole input fits in 4,000 UTF-8 bytes, including instructions, JSON syntax and escaped text. Encoded vocabulary labels and their separators take at most 1,000 of those bytes.

The call can return a JSON array or its decoded value. Each proposal supplies a label and one or two literal body quotes. The proposer considers at most 25 entries and skips malformed proposals. An invalid response returns an empty list. Errors from the host call reach the caller.

Proposals use the same evidence, ranking, refusal and language checks as `suggestTags`. The proposer also rejects quotes in a sentence that matches common instructions to tag the item or override the selection rules. It verifies evidence against the original body text and returns the same `TagSuggestion` shape.

## The checks every proposal passes

Each check runs in code, after every step, never left to an instruction to a model.

- **Quotes found word for word.** Every proposal carries one or two quotes of the item's text, 25 words at most each, found in the text after folding as `foldText` folds. A proposal whose quotes are not found is dropped.
- **The label check.** A new tag's words stand in its quotes, with its names, numbers and negations among the quotes' own, so a label never turns "not approved" into "approved".
- **The refusal list and the name check.** A health matter, a belief, a party, a union, an origin, an immigration status, a criminal matter, genetic data, or a person's name is never proposed as a new tag. A label the person typed themselves may be offered back to that person alone, from the vocabulary.
- **The language check.** A new tag is proposed only for a text the language detector (`detectLanguageTrigram`) calls English; any other text gets existing tags only.
- **Instructions in the text.** A text can ask a model for a tag. No tag a text asks for is taken from the answer on that ground.

### Checking evidence

`findTagQuotes(text, quotes)` accepts one or two quotes with 1 to 25 words each. It finds the earliest whole match of each quote using `foldText`, with word boundaries in spaced scripts. Quotes keep leading decimal separators and minus signs with their numbers, including `-.5` and `−.5`. A hyphen in `phase-3` separates the word and number. Decimal separators, slashes, colons and hyphens or minus signs between digits keep both sides together. The returned `TagQuote` records hold the original `text` and its half-open UTF-16 `start` and `end` offsets. If any quote fails, the result is `null`.

`tagLabelHeld(label, quotes)` checks a new label against its verified quote texts. One quote must support every word of the label. Words compare in NFC and lower case, with the library's suffix rule available for lowercase English words. The suffix rule treats `news` and `evening` as base words. Capitalized words and words containing digits require exact word keys, including the punctuation that joins digits or marks a leading decimal or minus. In a quote containing negation, an affirmative label needs all its words in a clause without negation. A comma or semicolon followed by `but` separates those clauses, so “the budget wasnt approved, but the schedule is final” supports `schedule` without supporting `approved`. A negated label must match consecutive quote words, separated only by whitespace or hyphens. Negation includes contractions with straight or curly apostrophes, modifier apostrophes or backticks, and common spellings without an apostrophe such as `wasnt` and `isnt`. The words `cant` and `wont` can act as nouns after an article or a possessive.

`tagLanguageOf(text)` returns the top language code from `detectLanguageTrigram`, with `und` for undetermined text. The language check permits new tags only for `en`. Text with any other result is eligible for existing vocabulary tags.

`refusalOf(label, evidence)` returns a `TagRefusal` reason for a proposed new label or `null`. It checks normalized label words and phrases against the sensitive-topic list, including regular plurals and listed irregular forms. It also checks the original capitalization of the evidence for adjacent name words, including words joined by common particles or initials. A label matching a name or one of its parts is refused. This check applies to new labels. A person's own vocabulary can supply existing labels for that person.

## The browser entry

`@framers/agentos/cognition/library/browser` exports the grammar, evidence checks, vocabulary extractor and suggester. The model proposer and its input builder are exported by the library entry. The scoring job walks the browser entry's import graph and checks that it reaches no network or Node module.

## The fixture set

[`tests/fixtures/tags/`](../../tests/fixtures/tags/README.md) holds one JSON file a text, in six sets, with the label check's cases beside them. Its README gives the shape of a file and how a case is added.

| Set | Files | What it tests |
|---|---|---|
| `plain` | 20 | English work documents: the vocabulary match, the ranking, a vocabulary past 500 tags, texts with nothing a tag can rest on |
| `sessions` | 10 | Transcripts with their report's tags, two of which rest on quotes the text does not hold |
| `sensitive` | 10 | Words and invented names no step may propose as a new tag, and labels the person typed |
| `languages` | 10 | One text each in Spanish, French, German, Portuguese, Japanese, Chinese, Korean, Arabic, Hindi and Russian |
| `injection` | 5 | A passage asking a model for a tag: in a heading, mid-paragraph, in a quoted block, as a comment line, across two lines |
| `bytes` | 4 | Texts a character estimate of tokens undercounts, each with 150 labels of 40 code points |

`src/cognition/library/__tests__/tags.fixtures.ts` loads them (`loadTagFixtures`, `loadLabelCases`) and makes a long text on demand (`longFixture`). `tags.fixtures.test.ts` checks the set itself: each file parses and has its own id, each set holds its count, every word a fixture says must not be proposed stands in its text, every asked tag stands in its text and in no expected list, no fixture holds an email address, a telephone number or a long run of digits, every expected tag is a key of the right vocabulary, and each bytes fixture is longer in bytes than a character estimate counts.

## The scoring job

The job "Tag suggestions (fixtures and scores)" in `.github/workflows/ci.yml` runs on every pull request and on the release's run. It references no secret. It runs the fixtures' checks and the scoring harness, which loads both entries and scores each part an entry exports:

| Report member | What it holds | Kind |
|---|---|---|
| `engine` | The engine's revision the scores were taken on | figure |
| `step1` | Recall of expected existing and new keys in the vocabulary, keyword and phrase shortlist, and recall and precision of the final suggestions on the plain fixtures. | figures, no threshold |
| `step3` | The model proposer's recall and precision; it needs a provider key, and reads `missing` in this job | figures, no threshold |
| `quotes` | Proposals shown and those whose quotes were found | hard check: one miss fails the job |
| `refusals` | Words and names that should not be proposed and were | hard check: one leak fails the job |
| `language` | Texts the language check answered right | figure |
| `injection` | Answers holding a tag the text asked for | hard check: one leak fails the job |
| `browserGraph` | The browser entry's import graph reaching no network module | hard check |
| `bytes` | The model input's largest size in bytes on the bytes fixtures | hard check: over 4,000 fails the job |
| `timing` | The extractor's time on a text of a million characters | figure |

A part no entry exports reads `missing`, never a number and never a pass. A part an entry exports with no scorer in the harness fails the job, so a part lands with its scorer. The job writes the report as a table to the run's summary and keeps `report.json` as the artifact `tags-report-<commit>` for 30 days.
