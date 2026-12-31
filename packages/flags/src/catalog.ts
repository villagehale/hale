/**
 * Launch-flag catalog. Each row is one env var the product already reads, plus
 * the PostHog key it maps to. Payment flags are listed separately and are never
 * synced: nothing in PostHog may turn a payment on.
 */

export const POSTHOG_FLAGS_ENABLED_ENV = 'POSTHOG_FLAGS_ENABLED';
export const POSTHOG_FEATURE_FLAGS_KEY_ENV = 'POSTHOG_FEATURE_FLAGS_KEY';

export type FlagParser =
  | 'exact-true'
  | 'trimmed-true'
  | 'trimmed-on'
  | 'exact-on'
  | 'not-exact-false'
  | 'trimmed-not-false'
  | 'trimmed-not-off'
  | 'inverted-disabled'
  | 'multivariate';

/** How a family allowlist combines with the global env value on the fallback path. */
export type AllowlistMode = 'arm' | 'narrow' | 'both';

export interface FlagSpec {
  /** Catalog key passed to isEnabled / flagValue. */
  key: string;
  env: string;
  posthogKey: string;
  type: 'boolean' | 'multivariate';
  parser: FlagParser;
  /** Code default when the env is unset (and PostHog did not answer). */
  default: boolean | string;
  /** From off to fully on: PostHog may only move a value toward the front. */
  variants?: readonly string[];
  /** Multivariate variant treated as ON. */
  onVariant?: string;
  /**
   * Multivariate kill variant, for one whose default is ON. The env value, trimmed, picks
   * it, and so does a trimmed `false` (a trailing newline from `vercel env add` must
   * still kill, and `=false` is the kill switch on every flag), and a kill or a
   * PostHog flag switched off resolves to it instead of the default. Arming values stay
   * exact. Unset: the default is the off variant, as before.
   */
  offVariant?: string;
  allowlistEnv?: string;
  allowlistMode?: AllowlistMode;
  /**
   * `both` only: the one whole allowlist value that means every family. Compared byte for
   * byte, never as a list entry, so a stray newline, a case or a comma is not everybody.
   */
  allowlistAll?: string;
  /** Extra AND on the env path only (e.g. preview-only mentions). */
  envAlso?: { env: string; value: string };
  /** Catalog + sync only — no reader is wired on this branch. */
  upcoming?: boolean;
  /**
   * Read from the env in every mode and never created in PostHog. For a gate that runs
   * before any family is known, or one PostHog must not be able to switch off either.
   */
  envOnly?: boolean;
}

function exact<K extends string>(
  key: K,
  env: string,
  extra: Partial<FlagSpec> = {},
): FlagSpec & { key: K } {
  return {
    type: 'boolean',
    parser: 'exact-true',
    default: false,
    posthogKey: extra.posthogKey ?? key,
    ...extra,
    key,
    env,
  };
}

function trimmed<K extends string>(
  key: K,
  env: string,
  extra: Partial<FlagSpec> = {},
): FlagSpec & { key: K } {
  return exact(key, env, { parser: 'trimmed-true', ...extra });
}

export const FLAGS = [
  exact('activity-reviews', 'ACTIVITY_REVIEWS_ENABLED'),
  exact('activity-reviews-surface', 'ACTIVITY_REVIEWS_SURFACE'),
  exact('any-page-spot-watch', 'ANY_PAGE_SPOT_WATCH_ENABLED'),
  exact('autonomous-execute', 'AUTONOMOUS_EXECUTE_ENABLED'),
  exact('booked-detection-backfill', 'BOOKED_DETECTION_BACKFILL_ENABLED'),
  exact('booked-detection', 'BOOKED_DETECTION_ENABLED', {
    allowlistEnv: 'BOOKED_DETECTION_FAMILY_ALLOWLIST',
    allowlistMode: 'arm',
  }),
  exact('browser-use-signup', 'BROWSER_USE_SIGNUP_ENABLED'),
  // Saved city login: type only the username and password aliases, each into its own
  // field. Exact `true`. Env-only: PostHog must not change how a run signs in.
  exact('browser-use-saved-signin', 'BROWSER_USE_SAVED_SIGNIN_ENABLED', { envOnly: true }),
  // VIL-825. The refusals of the signup engines. Exact `true`. Env-only: PostHog can turn any
  // other flag down, and down is the unsafe side of this one.
  exact('browser-use-signup-hardening', 'BROWSER_USE_SIGNUP_HARDENING_ENABLED', { envOnly: true }),
  // Signup worker model. Off: hosted deepseek-v4.1-flash. On: Gemini 4 on GCP
  // project hale-499819. Env-only so PostHog cannot move a family's signup onto
  // another model. Exact `true` only.
  exact('browser-use-signup-gemini-gcp', 'BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED', {
    envOnly: true,
  }),
  // VIL-977. Browser Use session recording. Exact `true`. Env-only: PostHog must not
  // start recording a family's signup. Off, every signup session stays unrecorded.
  exact('browser-use-record', 'BROWSER_USE_RECORD_ENABLED', { envOnly: true }),
  exact('browser-use-watch', 'BROWSER_USE_WATCH_ENABLED'),
  exact('calendar-alert', 'CALENDAR_ALERT_ENABLED'),
  exact('caregiver-reminder-model-copy', 'CAREGIVER_REMINDER_MODEL_COPY_ENABLED'),
  exact('check-in-anchor', 'CHECK_IN_ANCHOR_ENABLED'),
  exact('claim-read-own-mirrors', 'CLAIM_READ_OWN_MIRRORS_ENABLED'),
  exact('claim-refusal-store', 'CLAIM_REFUSAL_STORE_ENABLED'),
  exact('coach-bubbles', 'COACH_BUBBLES_ENABLED', {
    parser: 'trimmed-not-false',
    default: true,
  }),
  // A coach find turn hands over a class already in hand, and a follow-up
  // promise waits until find_activities has run. Exact `true`. Env-only: this
  // changes what a parent is sent, so PostHog must not light it.
  exact('coach-finds-in-hand', 'COACH_FINDS_IN_HAND_ENABLED', { envOnly: true }),
  // A class Hale already found or offered carries its provider item id and page
  // into the coach and the signup tools. Exact `true`. Env-only: this changes
  // what a parent is asked, so PostHog must not light it.
  exact('coach-known-find-signup', 'COACH_KNOWN_FIND_SIGNUP_ENABLED', { envOnly: true }),
  // Read-only SMS memory search. Exact `true`. Env-only: PostHog must not add a
  // tool, and a dark turn keeps the skill bytes the eval recordings use.
  exact('coach-memory-search', 'COACH_MEMORY_SEARCH_ENABLED', { envOnly: true }),
  // The probe runs a real coach turn and reads the model's reply. Default off
  // and env-only: the cadence and the spend wait on Barton. Off, the inbound
  // canary still answers with reply: null. PostHog cannot light it.
  exact('coach-path-canary', 'COACH_PATH_CANARY_ENABLED', { envOnly: true }),
  exact('cold-start-ladder', 'COLD_START_LADDER_ENABLED'),
  exact('coparent-duty-asks', 'COPARENT_DUTY_ASKS_ENABLED', {
    allowlistEnv: 'COPARENT_DUTY_ASKS_FAMILY_ALLOWLIST',
    allowlistMode: 'arm',
  }),
  exact('coparent-duty-burden-surface', 'COPARENT_DUTY_BURDEN_SURFACE_ENABLED'),
  exact('coparent-duty-lopsided', 'COPARENT_DUTY_LOPSIDED_ENABLED'),
  exact('coparent-duty-memory', 'COPARENT_DUTY_MEMORY_ENABLED'),
  exact('coparent-duty-sends', 'COPARENT_DUTY_SENDS_ENABLED', {
    allowlistEnv: 'COPARENT_DUTY_SENDS_FAMILY_ALLOWLIST',
    allowlistMode: 'arm',
  }),
  exact('deep-followup-now', 'DEEP_FOLLOWUP_NOW_ENABLED', {
    parser: 'trimmed-not-false',
    default: true,
  }),
  exact('email-alert', 'EMAIL_ALERT_ENABLED'),
  exact('email-alert-body', 'EMAIL_ALERT_BODY_ENABLED'),
  // VIL-762. One alert per real appointment, and a clash with a known commitment
  // is named in that alert. The model decides both. Exact `true`. Env-only: the
  // read has to stay exact `true` with no family on the call, and a PostHog
  // answer must not turn it on from `true\n` or from unset.
  exact('email-alert-once', 'EMAIL_ALERT_ONCE_ENABLED', { envOnly: true }),
  exact('f14', 'F14_ENABLED', {
    allowlistEnv: 'F14_FAMILY_ALLOWLIST',
    allowlistMode: 'arm',
  }),
  exact('family-memory-kinds', 'FAMILY_MEMORY_KINDS_ENABLED'),
  exact('family-home-metro', 'FAMILY_HOME_METRO_ENABLED'),
  exact('family-tz-resolve', 'FAMILY_TZ_RESOLVE_ENABLED'),
  // Gmail/Calendar kid judge: Jev, then Haiku on the AI Gateway when confidence is under 0.5.
  // Exact `true`. Env-only: PostHog must not send Google-derived content to a new provider.
  exact('first-pass-hybrid', 'FIRST_PASS_HYBRID_ENABLED', { envOnly: true }),
  exact('first-reply-action-line', 'FIRST_REPLY_ACTION_LINE'),
  // VIL-948. The first text asks the city and the kids' ages (the #1559 path).
  // Exact `true`. Env-only: nothing in PostHog may light the first text, and
  // plan v2 does not. `true\n` stays off.
  exact('first-text-city-ages', 'FIRST_TEXT_CITY_AGES_ENABLED', { envOnly: true }),
  // VIL-948. A name is a name the first time, an answer is not asked again, an
  // expecting parent is not asked the baby's age, and a US ZIP gets a reaction.
  // Exact `true`. Env-only, same reason as the city opener.
  exact('first-text-friend-read', 'FIRST_TEXT_FRIEND_READ_ENABLED', { envOnly: true }),
  exact('first-touch-location-card', 'FIRST_TOUCH_LOCATION_CARD_ENABLED'),
  exact('followup-asks', 'FOLLOWUP_ASKS_ENABLED', {
    allowlistEnv: 'FOLLOWUP_ASKS_FAMILY_ALLOWLIST',
    allowlistMode: 'arm',
  }),
  // Server funnel events and the card code in Stripe metadata. Env-only: checkout and
  // the Stripe webhook run outside any family-scoped PostHog evaluation.
  exact('funnel-attribution', 'FUNNEL_ATTRIBUTION_ENABLED', { envOnly: true }),
  exact('going-count', 'GOING_COUNT_ENABLED'),
  exact('google-push-sync', 'GOOGLE_PUSH_SYNC_ENABLED'),
  exact('google-write-scopes', 'GOOGLE_WRITE_SCOPES_ENABLED'),
  exact('inbound-burst', 'INBOUND_BURST_ENABLED', {
    parser: 'trimmed-not-false',
    default: true,
  }),
  exact('inbound-midturn', 'INBOUND_MIDTURN_ENABLED', {
    parser: 'trimmed-not-false',
    default: true,
  }),
  exact('inbound-photo-facts', 'INBOUND_PHOTO_FACTS_ENABLED'),
  // VIL-792. The date on that page may be offered for the parent's week. Inert while
  // inbound photo facts are off. Exact `true`; anything else, `true\n` included, is off.
  exact('inbound-photo-dates', 'INBOUND_PHOTO_DATES_ENABLED', { envOnly: true }),
  exact('intake-stated-place', 'INTAKE_STATED_PLACE_ENABLED'),
  // VIL-943 residual. A registration question before a postal uses the live page
  // when the city is already known, and a lookup that does not finish is said
  // again by the model. Exact `true`. Env-only: the page read is a prod light.
  exact('intake-live-reg-city', 'INTAKE_LIVE_REG_CITY_ENABLED', { envOnly: true }),
  // Intake answers the parent first. An optional connect is asked at most once,
  // and a no or a skip is not asked again. Exact `true`. Env-only: PostHog must
  // not light the walk, and a dark turn keeps today's prompt bytes.
  exact('intake-kat-walk', 'INTAKE_KAT_WALK_ENABLED', { envOnly: true }),
  // Gemini implicit cache for onboarding. Exact `true`. Env-only: PostHog must
  // not light a request-layout change, and a dark turn keeps today's bytes.
  exact('intake-append-prompt', 'INTAKE_APPEND_PROMPT_ENABLED', { envOnly: true }),
  exact('intake-photo-read', 'INTAKE_PHOTO_READ_ENABLED'),
  exact('interest-passport', 'INTEREST_PASSPORT_ENABLED'),
  exact('join-door-model-copy', 'JOIN_DOOR_MODEL_COPY_ENABLED'),
  // Kat style on Hale's own texts: each page a parent is sent goes out as a bubble of its
  // own, right after the words about it, and a text the model wrote as two short
  // paragraphs goes out as two bubbles. Default off.
  exact('kat-proactive-bubbles', 'KAT_PROACTIVE_BUBBLES_ENABLED'),
  // VIL-913. A 1:1 reply hands over the one best find and does not ask again for
  // something this thread already answered or declined. Exact `true`, or one family
  // on the allowlist while the env is unset (arm). Default off: a family that is
  // not listed keeps today's reply bytes.
  exact('kat-reply', 'KAT_REPLY_ENABLED', {
    allowlistEnv: 'KAT_REPLY_FAMILY_ALLOWLIST',
    allowlistMode: 'arm',
  }),
  exact('loop-send', 'LOOP_SEND_ENABLED'),
  // The search, watch and sign-up help each plan gets. Exact `true`. Env-only, like the
  // payment rows: nothing in PostHog may change what a paying family is entitled to.
  exact('max-entitlements', 'MAX_ENTITLEMENTS_ENABLED', { envOnly: true }),
  // VIL-912. The public plan_v2 switch. Exact `true`, default off. Env-only, so a
  // PostHog click must not light it and sync must not create it. It does not
  // choose a price or a checkout SKU. `isEnabled('plan-v2')` is the env word
  // only. The value both apps read at request time is `readPlanV2`: the Global
  // Config item `plan-v2` (Edge Config) when a connection string is set. A
  // trimmed `false`, any case, kills that item. With no store, this exact
  // `true` is the read. `readPlanV2` does not read price ids.
  exact('plan-v2', 'PLAN_V2_ENABLED', { envOnly: true }),
  // The price switch. Exact `true`, default off. Env-only: nothing in PostHog
  // may turn a price on, and there is no Global Config item. A trimmed `false`,
  // any case, kills it. `readPricingV2` refuses an on decision while any of the
  // four Family list ids is blank, so checkout stays on the holiday path.
  // Founding and Family+ ids are not this switch. `PLAN_V2_ENABLED` does not
  // read it.
  exact('pricing-v2', 'PRICING_V2_ENABLED', { envOnly: true }),
  // The composer mint on POST /api/text-start and the /join already-paid door.
  // Exact `true`. Env-only, so PostHog cannot light it and plan v2 does not
  // either. Off, both stay the bytes they have today. It does not choose a price.
  exact('text-start-door', 'TEXT_START_DOOR_ENABLED', { envOnly: true }),
  exact('memory-digest-apply', 'MEMORY_DIGEST_APPLY', {
    allowlistEnv: 'MEMORY_DIGEST_FAMILY_ALLOWLIST',
    allowlistMode: 'both',
    allowlistAll: 'all-families',
  }),
  exact('memory-synthesis-apply', 'MEMORY_SYNTHESIS_APPLY'),
  exact('mid-activity-ask', 'MID_ACTIVITY_ASK_ENABLED'),
  exact('mid-activity-signup-tool', 'MID_ACTIVITY_SIGNUP_TOOL_ENABLED'),
  exact('next-day-checkback', 'NEXT_DAY_CHECKBACK_ENABLED', {
    parser: 'trimmed-not-false',
    default: true,
  }),
  exact('orphan-user-sweep', 'ORPHAN_USER_SWEEP_ENABLED'),
  exact('parent-calendar-mirror', 'PARENT_CALENDAR_MIRROR_ENABLED'),
  exact('party-guest-model-copy', 'PARTY_GUEST_MODEL_COPY_ENABLED', { envOnly: true }),
  // A passport acknowledgement may see the reply already going out, and the model
  // may decline the extra line. Exact `true`. Unset stays off, and the composer
  // keeps today's prompt bytes.
  exact('passport-ack-sees-reply', 'HALE_PASSPORT_ACK_SEES_REPLY'),
  exact('registration-assisted-run', 'REGISTRATION_ASSISTED_RUN_ENABLED'),
  exact('registration-ladder', 'REGISTRATION_LADDER_ENABLED'),
  // VIL-870. A monthly cap on what Browser Use registrations may spend, in place of the
  // all-time reserve. Exact `true`. Env-only: a PostHog answer must not change a spend limit.
  exact('registration-monthly-spend-cap', 'REGISTRATION_MONTHLY_SPEND_CAP_ENABLED', {
    envOnly: true,
  }),
  exact('registration-plan-run', 'REGISTRATION_PLAN_RUN_ENABLED', {
    allowlistEnv: 'REGISTRATION_PLAN_RUN_FAMILIES',
    allowlistMode: 'narrow',
  }),
  // VIL-715. Pre-flight and approval binding on top of the plan lane. Exact `true`.
  exact('registration-preflight', 'REGISTRATION_PREFLIGHT_ENABLED', {
    envOnly: true,
    allowlistEnv: 'REGISTRATION_PREFLIGHT_FAMILIES',
    allowlistMode: 'narrow',
  }),
  exact('plan-ops-stop', 'PLAN_OPS_STOP_ENABLED', { envOnly: true }),
  // After a Linq reply, Gemini extracts durable family facts. Exact `true`.
  // Env-only: PostHog must not start a model call on every reply. The nightly
  // distiller stays the backstop while this is off.
  exact('post-reply-memory-extract', 'POST_REPLY_MEMORY_EXTRACT_ENABLED', { envOnly: true }),
  // VIL-756. A parent's take-back whose run may have submitted is never called cancelled.
  // Exact `true`. Env-only: the plan sweep reads it with no family id.
  exact('registration-take-back-unverified', 'REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED', {
    envOnly: true,
  }),
  exact('same-activity-meet', 'SAME_ACTIVITY_MEET_ENABLED'),
  // VIL-845. An email to a provider after a plan's options did not match. Exact `true`.
  // Env-only: a PostHog answer must not send from a parent's Gmail.
  exact('signup-provider-email', 'SIGNUP_PROVIDER_EMAIL_ENABLED', { envOnly: true }),
  // VIL-877. A checkout URL stays on the registration link's exact host and tenant path.
  // Exact `true`. Env-only: PostHog must not widen the page a parent is handed.
  exact('signup-path-scope', 'SIGNUP_PATH_SCOPE_ENABLED', { envOnly: true }),
  // VIL-871. One PostHog event per finished signup run and the weekly #ops line. Exact
  // `true`. Env-only: both are read by crons with no family.
  exact('signup-run-record', 'SIGNUP_RUN_RECORD_ENABLED', { envOnly: true }),
  // VIL-873. A registration is confirmed only from the provider's page. Exact `true`.
  // Env-only: a PostHog answer must not tell a parent they are registered.
  exact('signup-verified-confirmation', 'SIGNUP_VERIFIED_CONFIRMATION_ENABLED', {
    envOnly: true,
  }),
  // VIL-925. Registration fill on any rec or class page whose country and region
  // fit. Exact `true` is the only switch. Env-only: a PostHog answer must not
  // start a browser. AUTO_REGISTRATION_US_TOWNS stays the dry-run bar's US town
  // set, operator config, not a list of towns Hale serves.
  exact('auto-registration', 'AUTO_REGISTRATION_ENABLED', { envOnly: true }),
  // A staff-approval mail with no activation link parks the signup. Exact `true`.
  // Env-only: PostHog must not decide a parent-visible wait or a later sign-in.
  exact('signup-pending-approval', 'SIGNUP_PENDING_APPROVAL_ENABLED', { envOnly: true }),
  // A pending-offer login-save ask is read before the yes/no readers can claim it
  // as unclear, and a plan reply the writer cannot write falls through to the
  // coach. Exact `true`. Env-only: PostHog must not change what a parent is sent.
  exact('signup-pending-turn-recovery', 'SIGNUP_PENDING_TURN_RECOVERY_ENABLED', { envOnly: true }),
  // VIL-977 (k). A plan notice is keyed by offer and attempt, so a retry's failure
  // text is not dropped because an earlier notice used the offer's one slot.
  // Exact `true`. Env-only. Default off: one notice slot per offer, as today.
  exact('signup-plan-notice-per-attempt', 'SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED', {
    envOnly: true,
  }),
  exact('signup-sandbox-runtime', 'SIGNUP_SANDBOX_RUNTIME_ENABLED'),
  exact('travel-brief', 'TRAVEL_BRIEF_ENABLED', {
    allowlistEnv: 'TRAVEL_BRIEF_FAMILY_ALLOWLIST',
    allowlistMode: 'narrow',
  }),
  exact('village-intros', 'VILLAGE_INTROS_ENABLED'),
  exact('watched-spots', 'WATCHED_SPOTS_ENABLED'),
  exact('weekday-care', 'WEEKDAY_CARE_ENABLED'),
  exact('workstreams', 'WORKSTREAMS_ENABLED'),
  exact('group-shared-lists', 'GROUP_SHARED_LISTS_ENABLED'),
  // A stop reading keeps its text's hold until the stop is recorded. Exact `true`.
  exact('opt-out-hold-until-stop-commits', 'OPT_OUT_HOLD_UNTIL_STOP_COMMITS_ENABLED'),
  // VIL-777. A 1:1 iMessage text from an Apple ID email gets a reply. Exact `true`.
  // Env-only: no family exists for that sender, so a family-scoped answer cannot decide it.
  exact('email-handle-intake', 'EMAIL_HANDLE_INTAKE_ENABLED', { envOnly: true }),
  // VIL-707. An in-flight group reminder with no provider id can be cancelled,
  // and the send checks opt-out again. Exact `true`.
  exact('group-reminder-inflight-cancel', 'GROUP_REMINDER_INFLIGHT_CANCEL_ENABLED'),
  // VIL-728. After a run of Hale replies with no seated person speaking, Hale answers no
  // unseated sender in that chat until a seated person speaks. Exact `true`.
  // Env-only: the guard runs per chat before any family is known, so a family-scoped
  // PostHog answer must not turn it on or off.
  exact('group-loop-guard', 'GROUP_LOOP_GUARD_ENABLED', { envOnly: true }),
  // VIL-719. The three-tier ask policy: an ask-first kind runs only on the parent's
  // recorded yes, a just-do kind sends no on-its-own text, and a tell-after text the
  // model cannot write pages #ops. Exact `true`. Env-only (VIL-755): a PostHog sync must
  // never light a policy that changes who gets texted.
  exact('ask-policy-tiers', 'ASK_POLICY_TIERS_ENABLED', { envOnly: true }),
  // VIL-740. A send key names the family, so one family's text cannot use up another's.
  exact('family-scoped-send-keys', 'FAMILY_SCOPED_SEND_KEYS_ENABLED', { envOnly: true }),
  // VIL-759. The add command and the co-parent number door text nobody but the parent:
  // the reply says how that person gets in. Exact `true`. Env-only: a PostHog sync must
  // never decide who Hale texts first.
  exact('add-command-no-cold-text', 'ADD_COMMAND_NO_COLD_TEXT_ENABLED', { envOnly: true }),
  // VIL-749 / VIL-753. One send path: a stable family-scoped Linq key, and a row
  // that says sent only after Linq accepts. Env-only: a failure has no family for
  // PostHog, and a synced 100% flag would light this with no env value.
  exact('parent-send-receipt', 'PARENT_SEND_RECEIPT_ENABLED', { envOnly: true }),
  // VIL-749. One Linq key per message, whatever form it goes in, on the paths named in
  // `oneLinqKeyPerMessage`. Does nothing unless parent-send-receipt is on. Env-only: a
  // failed send has no family for PostHog, and a synced 100% flag would light it.
  exact('one-linq-key-per-message', 'ONE_LINQ_KEY_PER_MESSAGE_ENABLED', { envOnly: true }),
  // VIL-742. The RSVP page names no reply keyword. Exact `true`.
  exact('rsvp-guest-plain-stop', 'RSVP_GUEST_PLAIN_STOP_ENABLED'),
  // VIL-744. The group lines, the coach's answer to doubt and two app pages name no reply
  // keyword. Exact `true`.
  exact('no-stop-keyword-copy', 'NO_STOP_KEYWORD_COPY_ENABLED'),
  exact('coparent-split-duty', 'COPARENT_SPLIT_DUTY_ENABLED', { upcoming: true }),
  exact('team-schedule-changes', 'TEAM_SCHEDULE_CHANGES_ENABLED', { upcoming: true }),
  // VIL-734. A team-schedule driver text is on the ledger as sent only once Linq accepts
  // it; a refused send is retried and the last try pages #ops. Exact `true`.
  exact('team-schedule-send-receipt', 'TEAM_SCHEDULE_SEND_RECEIPT_ENABLED'),
  // VIL-734. A group reminder that closes failed pages #ops. Exact `true`.
  exact('group-reminder-unsent-page', 'GROUP_REMINDER_UNSENT_PAGE_ENABLED'),
  // VIL-739. A live loop that has had due work for 72 hours and done none of it pages
  // #ops. Exact `true`. Env-only: read with no family.
  exact('loop-liveness-alert', 'LOOP_LIVENESS_ALERT_ENABLED', { envOnly: true }),
  exact('untrusted-field-marking', 'UNTRUSTED_FIELD_MARKING_ENABLED'),
  // VIL-977 (e). Every http(s) URL a parent is sent goes out as its own bubble.
  // Exact `true`. Env-only: PostHog must not change the bubble a parent sees.
  // Default off: a URL joined to its sentence by a line break stays one text.
  exact('url-own-bubble', 'URL_OWN_BUBBLE_ENABLED', { envOnly: true }),
  exact('friend-voice-model-fields', 'FRIEND_VOICE_MODEL_FIELDS_ENABLED'),
  // VIL-721. Onboarding in the thread: the kids' activities asked after their ages,
  // and ONE Google link that connects Gmail and Calendar together. Exact `true`.
  // Env-only: read with no family id, so a PostHog 100% rollout would light it (VIL-755).
  exact('thread-onboarding-v2', 'THREAD_ONBOARDING_V2_ENABLED', { envOnly: true }),
  // VIL-883. A no or a later to the one Google link stands when the reply to it is refused:
  // the retry starts after it, and a turn that sends nothing still moves the walk on. Exact
  // `true`. Env-only, like the walk it rides.
  exact('google-decline-kept', 'GOOGLE_DECLINE_KEPT_ENABLED', { envOnly: true }),
  // VIL-883. After an onboarding reply and its one short retry are both unusable, up to
  // two more short drafts are asked. The first usable one goes out. Exact `true`.
  // Env-only, like the walk it rides. A PostHog rollout must never light it.
  exact('friend-voice-keep-answering', 'FRIEND_VOICE_KEEP_ANSWERING_ENABLED', { envOnly: true }),
  // A timed-out inbound turn saves finished tool and context results and, on the
  // last retry, answers with another model call instead of dead-lettering in
  // silence. Exact `true`. Env-only: this changes what a parent is sent, so
  // PostHog must not light it.
  exact('turn-resume', 'TURN_RESUME_ENABLED', { envOnly: true }),
  // VIL-556. A Google callback error other than access_denied is not the parent saying
  // no: no decline is recorded, and the thread is told Google connect is not available.
  // Exact `true`. Env-only: read on the OAuth return, before a family-scoped flag read.
  exact('google-connect-cap', 'GOOGLE_CONNECT_CAP_ENABLED', { envOnly: true }),
  // VIL-758. A texted /connect link signs nobody in by itself: it takes a code texted to
  // the number held for the parent it names. Exact `true`. Env-only: read before any family
  // is known, so a PostHog 100% rollout must never be able to light it.
  exact('connect-link-code', 'CONNECT_LINK_CODE_ENABLED', { envOnly: true }),
  // VIL-758. A texted /connect link connects the family it was minted for and no other, and
  // only after its code was typed and that parent said yes in their own thread, so nothing is
  // exchanged, stored or synced before that. Read only with connect-link-code on. Exact `true`. Env-only, as the flag it rides.
  exact('connect-link-family', 'CONNECT_LINK_FAMILY_ENABLED', { envOnly: true }),
  // VIL-774. Every check of a texted code spends one of its three tries in one statement,
  // so guesses sent at the same moment cannot share a try, and a check on one door never
  // touches a code sent for a texted link (or the reverse). Exact `true`. Env-only: read
  // before any family is known.
  exact('signin-code-atomic-attempts', 'SIGNIN_CODE_ATOMIC_ATTEMPTS_ENABLED', { envOnly: true }),
  // VIL-729. At most one Checkout Session a family can pay: a new checkout returns the open
  // one (same adult, same price) or expires it in Stripe first. Exact `true`. Env-only: it
  // guards a live payment path, so a PostHog rollout must never be able to change it. Read by
  // apps/web and apps/site, so both Vercel projects carry it, hale-web first.
  exact('one-open-checkout', 'ONE_OPEN_CHECKOUT_ENABLED', { envOnly: true }),
  // VIL-835. On, the failure-page cron asks Stripe again to cancel the second subscription of a
  // duplicate /pricing purchase. Off, it only pages. Exact `true`. Env-only: it ends a
  // subscription, so a PostHog rollout must never be able to change it.
  exact('duplicate-purchase-recancel', 'DUPLICATE_PURCHASE_RECANCEL_ENABLED', { envOnly: true }),
  exact('friend-voice-leftover-marks', 'FRIEND_VOICE_LEFTOVER_MARKS_ENABLED', {
    upcoming: true,
  }),
  exact('prompt-cache-layout', 'PROMPT_CACHE_LAYOUT_ENABLED', { upcoming: true }),

  trimmed('linq-group-carpool', 'LINQ_GROUP_CARPOOL_ENABLED'),
  trimmed('linq-group-conflict-alerts', 'LINQ_GROUP_CONFLICT_ALERTS_ENABLED'),
  trimmed('cross-parent-clash', 'CROSS_PARENT_CLASH_ENABLED'),
  trimmed('linq-group-members', 'LINQ_GROUP_MEMBERS_ENABLED'),
  // VIL-475: Production may light it like any other env (preview-only gate lifted).
  trimmed('linq-group-mentions', 'LINQ_GROUP_MENTIONS_ENABLED'),
  trimmed('linq-group-onboarding-v2', 'LINQ_GROUP_ONBOARDING_V2_ENABLED'),
  trimmed('linq-group-plan-rsvp', 'LINQ_GROUP_PLAN_RSVP_ENABLED'),
  trimmed('linq-group-polls', 'LINQ_GROUP_POLLS_ENABLED'),
  trimmed('linq-group-reminders', 'LINQ_GROUP_REMINDERS_ENABLED'),
  trimmed('linq-group-turn-ai', 'LINQ_GROUP_TURN_AI_ENABLED'),
  // Group replies as one or two short friend bubbles that help the group land a plan.
  // Off, a group turn stays one text on the group coach skill it already had.
  trimmed('linq-group-kat-voice', 'LINQ_GROUP_KAT_VOICE_ENABLED'),
  // A group plan reaches a family's calendar only after that parent's own 1:1 OK.
  // Off, a household-group add and a common-time "in" still land as they do today.
  trimmed('linq-group-calendar-private-ok', 'LINQ_GROUP_CALENDAR_PRIVATE_OK_ENABLED'),
  trimmed('linq-multi-family-groups', 'LINQ_MULTI_FAMILY_GROUPS_ENABLED'),
  trimmed('linq-stickers', 'LINQ_STICKERS_ENABLED'),
  trimmed('linq-reactions', 'LINQ_REACTIONS_ENABLED', {
    parser: 'trimmed-not-false',
    default: true,
  }),
  trimmed('linq-voice-memos', 'LINQ_VOICE_MEMOS_ENABLED'),
  trimmed('linq-experiences', 'LINQ_EXPERIENCES_ENABLED'),
  trimmed('linq-group-leave', 'LINQ_GROUP_LEAVE_ENABLED'),
  trimmed('linq-group-common-time', 'LINQ_GROUP_COMMON_TIME_ENABLED'),
  trimmed('calendar-write-notice', 'CALENDAR_WRITE_NOTICE_ENABLED'),
  trimmed('group-plan-calendar-report', 'GROUP_PLAN_CALENDAR_REPORT_ENABLED'),
  trimmed('village-intro-groups', 'VILLAGE_INTRO_GROUPS_ENABLED'),

  exact('authorized-signup', 'AUTHORIZED_SIGNUP_ENABLED', {
    parser: 'trimmed-on',
    allowlistEnv: 'AUTHORIZED_SIGNUP_FAMILIES',
    allowlistMode: 'narrow',
  }),
  exact('booking-reference-connector', 'BOOKING_REFERENCE_CONNECTOR_ENABLED', {
    parser: 'trimmed-on',
  }),
  exact('first-touch-ladder', 'FIRST_TOUCH_LADDER_ENABLED', { parser: 'trimmed-on' }),
  exact('linq-polls', 'LINQ_POLLS', { parser: 'trimmed-on' }),
  exact('linq-refused-for-certain', 'LINQ_REFUSED_FOR_CERTAIN_ENABLED', { envOnly: true }),
  exact('social-watchlist', 'SOCIAL_WATCHLIST', { parser: 'exact-on' }),

  exact('general-answer-search', 'GENERAL_ANSWER_SEARCH_ENABLED', {
    parser: 'not-exact-false',
    default: true,
  }),
  exact('gcal-past-classify-skip', 'GCAL_PAST_CLASSIFY_SKIP', {
    parser: 'trimmed-not-false',
    default: true,
  }),
  trimmed('own-city-registration', 'OWN_CITY_REGISTRATION_ENABLED'),
  trimmed('school-break', 'SCHOOL_BREAK_ENABLED'),
  // VIL-826. A city site that answers agents is asked which page holds the dates before
  // its pages are read one by one. Exact `true`. Env-only: the lookup is a city's, with no
  // family on the call.
  exact('site-agent-search', 'SITE_AGENT_SEARCH_ENABLED', { envOnly: true }),
  // VIL-994. Jan 1 marketing-site redesign. Exact `true`, default off.
  // Env-only: PostHog must not light a public site redesign. Production stays
  // on the current site until the switch. The review preview sets the env.
  exact('site-jan1-redesign', 'SITE_JAN1_REDESIGN_ENABLED', { envOnly: true }),
  // VIL-763. Intake stores a child name only when the parent gave one. Exact `true`
  // only; anything else keeps the previous stand-in write.
  exact('stated-child-name', 'STATED_CHILD_NAME_ENABLED', { envOnly: true }),
  // VIL-718 / VIL-880. A registration run stopped at a step only the parent can do keeps its
  // browser for them. Exact `true`. Env-only: a PostHog sync must never light it.
  exact('takeover-link', 'TAKEOVER_LINK_ENABLED', { envOnly: true }),
  // The parent pays on the provider's page. Exact `true`. Env-only: PostHog must never light it.
  // PAYMENT_HANDOFF_FAMILIES, when set, narrows it to those family ids and never turns it on.
  // An empty list is every family. Hale paying with a saved card stays
  // BROWSER_USE_SIGNUP_PAYMENT_ENABLED, which this does not arm.
  exact('payment-handoff', 'PAYMENT_HANDOFF_ENABLED', {
    envOnly: true,
    allowlistEnv: 'PAYMENT_HANDOFF_FAMILIES',
    allowlistMode: 'narrow',
  }),
  // After a payment hold expires, ask the parent before another Browser Use run.
  // Exact `true`. Env-only. Default off: expiry still requeues the way it does today.
  // This does not arm Hale paying with a saved card.
  exact('payment-hold-expiry-ask', 'PAYMENT_HOLD_EXPIRY_ASK_ENABLED', { envOnly: true }),
  // The live view URL gains fit=1 and ui=false. Exact `true`. Env-only.
  exact('browser-use-phone-viewport', 'BROWSER_USE_PHONE_VIEWPORT', { envOnly: true }),
  exact('linq-group-coparent', 'LINQ_GROUP_COPARENT', {
    parser: 'trimmed-not-off',
    default: true,
  }),
  exact('secret-santa', 'SECRET_SANTA', { parser: 'trimmed-not-false', default: true }),
  exact('voice', 'VOICE_DISABLED', {
    parser: 'inverted-disabled',
    default: true,
  }),

  {
    key: 'claim-reader-mode',
    env: 'CLAIM_READER_MODE',
    posthogKey: 'claim-reader-mode',
    type: 'multivariate',
    parser: 'multivariate',
    default: 'enforce',
    variants: ['off', 'shadow', 'enforce'],
    onVariant: 'enforce',
    offVariant: 'off',
  },
  // VIL-729. Who hears about a plan change: only the adult bound to that subscription, and
  // the other parent only when the plan they have goes down. Exact `true` only. Takes effect
  // under BILLING_THREAD_NOTICES_ENABLED. Env-only, like the payment rows.
  exact('plan-change-payer', 'PLAN_CHANGE_PAYER_ENABLED', { envOnly: true }),
  // Production probe door. Exact `true` only. PostHog must not light an inbound
  // door on production; a trailing newline stays off.
  exact('prod-probe-door', 'PROD_PROBE_DOOR_ENABLED', { envOnly: true }),
  exact('proactive-family-decision-cap', 'PROACTIVE_FAMILY_DECISION_CAP_ENABLED'),
  // VIL-763. When a proactive text would mean the same thing as one Hale already
  // sent this parent, the writer sends nothing. Exact `true` only.
  exact('proactive-no-repeat', 'PROACTIVE_NO_REPEAT_ENABLED', { envOnly: true }),
  exact('proactive-batch-writer', 'PROACTIVE_BATCH_WRITER_ENABLED', { envOnly: true }),
  // VIL-776. A household line the proactive queue holds keeps its content class, so the
  // review routes it to the family group when the group may hear it. Exact `true` only.
  exact('queued-line-content-class', 'QUEUED_LINE_CONTENT_CLASS_ENABLED', { envOnly: true }),
  exact('proactive-review-guards', 'PROACTIVE_REVIEW_GUARDS_ENABLED'),
  exact('proactive-sends-paused', 'PROACTIVE_SENDS_PAUSED', { envOnly: true }),
  exact('ingest-body-max', 'INGEST_BODY_MAX_ENABLED', { envOnly: true }),
  {
    key: 'proactive-cadence',
    env: 'PROACTIVE_CADENCE',
    posthogKey: 'proactive-cadence',
    type: 'multivariate',
    parser: 'multivariate',
    default: 'off',
    variants: ['off', 'shadow', 'live'],
    onVariant: 'live',
  },
  {
    key: 'registration-date-check',
    env: 'REGISTRATION_DATE_CHECK',
    posthogKey: 'registration-date-check',
    type: 'multivariate',
    parser: 'multivariate',
    default: 'off',
    variants: ['off', 'shadow', 'enforce'],
    onVariant: 'enforce',
  },
] as const satisfies readonly FlagSpec[];

export type FlagKey = (typeof FLAGS)[number]['key'];

export const FLAG_BY_KEY: Record<FlagKey, FlagSpec> = Object.fromEntries(
  FLAGS.map((flag) => [flag.key, flag]),
) as Record<FlagKey, FlagSpec>;

export const FLAG_BY_ENV: Record<string, FlagSpec> = Object.fromEntries(
  FLAGS.map((flag) => [flag.env, flag]),
);

/**
 * Payment stays env-only and OFF. These are never created in PostHog, so a
 * mis-clicked dashboard cannot start a charge. Runtime still stops before any
 * payment > $0 and still caps a signup run at $3.
 */
export const PAYMENT_ENV_ONLY = [
  {
    env: 'BROWSER_USE_SIGNUP_PAYMENT_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    allowlistEnv: 'BROWSER_USE_SIGNUP_PAYMENT_FAMILIES',
    allowlistMode: 'narrow' as const,
    note: 'env-only; exact `true`, and only while BROWSER_USE_SIGNUP_HARDENING_ENABLED is exact `true` too; BROWSER_USE_SIGNUP_PAYMENT_FAMILIES, when set, narrows it to those family ids and never turns it on; nothing in PostHog may turn this on',
  },
  {
    env: 'PAYMENT_HANDOFF_PAGE_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; the parent /l payment page only. It does not charge, collect a card, or turn BROWSER_USE_SIGNUP_PAYMENT_ENABLED on. Nothing in PostHog may turn this on',
  },
  {
    env: 'PAYMENT_SESSION_KEEPALIVE_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; while a payment handoff is open, the remote browser refreshes the provider login session and answers only ActiveNet stay-signed-in Yes. It never pays, never types card data, and does not turn BROWSER_USE_SIGNUP_PAYMENT_ENABLED on. Nothing in PostHog may turn this on',
  },
  {
    env: 'REGISTRATION_FREE_CHECKOUT_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`, and only for the family ids in REGISTRATION_FREE_CHECKOUT_FAMILIES (an empty list is off); presses complete only on a $0 order bound as free; nothing in PostHog may turn this on',
  },
  {
    env: 'LINQ_APP_CLIP_PAY_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; stays OFF; nothing in PostHog may turn this on',
  },
  {
    env: 'HOLIDAY_PROMO_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; founding checkout + USD list path; PROMO_PREVIEW_FAMILY_IDS / PROMO_PREVIEW_TOKEN are separate env-only proofs while this stays off; nothing in PostHog may turn this on',
  },
  {
    env: 'PROMO_NEW_VISITOR_CHECKOUT_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; ads new-visitor OTP + pending family + Stripe; nothing in PostHog may turn this on',
  },
  {
    env: 'CONVERSIONS_API_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; Google Ads Website Purchase + Meta Pixel PageView. Site PageView also needs NEXT_PUBLIC_CONVERSIONS_API_ENABLED at build. Nothing in PostHog may turn this on',
  },
  {
    env: 'META_CAPI_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; Meta Conversions API Purchase; nothing in PostHog may turn this on',
  },
  {
    env: 'CHECKOUT_SERVER_CURRENCY_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; checkout currency is US/CA geo only, no client currency, no USD-to-CAD list fallback; nothing in PostHog may turn this on',
  },
  {
    env: 'CHECKOUT_SUCCESS_STATES_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; the checkout success page picks its state from Stripe and the DB. Read by apps/web and apps/site, so both Vercel projects carry it, hale-web first; nothing in PostHog may turn this on',
  },
  {
    env: 'CHECKOUT_NEEDS_TAP_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; the key remains, and the env no longer reopens GET session creation (VIL-782 / VIL-903). A tap POST creates a Checkout Session. A GET creates one only for a same-origin click that sends the browser distinct id and session id. Read by apps/site only; nothing in PostHog may turn a link-preview checkout back on',
  },
  {
    env: 'HOMEPAGE_PRICING_CLICK_EVENT_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; on the marketing site one tap from a homepage to pricing is one event in PostHog, Google Ads and Meta, each only with consent. Read by apps/site only; nothing in PostHog may turn this on',
  },
  {
    env: 'STRIPE_BILLING_REVOKE_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; refund and dispute webhooks revoke the tier, checkout waits for an applied billing event, reconcile pages #ops; nothing in PostHog may turn this on',
  },
  {
    env: 'STRIPE_REFUND_ENDS_SUBSCRIPTION_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; the plan follows what Stripe says is still paid: every entitlement event re-reads Stripe, and a full refund of the current period cancels that one subscription; a partial refund never ends a plan or a subscription, a refund Stripe reports failed pages #ops, a refunded direct /pricing checkout ends whether or not a family has bound it, and the deletion sweep cancels the subscriptions of a family before erasing it and only pages #ops about a /pricing purchase nobody has bound; only takes effect with STRIPE_BILLING_REVOKE_ENABLED also exactly `true`; nothing in PostHog may turn this on',
  },
  {
    env: 'STRIPE_CLEAR_DELETED_SUBSCRIPTION_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; customer.subscription.deleted that sets the plan to free clears families.stripe_subscription_id when it is that subscription; a different stored id is left as it is; nothing in PostHog may turn this on',
  },
  {
    env: 'FAMILY_PLUS_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`; plan_v2 sells Family+ only while this is on; off in Prod until Gate 1; nothing in PostHog may turn this on',
  },
  {
    env: 'BILLING_THREAD_NOTICES_ENABLED',
    posthogKey: null,
    type: 'boolean' as const,
    note: 'env-only; exact `true`, armed only with a strict BILLING_THREAD_NOTICES_SINCE instant; AI-written Linq text to the paying parent after a payment, cancel or refund; nothing in PostHog may turn this on',
  },
] as const;

export function getFlag(key: string): FlagSpec {
  const spec = FLAG_BY_KEY[key as FlagKey];
  if (!spec) throw new Error(`unknown launch flag: ${key}`);
  return spec;
}

export function parseAllowlist(env: Record<string, string | undefined>, name: string): Set<string> {
  return new Set(
    (env[name] ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}

/**
 * A `narrow` list. Set, it admits only the families on it. With no entry in it, it admits every
 * family, and so does a read with no family: it never widens what it narrows.
 */
export function allowlistAdmits(
  row: { allowlistEnv?: string },
  familyId: string | undefined,
  env: Record<string, string | undefined>,
): boolean {
  const list = row.allowlistEnv ? parseAllowlist(env, row.allowlistEnv) : new Set<string>();
  return list.size === 0 || familyId === undefined || list.has(familyId);
}

/** A payment row's exact `true`, then its `narrow` family list. Nothing in PostHog decides it. */
export function paymentEnvEnabled(
  paymentEnv: (typeof PAYMENT_ENV_ONLY)[number]['env'],
  familyId: string | undefined,
  env: Record<string, string | undefined>,
): boolean {
  const row: { env: string; allowlistEnv?: string } | undefined = PAYMENT_ENV_ONLY.find(
    (payment) => payment.env === paymentEnv,
  );
  if (!row) throw new Error(`unknown payment flag: ${paymentEnv}`);
  return env[row.env] === 'true' && allowlistAdmits(row, familyId, env);
}

/** True only when the family allowlist is exactly the spec's all-families value. */
export function allowlistNamesEveryFamily(
  spec: FlagSpec,
  env: Record<string, string | undefined>,
): boolean {
  if (!spec.allowlistEnv || spec.allowlistAll === undefined) return false;
  return env[spec.allowlistEnv] === spec.allowlistAll;
}

export function parseEnvBoolean(spec: FlagSpec, env: Record<string, string | undefined>): boolean {
  const raw = env[spec.env];
  switch (spec.parser) {
    case 'exact-true':
      return raw === 'true';
    case 'trimmed-true':
      return (raw ?? '').trim() === 'true';
    case 'trimmed-on':
      return (raw ?? '').trim() === 'on';
    case 'exact-on':
      return raw === 'on';
    case 'not-exact-false':
      return raw !== 'false';
    case 'trimmed-not-false':
      return raw?.trim() !== 'false';
    case 'trimmed-not-off':
      return (raw ?? '').trim() !== 'off';
    case 'inverted-disabled':
      return raw !== 'true';
    case 'multivariate':
      return envVariant(spec, env) !== spec.default;
  }
}

export function envVariant(spec: FlagSpec, env: Record<string, string | undefined>): string {
  const raw = env[spec.env];
  // The kill reads like isFlagKilled: trimmed, and `false` as well as the off variant.
  const trimmed = raw?.trim();
  if (spec.offVariant !== undefined && (trimmed === spec.offVariant || trimmed === 'false')) {
    return spec.offVariant;
  }
  if (raw !== undefined && spec.variants?.includes(raw)) return raw;
  return String(spec.default);
}

/**
 * Arm one family on an allowlist flag and turn the global env off.
 *
 * Eval harnesses call this so the source under test does not read a catalog env
 * name itself (direct-env.guard.test.ts). A family that is not `familyId` stays
 * off, including when the global env was already `true`.
 */
export function armAllowlistForEval(
  key: FlagKey,
  familyId: string,
  env: Record<string, string | undefined> = process.env,
): void {
  const spec = FLAG_BY_KEY[key];
  if (spec.allowlistEnv === undefined || spec.allowlistMode !== 'arm') {
    throw new Error(`${key} is not an arm-allowlist flag`);
  }
  env[spec.env] = '';
  env[spec.allowlistEnv] = familyId;
}

/**
 * Turn one exact-true flag on for an eval.
 *
 * The write stays in this package so the eval file does not name a catalog env
 * (direct-env.guard.test.ts). Anything other than exact `true` stays off.
 */
export function armExactForEval(
  key: FlagKey,
  env: Record<string, string | undefined> = process.env,
): void {
  const spec = FLAG_BY_KEY[key];
  if (spec.parser !== 'exact-true') {
    throw new Error(`${key} is not an exact-true flag`);
  }
  env[spec.env] = 'true';
}

/** The variant a multivariate is OFF at: its kill variant, else its default. */
export function offVariantOf(spec: FlagSpec): string {
  return spec.offVariant ?? String(spec.default);
}

/**
 * Env-path (and PostHog-miss fallback) boolean, including family allowlists
 * and preview-only extra gates. Kill switch is applied by isEnabled, not here.
 */
export function envEnabled(
  spec: FlagSpec,
  familyId: string | undefined,
  env: Record<string, string | undefined>,
): boolean {
  if (spec.envAlso && env[spec.envAlso.env] !== spec.envAlso.value) return false;
  if (spec.type === 'multivariate') {
    return envVariant(spec, env) !== offVariantOf(spec);
  }
  const on = parseEnvBoolean(spec, env);
  if (!spec.allowlistEnv || !spec.allowlistMode) return on;
  const list = parseAllowlist(env, spec.allowlistEnv);
  if (spec.allowlistMode === 'arm') {
    if (on) return true;
    return familyId !== undefined && list.has(familyId);
  }
  if (spec.allowlistMode === 'narrow') return on && allowlistAdmits(spec, familyId, env);
  // both: flag AND a non-empty allowlist (memory digest). A named family must
  // be on the list; a process-wide read is true only when the list is non-empty.
  // The spec's all-families value is on for every family and is not a list.
  if (on && allowlistNamesEveryFamily(spec, env)) return true;
  if (!on || list.size === 0) return false;
  return familyId === undefined || list.has(familyId);
}

export type FlagValueFault = 'wrong-case' | 'whitespace';

/** A catalog env value that looks like the expected word and is not that word. */
export interface InexactFlagValue {
  key: string;
  env: string;
  raw: string;
  /** The catalog word the value resembles once case and surrounding whitespace are ignored. */
  expected: string;
  faults: readonly FlagValueFault[];
}

/** Words a parser compares as text. Trimmed parsers still require the case. */
function exactWords(spec: FlagSpec): readonly string[] {
  switch (spec.parser) {
    case 'exact-true':
    case 'trimmed-true':
    case 'inverted-disabled':
      return ['true'];
    case 'exact-on':
    case 'trimmed-on':
      return ['on'];
    case 'not-exact-false':
    case 'trimmed-not-false':
      return ['false'];
    case 'trimmed-not-off':
      return ['off'];
    case 'multivariate': {
      const words = [...(spec.variants ?? [])];
      // `=false` is the kill switch on a multivariate that has an off variant.
      if (spec.offVariant !== undefined && !words.includes('false')) words.push('false');
      return words;
    }
    default: {
      const exhaustive: never = spec.parser;
      return exhaustive;
    }
  }
}

/**
 * Whether the parser treats `raw` as `word`. This mirrors {@link parseEnvBoolean}
 * and {@link envVariant}: exact parsers demand the bytes, trimmed parsers accept
 * surrounding whitespace, and a multivariate off variant (plus `false`) is read
 * trimmed. A fall-through to the default is not acceptance.
 */
function parserAcceptsWord(spec: FlagSpec, raw: string, word: string): boolean {
  const trimmed = raw.trim();
  switch (spec.parser) {
    case 'exact-true':
    case 'inverted-disabled':
      return word === 'true' && raw === 'true';
    case 'trimmed-true':
      return word === 'true' && trimmed === 'true';
    case 'exact-on':
      return word === 'on' && raw === 'on';
    case 'trimmed-on':
      return word === 'on' && trimmed === 'on';
    case 'not-exact-false':
      return word === 'false' && raw === 'false';
    case 'trimmed-not-false':
      return word === 'false' && trimmed === 'false';
    case 'trimmed-not-off':
      return word === 'off' && trimmed === 'off';
    case 'multivariate':
      if (raw === word) return true;
      if (spec.offVariant !== undefined && word === spec.offVariant && trimmed === word) {
        return true;
      }
      if (spec.offVariant !== undefined && word === 'false' && trimmed === 'false') return true;
      return false;
    default: {
      const exhaustive: never = spec.parser;
      return exhaustive;
    }
  }
}

/** The expected word, with the raw value's surrounding whitespace left in place. */
function withExpectedCase(raw: string, expected: string): string {
  const start = raw.length - raw.trimStart().length;
  const end = raw.trimEnd().length;
  return raw.slice(0, start) + expected + raw.slice(end);
}

/**
 * Reports a flag value that is the word the catalog expects, but in the wrong
 * case or with whitespace, including a trailing newline (`'True'`, `'true\n'`).
 * Whitespace is a fault only when the parser still rejects the value after the
 * letters are corrected, so a trimmed parser reports case alone for `' True\n'`.
 * Nothing here changes what a flag evaluates to.
 */
export function reportInexactFlagValue(
  spec: FlagSpec,
  raw: string | undefined,
): InexactFlagValue | null {
  if (raw === undefined) return null;
  const folded = raw.trim().toLowerCase();
  const expected = exactWords(spec).find((word) => word.toLowerCase() === folded);
  if (!expected || parserAcceptsWord(spec, raw, expected)) return null;
  const faults: FlagValueFault[] = [];
  if (!parserAcceptsWord(spec, withExpectedCase(raw, expected), expected)) {
    faults.push('whitespace');
  }
  if (raw.trim() !== expected) faults.push('wrong-case');
  if (faults.length === 0) return null;
  return { key: spec.key, env: spec.env, raw, expected, faults };
}
