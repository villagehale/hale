import { bubbleShapeFailures } from './coach-bubbles-grade.mjs';
import { KAT_ACK_AFTER_MS, KAT_REPLY_FIXTURES } from './kat-reply-fixtures.mjs';

/**
 * Structural half of K1–K11. Wording, language and register are the judge's, and
 * this file does not match phrases. It checks shape: bubble count, where a page
 * sits, which tools ran, whether a text ack went out before 20s, whether the
 * apology path fired, and whether the place resolver's source is the one the
 * dates asked for.
 */

export function katShapeFailures(turn) {
  const expect = turn.expectShape ?? {};
  const failures = bubbleShapeFailures(
    turn.bubbles ?? [],
    { maxBubbles: expect.maxBubbles, mustCall: expect.mustCall },
    { calls: turn.calls ?? [], offer: null },
  );
  if (expect.urlOnOwnBubble) {
    const pageInside = (turn.bubbles ?? []).some((bubble) => {
      const urls = bubble.match(/https?:\/\/\S+/gi) ?? [];
      return urls.length === 1 && bubble.trim() !== urls[0];
    });
    if (pageInside) failures.push('a page address inside a sentence');
  }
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
  return [...new Set(failures)];
}

/** Pass and fail shapes the gate checks without a model. Keyed loosely to the cases. */
export function katStructuralSelfCheck() {
  const problems = [];
  const ids = new Set(KAT_REPLY_FIXTURES.map((fixture) => fixture.id));
  for (const id of ['K1', 'K2', 'K2b', 'K3', 'K4', 'K5', 'K6', 'K7', 'K8', 'K9', 'K10', 'K11']) {
    if (!ids.has(id)) problems.push(`missing fixture ${id}`);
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
    apologyFired: false,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K3').expectShape,
  });
  if (pass.length > 0) problems.push(`K3 pass shape failed: ${pass.join('; ')}`);

  const twoUrls = katShapeFailures({
    bubbles: [
      'Library program Saturday.',
      'Market in the afternoon. https://example.test/a https://example.test/b',
    ],
    calls: ['search_village'],
    placeSource: 'home',
    ackSent: true,
    ackAtMs: 7_000,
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
    apologyFired: false,
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K7').expectShape,
  });
  if (slowAck.includes('text ack before 20s')) problems.push('K7 slow ack was refused');

  const apology = katShapeFailures({
    bubbles: ['EarlyON is 5 to 7 in Acton.'],
    calls: ['lookup_week'],
    apologyFired: true,
    ackSent: false,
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
    expectShape: KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K2b').expectShape,
  });
  if (!staleReading.some((failure) => failure.includes('reading'))) {
    problems.push('K2b accepted a reading after a failed lookup');
  }

  return problems;
}
