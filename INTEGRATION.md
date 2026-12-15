# integration/launch-1215

Testing branch only. It does not merge itself.

Base: `origin/main` `0993a0ee653bc28fc33309da8cc2d844c583f1bc`

## Sources

| PR | Branch | SHA |
| --- | --- | --- |
| #1921 | `cursor/grounded-find-4e57` | `140705a72baa3f5f58afe7dacece97bd2f2ed06f` |
| #1923 | `cursor/onboarding-failover-reply-bf70` | `3cc5482ac0683b2d381df7b1bee41b35522566cf` |
| #1924 | `cursor/sms-turn-latency-7805` | `4fe01fdd6be470f1f2136da62e5ada147a0e7e54` |
| #1925 | `cursor/first-text-validators-550b` | `cf4605c46a899a73d5e67ff1af0c6b2d19ffebd8` |
| #1927 | `cursor/signup-p0-blockers-78dd` | `9d26973ff7fa5bb751b98bbd97373e6640d11a66` |
| Gemini prompt caching | skipped | No open PR and no current branch for Gemini `cachedContents`. Older `cursor/prompt-cache-*` branches were left out. |

## Conflicts

### Kept both

`packages/agent/src/model-router.mjs:98` and `packages/agent/src/model-router.test.ts:103`

- #1921 added `find_search: gemini-4-hydrogen` and left `browser_signup_agent` on `GEMINI_FLASH_MODEL`.
- #1924 set every class default, including `browser_signup_agent`, to the literal `gemini-4-hydrogen` and removed the flash alias.
- Kept both: `browser_signup_agent` and `find_search` are `gemini-4-hydrogen`.

`packages/agent/src/gemini-provider.mjs` `thinkingConfigFor`

- #1921: `find_search` sends `thinkingBudget: 0` and no thinking level (`thinkingLevel: "minimal"` is an HTTP 400 on hydrogen).
- #1924: parent replies and hydrogen background classes send `thinkingLevel: low` with thought summaries off, and do not send a budget together with a level.
- Kept both.

`packages/agent/src/structured.ts:369`

- #1923: `sender` takes `fallbackSignal` so the Bedrock leg is not aborted with the primary attempt.
- #1924: wrap the send in `withLlmCallContext` when a task lane is set.
- Kept both.

`apps/web/lib/channel/intake/friend-voice-unsent.test.ts` (re-merge of #1924 `622ad4dab`)

- The integration branch already had `sends a reply when both opening attempts time out`.
- #1924 added `a timeout recovery sends the short skill, not the full walk` and `sends the rest of a last short draft after an invented sentence`.
- Kept all three. `friend-voice.ts` auto-merged.

`apps/web/lib/channel/coach/reply.test.ts` one-find and six-turn cases

- Combined the assertions. Kat settle follows #1925. Those fixtures still fit #1923's 120-character cap, so that cap stayed beside #1925's exact-sentence checks.

### Incompatible

`apps/web/lib/channel/blank-line-bubbles.ts` `piecesUnder` (the `clausesUnder` / `pausesOf` block, around the sentence packer)

- #1923 deleted `clausesUnder` and `pausesOf`. `prefixSentencesToBubbles` keeps a sentence whole. A comma, a semicolon, or a colon is not a break for any caller of that packer. The Canada 988 sentence stays one bubble. #1923 left `settleKatReplyBubbles` alone, so a Kat sentence past 120 still broke at a space.
- #1925 kept `clausesUnder` and `pausesOf` (a comma or semicolon can still split a sentence under 80) and changed `settleKatReplyBubbles` so a Kat bubble past 80 splits only at sentence ends. One sentence stays whole past 160. The Delpark sentence and the Dec 22 price stay one bubble.
- Kept #1923 for the shared packer. That is what keeps the 988 sentence one bubble for every `prefixSentencesToBubbles` caller, including crisis. Kept #1925 for `settleKatReplyBubbles` in `apps/web/lib/channel/coach/reply.ts`, which no longer uses the comma packer. Did not restore `pausesOf`. #1925's `pausesOf` tests lived in the same file #1923 replaced with the 988 tests; the 988 tests are the ones in the tree. The colon guard from #1925 remains on the space break that runs only past `holdTo`.
- This matches the crisis line staying whole (#1923) and the Kat launch rule that a sentence is not cut at a comma (#1925).

## Combo fixes

`apps/web/lib/channel/intake/friend-voice-failover.test.ts` (`triageEnv`)

- #1923 calls `intakeTriageEnv` so the failover test's triage client is not left on the retired Gemini id.
- #1924 deleted `intakeTriageEnv`. The class default is already `gemini-4-hydrogen`, and the function only rewrote that retired id.
- The test already pins `MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT` to `gemini:gemini-4-hydrogen`, which is what the helper returned for that input. The helper call is gone. The env object is passed through. #1923's test needs this once #1924 lands: import the deleted helper and the file does not typecheck.

`apps/web/lib/channel/coach/runtime.test.ts` (`prices the cache-read and cache-write tiers into the recorded cost`)

- #1924 serves parent replies on `gemini-4-hydrogen`, which is priced at $1.50 / $7.50 per MTok. Cache read is 0.1x input and cache write is 1.25x input.
- The test still expected the Sonnet 5.5 figure `0.0043903` (`200*2 + 1024*2.5 + 5303*0.1 + 90*10`). The same expectation is on #1924 itself.
- Kept the assertion that both cache tiers are billed. The expected number is the hydrogen bill for that fixture, `0.00369045` (`200*1.5 + 1024*1.875 + 5303*0.15 + 90*7.5`). #1924 needs this same expectation update.

`apps/web/lib/channel/intake/machine.ts` `sendAndRecord` and `recordInbound`

- #1927 opens the family before the reply, so every intake send takes the post-family branch.
- That branch wrote the channel message and returned the transcript without the outbound. The next turn then treated the hello as unsent and introduced Hale again. `recordInbound` also appended later replies onto that transcript, so a reply after the find shared `last_provider_id` with the transcript's last inbound and the sitting nudge treated it as unanswered.
- Before `parent_channels` exists, the session transcript keeps the inbound and the outbound. The walk can see that Hale already spoke. Once that row exists, the ledger is the send and the session transcript stays the pre-provision thread, so `last_provider_id` can move past it. #1927 needs the pre-channel transcript to keep the outbound.

`apps/web/lib/channel/intake/machine.ts` `shareLinqCardAfterFirstOutbound`

- #1927 opens the family before `parent_channels` exists. `shareHaleContactCardOnce` returns `already_shared` when that row is missing, and the machine stamped the claim `shared` without posting the card. A setup timeout was recorded as shared.
- No channel yet uses `deliverHaleLinqContactCard` with the opened family id, so the card is posted and a timeout stays `unreachable`. A family that already has a channel still uses `shareHaleContactCardOnce`. #1927 needs this branch.

`apps/web/lib/channel/intake/first-reply-recovery.ts` `firstReplyRecoveryEligible` and `loadFirstReplyCandidates`

- The sweep refused any session with a family id, and the candidate query required `family_id` null. That used to mean the family was already provisioned.
- #1927 writes the family on the first text, including when the opening sent nothing. The sweep then never answered that text.
- A family row is not a provisioned channel. Eligibility is the recoverable state plus a text that still owes a reply. #1927 needs the sweep to keep those rows.

`apps/web/lib/channel/intake/first-touch.test.ts`

- The contact-card log names the opened family. The crisis page names that family and its parent. Both used to expect null, which was the world before the family existed. The share still has to post, and a timeout still has to stay `unreachable`.

## #1924 `4fe01fdd` and the Toronto first text

`4fe01fdd` is a descendant of `622ad4da`. Re-merged on top.

- `apps/web/lib/channel/activity/toronto-rec.ts` was deleted by #1921. #1924 only applied `presentLabel` there. Kept the file deleted. `presentLabel` still omits an empty venue or age on the listing line in `activity-map.ts`.
- Listing stays on the listing (`stepBesideListing`, `listingLines`) and a grounded find reply still goes out as written (`found.reply` / `found.missed`). Both kept. `catalogOutside` was not kept: the grounded finder searches the city the parent named.
- Friend skill: a listing question is about the listing, and a `place` field still says the program is not in their city.

Toronto. The first inbound has no `parent_channels` row, so it stays in intake (`deliverFirstHello` → friend voice) and `enroll_link` on the router never sees it. The new family id is also absent from `AUTHORIZED_SIGNUP_FAMILIES`, and the family has no child row, so `handEnrollLink` would return not claimed even if called. The query string is already accepted by `activeNetDetailRef`. The opening text now claims the enroll link after the family row exists, reads "Leo" and "He's 7" from the text, and is admitted by the global signup switch. A sentence matching "can't sign … up" is not sent while that handler is on.
