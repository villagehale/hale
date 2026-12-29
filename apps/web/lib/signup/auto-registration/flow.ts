import type { CaptchaNote, CaptchaVendor } from './captcha';
import { emptyCaptcha } from './captcha';
import { type FamilyMemory, type MemoryField, isKnown, nextAsk } from './memory';
import type { PageFieldAsk } from './page-fit';

export const PARENT_ACTION_TYPES = [
  'yes',
  'pay',
  'field_answer',
  'code_relay',
  'account_link',
] as const;
export type ParentActionType = (typeof PARENT_ACTION_TYPES)[number];

export const PARKED_PHASES = [
  'awaiting_field',
  'awaiting_parent_account',
  'awaiting_parent_code',
] as const;
export type ParkedPhase = (typeof PARKED_PHASES)[number];

export type AutoPhase =
  | 'ready'
  | 'creating_account'
  | 'registering'
  | 'pay_link'
  | 'walkthrough'
  | 'pending_approval'
  /** Approved, and the field decision has not been saved yet. Not a parent question. */
  | 'awaiting_field_decision'
  | ParkedPhase;

export const FIELD_DECISION_PHASE = 'awaiting_field_decision' as const;

/** Written in the same update that moves a yes to planned, so the sweep cannot claim it. */
export function fieldDecisionHoldState(): AutoRunState {
  return {
    ...freshAutoRun(),
    phase: FIELD_DECISION_PHASE,
    parentSaidYes: true,
    actions: ['yes'],
  };
}

export type PendingNotice = 'unsent' | 'sent' | 'unwritten';

export interface AutoRunState {
  phase: AutoPhase;
  parentSaidYes: boolean;
  accountLinkSent: boolean;
  pendingField: MemoryField | null;
  pendingPageField: PageFieldAsk | null;
  asked: MemoryField[];
  askedPageKeys: string[];
  /** Required page fields Hale has not stored yet. */
  pageQueue: PageFieldAsk[];
  /** A username the site's rule required. Null keeps the email. */
  accountUsername: string | null;
  actions: ParentActionType[];
  captcha: CaptchaNote;
  hasStoredLogin: boolean;
  verifyChannel: 'email' | 'sms' | null;
  /** When the staff-approval wait started. Null until that mail is judged. */
  pendingSince?: string | null;
  /** The next browser run signs in with the generated account instead of creating one. */
  signInResume?: boolean;
  /** The one waiting text. `unwritten` is not retried every sweep. */
  pendingNotice?: PendingNotice;
  pendingNoticeAttempts?: number;
  /** Provider message ids already judged. Bodies are not stored. */
  judgedMailIds?: string[];
  /** A later mail was judged approved, and the sign-in run has not started. */
  approvalSeen?: boolean;
  /** Last parked-offer mailbox read. The sweep waits ten minutes before another. */
  pendingMailCheckedAt?: string | null;
}

export type AutoEffect =
  | { type: 'needs_yes' }
  | { type: 'ask_field'; field: MemoryField }
  | { type: 'ask_page_field'; field: PageFieldAsk }
  | { type: 'create_account' }
  | { type: 'send_account_link' }
  | { type: 'register' }
  | { type: 'login_card' }
  | { type: 'read_gmail' }
  | { type: 'await_code'; reason: 'sms_only' | 'gmail_not_connected' | 'gmail_unreadable' }
  | { type: 'pay_link' }
  | { type: 'walkthrough'; reason: 'field_unfilled' | 'registration_blocked' }
  | { type: 'none' };

export type AutoEvent =
  | { type: 'start'; memory: FamilyMemory; required: readonly MemoryField[] }
  | { type: 'parent_yes' }
  | {
      type: 'field_answered';
      field: MemoryField;
      stillMissing: boolean;
      memory: FamilyMemory;
      required: readonly MemoryField[];
    }
  | {
      type: 'page_field_answered';
      key: string;
      stillMissing: boolean;
      memory: FamilyMemory;
      required: readonly MemoryField[];
    }
  | { type: 'account_stored' }
  | {
      type: 'captcha';
      step: 'account' | 'registration';
      solver: 'success' | 'failed' | 'timeout';
      vendor: CaptchaVendor;
      durationMs: number | null;
    }
  | { type: 'parent_in' }
  | {
      type: 'verify';
      offered: { email: boolean; sms: boolean };
      gmail: 'readable' | 'not_connected' | 'unreadable';
    }
  | { type: 'email_verified' }
  | { type: 'reached_payment' }
  | { type: 'blocked'; where: 'account' | 'registration' }
  /**
   * Resume point for a code the parent texts back. No caller in this change
   * sends it. The next change is the text relay.
   */
  | { type: 'code_relayed' };

export function freshAutoRun(input?: {
  hasStoredLogin?: boolean;
  pageQueue?: PageFieldAsk[];
  accountUsername?: string | null;
}): AutoRunState {
  return {
    phase: 'ready',
    parentSaidYes: false,
    accountLinkSent: false,
    pendingField: null,
    pendingPageField: null,
    asked: [],
    askedPageKeys: [],
    pageQueue: input?.pageQueue ?? [],
    accountUsername: input?.accountUsername ?? null,
    actions: [],
    captcha: emptyCaptcha(),
    hasStoredLogin: input?.hasStoredLogin === true,
    verifyChannel: null,
    pendingSince: null,
    signInResume: false,
    pendingNotice: 'unsent',
    pendingNoticeAttempts: 0,
    judgedMailIds: [],
    approvalSeen: false,
    pendingMailCheckedAt: null,
  };
}

export function parentActionsCount(state: AutoRunState): number {
  return state.actions.length;
}

/** Audit codes only. Field ids, never a street, phone, or note. */
export function autoActionAudit(state: AutoRunState): Record<string, unknown> {
  return {
    step: 'auto_registration_actions',
    phase: state.phase,
    parent_actions_count: state.actions.length,
    parent_action_types: state.actions,
    captcha_vendor: state.captcha.vendor,
    captcha_started: state.captcha.started,
    captcha_success: state.captcha.success,
    captcha_duration_ms: state.captcha.durationMs,
  };
}

function withAction(state: AutoRunState, action: ParentActionType): AutoRunState {
  return { ...state, actions: [...state.actions, action] };
}

function nextQueued(
  state: AutoRunState,
  known: Readonly<Record<string, string>>,
): PageFieldAsk | null {
  for (const gap of state.pageQueue) {
    if (known[gap.key]?.trim()) continue;
    if (state.askedPageKeys.includes(gap.key)) continue;
    return gap;
  }
  return null;
}

function askPage(
  state: AutoRunState,
  field: PageFieldAsk,
): { state: AutoRunState; effect: AutoEffect } {
  return {
    state: {
      ...state,
      phase: 'awaiting_field',
      pendingField: null,
      pendingPageField: field,
      askedPageKeys: state.askedPageKeys.includes(field.key)
        ? state.askedPageKeys
        : [...state.askedPageKeys, field.key],
    },
    effect: { type: 'ask_page_field', field },
  };
}

function afterKnown(
  state: AutoRunState,
  memory: FamilyMemory,
  required: readonly MemoryField[],
): { state: AutoRunState; effect: AutoEffect } {
  const gap = nextAsk(memory, required, state.asked);
  if (gap) {
    return {
      state: {
        ...state,
        phase: 'awaiting_field',
        pendingField: gap,
        pendingPageField: null,
        asked: [...state.asked, gap],
      },
      effect: { type: 'ask_field', field: gap },
    };
  }
  const page = nextQueued(state, memory.pageAnswers ?? {});
  if (page) return askPage(state, page);
  if (!state.parentSaidYes) {
    return {
      state: { ...state, phase: 'ready', pendingField: null, pendingPageField: null },
      effect: { type: 'needs_yes' },
    };
  }
  return continueAfterYes({ ...state, pendingField: null, pendingPageField: null });
}

/**
 * A parked field that family memory now holds is answered. A derived date of
 * birth is not in that memory, so `child_dob` stays unknown until the date is
 * exact. Later known fields are skipped by `afterKnown`.
 */
function pendingFieldKnown(state: AutoRunState, memory: FamilyMemory): AutoRunState | null {
  if (state.pendingField && isKnown(memory, state.pendingField)) {
    return { ...state, pendingField: null };
  }
  const page = state.pendingPageField;
  if (page && memory.pageAnswers?.[page.key]?.trim()) {
    return {
      ...state,
      pendingPageField: null,
      pageQueue: state.pageQueue.filter((gap) => gap.key !== page.key),
    };
  }
  return null;
}

function continueAfterYes(state: AutoRunState): { state: AutoRunState; effect: AutoEffect } {
  if (state.hasStoredLogin) {
    return { state: { ...state, phase: 'registering' }, effect: { type: 'register' } };
  }
  return { state: { ...state, phase: 'creating_account' }, effect: { type: 'create_account' } };
}

function accountLink(
  state: AutoRunState,
  captcha: CaptchaNote,
): { state: AutoRunState; effect: AutoEffect } {
  if (state.accountLinkSent) return { state: { ...state, captcha }, effect: { type: 'none' } };
  return {
    state: withAction(
      { ...state, captcha, phase: 'awaiting_parent_account', accountLinkSent: true },
      'account_link',
    ),
    effect: { type: 'send_account_link' },
  };
}

/**
 * The registration yes is the account-creation consent. A missing field is
 * asked once. Email verification is read from Gmail when that scope can read.
 * An SMS-only code parks; it does not count a code_relay.
 */
export function advance(
  state: AutoRunState,
  event: AutoEvent,
): { state: AutoRunState; effect: AutoEffect } {
  switch (event.type) {
    case 'start': {
      if (state.phase === 'awaiting_parent_account' || state.phase === 'awaiting_parent_code') {
        return { state, effect: { type: 'none' } };
      }
      if (state.phase === 'awaiting_field') {
        const known = pendingFieldKnown(state, event.memory);
        if (!known) return { state, effect: { type: 'none' } };
        return afterKnown(known, event.memory, event.required);
      }
      return afterKnown(state, event.memory, event.required);
    }
    case 'parent_yes': {
      const noted = state.parentSaidYes
        ? state
        : withAction({ ...state, parentSaidYes: true }, 'yes');
      const page = nextQueued(noted, {});
      if (page) return askPage(noted, page);
      return continueAfterYes(noted);
    }
    case 'field_answered': {
      const noted = withAction({ ...state, pendingField: null }, 'field_answer');
      if (event.stillMissing) {
        return {
          state: { ...noted, phase: 'walkthrough' },
          effect: { type: 'walkthrough', reason: 'field_unfilled' },
        };
      }
      return afterKnown(noted, event.memory, event.required);
    }
    case 'page_field_answered': {
      const noted = withAction(
        {
          ...state,
          pendingPageField: null,
          pageQueue: state.pageQueue.filter((gap) => gap.key !== event.key),
        },
        'field_answer',
      );
      if (event.stillMissing) {
        return {
          state: { ...noted, phase: 'walkthrough' },
          effect: { type: 'walkthrough', reason: 'field_unfilled' },
        };
      }
      return afterKnown(noted, event.memory, event.required);
    }
    case 'account_stored':
      return {
        state: { ...state, phase: 'registering', hasStoredLogin: true },
        effect: { type: 'register' },
      };
    case 'captcha': {
      const captcha: CaptchaNote = {
        vendor: event.vendor,
        started: true,
        success: event.solver === 'success',
        durationMs: event.durationMs,
        startedAtMs: state.captcha.startedAtMs,
      };
      if (event.solver === 'success')
        return { state: { ...state, captcha }, effect: { type: 'none' } };
      if (event.step === 'registration') {
        return {
          state: { ...state, captcha, phase: 'walkthrough' },
          effect: { type: 'walkthrough', reason: 'registration_blocked' },
        };
      }
      return accountLink(state, captcha);
    }
    case 'parent_in': {
      if (state.phase !== 'awaiting_parent_account') return { state, effect: { type: 'none' } };
      if (state.hasStoredLogin)
        return { state: { ...state, phase: 'registering' }, effect: { type: 'register' } };
      return { state: { ...state, phase: 'registering' }, effect: { type: 'login_card' } };
    }
    case 'verify': {
      const channel = event.offered.email ? 'email' : event.offered.sms ? 'sms' : null;
      if (channel === 'email' && event.gmail === 'readable') {
        return {
          state: { ...state, verifyChannel: 'email', phase: 'registering' },
          effect: { type: 'read_gmail' },
        };
      }
      if (channel === null) return { state, effect: { type: 'none' } };
      const reason =
        channel === 'sms'
          ? 'sms_only'
          : event.gmail === 'unreadable'
            ? 'gmail_unreadable'
            : 'gmail_not_connected';
      return {
        state: { ...state, verifyChannel: channel, phase: 'awaiting_parent_code' },
        effect: { type: 'await_code', reason },
      };
    }
    case 'email_verified':
      return {
        state: { ...state, phase: 'registering', verifyChannel: 'email' },
        effect: { type: 'register' },
      };
    case 'reached_payment':
      return {
        state: withAction({ ...state, phase: 'pay_link' }, 'pay'),
        effect: { type: 'pay_link' },
      };
    case 'blocked':
      if (event.where === 'registration') {
        return {
          state: { ...state, phase: 'walkthrough' },
          effect: { type: 'walkthrough', reason: 'registration_blocked' },
        };
      }
      return accountLink(state, state.captcha);
    case 'code_relayed':
      return { state: withAction(state, 'code_relay'), effect: { type: 'none' } };
    default:
      return { state, effect: { type: 'none' } };
  }
}

/**
 * The parent already approved this registration. Count that yes once, then
 * ask the first field Hale has never seen. A second pass while a question is
 * open does not ask again and does not start the account, unless that field
 * is now stored and confirmed.
 */
export function decideAutoStep(input: {
  state: AutoRunState;
  memory: FamilyMemory;
  required: readonly MemoryField[];
  alreadyApproved: boolean;
}): { state: AutoRunState; effect: AutoEffect } {
  let state = input.state;
  if (
    input.alreadyApproved &&
    !state.parentSaidYes &&
    state.phase !== 'awaiting_field' &&
    state.phase !== 'awaiting_parent_account' &&
    state.phase !== 'awaiting_parent_code'
  ) {
    state = withAction({ ...state, parentSaidYes: true }, 'yes');
  }
  return advance(state, { type: 'start', memory: input.memory, required: input.required });
}
