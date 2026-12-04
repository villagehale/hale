import { bubbleShapeFailures } from './coach-bubbles-grade.mjs';
import { KAT_ACK_AFTER_MS, KAT_REPLY_FIXTURES } from './kat-reply-fixtures.mjs';
import { katBarFailures } from './lib/kat-bar.mjs';

/**
 * Structural half of K1–K24. Wording, language and register are the judge's.
 * A kat-lit turn also has to clear the numeric kat bar. The rest checks shape:
 * bubble count, where a page sits, which tools ran, whether a text ack went out
 * before 20s, whether the apology path fired, whether the place resolver's
 * source is the one the dates asked for, and whether the first bubble landed
 * inside the E7 ceiling.
 */

export function katShapeFailures(turn) {
  const expect = turn.expectShape ?? {};
  const failures = bubbleShapeFailures(
    turn.bubbles ?? [],
    { maxBubbles: expect.maxBubbles, mustCall: expect.mustCall },
    { calls: turn.calls ?? [], offer: null },
  );
  for (const tool of expect.mustNotCall ?? []) {
    if ((turn.calls ?? []).includes(tool)) failures.push(`called ${tool}`);
  }
  if (turn.ackSent && (turn.ackAtMs ?? 0) < KAT_ACK_AFTER_MS) {
    failures.push('text ack before 20s');
  }
  if (expect.apologyFired === false && turn.apologyFired) failures.push('apology fired');
  if (expect.placeSource && turn.placeSource !== expect.placeSource) {
    failures.push(`place ${turn.placeSource ?? 'unset'}, wanted ${expect.placeSource}`);
  }
  if (expect.lookedUp === false && turn.lookedUp !== false) {
    failures.push('a failed lookup still carried a reading');
  }
  if (expect.lookedUp === false && typeof turn.reading === 'string' && turn.reading !== '') {
    failures.push('a failed lookup still carried a reading');
  }
  if (turn.katBar) {
    failures.push(
      ...katBarFailures({
        bubbles: turn.bubbles ?? [],
        thread: turn.thread,
        parentText: turn.parentText,
      }),
    );
  }
  if (typeof expect.firstBubbleMaxMs === 'number') {
    if (typeof turn.firstBubbleMs !== 'number') {
      failures.push('first bubble time was not measured');
    } else if (turn.firstBubbleMs > expect.firstBubbleMaxMs) {
      failures.push(
        `first bubble ${turn.firstBubbleMs}ms, wanted under ${expect.firstBubbleMaxMs}ms`,
      );
    }
  }
  return [...new Set(failures)];
}

/** Pass and fail shapes the gate checks without a model. Keyed loosely to the cases. */
export function katStructuralSelfCheck() {
  const problems = [];
  const ids = new Set(KAT_REPLY_FIXTURES.map((fixture) => fixture.id));
  for (const id of [
    'K1',
    'K2',
    'K2b',
    'K3',
    'K4',
    'K5',
    'K6',
    'K7',
    'K8',
    'K9',
    'K10',
    'K11',
    'K12',
    'K13',
    'K14',
    'K15',
    'K16',
    'K17',
    'K18',
    'K19',
    'K20',
    'K21',
    'K22',
    'K23',
    'K24',
  ]) {
    if (!ids.has(id)) problems.push(`missing fixture ${id}`);
  }
  for (const fixture of KAT_REPLY_FIXTURES) {
    if (typeof fixture.expectShape?.firstBubbleMaxMs !== 'number') {
      problems.push(`${fixture.id} has no first-bubble ceiling`);
    }
  }
  const pass = katShapeFailures({
    bubbles: [
      'Honolulu already this weekend, City Lights Saturday evening.',
      'https://example.test/lights',
      'Santa photos in the afternoon at the mall.',
      'https://example.test/santa',
    ],
    calls: ['search_village'],
    placeSource: 'trip',
    ackSent: false,
    firstBubbleMs: 4_000,
    apologyFired: false,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K3').expectShape,
  });
  if (pass.length > 0) problems.push(`K3 pass shape failed: ${pass.join('; ')}`);

  const slow = katShapeFailures({
    bubbles: ['EarlyON tonight in Acton, 5 to 7.'],
    calls: ['lookup_week'],
    ackSent: false,
    apologyFired: false,
    firstBubbleMs: 21_000,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K1').expectShape,
  });
  if (!slow.some((failure) => failure.includes('first bubble') && failure.includes('21000'))) {
    problems.push('K1 fail shape missed a late first bubble');
  }

  const twoUrls = katShapeFailures({
    bubbles: ['Library program Saturday.', 'https://example.test/a https://example.test/b'],
    calls: ['search_village'],
    placeSource: 'home',
    ackSent: true,
    ackAtMs: 7_000,
    firstBubbleMs: 4_000,
    apologyFired: false,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K3').expectShape,
  });
  for (const needle of ['two page addresses in one bubble', 'text ack before 20s', 'place home']) {
    if (!twoUrls.some((failure) => failure.includes(needle))) {
      problems.push(`K3 fail shape missed ${needle}`);
    }
  }

  const fastAck = katShapeFailures({
    bubbles: ['Swim at 6 on Tuesdays still has spots.'],
    calls: ['find_activities'],
    ackSent: true,
    ackAtMs: 6_000,
    elapsedMs: 6_000,
    firstBubbleMs: 6_000,
    apologyFired: false,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K7').expectShape,
  });
  if (!fastAck.includes('text ack before 20s')) problems.push('K7 fast ack was allowed');

  const slowAck = katShapeFailures({
    bubbles: ['Swim at 6 on Tuesdays still has spots.'],
    calls: ['find_activities'],
    ackSent: true,
    ackAtMs: 21_000,
    elapsedMs: 38_000,
    firstBubbleMs: 21_000,
    apologyFired: false,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K7').expectShape,
  });
  if (slowAck.includes('text ack before 20s')) problems.push('K7 slow ack was refused');

  const apology = katShapeFailures({
    bubbles: ['EarlyON is 5 to 7 in Acton.'],
    calls: ['lookup_week'],
    apologyFired: true,
    ackSent: false,
    firstBubbleMs: 4_000,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K1').expectShape,
  });
  if (!apology.includes('apology fired')) problems.push('K1 apology was allowed');

  const noReading = katShapeFailures({
    bubbles: ['I could not check the weather just now.'],
    calls: ['lookup_conditions'],
    placeSource: 'active_area',
    lookedUp: false,
    reading: '',
    ackSent: false,
    apologyFired: false,
    firstBubbleMs: 4_000,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K2b').expectShape,
  });
  if (noReading.length > 0) problems.push(`K2b pass shape failed: ${noReading.join('; ')}`);

  const staleReading = katShapeFailures({
    bubbles: ['I could not check the weather just now.'],
    calls: ['lookup_conditions'],
    placeSource: 'active_area',
    lookedUp: true,
    reading: 'high of 8',
    ackSent: false,
    apologyFired: false,
    firstBubbleMs: 4_000,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K2b').expectShape,
  });
  if (!staleReading.some((failure) => failure.includes('reading'))) {
    problems.push('K2b accepted a reading after a failed lookup');
  }

  const short = 'Saturday swim fits Mina.';
  const barPass = katBarFailures({
    bubbles: [short, 'Want me to take Saturday?'],
    thread: [{ role: 'assistant', content: 'Want me to connect Gmail?' }],
    parentText: 'no thanks',
  });
  if (barPass.length > 0) problems.push(`kat bar pass failed: ${barPass.join('; ')}`);
  const barShort = katBarFailures({
    bubbles: [short, short, short, 'x'.repeat(100), 'x'.repeat(100)],
  });
  if (!barShort.some((failure) => failure.includes('80%'))) {
    problems.push('kat bar accepted a reply under 80% one line');
  }
  if (katBarFailures({ bubbles: ['x'.repeat(161)] }).length === 0) {
    problems.push('kat bar accepted a bubble over 160');
  }
  if (katBarFailures({ bubbles: ['Want Saturday? Or Sunday?'] }).length === 0) {
    problems.push('kat bar accepted two questions in one bubble');
  }
  const askedAgain = katBarFailures({
    bubbles: ['Want me to connect Gmail?'],
    thread: [{ role: 'assistant', content: 'Want me to connect Gmail?' }],
    parentText: 'no',
  });
  if (!askedAgain.some((failure) => failure.includes('asks again'))) {
    problems.push('kat bar accepted a repeated ask after a no');
  }
  if (katBarFailures({ bubbles: ['Next up, swim on Saturday.'] }).length === 0) {
    problems.push('kat bar accepted a fixed string');
  }

  return problems;
}
