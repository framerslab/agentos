import { describe, expect, it } from 'vitest';
import { BM25Index } from '../../../rag/search/BM25Index.js';
import {
  Atlas,
  DEFAULT_SPOKEN_STATE_PATTERNS,
  LoadedAtlasQueryState,
  PackedHybridView,
  PageAtlas,
  View,
  WordTable,
  buildSupportAnalysisInstructions,
  checkControlPremise,
  clipByTokens,
  controlOf,
  estimateBpeTokens,
  extractCitedRecords,
  extractSupportedAnswer,
  formatAtlasRecord,
  formatAtlasRecordHeader,
  identity,
  isUnresolvedAnalysis,
  outlineAccessibilityTree,
  outlinesOf,
  packMemoryItemsByTokens,
  place,
  preparePackedSession,
  preparePremisePages,
  readableAction,
  shorterByTokens,
  stateIn,
  stateOf,
  takeTurns,
  titleOf,
  unnumbered,
  verifyCitedQuotes,
  withoutValue,
  type PackedSessionArtifact,
} from '../index.js';

function encodeFloat32Base64(values: readonly number[]): string {
  const arr = Float32Array.from(values);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

function extractSentences(items: ReadonlyArray<{ value: string }>): Set<string> {
  const text = items.map((item) => item.value).join('\n');
  const candidates = text
    .split(/\n+|(?<=[.!?])\s+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && /[\p{L}]/u.test(line));
  return new Set(candidates);
}

describe('page-atlas module', () => {
  describe('outlineAccessibilityTree & readableAction', () => {
    it('normalizes landmarks, controls, spoken screen-reader states, tables, and actions', () => {
      const tree = [
        "RootWebArea 'Work Order #402 | Maintenance Portal'",
        "\t[10] banner ''",
        "\t\t[11] navigation 'Primary'",
        "\t\t\t[12] link 'Link opens in new window Fleet Status'",
        "\t[20] main ''",
        "\t\t[21] tablist 'Sections'",
        "\t\t\t[22] tab 'Summary', selected=true",
        "\t\t\t[23] tab 'Parts'",
        "\t\t[30] LabelText ''",
        "\t\t\tStaticText 'Asset Tag *'",
        "\t\t[31] textbox '' value='', required",
        "\t\t[32] combobox 'Mandatory - must be populated before Submit Urgency' value='2 - High'",
        "\t\t\t[33] option '1 - Critical'",
        "\t\t\t[34] option '2 - High', selected=true",
        "\t\t\t[35] option '3 - Normal', disabled=true",
        "\t\t[36] textbox 'Read only - cannot be modified Created By' value='m.chen'",
        "\t\t[37] textbox 'Field value has changed since last update Notes' value='Replaced seal'",
        "\t\t[38] textbox 'Assignee This field is required.' value=''",
        "\t\t[39] checkbox '\\uE102 Lock Record' checked=false",
        "\t\t[40] table 'Parts Used'",
        "\t\t\t[41] row ''",
        "\t\t\t\t[42] columnheader 'Part Code' sort=ascending",
        "\t\t\t\t[43] columnheader 'Action'",
        "\t\t\t[44] row ''",
        "\t\t\t\t[45] gridcell 'VLV-882'",
        "\t\t\t\t[46] gridcell 'Line 1'",
        "\t\t\t\t\t[47] button 'Remove Part'",
        "\t\t[50] button 'Save Work Order', hasPopup=true",
      ].join('\n');

      const parsed = outlineAccessibilityTree(tree);
      expect(parsed.title).toBe('Work Order #402 | Maintenance Portal');
      expect(DEFAULT_SPOKEN_STATE_PATTERNS.length).toBeGreaterThanOrEqual(5);

      const joined = parsed.lines.join('\n');
      expect(joined).toContain('## page header');
      expect(joined).toContain('## navigation "Primary"');
      expect(joined).toContain('link "Fleet Status"');
      expect(joined).not.toContain('Link opens in new window');
      expect(joined).toContain('## tablist "Sections" (2 tabs)');
      expect(joined).toContain('textbox (no name) labelled "Asset Tag *" (empty, required)');
      expect(joined).toContain(
        'combobox "Urgency" (required) has 3 options: 1 - Critical | [2 - High] | 3 - Normal (disabled)',
      );
      expect(joined).toContain('textbox "Created By" (= m.chen, read only)');
      expect(joined).toContain('textbox "Notes" (= Replaced seal, changed)');
      expect(joined).toContain('textbox "Assignee" (empty, required)');
      expect(joined).toContain('checkbox "Lock Record" (not checked, marked with an icon)');
      expect(joined).toContain('## table "Parts Used" (1 row)');
      expect(joined).toContain('table columns: Part Code (sorted ascending) | Action');
      expect(joined).toContain('row: VLV-882 | Line 1 button "Remove Part"');
      expect(joined).toContain('button "Save Work Order" (has a menu)');
      expect(parsed.held).toEqual(['button "Remove Part"']);

      expect(readableAction("click('47')", undefined, parsed.elements)).toBe(
        'click button "Remove Part"',
      );
      expect(readableAction("fill(bid='37', 'Updated seal')", parsed.elements)).toBe(
        "fill textbox \"Notes\" with 'Updated seal'",
      );
      expect(readableAction("click('999')", parsed.elements)).toBe("click('999')");
      expect(readableAction('noop()')).toBe('noop()');
    });

    it('supports custom spokenStatePatterns and control state helpers', () => {
      const tree = [
        "RootWebArea 'Custom Form'",
        "\t[1] textbox '[LOCKED] Account Code' value='ACC-000192'",
        "\t[2] combobox 'Tier' value='Gold'",
        "\t\t[3] option 'Silver'",
        "\t\t[4] option 'Gold', selected=true",
        "\t\t[5] option 'Platinum'",
      ].join('\n');

      const parsed = outlineAccessibilityTree(tree, {
        spokenStatePatterns: [{ pattern: /^\[LOCKED\]\s*/, stateFlag: 'readonly' }],
        maxInlineOptions: 1,
      });

      expect(parsed.lines[0]).toBe('textbox "Account Code" (= ACC-000192, read only)');
      expect(parsed.lines[1]).toBe(
        'combobox "Tier" has 3 options: Silver | [Gold] | and 1 more',
      );

      expect(withoutValue(parsed.lines[0])).toBe('textbox "Account Code" (read only)');
      const valueWithOptionsText =
        'textbox "Notes" (= Customer has 2 options: renew or cancel, required)';
      expect(withoutValue(valueWithOptionsText)).toBe('textbox "Notes" (required)');
      expect(controlOf(valueWithOptionsText)).toBe('textbox "Notes"');
      expect(controlOf(parsed.lines[0])).toBe('textbox "Account Code"');
      expect(stateIn(parsed.lines[0])).toBe('read only');
      expect(stateOf(parsed.lines[0])).toBe('(= ACC-000192, read only)');
      expect(stateOf(parsed.lines[1])).toBe('[Gold]');
      expect(unnumbered('link "Ticket INC0010455 (12)"')).toBe('link "Ticket # (#)"');
      expect(identity('link "Ticket INC0099999 (3)"')).toBe(
        identity('link "Ticket INC0010455 (12)"'),
      );
    });
  });

  describe('estimateBpeTokens, clipByTokens, and shorterByTokens', () => {
    it('estimates tokens conservatively and clips without splitting UTF-16 surrogate pairs', () => {
      expect(estimateBpeTokens('')).toBe(0);
      const sample = 'Page P1 · Order #1234567 (https://shop.example.com/orders) 😀';
      const total = estimateBpeTokens(sample);
      expect(total).toBeGreaterThan(10);

      for (let budget = 1; budget <= total + 2; budget += 1) {
        const clipped = clipByTokens(sample, budget);
        expect(estimateBpeTokens(clipped)).toBeLessThanOrEqual(budget);
        // Verify no lone high or low UTF-16 surrogate exists in clipped output.
        for (let i = 0; i < clipped.length; i += 1) {
          const code = clipped.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = clipped.charCodeAt(i + 1);
            expect(next).toBeGreaterThanOrEqual(0xdc00);
            expect(next).toBeLessThanOrEqual(0xdfff);
            i += 1;
          }
        }
      }

      const shortened = shorterByTokens(sample, 6);
      expect(shortened.endsWith(' … (cut)')).toBe(true);
      expect(shorterByTokens('short', 50)).toBe('short');
      expect(clipByTokens('😀x', 2)).toBe('');
    });
  });

  describe('PageAtlas merging, S1 site chrome, K1 sibling kinds, finalize(), and completeness', () => {
    it('deduplicates S1 site chrome across >=12 pages, builds K1 sibling comparisons, and settles via finalize()', () => {
      expect(Atlas).toBe(PageAtlas);
      expect(place('tenant1.corp.app.example/workspace/module/orders/edit')).toBe(
        'app.example/workspace/module/orders/edit',
      );
      expect(place('alpha.co.uk/workspace/module/orders/edit')).toBe(
        'alpha.co.uk/workspace/module/orders/edit',
      );
      expect(place('beta.co.uk/workspace/module/orders/edit')).toBe(
        'beta.co.uk/workspace/module/orders/edit',
      );
      expect(place('tenant1.alpha.co.uk/workspace/module/orders/edit')).toBe(
        'alpha.co.uk/workspace/module/orders/edit',
      );
      expect(titleOf('Step 4 · Order Editor (https://app.example/orders/edit)')).toBe(
        'Order Editor',
      );

      const atlas = new PageAtlas();
      const sharedHeader: Array<[string, string | null]> = [
        ['link "Workspace Home"', null],
        ['link "Directory"', null],
        ['button "Profile Menu"', null],
      ];

      const recordedPages = [];
      const sliceDocs = [];

      // Create 12 pages on portal.example so S1 chrome extraction activates.
      for (let i = 1; i <= 12; i += 1) {
        const isBoard = i <= 3;
        const kind = isBoard
          ? `portal.example/boards/board-${i}`
          : `portal.example/sections/page-${i}`;
        const title = isBoard ? `Board ${i} | Portal` : `Section ${i} | Portal`;
        const url = `https://${kind}`;
        const boardControls: Array<[string, string | null]> = isBoard
          ? [
              ['heading "Board Feed"', null],
              ['button "New Post"', null],
              ['combobox "Sort Posts"', null],
              ['textbox "Filter Posts"', null],
              ...(i === 1 ? ([['button "Delete Board"', null]] as Array<[string, string | null]>) : []),
              ...(i === 2
                ? ([['menuitem "Pin Thread"', 'click button "More"']] as Array<
                    [string, string | null]
                  >)
                : []),
            ]
          : [[`heading "Section ${i}"`, null]];

        const lines: Array<[string, string | null]> = [...sharedHeader, ...boardControls];
        recordedPages.push({ kind, title, url, lines });
        sliceDocs.push({
          kind: 'layout',
          step: i,
          page: kind,
          text:
            `Step ${i} · ${title} (${url})\nPage layout, top to bottom:\n` +
            lines
              .filter(([, after]) => after === null)
              .map(([line]) => line)
              .join('\n'),
        });
      }

      atlas.insert({
        id: 'sess-alpha',
        recorded: recordedPages,
        outlines: outlinesOf(sliceDocs),
      });

      // Add a second session revisiting board-1 where "Filter Posts" becomes disabled
      // and an action opens a modal dialog.
      atlas.insert({
        id: 'sess-beta',
        recorded: [
          {
            kind: 'portal.example/boards/board-1',
            title: 'Board 1 | Portal',
            url: 'https://portal.example/boards/board-1',
            lines: [
              ...sharedHeader,
              ['heading "Board Feed"', null],
              ['button "New Post"', null],
              ['combobox "Sort Posts"', null],
              ['textbox "Filter Posts" (disabled)', null],
              ['dialog "Board Moderation"', 'click button "Moderate"'],
            ],
          },
        ],
        outlines: [],
      });

      const settled = atlas.finalize();
      expect(settled).toHaveLength(12);
      expect(atlas.sites).toHaveLength(1);
      expect(atlas.sites[0].id).toBe('S1');

      const kinds = atlas.kinds();
      expect(kinds).toHaveLength(1);
      expect(kinds[0].id).toBe('K1');
      expect(kinds[0].pages).toHaveLength(3);

      const board1 = atlas.at('portal.example/boards/board-1', 'Board 1 | Portal')!;
      expect(board1).toBeDefined();
      expect(board1.framed).toBe(true);
      expect(board1.sibling?.id).toBe('K1');
      expect(atlas.typical(board1)?.session.id).toBe('sess-alpha');

      const fullMeta = atlas.recordWithMeta(board1);
      expect(fullMeta.complete).toBe(true);
      expect(atlas.isCompleteRecord(board1)).toBe(true);
      expect(fullMeta.text).toContain('without the header and menu of S1');
      expect(fullMeta.text).not.toContain('link "Workspace Home"');
      expect(fullMeta.text).toContain('Not in the same state in all recordings');
      expect(fullMeta.text).toContain('After click button "Moderate": dialog "Board Moderation"');

      // Tightening limit forces an outline excerpt and marks complete = false.
      const excerptMeta = atlas.recordWithMeta(board1, { limit: 8 });
      expect(excerptMeta.complete).toBe(false);
      expect(atlas.isCompleteRecord(board1, { limit: 8 })).toBe(false);

      const siteText = atlas.siteRecord(atlas.sites[0]);
      expect(siteText).toContain('Site S1 · portal.example');
      expect(siteText).toContain('link "Workspace Home"');

      const kindText = atlas.kindRecord(kinds[0]);
      expect(kindText).toContain('Kind K1 · 3 pages of one kind');
      expect(kindText).toContain('On all of them:');
      expect(kindText).toContain('button "Delete Board"');

      const namedMatches = atlas.named('Compare the Board 1 page and Section 5 page');
      expect(namedMatches.length).toBeGreaterThanOrEqual(1);
      expect(atlas.list()).toContain('S1 |');
      expect(atlas.list()).toContain('K1 |');
    });

    it('marks pages with beyond > 0 as incomplete excerpts', () => {
      const atlas = new PageAtlas();
      const kind = 'erp.example/ledger/entries';
      const title = 'Ledger Entries';
      const url = 'https://erp.example/ledger/entries';
      atlas.insert({
        id: 's1',
        recorded: [
          {
            kind,
            title,
            url,
            beyond: 14,
            lines: [['button "Post Entry"', null]],
          },
        ],
        outlines: outlinesOf([
          {
            kind: 'layout',
            step: 1,
            page: kind,
            text: `Step 1 · ${title} (${url})\nPage layout, top to bottom:\nbutton "Post Entry"`,
          },
        ]),
      });

      const [page] = atlas.finalize();
      const result = atlas.recordWithMeta(page);
      expect(result.complete).toBe(false);
      expect(result.text).toContain('at least 14 more controls');
    });
  });

  describe('PackedHybridView BM25 parity, dense + RRF fusion, hydration, and takeTurns', () => {
    it('matches BM25Index.search() scores identically and supports dense fusion, hydration, and session fairness', () => {
      expect(View).toBe(PackedHybridView);
      const wordTable = new WordTable();

      const artifacts: PackedSessionArtifact[] = [
        {
          key: 's1-key',
          id: 's1',
          goal: 'Update harbor berth allocation',
          docs: [
            {
              kind: 'layout',
              step: 1,
              page: 'harbor.example/berths',
              text:
                'Step 1 · Harbor Berths (https://harbor.example/berths)\nPage layout, top to bottom:\n' +
                'combobox "Vessel Class" (= Catamaran)\nbutton "Assign Pier"\nrow: Berth A4 | Occupied',
              vector: encodeFloat32Base64([0.9, 0.1, 0.0, 0.0]),
            },
            {
              kind: 'steps',
              step: 0,
              text: 'Goal: Update harbor berth allocation\n1. click button "Assign Pier" → Harbor Berths',
              vector: [0.6, 0.4, 0.0, 0.0],
            },
            {
              kind: 'change',
              step: 2,
              page: 'harbor.example/berths',
              text:
                'Step 2 · Harbor Berths (https://harbor.example/berths)\nChanges:\n' +
                '+ alert "Pier assignment confirmed for Catamaran"',
              vector: new Float32Array([0.8, 0.2, 0.0, 0.0]),
            },
          ],
          pages: [
            {
              kind: 'harbor.example/berths',
              title: 'Harbor Berths',
              url: 'https://harbor.example/berths',
              names: ['Vessel Class', 'Assign Pier'],
              lines: [
                ['combobox "Vessel Class"', null],
                ['button "Assign Pier"', null],
              ],
            },
          ],
        },
        {
          key: 's2-key',
          id: 's2',
          goal: 'Inspect customs manifest tariff codes',
          docs: [
            {
              kind: 'layout',
              step: 1,
              page: 'harbor.example/berths',
              text:
                'Step 1 · Harbor Berths (https://harbor.example/berths)\nPage layout, top to bottom:\n' +
                'combobox "Vessel Class" (= Schooner)\nbutton "Assign Pier"\nrow: Berth B9 | Reserved for Schooner',
              vector: [0.2, 0.8, 0.1, 0.0],
            },
            {
              kind: 'page',
              step: 2,
              page: 'harbor.example/manifests',
              text:
                'Step 2 · Customs Manifests (https://harbor.example/manifests)\n' +
                'Arrived by: click link "Manifests"\ntextbox "Tariff Schedule" (= HS-8903.92)',
              vector: [0.0, 0.1, 0.95, 0.05],
            },
          ],
          pages: [
            {
              kind: 'harbor.example/berths',
              title: 'Harbor Berths',
              url: 'https://harbor.example/berths',
              names: ['Vessel Class', 'Assign Pier'],
              lines: [
                ['combobox "Vessel Class"', null],
                ['button "Assign Pier"', null],
              ],
            },
            {
              kind: 'harbor.example/manifests',
              title: 'Customs Manifests',
              url: 'https://harbor.example/manifests',
              names: ['Tariff Schedule', 'Manifests'],
              lines: [['textbox "Tariff Schedule"', null]],
            },
          ],
        },
      ];

      const view = new PackedHybridView({ wordTable });
      const referenceBm25 = new BM25Index();
      let globalIdx = 0;
      for (const artifact of artifacts) {
        const prepared = preparePackedSession(artifact, { wordTable });
        view.insert(prepared);
        for (const doc of artifact.docs) {
          referenceBm25.addDocument(String(globalIdx), doc.text);
          globalIdx += 1;
        }
      }
      view.finalize();

      for (const query of [
        'Catamaran pier assignment',
        'Tariff Schedule HS-8903.92',
        'Schooner Schooner berth',
      ]) {
        const expected = referenceBm25.search(query, 10);
        const actual = view.lexical(query, 10);
        expect(actual.map((hit) => String(hit.n))).toEqual(expected.map((hit) => hit.id));
        for (let i = 0; i < expected.length; i += 1) {
          expect(actual[i].score).toBeCloseTo(expected[i].score, 12);
        }
      }

      const denseHits = view.dense([0.0, 0.1, 0.95, 0.05], 5);
      expect(denseHits[0].n).toBe(4);

      const fused = view.fuse(denseHits, view.lexical('Tariff Schedule', 5));
      expect(fused[0].id).toBe('4');

      expect(view.rare('Schooner Harbor Berths')).toContain('schooner');

      const loaded = new LoadedAtlasQueryState();
      const berthsPage = view.atlas.find('P1')!;
      loaded.found.set(berthsPage, [{ session: view.locate(3).session, position: 0, rank: 1 }]);
      loaded.words.add('schooner');

      const hydratedPage = view.slice(0, loaded);
      expect(hydratedPage.id).toBe('P1');
      expect(hydratedPage.kind).toBe('page record');
      expect(hydratedPage.complete).toBe(true);
      expect(hydratedPage.text).toContain('Schooner');

      expect(view.record('P1', loaded)).toBe(hydratedPage);
      expect(view.record('s2/1', loaded)?.text).toContain('HS-8903.92');
      expect(view.steps('s1', loaded)).toHaveLength(1);
      expect(view.span('s1', 1, 2, loaded).length).toBeGreaterThanOrEqual(2);

      // Verify takeTurns per-session fairness cap: max(3, ceil(4 / 8)) = 3 per session first.
      const noisySessionDocs = Array.from({ length: 6 }, (_, idx) => () => ({
        id: `noisy/${idx}`,
        session: 'noisy',
      }));
      const quietSessionDocs = [() => ({ id: 'quiet/0', session: 'quiet' })];
      const selected = takeTurns([noisySessionDocs, quietSessionDocs], 4);
      expect(selected.map((d) => d.id)).toContain('quiet/0');
      expect(selected).toHaveLength(4);
    });
  });

  describe('packMemoryItemsByTokens & formatAtlasRecordHeader', () => {
    it('formats completeness tags, enforces maxTokens strictly, and shares zero fixed sentences across unrelated queries', () => {
      expect(
        formatAtlasRecordHeader({
          id: 'P1',
          kind: 'page record',
          complete: true,
          text: 'Page P1 · Billing',
        }),
      ).toBe('[P1] page record (complete outline)');

      expect(
        formatAtlasRecordHeader({
          id: 'P2',
          kind: 'page record',
          complete: false,
          text: 'Page P2 · Logs',
        }),
      ).toBe('[P2] page record (excerpt)');

      expect(
        formatAtlasRecord({
          id: 'sess-9/3',
          kind: 'change',
          of: 'P1',
          goal: 'Submit quarterly tax filing',
          text: '+ alert "Filing accepted"',
        }),
      ).toContain('[sess-9/3] change on page P1\nSession goal: Submit quarterly tax filing');

      const largeDocs = Array.from({ length: 5 }, (_, idx) => ({
        id: `P${idx + 1}`,
        kind: 'page record',
        complete: idx % 2 === 0,
        text: Array.from(
          { length: 40 },
          (__, row) => `row: Record-${idx}-${row} | Status Active | Amount $${(row + 1) * 125}.00`,
        ).join('\n'),
      }));

      for (const maxTokens of [45, 120, 320, 900]) {
        const packed = packMemoryItemsByTokens(
          largeDocs,
          ['Premise check: Billing Console has no "Wire Export" button.'],
          maxTokens,
        );
        expect(packed.length).toBeGreaterThan(0);
        const totalTokens = packed.reduce(
          (sum, item) => sum + estimateBpeTokens(item.value),
          0,
        );
        expect(totalTokens).toBeLessThanOrEqual(maxTokens);
      }

      // Build two completely independent views on disjoint domains and prove zero shared sentences.
      const wtA = new WordTable();
      const viewA = new PackedHybridView({ wordTable: wtA });
      viewA.insert(
        preparePackedSession(
          {
            key: 'aviation-1',
            id: 'av-901',
            goal: 'Log turbine blade borescope inspection',
            docs: [
              {
                kind: 'layout',
                step: 1,
                page: 'hangar.aero/turbines',
                text:
                  'Step 1 · Turbine Borescope Log (https://hangar.aero/turbines)\nPage layout, top to bottom:\n' +
                  'textbox "Serial Number" (= CFM56-7B24)\nbutton "Certify Airworthy"',
              },
            ],
            pages: [
              {
                kind: 'hangar.aero/turbines',
                title: 'Turbine Borescope Log',
                url: 'https://hangar.aero/turbines',
                names: ['Serial Number', 'Certify Airworthy'],
                lines: [
                  ['textbox "Serial Number"', null],
                  ['button "Certify Airworthy"', null],
                ],
              },
            ],
          },
          { wordTable: wtA },
        ),
      );

      const wtB = new WordTable();
      const viewB = new PackedHybridView({ wordTable: wtB });
      viewB.insert(
        preparePackedSession(
          {
            key: 'botany-1',
            id: 'herb-204',
            goal: 'Catalog alpine specimen accession',
            docs: [
              {
                kind: 'layout',
                step: 1,
                page: 'herbarium.org/specimens',
                text:
                  'Step 1 · Specimen Vault (https://herbarium.org/specimens)\nPage layout, top to bottom:\n' +
                  'combobox "Genus" (= Gentiana)\nbutton "Print Archival Label"',
              },
            ],
            pages: [
              {
                kind: 'herbarium.org/specimens',
                title: 'Specimen Vault',
                url: 'https://herbarium.org/specimens',
                names: ['Genus', 'Print Archival Label'],
                lines: [
                  ['combobox "Genus"', null],
                  ['button "Print Archival Label"', null],
                ],
              },
            ],
          },
          { wordTable: wtB },
        ),
      );

      const [aviationPage] = viewA.finalize();
      const [botanyPage] = viewB.finalize();

      // Use distinct page IDs/records across two unrelated queries (`P1` vs `P2` or moment + page)
      // to verify packMemoryItemsByTokens injects zero shared fixed coaching sentences.
      botanyPage.id = 'P2';

      const itemsA = packMemoryItemsByTokens([viewA.page(aviationPage)], undefined, 600);
      const itemsB = packMemoryItemsByTokens([viewB.page(botanyPage)], undefined, 600);

      const sentencesA = extractSentences(itemsA);
      const sentencesB = extractSentences(itemsB);
      const shared = [...sentencesA].filter((s) => sentencesB.has(s));
      expect(shared).toEqual([]);
    });
  });

  describe('checkControlPremise, supportAnalysis, extractSupportedAnswer, and verifyCitedQuotes', () => {
    it('detects missing or misplaced UI controls in checkControlPremise', () => {
      const session = preparePremisePages([
        {
          title: 'Account Settings | Billing',
          url: 'https://billing.example/settings',
          names: ['Payment Method', 'Tax Exemptions', 'Save Preferences'],
        },
        {
          title: 'Invoice Ledger | Billing',
          url: 'https://billing.example/invoices',
          names: ['Download PDF', 'Manage Attachments', 'Refund Invoice'],
        },
      ]);

      expect(
        checkControlPremise([session], 'On the "Account Settings" page, click "Save Preferences" button'),
      ).toBeUndefined();

      expect(
        checkControlPremise(
          [session],
          'On the "Account Settings" page, what happens when clicking the "Manage Attachments" button?',
        ),
      ).toBe(
        'Account Settings | Billing does not show “Manage Attachments” in memory. It appears on Invoice Ledger | Billing (https://billing.example/invoices).',
      );

      const missingEverywhere = checkControlPremise(
        [session],
        'Where is the "Download CSV Archive" button located?',
      );
      expect(missingEverywhere).toContain('No page in memory shows “Download CSV Archive”.');
      expect(missingEverywhere).toContain('“Download PDF” on Invoice Ledger | Billing');
    });

    it('builds grounded instructions, extracts supported answers without guessing on Unresolved, and verifies cited quotes', () => {
      const instructions = buildSupportAnalysisInstructions({ rounds: true, maxWords: 180 });
      expect(instructions).toContain('## Support Analysis');
      expect(instructions).toContain('Supported answer:');
      expect(instructions).toContain('Unresolved:');
      expect(instructions).toContain('(complete outline)');

      const resolvedMcq = [
        '## Support Analysis',
        '- [P1] shows combobox "Impact" with selected value "3 - Low" and button "Manage Attachments".',
        'Supported answer: B. 3 - Low',
      ].join('\n');
      expect(isUnresolvedAnalysis(resolvedMcq)).toBe(false);
      expect(extractSupportedAnswer(resolvedMcq, true)).toBe('B');
      expect(extractSupportedAnswer(resolvedMcq, false)).toBe('B. 3 - Low');
      expect(extractSupportedAnswer('**Supported answer:** B. 3 - Low', true)).toBe('B');
      expect(isUnresolvedAnalysis('**Supported answer:** Unknown')).toBe(true);
      expect(extractSupportedAnswer('**Supported answer:** Unknown')).toBe('');

      const unresolved = [
        '## Support Analysis',
        '- [P1] is an excerpt and omits the Security tab.',
        'Unresolved: The Security tab controls were not captured in the recorded sessions.',
      ].join('\n');
      expect(isUnresolvedAnalysis(unresolved)).toBe(true);
      expect(isUnresolvedAnalysis('## Support Analysis\n- [P1] shows combobox "Impact".')).toBe(true);
      expect(extractSupportedAnswer(unresolved)).toBe('');
      expect(extractSupportedAnswer(unresolved, true)).toBe('');

      const quotedLiteralUnresolved = [
        '## Support Analysis',
        '- [s1/2] shows combobox "Ticket State" set to "Unresolved".',
        'Supported answer: "Unresolved"',
      ].join('\n');
      expect(isUnresolvedAnalysis(quotedLiteralUnresolved)).toBe(false);
      expect(extractSupportedAnswer(quotedLiteralUnresolved)).toBe('"Unresolved"');

      const p1 = {
        id: 'P1',
        text: 'combobox "Impact" (= 3 - Low, required)\nbutton "Manage Attachments"',
      };
      const p2 = {
        id: 'P2',
        text: 'heading "Escalation Matrix"',
      };
      const seen = new Map([['P1', p1]]);

      // Bracketed citation consults lookup for P2; unbracketed P3 in prose does not consult lookup.
      const cited = extractCitedRecords(
        'Observed on [P1] and [P2] for Priority P3 tickets.',
        seen,
        (id) => (id === 'P2' ? p2 : { id, text: 'unread' }),
      );
      expect(cited.map((d) => d.id)).toEqual(['P1', 'P2']);

      const unbracketedOnly = extractCitedRecords(
        'Priority P1. Also see sess.v1/2. Priority P2 appeared in notes.',
        new Map([
          ['P1', p1],
          ['sess.v1/2', { id: 'sess.v1/2', text: 'step slice' }],
        ]),
        (id) => (id === 'P2' ? p2 : undefined),
      );
      expect(unbracketedOnly.map((d) => d.id)).toEqual(['P1', 'sess.v1/2']);

      const analysisWithFabrication = [
        '## Support Analysis',
        '- [P1] contains combobox "Impact" set to "3 - Low" alongside button "Auto-Escalate SLA".',
        '- In plain words, users can attach supporting files from the form.',
        'Supported answer: 3 - Low',
      ].join('\n');

      const verification = verifyCitedQuotes(analysisWithFabrication, [p1, p2], {
        stripUnverified: true,
        unverifiedAnnotation: ' (paraphrased)',
      });

      expect(verification.verifiedQuotes.map((q) => q.quote)).toEqual(['Impact', '3 - Low']);
      expect(verification.unverifiedQuotes.map((q) => q.quote)).toEqual(['Auto-Escalate SLA']);
      expect(verification.verifiedText).toContain('"Impact"');
      expect(verification.verifiedText).toContain('"3 - Low"');
      expect(verification.verifiedText).not.toContain('"Auto-Escalate SLA"');
      expect(verification.verifiedText).toContain('Auto-Escalate SLA (paraphrased)');
      expect(verification.verifiedText).toContain(
        'In plain words, users can attach supporting files from the form.',
      );
    });

    it('covers secondary-state truncation completeness, truncated complete-record header downgrade, dense embedding-free exclusion, and linear-time pathological inputs', () => {
      // 1. Secondary arrival state with > 6 extra arrival controls (at limit=1000) marks complete = false.
      const atlas = new PageAtlas();
      const kind = 'console.example/incident';
      const title = 'Incident Editor';
      const url = 'https://console.example/incident';
      const baseLines: Array<[string, string | null]> = Array.from(
        { length: 10 },
        (_, idx) => [`textbox "Base Field ${idx + 1}"`, null],
      );
      const extraArrivalLines: Array<[string, string | null]> = Array.from(
        { length: 22 },
        (_, idx) => [`textbox "Extra Field ${idx + 1}"`, null],
      );
      atlas.insert({
        id: 'base-sess',
        recorded: [{ kind, title, url, lines: baseLines }],
        outlines: outlinesOf([
          {
            kind: 'layout',
            step: 1,
            page: kind,
            text:
              `Step 1 · ${title} (${url})\nPage layout, top to bottom:\n` +
              baseLines.map(([line]) => line).join('\n'),
          },
        ]),
      });
      atlas.insert({
        id: 'alt-sess',
        recorded: [{ kind, title, url, lines: extraArrivalLines }],
        outlines: outlinesOf([
          {
            kind: 'layout',
            step: 1,
            page: kind,
            text:
              `Step 1 · ${title} (${url})\nPage layout, top to bottom:\n` +
              extraArrivalLines.map(([line]) => line).join('\n'),
          },
        ]),
      });
      // Base controls appear in 4 sessions (score 40 > 22) so base-sess is chosen as typical.
      for (const extraSessId of ['base-sess-2', 'base-sess-3', 'base-sess-4']) {
        atlas.insert({
          id: extraSessId,
          recorded: [{ kind, title, url, lines: baseLines }],
          outlines: [],
        });
      }
      const [settledIncident] = atlas.finalize();
      expect(atlas.typical(settledIncident)?.session.id).toBe('base-sess');
      const secondaryTruncated = atlas.recordWithMeta(settledIncident, { limit: 1000 });
      expect(secondaryTruncated.complete).toBe(false);
      expect(secondaryTruncated.text).toContain('Another state of this page');
      expect(secondaryTruncated.text).toContain('textbox "Extra Field 22"');

      // 2. packMemoryItemsByTokens downgrades `(complete outline)` to `(excerpt)` when truncated,
      // including under a custom countTokens that charges `(excerpt)` more than `(complete outline)`.
      const completeDoc = {
        id: 'P1',
        kind: 'page record',
        complete: true,
        text: Array.from(
          { length: 60 },
          (_, idx) => `textbox "Field ${idx + 1}" (= Value-${idx + 1}, required)`,
        ).join('\n'),
      };
      const singleChunkCut = packMemoryItemsByTokens([completeDoc], undefined, 75);
      expect(singleChunkCut.length).toBeGreaterThan(0);
      expect(singleChunkCut[0].value).toContain('[P1] page record (excerpt)');
      expect(singleChunkCut[0].value).not.toContain('(complete outline)');

      const multiChunkCut = packMemoryItemsByTokens([completeDoc], undefined, 260, {
        maxItemChars: 180,
      });
      expect(multiChunkCut.length).toBeGreaterThan(1);
      expect(multiChunkCut[0].value).toContain('[P1] page record (excerpt)');
      expect(multiChunkCut[0].value).not.toContain('(complete outline)');

      const adversarialCount = (s: string): number =>
        s.length + (s.includes('(excerpt)') ? 20 : 0);
      for (const cap of [181, 195]) {
        const tightMultiChunk = packMemoryItemsByTokens([completeDoc], undefined, cap, {
          countTokens: adversarialCount,
          safetyFactor: 1,
          templateOverheadTokens: 0,
          perItemOverheadTokens: 0,
          maxItemChars: 205,
        });
        expect(tightMultiChunk.length).toBeGreaterThan(0);
        expect(tightMultiChunk[0].value).toContain('[P1] page record (excerpt)');
        expect(tightMultiChunk[0].value).not.toContain('(complete outline)');
        expect(
          tightMultiChunk.reduce((sum, item) => sum + adversarialCount(item.value), 0),
        ).toBeLessThanOrEqual(cap);
      }

      // 3. PackedHybridView.dense() excludes embedding-free sessions even against negative similarity.
      const wt = new WordTable();
      const mixedView = new PackedHybridView({ wordTable: wt });
      mixedView.insert(
        preparePackedSession(
          {
            key: 'no-vec-1',
            id: 'no-vec',
            docs: [{ kind: 'page', step: 1, text: 'Step 1 · Plain lexical slice' }],
            pages: [
              {
                kind: 'plain.example/home',
                title: 'Home',
                url: 'https://plain.example/home',
                names: ['Home'],
                lines: [['heading "Home"', null]],
              },
            ],
          },
          { wordTable: wt },
        ),
      );
      mixedView.insert(
        preparePackedSession(
          {
            key: 'vec-1',
            id: 'with-vec',
            docs: [
              {
                kind: 'page',
                step: 1,
                text: 'Step 1 · Embedded opposite slice',
                vector: [-1, 0],
              },
            ],
            pages: [
              {
                kind: 'vec.example/home',
                title: 'Vector Home',
                url: 'https://vec.example/home',
                names: ['Vector Home'],
                lines: [['heading "Vector Home"', null]],
              },
            ],
          },
          { wordTable: wt },
        ),
      );
      const denseOnly = mixedView.dense([1, 0], 5);
      expect(denseOnly).toHaveLength(1);
      expect(denseOnly[0].n).toBe(1);
      expect(denseOnly[0].score).toBeCloseTo(-1, 6);

      // 4. Linear-time processing on long repeated patterns (CodeQL ReDoS regression guard).
      const startedAt = Date.now();
      const repeatedOptions = 'textbox "X"' + ' has 0 option: '.repeat(3000);
      expect(withoutValue(repeatedOptions)).toBe(repeatedOptions);
      expect(controlOf(repeatedOptions).length).toBeGreaterThan(10);
      expect(stateOf('['.repeat(20000))).toBe('(nothing set)');
      expect(readableAction(`click('1'${' '.repeat(20000)}`)).toContain("click('1'");
      expect(atlas.named(`${'\n'.repeat(5000)}Compare ${' '.repeat(5000)} pages`)).toBeDefined();
      expect(extractSupportedAnswer(`conclusion:${'\t'.repeat(20000)}`)).toBe('');
      expect(extractCitedRecords('-'.repeat(20000), new Map())).toEqual([]);
      expect(extractCitedRecords('['.repeat(20000), new Map())).toEqual([]);
      expect(verifyCitedQuotes('['.repeat(20000), []).verifiedQuotes).toEqual([]);
      expect(Date.now() - startedAt).toBeLessThan(1000);
    });

    it('covers expanded control/page premise checks, label augmentation from lines, view-local rare words, session ordinals, recency tie-break, controlsComplete, and strict per-citation quote verification', () => {
      // 1. Expanded premise check: non-meta "contains", 2-page comparison, multi-control reporting,
      //    targets.size > 2 global absence, and form/dialog/modal/toggle/filter/textbox roles.
      const premiseSession = preparePremisePages([
        {
          title: 'Account Settings | Billing',
          url: 'https://billing.example/settings',
          names: ['Payment Method', 'Auto-Pay', 'Save Preferences'],
        },
        {
          title: 'Invoice Ledger | Billing',
          url: 'https://billing.example/invoices',
          names: ['Download PDF', 'Manage Attachments', 'Refund Invoice'],
        },
        {
          title: 'Audit Trail | Security',
          url: 'https://billing.example/audit',
          names: ['Export Audit CSV', 'Session IP'],
        },
      ]);

      // Non-meta "contains" is checked rather than aborted.
      const containsQuestion = checkControlPremise(
        [premiseSession],
        'Which page contains the "Wire Transfer" button?',
      );
      expect(containsQuestion).toContain('No page in memory shows “Wire Transfer”.');

      // Meta-string "contains the word ..." still aborts without false premise notes.
      expect(
        checkControlPremise(
          [premiseSession],
          'Which button contains the word "Transfer" on the "Account Settings" page?',
        ),
      ).toBeUndefined();

      // Extended target nouns (dialog/form) and control roles (toggle/filter/textbox).
      expect(
        checkControlPremise(
          [premiseSession],
          'In the "Account Settings" form, enable the "Auto-Pay" toggle.',
        ),
      ).toBeUndefined();

      // 2-page target check + collecting ALL unmatched controls in one pass.
      const twoTargetsMultiControls = checkControlPremise(
        [premiseSession],
        'Compare the "Export Audit CSV" button and the "Wire Transfer" filter across the "Account Settings" page and the "Invoice Ledger" table.',
      );
      expect(twoTargetsMultiControls).toBeDefined();
      expect(twoTargetsMultiControls).toContain(
        'Account Settings | Billing and Invoice Ledger | Billing do not show “Export Audit CSV” in memory. It appears on Audit Trail | Security (https://billing.example/audit).',
      );
      expect(twoTargetsMultiControls).toContain('No page in memory shows “Wire Transfer”.');

      // targets.size > 2 still runs global absence check for nonexistent controls.
      const threeTargetsGlobalAbsence = checkControlPremise(
        [premiseSession],
        'Across the "Account Settings" page, "Invoice Ledger" table, and "Audit Trail" view, where is the "Quantum Export" switch?',
      );
      expect(threeTargetsGlobalAbsence).toContain('No page in memory shows “Quantum Export”.');

      // 2. preparePackedSession augments labels from page.lines ("Save Draft" composite button + table columns)
      //    and PackedHybridView.rare() ignores words whose current-view DF is 0.
      const sharedWords = new WordTable();
      const firstView = new PackedHybridView({ wordTable: sharedWords });
      firstView.insert(
        preparePackedSession(
          {
            key: 'other-view-1',
            id: 'other-1',
            docs: [{ kind: 'page', step: 1, text: 'Step 1 · Rare token xylophonequasar appears here' }],
            pages: [
              {
                kind: 'other.example/home',
                title: 'Other Home',
                url: 'https://other.example/home',
                names: ['Other Home'],
                lines: [['heading "Other Home"', null]],
              },
            ],
          },
          { wordTable: sharedWords },
        ),
      );
      expect(firstView.rare('xylophonequasar')).toEqual(['xylophonequasar']);

      const secondView = new PackedHybridView({ wordTable: sharedWords });
      const packedS1 = preparePackedSession(
        {
          key: 'aug-s1',
          id: 'aug-1',
          goal: 'Draft invoice line',
          docs: [
            {
              kind: 'layout',
              step: 1,
              page: 'erp.example/drafts',
              text:
                'Step 1 · Draft Editor (https://erp.example/drafts)\nPage layout, top to bottom:\n' +
                'table columns: SKU Code (sorted ascending) | Unit Cost\nbutton "Save Draft"',
            },
            {
              kind: 'change',
              step: 2,
              page: 'erp.example/drafts',
              text: 'Step 2 · Draft Editor (https://erp.example/drafts)\n+ status "Saved v1"',
            },
          ],
          pages: [
            {
              kind: 'erp.example/drafts',
              title: 'Draft Editor',
              url: 'https://erp.example/drafts',
              // Simulate split child StaticText names without composite button label
              names: ['Save', 'Draft'],
              lines: [['button "Save Draft"', null]],
            },
          ],
        },
        { wordTable: sharedWords },
      );
      const packedS2 = preparePackedSession(
        {
          key: 'aug-s2',
          id: 'aug-2',
          goal: 'Publish invoice line',
          docs: [
            {
              kind: 'layout',
              step: 1,
              page: 'erp.example/drafts',
              text:
                'Step 1 · Draft Editor (https://erp.example/drafts)\nPage layout, top to bottom:\n' +
                'table columns: SKU Code (sorted ascending) | Unit Cost\nbutton "Save Draft"',
            },
            {
              kind: 'change',
              step: 2,
              page: 'erp.example/drafts',
              text: 'Step 2 · Draft Editor (https://erp.example/drafts)\n+ status "Published v2"',
            },
          ],
          pages: [
            {
              kind: 'erp.example/drafts',
              title: 'Draft Editor',
              url: 'https://erp.example/drafts',
              names: ['Save', 'Draft'],
              lines: [['button "Save Draft"', null]],
            },
          ],
        },
        { wordTable: sharedWords },
      );

      // Composite button "Save Draft" and sorted column "SKU Code" pass premise check cleanly.
      expect(
        checkControlPremise(
          [packedS1],
          'On the "Draft Editor" page, click the "Save Draft" button and sort the "SKU Code" column.',
        ),
      ).toBeUndefined();

      secondView.insert(packedS1);
      // Single-session dynamic header omits [Session #1 of 1].
      const singleMoment = secondView.record('aug-1/1');
      expect(singleMoment).toBeDefined();
      expect(formatAtlasRecordHeader(singleMoment!)).toBe(
        '[aug-1/1] change on page P1\nSession goal: Draft invoice line',
      );

      secondView.insert(packedS2);
      secondView.finalize();

      // Absent cross-view word has DF=0 in secondView -> excluded by rare().
      expect(secondView.rare('xylophonequasar Published')).not.toContain('xylophonequasar');
      expect(secondView.rare('xylophonequasar Published')).toContain('published');

      // Multi-session dynamic headers surface [Session #k of N], and equal-structure typical() prefers most recent session (aug-2).
      const multiLoaded = new LoadedAtlasQueryState();
      const m1 = secondView.record('aug-1/1', multiLoaded)!;
      const m2 = secondView.record('aug-2/1', multiLoaded)!;
      expect(m1.insertOrdinal).toBe(1);
      expect(m2.insertOrdinal).toBe(2);
      expect(formatAtlasRecordHeader(m1)).toContain('[aug-1/1] [Session #1 of 2] change on page P1');
      expect(formatAtlasRecordHeader(m2)).toContain('[aug-2/1] [Session #2 of 2] change on page P1');

      const draftPage = secondView.atlas.find('P1')!;
      expect(secondView.atlas.typical(draftPage)?.session.id).toBe('aug-2');

      // 3. controlsComplete distinguishes table-row excerpting from omitted controls.
      const tableAtlas = new PageAtlas();
      const tableKind = 'erp.example/orders';
      const tableTitle = 'Orders Grid';
      const tableUrl = 'https://erp.example/orders';
      const controlLines: Array<[string, string | null]> = [
        ['textbox "Search Orders"', null],
        ['button "Export Orders"', null],
      ];
      const manyRows = Array.from(
        { length: 40 },
        (_, idx) => `row: ORD-${1000 + idx} | Paid | $${(idx + 1) * 50}.00`,
      );
      tableAtlas.insert({
        id: 'tbl-1',
        recorded: [{ kind: tableKind, title: tableTitle, url: tableUrl, lines: controlLines }],
        outlines: outlinesOf([
          {
            kind: 'layout',
            step: 1,
            page: tableKind,
            text:
              `Step 1 · ${tableTitle} (${tableUrl})\nPage layout, top to bottom:\n` +
              ['textbox "Search Orders"', ...manyRows, 'button "Export Orders"'].join('\n'),
          },
        ]),
      });
      const [ordersPage] = tableAtlas.finalize();
      const rowExcerpted = tableAtlas.recordWithMeta(ordersPage, { limit: 80 });
      expect(rowExcerpted.complete).toBe(false);
      expect(rowExcerpted.controlsComplete).toBe(true);

      const controlsExcerpted = tableAtlas.recordWithMeta(ordersPage, { limit: 4 });
      expect(controlsExcerpted.complete).toBe(false);
      expect(controlsExcerpted.controlsComplete).toBe(false);

      // 4. Strict per-citation verifyCitedQuotes (>= 3 non-whitespace chars, [R3] support, no cross-record leak, rejects unknown IDs).
      const recP1 = { id: 'P1', text: 'status "Open"\nbutton "Submit"' };
      const recP9 = { id: 'P9', text: 'status "Closed"\nbutton "Archive"' };
      const recR3 = { id: 'R3', text: 'toggle "MFA" (= Yes)' };

      const strictText = [
        '- [P1] shows status "Closed".', // Misattributed to P1 (actually on P9) -> rejected!
        '- [R3] shows toggle "MFA" set to "Yes".', // 3-char quotes verified against [R3]!
        '- [P99] shows status "Open".', // Unknown record ID P99 -> rejected even though P1 has "Open"!
        '- [P1, P404] shows status "Open".', // Line cites unknown P404 alongside P1 -> rejected!
      ].join('\n');

      const strictCheck = verifyCitedQuotes(strictText, [recP1, recP9, recR3], {
        stripUnverified: true,
      });
      expect(strictCheck.verifiedQuotes.map((q) => q.quote)).toEqual(['MFA', 'Yes']);
      expect(strictCheck.unverifiedQuotes.map((q) => q.quote)).toEqual(['Closed', 'Open', 'Open']);
      expect(strictCheck.unknownCitedIds).toEqual(['P99', 'P404']);

      // 5. Reusing a PreparedPackedSession across multiple PackedHybridView instances keeps view-local 1..N ordinals.
      expect(packedS2.insertOrdinal).toBeUndefined();
      const thirdView = new PackedHybridView({ wordTable: sharedWords });
      const packedS3 = preparePackedSession(
        {
          key: 'aug-s3',
          id: 'aug-3',
          goal: 'Archive invoice line',
          docs: [
            {
              kind: 'change',
              step: 1,
              page: 'erp.example/drafts',
              text: 'Step 1 · Draft Editor (https://erp.example/drafts)\n+ status "Archived v3"',
            },
          ],
          pages: [
            {
              kind: 'erp.example/drafts',
              title: 'Draft Editor',
              url: 'https://erp.example/drafts',
              names: ['Archive'],
              lines: [['button "Archive"', null]],
            },
          ],
        },
        { wordTable: sharedWords },
      );
      thirdView.insert(packedS2);
      thirdView.insert(packedS3);
      thirdView.finalize();
      const thirdLoaded = new LoadedAtlasQueryState();
      expect(formatAtlasRecordHeader(thirdView.record('aug-2/1', thirdLoaded)!)).toContain(
        '[aug-2/1] [Session #1 of 2] change on page P1',
      );
      expect(formatAtlasRecordHeader(thirdView.record('aug-3/0', thirdLoaded)!)).toContain(
        '[aug-3/0] [Session #2 of 2] change on page P1',
      );

      // 6. Differently titled pages sharing the same kind isolate layout control augmentation by title.
      const siblingTitledSession = preparePackedSession(
        {
          key: 'sib-titled',
          id: 'sib-1',
          goal: 'Compare editors',
          docs: [
            {
              kind: 'layout',
              step: 1,
              page: 'erp.example/editor',
              text: 'Step 1 · Invoice Editor (https://erp.example/editor)\nPage layout, top to bottom:\nbutton "Send Invoice"',
            },
            {
              kind: 'layout',
              step: 2,
              page: 'erp.example/editor',
              text: 'Step 2 · Quote Editor (https://erp.example/editor)\nPage layout, top to bottom:\nbutton "Send Quote"',
            },
          ],
          pages: [
            {
              kind: 'erp.example/editor',
              title: 'Invoice Editor',
              url: 'https://erp.example/editor',
              names: ['Invoice'],
              lines: [],
            },
            {
              kind: 'erp.example/editor',
              title: 'Quote Editor',
              url: 'https://erp.example/editor',
              names: ['Quote'],
              lines: [],
            },
          ],
        },
        { wordTable: sharedWords },
      );
      expect(
        checkControlPremise(
          [siblingTitledSession],
          'On the "Invoice Editor" page, click the "Send Invoice" button.',
        ),
      ).toBeUndefined();
      expect(
        checkControlPremise(
          [siblingTitledSession],
          'On the "Invoice Editor" page, click the "Send Quote" button.',
        ),
      ).toContain('Invoice Editor does not show “Send Quote” in memory.');

      // 7. Control names containing page-target words ("Export table button") are checked as controls,
      // and bracketed tokens inside quoted UI labels ("Archive [P99]") do not trigger unknown citation rejections.
      expect(
        checkControlPremise([packedS1], 'Click the Export table button.'),
      ).toContain('No page in memory shows “Export table”.');
      expect(
        checkControlPremise([packedS1], 'Does the Save Draft button toggle the panel?'),
      ).toBeUndefined();
      expect(
        checkControlPremise(
          [siblingTitledSession],
          'Does the Invoice Editor page filter the list when I click the "Send Invoice" button?',
        ),
      ).toBeUndefined();
      expect(
        checkControlPremise(
          [siblingTitledSession],
          'On the Invoice Editor page, can I click the Send Quote button a second time?',
        ),
      ).toContain('Invoice Editor does not show “Send Quote” in memory.');
      const bracketedLabelCheck = verifyCitedQuotes(
        '- [P1] shows button "Archive [P99]".',
        [{ id: 'P1', text: 'button "Archive [P99]"' }],
        { stripUnverified: true },
      );
      expect(bracketedLabelCheck.unknownCitedIds).toEqual([]);
      expect(bracketedLabelCheck.verifiedQuotes.map((q) => q.quote)).toEqual(['Archive [P99]']);
    });
  });
});
