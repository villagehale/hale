import { type AgentClient, pickLane } from '@hale/agent';
import { isEnabled } from '@hale/flags';
import { z } from 'zod';
import { plainText } from '~/lib/channel/coach/reply';
import { COPARENT_LINK, familyPageUrl } from '~/lib/channel/intake/coparent-way-facts';
import type { ReplyLanguage } from '~/lib/channel/language';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate } from '~/lib/format/link-shape';
import type { OpsPager, OpsPagerOutcome } from '~/lib/monitoring/failure-page';
import { forceToolJson } from '~/lib/pipeline/structured';
import type { AddRole } from './parse';

/**
 * ADD_COMMAND_NO_COLD_TEXT_ENABLED, exact `true`, env-only. On, the add command and the
 * co-parent number door answer with this reply and text nobody else.
 */
export function addCommandNoColdTextEnabled(): boolean {
  return isEnabled('add-command-no-cold-text');
}

/**
 * The reply to a parent who asks Hale to add someone by number ("add grandma
 * 647-555-0199 as grandparent"). Hale never texts a number first, so the answer is how
 * that person gets in: the parent adds them to their family group with Hale in it, or
 * has them text Hale. The other parent's way in is the join link on the parent's Family
 * page, which code places under the reply. The model writes the words;
 * the number never reaches it.
 *
 * Kind `add_them_yourself` of the `group-onboarding-voice` skill, or `add_co_parent` of
 * `coparent-ways`. A refused draft is
 * composed once more with the refusal handed back; a second refusal sends nothing and
 * the outcome says why (rule #11).
 */

const MAX_COMPOSE_ATTEMPTS = 2;
const MAX_TOKENS = 200;

/** A phone number, or any piece of one. The model was handed no digits. */
const NUMBER_SHAPE = /\d{3,}/;
/** Hale saying it reached the person, or will. It reaches nobody first. */
const CONTACT_CLAIM =
  /\bI(?:['’]ll|['’]ve| will| have| just)?\s+(?:just\s+)?(?:text(?:ed)?|messag(?:e|ed)|invit(?:e|ed)|contact(?:ed)?|reach(?:ed)? out|add(?:ed)?)\b|\bje (?:vais |viens d['’])?(?:lui |leur )?(?:[ée]cri(?:re|t)|texter|inviter|ajouter)\b/i;
const GROUP_WORD = /\bgroup|\bgroupe/i;

export interface AddThemYourselfRequest {
  language: ReplyLanguage | null;
  /** The name the parent gave, when the command parsed. */
  name: string | null;
  role: AddRole | null;
  /** On SMS there is no group to add them to: they text Hale. */
  channel: 'imessage' | 'sms';
  /** Set when the person is, or may be, the other parent. Absent: a caregiver. */
  coparent?: CoparentContact;
}

/**
 * A bare text to Hale starts a family of the other parent's own, and adding Hale to a group
 * gives them no seat, so neither is a way in: the join link is. The link seats whoever uses
 * it with the whole family surface, so the Family page goes under the reply only for a
 * person code or the model has established as the other parent.
 */
export interface CoparentContact {
  /** Whether the join link is open to this parent on this thread (coparent-ways.ts). */
  link: boolean;
  /** Code read the relationship off the command. Else the model reads whose number it is. */
  known: boolean;
  /** What the parent wrote, the number taken out. Null when they wrote nothing else. */
  words: string | null;
  /**
   * The number door: what the number may be the answer to. The turn is Hale's only when the
   * model says it is the other parent's and given to bring them in. Else it is the coach's.
   */
  answering?: {
    to: 'the_coparent_ask' | 'a_new_group_hale_said_it_would_start';
    /** Hale's latest text in the parent's own thread. Never read for a group turn. */
    lastFromHale: string | null;
  };
}

/** The parent's words for the model, which is handed no digits. */
export function wordsWithoutNumbers(text: string): string | null {
  const words = text.replace(/[+(]?\p{Nd}[\p{Nd}\s().+-]*/gu, ' ').replace(/\s+/gu, ' ');
  return words.trim() || null;
}

export type AddThemYourselfRefusal =
  | 'empty'
  | 'carries_link'
  | 'carries_number'
  | 'claims_contact'
  | 'too_many_questions'
  | 'name_missing'
  | 'group_missing'
  | 'group_on_sms'
  | 'group_offered'
  | 'page_not_offered'
  | 'page_not_pointed_at';

/** Every reason this body may not be sent, so one retry can fix all of them. */
export function addThemYourselfRefusals(
  body: string,
  request: AddThemYourselfRequest,
): AddThemYourselfRefusal[] {
  if (body.trim() === '') return ['empty'];
  const found: AddThemYourselfRefusal[] = [];
  if (hasLinkShape(body)) {
    noteLinkGate('add-them-yourself', 'redraft');
    found.push('carries_link');
  }
  if (NUMBER_SHAPE.test(body)) found.push('carries_number');
  if (CONTACT_CLAIM.test(body)) found.push('claims_contact');
  if ((body.match(/\?/g) ?? []).length > 1) found.push('too_many_questions');
  if (request.name && !body.toLowerCase().includes(request.name.toLowerCase())) {
    found.push('name_missing');
  }
  // The other parent's way in is the facts' own, and the word is English or French.
  if (!request.coparent && request.channel === 'imessage' && !GROUP_WORD.test(body)) {
    found.push('group_missing');
  }
  if (request.channel === 'sms' && GROUP_WORD.test(body)) found.push('group_on_sms');
  return found;
}

export interface RejectedAddThemYourself {
  draft: string;
  problems: AddThemYourselfRefusal[];
}

/** The user-turn payload for the other parent, read by the `coparent-ways` skill. */
export function addCoparentUserMessage(
  request: AddThemYourselfRequest,
  coparent: CoparentContact,
  rejected: readonly RejectedAddThemYourself[] = [],
): string {
  const base = {
    kind: 'add_co_parent',
    language: request.language,
    address: 'tu',
    facts: {
      name: request.name,
      otherParent: coparent.known ? 'yes' : 'read_it',
      words: coparent.words,
      ...(coparent.answering ? { answering: coparent.answering } : {}),
      link: coparent.link
        ? { how: COPARENT_LINK.how, below: `${COPARENT_LINK.line}, under this reply` }
        : null,
    },
  };
  return JSON.stringify(rejected.length === 0 ? base : { ...base, rejected });
}

/** The user-turn payload. `rejected` is left out on a first attempt. */
export function addThemYourselfUserMessage(
  request: AddThemYourselfRequest,
  rejected: readonly RejectedAddThemYourself[] = [],
): string {
  const base = {
    kind: 'add_them_yourself',
    language: request.language,
    address: 'tu',
    facts: { name: request.name, role: request.role, channel: request.channel },
  };
  return JSON.stringify(rejected.length === 0 ? base : { ...base, rejected });
}

export type AddThemYourselfUnsent =
  | 'client_unavailable'
  | 'skill_unavailable'
  | 'model_failed'
  | 'unusable';

export type AddThemYourselfComposed =
  /** `familyPage`: code places the Family page under the body. */
  | { status: 'composed'; body: string; familyPage?: true }
  /** The number door: somebody else's number, or given for something else. The coach's turn. */
  | { status: 'not_this_ask' }
  | { status: 'unsent'; reason: AddThemYourselfUnsent };

export interface AddThemYourselfVoice {
  compose(request: AddThemYourselfRequest): Promise<AddThemYourselfComposed>;
}

const replySchema = z.object({ reply: z.string() });

const replyJsonSchema = {
  type: 'object',
  properties: { reply: { type: 'string' } },
  required: ['reply'],
} as const;

const coparentReplySchema = z.object({
  otherParent: z.boolean(),
  pointsAtPage: z.boolean(),
  offersGroup: z.boolean(),
  reply: z.string(),
});

const numberDoorReplySchema = coparentReplySchema.extend({ answersTheAsk: z.boolean() });

const coparentReplyJsonSchema = {
  type: 'object',
  properties: {
    otherParent: { type: 'boolean' },
    reply: { type: 'string' },
    pointsAtPage: { type: 'boolean' },
    offersGroup: { type: 'boolean' },
  },
  required: ['otherParent', 'reply', 'pointsAtPage', 'offersGroup'],
} as const;

const numberDoorReplyJsonSchema = {
  type: 'object',
  properties: {
    otherParent: { type: 'boolean' },
    answersTheAsk: { type: 'boolean' },
    reply: { type: 'string' },
    pointsAtPage: { type: 'boolean' },
    offersGroup: { type: 'boolean' },
  },
  required: ['otherParent', 'answersTheAsk', 'reply', 'pointsAtPage', 'offersGroup'],
} as const;

function message(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown';
}

function unsent(reason: AddThemYourselfUnsent, detail?: string): AddThemYourselfComposed {
  console.error({ reason, detail }, 'add them yourself: no reply composed, nothing sent');
  return { status: 'unsent', reason };
}

/** `client` resolves lazily: most inbound turns never reach this composer. */
export function createAddThemYourselfVoice(client: () => AgentClient): AddThemYourselfVoice {
  return {
    async compose(request) {
      let resolved: AgentClient;
      try {
        resolved = client();
      } catch (err) {
        return unsent('client_unavailable', message(err));
      }
      const { coparent } = request;
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill(coparent ? 'coparent-ways' : 'group-onboarding-voice');
      } catch (err) {
        return unsent('skill_unavailable', message(err));
      }
      const call = {
        client: resolved,
        lane: pickLane(skill.meta.task),
        system: skill.instructions,
        toolName: 'reply',
        toolDescription: 'Return the one reply to the parent.',
        maxTokens: MAX_TOKENS,
      };
      const rejected: RejectedAddThemYourself[] = [];
      for (let attempt = 0; attempt < MAX_COMPOSE_ATTEMPTS; attempt += 1) {
        let raw: string;
        let familyPage = false;
        const offerProblems: AddThemYourselfRefusal[] = [];
        try {
          if (coparent) {
            const asked = {
              ...call,
              userMessage: addCoparentUserMessage(request, coparent, rejected),
            };
            let value: z.infer<typeof coparentReplySchema>;
            if (coparent.answering) {
              const read = await forceToolJson({
                ...asked,
                inputJsonSchema: numberDoorReplyJsonSchema,
                schema: numberDoorReplySchema,
              });
              if (!read.value.otherParent || !read.value.answersTheAsk) {
                return { status: 'not_this_ask' };
              }
              value = read.value;
            } else {
              ({ value } = await forceToolJson({
                ...asked,
                inputJsonSchema: coparentReplyJsonSchema,
                schema: coparentReplySchema,
              }));
            }
            raw = value.reply;
            familyPage = coparent.link && (coparent.known || value.otherParent);
            if (value.offersGroup) offerProblems.push('group_offered');
            if (value.pointsAtPage && !familyPage) offerProblems.push('page_not_offered');
            if (!value.pointsAtPage && familyPage) offerProblems.push('page_not_pointed_at');
          } else {
            const { value } = await forceToolJson({
              ...call,
              userMessage: addThemYourselfUserMessage(request, rejected),
              inputJsonSchema: replyJsonSchema,
              schema: replySchema,
            });
            raw = value.reply;
          }
        } catch (err) {
          return unsent('model_failed', message(err));
        }
        const body = plainText(raw);
        const problems = [...addThemYourselfRefusals(body, request), ...offerProblems];
        if (problems.length === 0) {
          return familyPage
            ? { status: 'composed', body, familyPage: true }
            : { status: 'composed', body };
        }
        rejected.push({ draft: body, problems });
      }
      return unsent('unusable', rejected.map((r) => r.problems.join('+')).join(' | '));
    },
  };
}

/** Where the parent asked: the add command, or a number sent after the co-parent ask. */
export type AddThemYourselfDoor = 'add_command' | 'number_door';

/** `voice_absent`: the turn was built with no composer. Named, never a silent skip. */
export type AddThemYourselfUnwritten = AddThemYourselfUnsent | 'voice_absent';

export type AddThemYourselfAnswer =
  | { status: 'composed'; body: string }
  | { status: 'not_this_ask' }
  | { status: 'unwritten'; reason: AddThemYourselfUnwritten; opsPage: OpsPagerOutcome };

/**
 * The reply, or #ops paged and nothing to send. No fallback line: a reply the model did
 * not write is a parent who hears nothing, and ops hears why.
 */
export async function writeAddThemYourself(
  voice: AddThemYourselfVoice | undefined,
  pager: OpsPager,
  door: AddThemYourselfDoor,
  request: AddThemYourselfRequest,
): Promise<AddThemYourselfAnswer> {
  const composed: AddThemYourselfComposed | { status: 'unsent'; reason: 'voice_absent' } = voice
    ? await voice.compose(request)
    : { status: 'unsent', reason: 'voice_absent' };
  if (composed.status === 'not_this_ask') return composed;
  if (composed.status === 'composed') {
    return {
      status: 'composed',
      body: composed.familyPage ? `${composed.body}\n${familyPageUrl()}` : composed.body,
    };
  }
  const opsPage = await pager.page({
    site: 'add_them_yourself_unwritten',
    facts: { door, channel: request.channel, reason: composed.reason },
  });
  return { status: 'unwritten', reason: composed.reason, opsPage };
}
