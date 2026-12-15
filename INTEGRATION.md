# integration/launch-1215

Testing branch only. It does not merge itself.

Base: `origin/main` `0993a0ee653bc28fc33309da8cc2d844c583f1bc`

## Sources

| PR | Branch | SHA |
| --- | --- | --- |
| #1921 | `cursor/grounded-find-4e57` | `140705a72baa3f5f58afe7dacece97bd2f2ed06f` |
| #1923 | `cursor/onboarding-failover-reply-bf70` | `3cc5482ac0683b2d381df7b1bee41b35522566cf` |
| #1924 | `cursor/sms-turn-latency-7805` | `0b6959990b2a800da1673d16d2ef9ce53d7656ae` |
| #1925 | `cursor/first-text-validators-550b` | `cf4605c46a899a73d5e67ff1af0c6b2d19ffebd8` |
| #1927 | `cursor/signup-p0-blockers-78dd` | `a573d3a44abf1654a03d77204329d376c2855a8c` |
| Gemini prompt caching | skipped | No open PR from a `cursor/` branch about Gemini `cachedContents` or prompt caching. |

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

`apps/web/lib/channel/coach/reply.test.ts` one-find and six-turn cases

- Combined the assertions. Kat settle follows #1925. Those fixtures still fit #1923's 120-character cap, so that cap stayed beside #1925's exact-sentence checks.

### Incompatible

`apps/web/lib/channel/blank-line-bubbles.ts` `piecesUnder` (the `clausesUnder` / `pausesOf` block, around the sentence packer)

- #1923 deleted `clausesUnder` and `pausesOf`. `prefixSentencesToBubbles` keeps a sentence whole. A comma, a semicolon, or a colon is not a break for any caller of that packer. The Canada 988 sentence stays one bubble. #1923 left `settleKatReplyBubbles` alone, so a Kat sentence past 120 still broke at a space.
- #1925 kept `clausesUnder` and `pausesOf` (a comma or semicolon can still split a sentence under 80) and changed `settleKatReplyBubbles` so a Kat bubble past 80 splits only at sentence ends. One sentence stays whole past 160. The Delpark sentence and the Dec 22 price stay one bubble.
- Kept #1923 for the shared packer. That is what keeps the 988 sentence one bubble for every `prefixSentencesToBubbles` caller, including crisis. Kept #1925 for `settleKatReplyBubbles` in `apps/web/lib/channel/coach/reply.ts`, which no longer uses the comma packer. Did not restore `pausesOf`. #1925's `pausesOf` tests lived in the same file #1923 replaced with the 988 tests; the 988 tests are the ones in the tree. The colon guard from #1925 remains on the space break that runs only past `holdTo`.
- This matches the crisis line staying whole (#1923) and the Kat launch rule that a sentence is not cut at a comma (#1925).

## Combo fixes

None yet.
