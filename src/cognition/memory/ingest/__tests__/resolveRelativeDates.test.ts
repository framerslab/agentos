import { describe, expect, it } from 'vitest';
import {
  chunkConversationExchanges,
  formatAnchorCalendarDate,
  parseAnchorCalendarDate,
  resolveRelativeDates,
} from '../../index.js';

describe('resolveRelativeDates deterministic calendar resolution', () => {
  it('excludes idiomatic "just yesterday" / "feels like yesterday" / "born yesterday" / "no tomorrow" (Rule 1)', () => {
    const dressLine = 'John: It feels like just yesterday I put this dress on for the gala.';
    expect(resolveRelativeDates(dressLine, '2023-08-09')).toEqual({
      annotations: [],
      contextSummary: '',
    });

    for (const idiom of [
      'It feels like yesterday we graduated.',
      'Seems like just yesterday they moved in.',
      'I remember it like it was yesterday.',
      'She was not born yesterday.',
      'They danced like there is no tomorrow.',
      'Here today gone tomorrow.',
    ]) {
      expect(resolveRelativeDates(idiom, '2023-08-09').annotations, idiom).toEqual([]);
    }
  });

  it('ignores non-calendar nouns after last/next/this ("last talked", "last time", "last chat", "last basket", "next level") (Rule 2)', () => {
    const nonCalendar =
      'Since we last talked during our last chat, I made the last basket to reach the next level last time.';
    expect(resolveRelativeDates(nonCalendar, '2023-08-09')).toEqual({
      annotations: [],
      contextSummary: '',
    });

    // Common English words colliding with abbreviated weekdays ("sat", "sun", "wed") must NEVER fire without modifiers
    const bareWords = 'I sat on the bench under the sun after they wed.';
    expect(resolveRelativeDates(bareWords, '2023-08-09').annotations).toEqual([]);
  });

  it('resolves "last weekend" to the previous full Saturday-Sunday on Wednesday, Saturday, and Sunday alike (Rule 3)', () => {
    // Wednesday 9 August 2023 -> previous weekend is 5–6 August 2023
    const wed = resolveRelativeDates('I ran a charity 5K last weekend.', '2023-08-09');
    expect(wed.annotations).toEqual([
      {
        phrase: 'last weekend',
        resolvedText: '5\u20136 August 2023',
        startIso: '2023-08-05',
        endIso: '2023-08-06',
        startOffset: 19,
        endOffset: 31,
      },
    ]);
    expect(wed.contextSummary).toBe('Temporal context: "last weekend" -> 5\u20136 August 2023');

    // Saturday 12 August 2023 -> "last weekend" STILL means 5–6 August 2023 (NOT current 12–13 August!)
    const sat = resolveRelativeDates('We went camping last weekend.', '2023-08-12');
    expect(sat.annotations[0]).toMatchObject({
      phrase: 'last weekend',
      resolvedText: '5\u20136 August 2023',
      startIso: '2023-08-05',
      endIso: '2023-08-06',
    });

    // Sunday 13 August 2023 -> "last weekend" STILL means 5–6 August 2023 (NOT current 12–13 August!)
    const sun = resolveRelativeDates('We went camping last weekend.', '2023-08-13');
    expect(sun.annotations[0]).toMatchObject({
      phrase: 'last weekend',
      resolvedText: '5\u20136 August 2023',
      startIso: '2023-08-05',
      endIso: '2023-08-06',
    });

    // "this weekend" vs "next weekend" on Saturday 12 August 2023
    const thisWknd = resolveRelativeDates('Are you free this weekend or next weekend?', '2023-08-12');
    expect(thisWknd.annotations.map((a) => a.resolvedText)).toEqual([
      '12\u201313 August 2023',
      '19\u201320 August 2023',
    ]);
  });

  it('treats "in the last month" / "over the past week" as trailing durations and skips already-anchored "of <Month>" phrases (Rule 4)', () => {
    // Standalone "last month" on 9 August 2023 -> July 2023
    const standalone = resolveRelativeDates('We moved last month.', '2023-08-09');
    expect(standalone.annotations[0]).toMatchObject({
      phrase: 'last month',
      resolvedText: 'July 2023',
      startIso: '2023-07-01',
      endIso: '2023-07-31',
    });

    // "in the last month" on 9 August 2023 -> trailing 1-month window 9 July–9 August 2023 (NOT calendar July 2023!)
    const trailingMonth = resolveRelativeDates('I practiced guitar in the last month.', '2023-08-09');
    expect(trailingMonth.annotations[0]).toMatchObject({
      phrase: 'in the last month',
      resolvedText: '9 July\u20139 August 2023',
      startIso: '2023-07-09',
      endIso: '2023-08-09',
    });

    // "over the past week" and "for the past 3 days"
    const trailingWeek = resolveRelativeDates(
      'Rain fell over the past week and for the last 3 days.',
      '2023-08-09',
    );
    expect(trailingWeek.annotations.map((a) => ({ p: a.phrase, r: a.resolvedText }))).toEqual([
      { p: 'over the past week', r: '2\u20139 August 2023' },
      { p: 'for the last 3 days', r: '6\u20139 August 2023' },
    ]);

    // Already-anchored "of <Month>" / "of <Year>" must be skipped completely!
    for (const anchored of [
      'We booked the cabin for the last week of June.',
      'The festival runs on the first weekend of August.',
      'They married on the last Friday of July.',
      'Sales peaked in the last month of 2022.',
    ]) {
      expect(resolveRelativeDates(anchored, '2023-08-09').annotations, anchored).toEqual([]);
    }
  });

  it('resolves abbreviated and full weekdays ("last Fri", "last Tues", "next Mon") cleanly (Rule 5)', () => {
    // Anchor: Wednesday 9 August 2023
    const res = resolveRelativeDates(
      'I met Samantha last Fri, called her last Tues, and will see her next Mon.',
      '2023-08-09',
    );
    expect(res.annotations.map((a) => ({ phrase: a.phrase, resolvedText: a.resolvedText, iso: a.startIso }))).toEqual([
      { phrase: 'last Fri', resolvedText: '4 August 2023', iso: '2023-08-04' },
      { phrase: 'last Tues', resolvedText: '8 August 2023', iso: '2023-08-08' },
      { phrase: 'next Mon', resolvedText: '14 August 2023', iso: '2023-08-14' },
    ]);

    // Object-pronoun "her" before non-weekday units ("met her last year", "called her last week") also resolves cleanly
    const objHer = resolveRelativeDates(
      'I met her last year and called her last week.',
      '2023-08-09',
    );
    expect(objHer.annotations.map((a) => a.phrase)).toEqual(['last year', 'last week']);
    expect(resolveRelativeDates('In her last year she studied abroad.', '2023-08-09').annotations).toEqual([]);
  });

  it('produces identical output regardless of host TZ and handles leap years, year rollovers, and English session dates (Rules 6 & 7)', () => {
    // Leap year: 2024-03-01 "yesterday" -> 29 February 2024 (vs non-leap 2023-03-01 -> 28 February 2023)
    const leap = resolveRelativeDates('We signed the lease yesterday.', '2024-03-01');
    expect(leap.annotations[0]).toMatchObject({
      resolvedText: '29 February 2024',
      startIso: '2024-02-29',
    });
    const nonLeap = resolveRelativeDates('We signed the lease yesterday.', '2023-03-01');
    expect(nonLeap.annotations[0]).toMatchObject({
      resolvedText: '28 February 2023',
      startIso: '2023-02-28',
    });

    // Month & year rollover: 2023-11-09 "next month" -> December 2023; 2023-12-15 "next month" -> January 2024; "last year" -> 2022
    const nov = resolveRelativeDates('Our exhibition opens next month.', '2023-11-09');
    expect(nov.annotations[0]).toMatchObject({
      resolvedText: 'December 2023',
      startIso: '2023-12-01',
      endIso: '2023-12-31',
    });
    const dec = resolveRelativeDates('Classes resume next month after last year.', '2023-12-15');
    expect(dec.annotations.map((a) => a.resolvedText)).toEqual(['January 2024', '2022']);

    // Conversational timestamp header format ("1:56 pm on 9 August, 2023") must never confuse "1" or "56" with day!
    expect(parseAnchorCalendarDate('1:56 pm on 9 August, 2023')).toEqual({
      year: 2023,
      month: 8,
      day: 9,
    });
    expect(formatAnchorCalendarDate('August 9, 2023')).toBe('9 August 2023');

    // Explicit IANA timeZone on a UTC instant (`2023-08-10T03:00:00Z` is still 9 August in America/Los_Angeles, 10 August in UTC)
    const instant = new Date('2023-08-10T03:00:00Z');
    const inUtc = resolveRelativeDates('We arrived yesterday.', instant, { timeZone: 'UTC' });
    const inPacific = resolveRelativeDates('We arrived yesterday.', instant, {
      timeZone: 'America/Los_Angeles',
    });
    expect(inUtc.annotations[0].resolvedText).toBe('9 August 2023');
    expect(inPacific.annotations[0].resolvedText).toBe('8 August 2023');

    // Relative count offsets: "3 days ago", "two weeks ago", "6 months from now", "the day before yesterday", "the day after tomorrow"
    const counts = resolveRelativeDates(
      'Started two weeks ago, shipped 3 days ago, reviewed the day before yesterday, launching the day after tomorrow, follow-up 2 months from now.',
      '2023-08-09',
    );
    expect(counts.annotations.map((a) => a.resolvedText)).toEqual([
      '26 July 2023',
      '6 August 2023',
      '7 August 2023',
      '11 August 2023',
      '9 October 2023',
    ]);
  });

  it('excludes code blocks, inline backticks, and URLs, and runs in linear O(n) time on pathological input', () => {
    const withCodeAndUrl = [
      'Check https://example.com/events/yesterday/next-month for the recap.',
      'Run `git log --since="last week" --until="yesterday"` in terminal.',
      '```ts',
      'const label = "last weekend tomorrow next year";',
      '```',
      'Actual prose: we met last weekend.',
    ].join('\n');

    const res = resolveRelativeDates(withCodeAndUrl, '2023-08-09');
    expect(res.annotations).toHaveLength(1);
    expect(res.annotations[0].phrase).toBe('last weekend');
    expect(res.annotations[0].resolvedText).toBe('5\u20136 August 2023');
    expect(withCodeAndUrl.slice(res.annotations[0].startOffset, res.annotations[0].endOffset)).toBe(
      'last weekend',
    );

    const t0 = Date.now();
    const pathological = `${'last '.repeat(20_000)}talked ${'in the '.repeat(15_000)}end`;
    const fast = resolveRelativeDates(pathological, '2023-08-09');
    expect(fast.annotations).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('integrates with chunkConversationExchanges via bracketed session header while keeping speaker words 100% verbatim (Rule 8)', () => {
    const turns = [
      { speaker: 'John', content: 'I completed a community event last weekend!', id: 'D29:2' },
      { speaker: 'James', content: 'Nice! Which event was that?', id: 'D29:3' },
      { speaker: 'John', content: 'It was the riverside charity run.', id: 'D29:4' },
      { speaker: 'James', content: 'Feels like just yesterday we started training.', id: 'D29:5' },
    ];

    const chunks = chunkConversationExchanges(turns, {
      windowSize: 2,
      overlapTurns: 0,
      header: '[9 August 2023]',
      anchorDate: '9 August 2023',
      appendTemporalHeader: true,
      episodeGroupId: 'conv-41-d29',
    });

    expect(chunks).toHaveLength(2);
    expect(chunks[0].chunkIndex).toBe(0);
    expect(chunks[0].episodeGroupId).toBe('conv-41-d29');
    expect(chunks[0].temporalHeader).toBe('Referenced dates: last weekend = 5\u20136 August 2023');
    // Header line gets the bracketed temporal note; speaker dialogue lines stay 100% verbatim!
    expect(chunks[0].text).toBe(
      [
        '[9 August 2023 | Referenced dates: last weekend = 5\u20136 August 2023]',
        'John: I completed a community event last weekend!',
        'James: Nice! Which event was that?',
      ].join('\n'),
    );
    expect(chunks[0].temporalAnnotations).toHaveLength(1);
    const ann = chunks[0].temporalAnnotations![0];
    expect(chunks[0].text.slice(ann.startOffset, ann.endOffset)).toBe('last weekend');

    // Second chunk has only idiomatic "just yesterday" -> zero annotations, header untouched!
    expect(chunks[1].chunkIndex).toBe(1);
    expect(chunks[1].temporalAnnotations).toEqual([]);
    expect(chunks[1].temporalHeader).toBeUndefined();
    expect(chunks[1].text).toBe(
      [
        '[9 August 2023]',
        'John: It was the riverside charity run.',
        'James: Feels like just yesterday we started training.',
      ].join('\n'),
    );
  });

  it('keeps offset-free ISO datetime anchors host-TZ-invariant even when options.timeZone is set', () => {
    const utcOut = resolveRelativeDates('We met yesterday.', '2023-08-09T23:30:00', {
      timeZone: 'UTC',
    });
    const pacificOut = resolveRelativeDates('We met yesterday.', '2023-08-09T23:30:00', {
      timeZone: 'America/Los_Angeles',
    });
    expect(utcOut.annotations[0]?.startIso).toBe('2023-08-08');
    expect(pacificOut.annotations[0]?.startIso).toBe('2023-08-08');
  });

  it('hardens compound counts, decimals, pre-1900 centuries, weekday abbreviations, discourse phrases, weekday "next weekend", literal "just yesterday", and zoned RFC-2822 anchors', () => {
    // 1. Compound number words ("twenty-five".."ninety-nine"), rejected decimals ("1.5"), and century floor (year >= 100 via setUTCFullYear)
    const compound = resolveRelativeDates(
      'My parents met twenty-five years ago and moved thirty-two days ago.',
      '2023-08-09',
    );
    expect(compound.annotations.map((a) => ({ phrase: a.phrase, iso: a.startIso }))).toEqual([
      { phrase: 'twenty-five years ago', iso: '1998-08-09' },
      { phrase: 'thirty-two days ago', iso: '2023-07-08' },
    ]);

    expect(resolveRelativeDates('I interned there 1.5 years ago for 2.5 months.', '2024-03-01').annotations).toEqual(
      [],
    );
    expect(resolveRelativeDates('Built 500 years ago.', '2023-08-09').annotations[0]?.startIso).toBe(
      '1523-08-09',
    );
    expect(resolveRelativeDates('Built 1900 years ago.', '2023-08-09').annotations[0]?.startIso).toBe(
      '0123-08-09',
    );
    // 2023 - 2000 = year 23 (< 100): must be dropped rather than mapped to 1923 via Date.UTC!
    expect(resolveRelativeDates('Built 2000 years ago.', '2023-08-09').annotations).toEqual([]);

    // 2. Lowercase / all-caps weekday collisions ("sat", "sun", "wed") never match prose; capitalized abbreviations & full names work
    for (const ordinaryProse of [
      'This sat on my desk for months.',
      'THIS SAT ON MY DESK FOR MONTHS.',
      'We watched the last sun set over the bay.',
      'They said this wed them to the project.',
    ]) {
      expect(resolveRelativeDates(ordinaryProse, '2023-08-09').annotations, ordinaryProse).toEqual([]);
    }
    const validWeekdays = resolveRelativeDates(
      'See you this Sat or next monday.',
      '2023-08-09',
    );
    expect(validWeekdays.annotations.map((a) => a.startIso)).toEqual(['2023-08-12', '2023-08-14']);

    // 3. Discourse-relative "N <units> later", "the next/previous/following <unit>", and "<det> last/next <unit> of <noun>" skipped
    for (const discourse of [
      'I finished school in 2010 and two years later moved to Seattle.',
      'In 2019 I ran a 5K and the next year a marathon.',
      'She started in May and the previous month signed the lease.',
      'They met at camp and the following week went hiking.',
      "I'm in my last year of college.",
      'During her next month of residency she rotated to pediatrics.',
    ]) {
      expect(resolveRelativeDates(discourse, '2023-08-09').annotations, discourse).toEqual([]);
    }

    // 4. "this weekend" vs "next weekend" on a weekday (Wednesday 9 August 2023) resolve to distinct consecutive weekends
    const weekdayWknd = resolveRelativeDates(
      'Are you free this weekend or next weekend?',
      '2023-08-09',
    );
    expect(weekdayWknd.annotations.map((a) => ({ phrase: a.phrase, text: a.resolvedText }))).toEqual([
      { phrase: 'this weekend', text: '12\u201313 August 2023' },
      { phrase: 'next weekend', text: '19\u201320 August 2023' },
    ]);

    // 5. Literal "just yesterday" resolves while copula/simile "was just yesterday" / "feels just yesterday" stays suppressed
    const literalJust = resolveRelativeDates('I signed the lease just yesterday.', '2023-08-09');
    expect(literalJust.annotations[0]?.startIso).toBe('2023-08-08');
    const leadingJust = resolveRelativeDates('Just yesterday we finalized the paint color.', '2023-08-09');
    expect(leadingJust.annotations[0]?.startIso).toBe('2023-08-08');
    expect(resolveRelativeDates('It was just yesterday that we started.', '2023-08-09').annotations).toEqual([]);

    // 6. Explicitly zoned RFC-2822 / English timestamp converts into options.timeZone BEFORE literal English day extraction
    // Fri, 01 Mar 2024 00:30:00 GMT is Thursday 29 Feb 2024 16:30 PST -> "yesterday" is 28 Feb 2024!
    expect(
      parseAnchorCalendarDate('Fri, 01 Mar 2024 00:30:00 GMT', {
        timeZone: 'America/Los_Angeles',
      }),
    ).toEqual({ year: 2024, month: 2, day: 29 });
    const zonedRfc = resolveRelativeDates(
      'We arrived yesterday.',
      'Fri, 01 Mar 2024 00:30:00 GMT',
      { timeZone: 'America/Los_Angeles' },
    );
    expect(zonedRfc.annotations[0]?.startIso).toBe('2024-02-28');

    // 7. Comma-grouped numbers ("1,500 years ago", "12,000 days ago") and compound "and" phrases ("one hundred and five years ago") never annotate their trailing suffix, while standalone clauses after "and" still resolve
    expect(resolveRelativeDates('Built 1,500 years ago.', '2023-08-09').annotations).toEqual([]);
    expect(resolveRelativeDates('Excavated 12,000 days ago.', '2023-08-09').annotations).toEqual([]);
    expect(
      resolveRelativeDates('Built one hundred and five years ago.', '2023-08-09').annotations,
    ).toEqual([]);
    expect(
      resolveRelativeDates('Built two thousand and twenty-five days ago.', '2023-08-09')
        .annotations,
    ).toEqual([]);
    expect(
      resolveRelativeDates('We met in 2019 and five years ago bought a house.', '2023-08-09')
        .annotations[0]?.startIso,
    ).toBe('2018-08-09');
    expect(resolveRelativeDates('Moved half a year ago.', '2023-08-09').annotations).toEqual([]);
    expect(resolveRelativeDates('Moved 1/2 year ago or 3 / 4 months ago.', '2023-08-09').annotations).toEqual([]);
    expect(resolveRelativeDates('Moved a year ago.', '2023-08-09').annotations[0]?.startIso).toBe(
      '2022-08-09',
    );

    // 8. Additional anchor encodings, cross-year ranges, bare day-before/after, "this past/coming weekend", and tens counts
    expect(resolveRelativeDates('', '2023-08-09')).toEqual({ annotations: [], contextSummary: '' });
    expect(resolveRelativeDates('We met yesterday.', 'not-a-valid-date')).toEqual({
      annotations: [],
      contextSummary: '',
    });
    expect(resolveRelativeDates('We met yesterday.', '   ')).toEqual({
      annotations: [],
      contextSummary: '',
    });
    expect(
      parseAnchorCalendarDate(Date.UTC(2023, 7, 9), { timeZone: 'Invalid/NoSuchZone' }),
    ).toBeNull();
    expect(parseAnchorCalendarDate(Date.UTC(2023, 7, 9))).toEqual({
      year: 2023,
      month: 8,
      day: 9,
    });
    expect(
      parseAnchorCalendarDate('2024-03-01T01:15:00+02', { timeZone: 'UTC' }),
    ).toEqual({ year: 2024, month: 2, day: 29 });
    expect(
      parseAnchorCalendarDate('2024-03-01T01:15:00+0530', { timeZone: 'UTC' }),
    ).toEqual({ year: 2024, month: 2, day: 29 });
    expect(
      parseAnchorCalendarDate('2024-02-29T23:30:00-07:00', { timeZone: 'UTC' }),
    ).toEqual({ year: 2024, month: 3, day: 1 });

    // Cross-year range formatting + bare "day before yesterday" / "day after tomorrow" + "this past/coming weekend" + tens count
    const crossYear = resolveRelativeDates(
      'Shipped in the last month, checked day before yesterday, deploying day after tomorrow, met this past weekend, camping this coming weekend, started twenty days ago, ignored twenty hundred days ago.',
      '2024-01-05',
    );
    expect(crossYear.annotations.map((a) => ({ p: a.phrase, r: a.resolvedText }))).toEqual([
      { p: 'in the last month', r: '5 December 2023\u20135 January 2024' },
      { p: 'day before yesterday', r: '3 January 2024' },
      { p: 'day after tomorrow', r: '7 January 2024' },
      { p: 'this past weekend', r: '30\u201331 December 2023' },
      { p: 'this coming weekend', r: '6\u20137 January 2024' },
      { p: 'twenty days ago', r: '16 December 2023' },
    ]);
  });
});
