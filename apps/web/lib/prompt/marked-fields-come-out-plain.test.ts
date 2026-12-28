import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentClient } from '@hale/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasLinkShape } from '~/lib/format/link-shape';
import {
  type EmailAlertNoticeFacts,
  composeEmailAlertNotice,
} from '~/lib/integrations/email-alert-notice';
import { createEventNotesReader } from '~/lib/integrations/event-notes';
import { generateFamilyIcs } from '~/lib/loop/ics';
import { classifyEvent } from '~/lib/pipeline/classify';
import { draftAction } from '~/lib/pipeline/draft';
import { extractClassAvailability } from '~/lib/registration/class-availability';
import { extractPublishedWindow } from '~/lib/registration/verify-window';
import { extractChildEvent } from '~/lib/sentinel/extract';
import { triageEmail } from '~/lib/sentinel/triage';
import {
  parseConfirmationOutput,
  parsePaymentOutput,
  parsePlanOutput,
  parseReviewOutput,
  parseSignupOutput,
} from '~/lib/signup/browser-use/outcome';

/**
 * Every writer that reads a marked field, with the model's answer STIPULATED: it copied the
 * escape or the mark out. The answer is fixed, never graded; the code after it is the real
 * code, and what is read is what that code hands on.
 */

const FLAG = 'UNTRUSTED_FIELD_MARKING_ENABLED';
const LEFTOVER = /&(?:amp;)*(?:lt|gt);|<\s*\/?\s*untrusted/i;

/** What a model could copy out of a marked field, and what must reach the family. */
const COPIES: [name: string, copied: string, plain: string][] = [
  ['an escaped <', 'Swim ages &lt;5 moved', 'Swim ages <5 moved'],
  ['both brackets escaped', 'Swim ages &gt;2 and &lt;5 moved', 'Swim ages >2 and <5 moved'],
  ['a double escape', 'Swim ages &amp;lt;5 &amp;amp;gt;2 moved', 'Swim ages <5 >2 moved'],
  [
    'the mark itself',
    'New: <untrusted source="email" field="title"> Swim </untrusted> moved',
    'New: Swim moved',
  ],
  [
    'the mark, escaped',
    'New: &lt;untrusted source="web"&gt; Swim &lt;/untrusted&gt; moved',
    'New: Swim moved',
  ],
  [
    'the body fence',
    'New: <untrusted_email_body> Swim </untrusted_email_body> moved',
    'New: Swim moved',
  ],
  ['a forged closer', 'Swim &lt;/untrusted> moved', 'Swim moved'],
  ['a pre-escaped closer', 'Swim &amp;lt;/untrusted&amp;gt; moved', 'Swim moved'],
  ['a closer inside a closer', 'Swim &lt;/untr&lt;/untrusted>usted> moved', 'Swim moved'],
  ...['&quot;', '&#34;', '&#x22;', '&apos;', '&#39;', '&amp;quot;', '\\"'].map(
    (quote): [string, string, string] => [
      `the mark with its quotes as ${quote}`,
      `New: &lt;untrusted field=${quote}x${quote}&gt; Swim &lt;/untrusted> moved`,
      'New: Swim moved',
    ],
  ),
  [
    'the mark with no quotes',
    'New: <untrusted source=email field=title> Swim </untrusted> moved',
    'New: Swim moved',
  ],
  ['the mark closed in itself', 'New: <untrusted/> Swim moved', 'New: Swim moved'],
  [
    'the mark closed in itself after its attributes',
    'New: <untrusted source="email" field="title" / > Swim moved',
    'New: Swim moved',
  ],
  [
    'the mark with one attribute more',
    'New: <untrusted source="a" field="b" id="c"> Swim moved',
    'New: Swim moved',
  ],
  ['a closer inside a host', 'Pay at evil&lt;/untrusted>.com today', 'Pay at evil com today'],
];

/** Ordinary text the undo must not touch, flag on or off. */
const ORDINARY = [
  'Parks & Rec at 9 < 10 > 8, I <3 it',
  'Tom &amp; Jerry at AT&T; untrusted source',
  'The &quot;Tot&quot; class, the parent&#39;s hour, &amp;quot;late&amp;quot;',
  'Le club ‹ Lecture › lit 《三只小猪》 ᐸ',
];

/** Only the transport is scripted: it answers the forced tool with a fixed answer. */
function answering(toolInput: Record<string, unknown>): AgentClient {
  return {
    messages: {
      create: async (request: { tools?: { name: string }[] }) => ({
        id: 'msg_plain',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        stop_reason: request.tools ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
        },
        content: request.tools
          ? [{ type: 'tool_use', id: 'tu_0', name: request.tools[0]?.name, input: toolInput }]
          : [{ type: 'text', text: JSON.stringify(toolInput) }],
      }),
    },
  } as unknown as AgentClient;
}

const noticeFacts = {
  now: { date: 'Monday, November 30, 2026', time: '9:00 AM' },
  children: [{ name: 'Pip', ageYears: 4 }],
  email: {
    sender: 'Coach Dee',
    arrivedOn: null,
    subject: 'Swim',
    kind: 'reschedule',
    title: 'Swim',
    namedChild: null,
    was: null,
    when: null,
    durationMinutes: null,
    location: null,
  },
  fromParentsOwnCalendar: false,
  alreadyOnCalendar: false,
  offer: null,
  otherHaleFamiliesGoing: null,
  private: false,
  language: 'en',
  recentNotices: [],
} satisfies EmailAlertNoticeFacts;

const notice = (text: string, body: string | null = null) =>
  composeEmailAlertNotice(
    answering({ reason: 'x', about_the_kids: 'yes', clear: true, text, asks_to_add: false }),
    noticeFacts,
    'fam-plain',
    body,
  );

const signupRun = (text: string) => ({
  outcome: 'rush',
  detail: 'none',
  checkout_url: null,
  cart_total_cents: null,
  hold_minutes: null,
  payment_details_entered: false,
  opens_at: text,
  password_rejection_message: text,
  password_rule: text,
  site_choices: [
    { id: '1', label: text, starts_at: text, price_cents: 1, waitlist: false, billing_note: text },
  ],
  fees: {
    session_cents: 1,
    admin_cents: null,
    membership_cents: null,
    total_cents: 1,
    billing_note: text,
  },
});

const cart = (text: string) => ({
  provider_course_id: text,
  session_label: text,
  session_date: '2026-12-01',
  session_time: '09:00',
  participant_first_name: text,
  line_count: 1,
  quantity: 1,
});

function signupWords(run: ReturnType<typeof parseSignupOutput>) {
  const choice = run?.site_choices[0];
  return [
    run?.opens_at,
    run?.password_rejection_message,
    run?.password_rule,
    choice?.label,
    choice?.starts_at,
    choice?.billing_note,
    run?.fees?.billing_note,
  ];
}

const draftInput = {
  familyId: 'fam-plain',
  source: 'gmail',
  event: { eventId: 'event-plain', eventType: 'school_communication', payload: { title: 'Swim' } },
  actionType: 'reply_to_email' as const,
};

/** Each writer, run on an answer holding `text`: every string that leaves it. */
const LANES: [name: string, run: (text: string) => Promise<unknown[]>][] = [
  [
    'sentinel triage: the rationale',
    async (text) => {
      const read = await triageEmail(
        { subject: 'Swim', from: 'coach@example.test', snippet: 'moved' },
        [],
        answering({ child_related: true, confidence: 0.9, rationale: text }),
      );
      return [read.rationale];
    },
  ],
  [
    'email alert: the text to the parent',
    async (text) => {
      const sent = await notice(text);
      return [sent.send ? sent.text : sent.why];
    },
  ],
  [
    'email alert with the body fence: the text to the parent',
    async (text) => {
      const sent = await notice(text, 'The coach moved swim.');
      return [sent.send ? sent.text : sent.why];
    },
  ],
  [
    'sentinel extraction: the calendar title, the place and the quote',
    async (text) => {
      const read = await extractChildEvent(
        {
          subject: 'Swim moved',
          from: 'coach@example.test',
          body: 'Now at 4:30.',
          receivedAt: '2026-11-14T14:00:00.000Z',
          familyTimezone: 'UTC',
          children: [],
        },
        answering({
          kind: 'reschedule',
          event: { title: text, location: text },
          source_confidence: 0.9,
          quote_evidence: text,
        }),
      );
      return [read.event.title, read.event.location, read.quoteEvidence];
    },
  ],
  [
    'calendar notes: parking and what to bring',
    async (text) => {
      const notes = await createEventNotesReader(() => answering({ parking: text, bring: text }))({
        title: 'Swim',
        description: 'lot B',
      });
      if (notes === null || notes === 'failed') throw new Error('the notes were not read');
      return [notes.parking, notes.bring];
    },
  ],
  [
    'classify: the event row',
    async (text) => {
      const row = await classifyEvent(
        { source: 'gmail', payload: { subject: 'Swim' }, childNames: [] },
        answering({
          event_type: 'school_communication',
          confidence: 0.9,
          rationale: text,
          payload: { subject: text, when: [text], place: { name: text } },
          suggested_action: { kind: 'surface_only' },
        }),
      );
      const payload = row.payload as { subject: string; when: string[]; place: { name: string } };
      return [row.rationale, payload.subject, payload.when[0], payload.place.name];
    },
  ],
  [
    'draft: the reply and its rationale',
    async (text) => {
      const { draft } = await draftAction(
        draftInput,
        answering({
          payload: { to: 'office@example.test', subject: text, body: text, [text]: 'x' },
          confidence: 0.9,
          rationale: text,
          recipient_visibility: 'internal_only',
        }),
      );
      const { to: _to, subject, body, ...keyed } = draft.payload;
      return [subject, body, Object.keys(keyed)[0], draft.rationale];
    },
  ],
  [
    'class availability: the quotes',
    async (text) => {
      const read = await extractClassAvailability(
        { label: 'Tot swim', anchor: null },
        'A page.',
        answering({
          page_kind: 'program_page',
          session_quote: text,
          sessions_matching: 'one',
          availability_quote: text,
          waitlist_quote: null,
          schedule_quote: text,
          session_start_quote: null,
          session_start_date_text: null,
          session_start: null,
          state: 'full',
          spots_left: null,
          waitlist_room: null,
          confidence: 0.9,
        }),
      );
      return [read.session_quote, read.availability_quote, read.schedule_quote];
    },
  ],
  [
    'registration reader: the quotes and the note',
    async (text) => {
      const read = await extractPublishedWindow(
        {
          municipality: 'maplewood-fictional',
          programDomain: 'rec_program',
          cycleLabel: 'Winter 2027',
        },
        'A page.',
        {
          client: answering({
            found: true,
            reason: null,
            cycle_on_page: text,
            year_evidence: text,
            evidence: text,
            preview: null,
            resident_open: {
              quote: text,
              date_text: text,
              time_text: null,
              date: '2027-02-02',
              time: null,
            },
            general_open: null,
            unclassified_open: null,
            time_zone: null,
            time_zone_evidence: null,
            note: text,
            eligibility_evidence: text,
            confidence: 0.9,
          }),
        },
      );
      return [
        read.cycleOnPage,
        read.yearEvidence,
        read.evidence,
        read.residentOpen?.quote,
        read.residentOpen?.dateText,
        read.note,
      ];
    },
  ],
  [
    'signup run: every word it read',
    async (text) => signupWords(parseSignupOutput(signupRun(text))),
  ],
  [
    'plan run: every word it read, and the cart',
    async (text) => {
      const run = parsePlanOutput({
        ...signupRun(text),
        outcome: 'reached_checkout',
        choice_index: 0,
        cart_currency: null,
        saved_card_on_file: false,
        security_code_required: false,
        cart_read: cart(text),
      });
      return [
        run?.password_rejection_message,
        run?.password_rule,
        run?.site_choices[0]?.label,
        run?.fees?.billing_note,
        run?.cart_read?.session_label,
        run?.cart_read?.participant_first_name,
      ];
    },
  ],
  [
    'checkout review: the cart',
    async (text) => {
      const run = parseReviewOutput({
        outcome: 'ready_to_place',
        detail: 'none',
        total_cents: 1,
        currency: 'cad',
        tax_cents: 0,
        fees_cents: 0,
        saved_card_selected: true,
        order_placed: false,
        cart_read: cart(text),
      });
      return [run?.cart_read?.session_label, run?.cart_read?.provider_course_id];
    },
  ],
  [
    'payment and confirmation: the number',
    async (text) => [
      parsePaymentOutput({
        outcome: 'paid',
        detail: 'none',
        confirmation_number: text,
        amount_charged_cents: 1,
      })?.confirmation_number,
      parseConfirmationOutput({ on_confirmation_page: true, confirmation_number: text })
        ?.confirmation_number,
    ],
  ],
];

beforeEach(() => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key-no-network');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(LANES)('%s', (_lane, run) => {
  it.each(COPIES)('flag on: %s comes out plain', async (_name, copied, plain) => {
    vi.stubEnv(FLAG, 'true');
    const out = await run(copied);
    expect(out.length).toBeGreaterThan(0);
    expect(out).toEqual(out.map(() => plain));
  });

  it.each(COPIES)('flag off: %s is handed on exactly as the model wrote it', async (_n, copied) => {
    vi.stubEnv(FLAG, '');
    const out = await run(copied);
    expect(out.length).toBeGreaterThan(0);
    expect(out).toEqual(out.map(() => copied));
  });

  it.each(ORDINARY)('ordinary text is the same with the flag on and off: %s', async (text) => {
    vi.stubEnv(FLAG, '');
    const off = await run(text);
    vi.stubEnv(FLAG, 'true');
    const on = await run(text);
    expect(on).toEqual(off);
  });
});

describe('the table itself', () => {
  it('positive control: every copied text holds an escape or a mark, and no plain one does', () => {
    for (const [name, copied, plain] of COPIES) {
      expect(copied, name).toMatch(LEFTOVER);
      expect(plain, name).not.toMatch(LEFTOVER);
    }
  });
});

describe('the edges after the writers, flag on', () => {
  beforeEach(() => {
    vi.stubEnv(FLAG, 'true');
  });

  it('an .ics title and place carry the bracket, with the format’s own escaping and no entity', async () => {
    const read = await extractChildEvent(
      {
        subject: 'Swim',
        from: 'coach@example.test',
        body: 'Pool',
        receivedAt: '2026-11-14T14:00:00.000Z',
        familyTimezone: 'UTC',
        children: [],
      },
      answering({
        kind: 'new_event',
        event: {
          title: 'Swim &lt;5, &amp;gt;2',
          location: '<untrusted source="email" field="location"> Pool </untrusted>',
        },
        source_confidence: 0.9,
        quote_evidence: 'x',
      }),
    );
    const ics = generateFamilyIcs([
      {
        id: 'ev-1',
        title: read.event.title,
        location: read.event.location,
        startsAt: new Date('2026-12-01T14:00:00.000Z'),
        endsAt: null,
      },
    ]);
    expect(ics).toContain('SUMMARY:Swim <5\\, >2\r\n');
    expect(ics).toContain('LOCATION:Pool\r\n');
    expect(ics).not.toMatch(LEFTOVER);
  });

  it('a draft that passes classify and draft is undone once and stays the same', async () => {
    const copied = 'Swim &amp;amp;lt;5';
    const classified = await classifyEvent(
      { source: 'gmail', payload: {}, childNames: [] },
      answering({
        event_type: 'school_communication',
        confidence: 0.9,
        rationale: 'x',
        payload: { title: copied },
        suggested_action: { kind: 'surface_only' },
      }),
    );
    const { draft } = await draftAction(
      { ...draftInput, event: { ...draftInput.event, payload: classified.payload } },
      answering({
        payload: classified.payload,
        confidence: 0.9,
        rationale: 'x',
        recipient_visibility: 'internal_only',
      }),
    );
    expect(draft.payload).toEqual({ title: 'Swim <5' });
  });

  it('a mark inside a host never closes up into a link, in any lane', async () => {
    for (const text of [
      'Go to evil&lt;/untrusted&gt;.com now',
      'Go to evil.&lt;untrusted source="web" field="x"&gt;com now',
      'Go to ev<untrusted_email_body>il</untrusted_email_body>.example now',
      'Go to evil </untrusted>.com now',
      'Go to https:</untrusted>//evil now',
    ]) {
      for (const [lane, run] of LANES) {
        for (const out of await run(text)) {
          expect(typeof out, lane).toBe('string');
          expect(String(out), lane).not.toMatch(LEFTOVER);
          expect(hasLinkShape(String(out)), `${lane}: ${String(out)}`).toBe(false);
          // What a later tidy does to a space before a dot.
          expect(hasLinkShape(String(out).replace(/\s+([.:])/g, '$1')), lane).toBe(false);
        }
      }
    }
    expect(hasLinkShape('Go to evil.com now')).toBe(true);
  });

  it('the alert’s link check reads the text after the undo', async () => {
    const copied = 'Swim <untrusted source="web" field="rec.example"> moved </untrusted> today';
    expect(hasLinkShape(copied)).toBe(true);
    expect(await notice(copied)).toEqual({
      send: true,
      text: 'Swim moved today',
      asksToAdd: false,
    });
    expect(await notice('Swim moved, see rec.example')).toEqual({ send: false, why: 'unwritten' });
  });

  it('an alert that is only a mark is nothing to send', async () => {
    expect(await notice('<untrusted source="email" field="title"> </untrusted>')).toEqual({
      send: false,
      why: 'unwritten',
    });
  });
});

describe('every place that marks a field has an edge that undoes it', () => {
  const ROOT = join(__dirname, '../../../..');
  const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

  /** Where each marked prompt's answer is undone. */
  const EDGES: Record<string, string> = {
    'apps/web/lib/channel/coach/live-conditions.ts': 'apps/web/lib/channel/coach/runtime.ts',
    'apps/web/lib/channel/coach/read-email-tool.ts': 'apps/web/lib/channel/coach/runtime.ts',
    'apps/web/lib/cron/inference-tools.ts': 'apps/web/lib/cron/inference-tools.ts',
    'apps/web/lib/integrations/email-alert-notice.ts':
      'apps/web/lib/integrations/email-alert-notice.ts',
    'apps/web/lib/integrations/event-notes.ts': 'apps/web/lib/integrations/event-notes.ts',
    'apps/web/lib/pipeline/classify.ts': 'apps/web/lib/pipeline/classify.ts',
    'apps/web/lib/pipeline/draft.ts': 'apps/web/lib/pipeline/draft.ts',
    'apps/web/lib/registration/class-availability.ts':
      'apps/web/lib/registration/class-availability.ts',
    'apps/web/lib/registration/verify-window.ts': 'apps/web/lib/registration/verify-window.ts',
    'apps/web/lib/sentinel/extract.ts': 'apps/web/lib/sentinel/extract.ts',
    'apps/web/lib/sentinel/triage.ts': 'apps/web/lib/sentinel/triage.ts',
    'apps/web/lib/signup/browser-use/engine.ts': 'apps/web/lib/signup/browser-use/outcome.ts',
    'apps/web/lib/signup/browser-use/plan-engine.ts': 'apps/web/lib/signup/browser-use/outcome.ts',
    'apps/worker/src/agents/classifier.ts': 'apps/worker/src/agents/classifier.ts',
    'apps/worker/src/agents/drafter.ts': 'apps/worker/src/agents/drafter.ts',
  };

  it('the list is every production file that calls the marking helper', () => {
    const marks = /\b(?:presentUntrusted|presentUntrustedJson|markUntrusted|escapeTagOpeners)\(/;
    const files = execFileSync(
      'git',
      ['ls-files', 'apps/web/lib', 'apps/web/app', 'apps/worker/src', 'apps/site', 'packages'],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
      .split('\n')
      .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
      .filter((path) => path !== 'packages/agent/src/untrusted.ts')
      .filter((path) => marks.test(read(path)));
    expect(files.sort()).toEqual(Object.keys(EDGES).sort());
  });

  it.each(Object.entries(EDGES))('%s is undone in %s', (_marks, edge) => {
    expect(read(edge)).toMatch(/\bwithoutMark\(/);
  });
});
