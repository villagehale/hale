# CLAUDE.md

Judgment for changes to this repo. Code comments cite `hard rule #N`. Where a check exists, the check is the rule.

## Direction

Hale is a planner for a child's year. Hale does text first (Barton, 2026-10-08). The AI decides when and what to send, using the family's Gmail and Calendar context, pending watches, and how the parent has been engaging, and batches due items into one short Kat-style thread. There are no fixed volume caps. Code enforces only opt-out (the AI reads it from any wording), same-item dedupe, and dropping stale items on drain. There is no quiet-hours window. There are no templates or holding texts, and every parent text is AI-written. Hale recommends and prepares. Completing a registration is not the pitch. The web app is the receipts surface.

The current design is the Linear document "Product direction 2026-09-21" and the F14 project. The newborn-platform spec, the "family chief of staff" framing, and the six 2026-07 design documents are history.

## Rules the code cites

1. Privacy. Default to the more restrictive choice. Family data at rest stays in Canada. Processing in the US is acceptable. A vendor outside Canada and the US needs an explicit decision. Teen raw content is redacted from parents except a logged, time-limited grant, or a safety escalation that notifies the teen (`docs/teen-redaction-policy.md`, `deriveStage`).
2. A system prompt is a file loaded by name (`loadPrompt`, `loadSkill`). `prompts:check` and `skills:check` guard those files. Do not paste a prompt into a source string.
3. `coverageSatisfiedWithResults`.
4. `apps/worker/src/orchestrator/autonomy-gate.ts`.
5. `CROSS_PARENT_ACTION_TYPES`.
6. `scripts/ci/audit-log-append-only.mjs`. Production code does not update or delete `audit_log`. Tests may clear rows.
7. `REQUIRED_CHECKS` includes `check_spending_cap` for a kind that spends money.
8. Model behaviour is tested with cached recordings. Do not `vi.mock` the Anthropic SDK (`scripts/ci/no-sdk-model-mock.mjs`). A fake at a client port may test request mechanics. Do not stub the model's judgment.
9. Do not add a migration that drops a table or column, truncates, or deletes rows (`scripts/ci/additive-migrations.mjs`). A destructive change needs a feature flag and a deprecation cycle, and then the grandfather list in that script grows in the same change.
10. `.githooks/pre-push` refuses `main` and `production`.
11. A dependency that sends, writes, enqueues, notifies, or executes is required, or its absence is logged and named in the return value. Do not report a silent no-op as success, and do not fold absence into an outcome that means the work happened.
12. `scripts/ci/cc-site-visuals-guard.mjs`. Marketing-site pages, layout, CSS, copy, and assets are Noah's and Sloane's.

## Still judgment

- On a stale architectural assumption, restart from the corrected one. Do not patch forward on the stale one.
- `REVIEW.md` records behaviour reviewers must not treat as a bug. A recorded decision does not excuse a privacy, consent, or audit failure.
- Product UI values live in `apps/web/app/globals.css`. `DESIGN.md` keeps only the usage judgment that file does not.
