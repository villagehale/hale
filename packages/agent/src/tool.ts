import type { z } from 'zod';

/**
 * Guarded tool registry.
 *
 * Agents reason and compose skills; they do NOT get to choose whether the safety
 * rails run. A tool is `defineTool(...)` + handler, and EVERY invocation goes
 * through `invokeTool`, which enforces the Hale hard rules BEFORE the handler is
 * allowed to run:
 *
 *   - monetary tool            → spending-cap hook must pass        (rule #7)
 *   - touchesChildContent tool → teen-redaction / consent hook must pass (rule #1/#5)
 *   - ALWAYS                    → an audit_log row is written        (rule #6)
 *
 * The rails are rule-enforced, not agent-chosen: a tool whose guardrail rejects
 * THROWS — the handler never executes, and no side effect occurs. The hooks
 * themselves are injected, so this leaf package stays free of @hale/db; the real
 * cap-check / audit-write / consent-check implementations wire in at the worker
 * and web call sites (and tests inject fakes to assert the rail mechanics).
 */

/** A tool definition: metadata + zod-validated input + the side-effecting handler. */
export interface ToolDefinition<TInput, TOutput> {
  name: string;
  description: string;
  /** Input is `unknown`: it parses whatever the model sent, so a field may normalise first. */
  inputSchema: z.ZodType<TInput, z.ZodTypeDef, unknown>;
  /**
   * Spends money → the spending-cap hook gates it (rule #7). REQUIRED, and `false`
   * must be written out: an unstated flag would read as "safe" and route around the
   * gate silently, so the classification that decides whether a rail runs is a
   * declaration every tool author makes, not a default they can forget (VIL-269).
   */
  monetary: boolean;
  /**
   * The tool's input can NAME a child, so the teen-redaction/consent hook must
   * resolve and gate it before the handler runs (rule #1/#5). REQUIRED for the same
   * reason as `monetary`. A tool that reads child data WITHOUT taking a childId
   * declares `false` and is teen-safe by construction instead — it redacts at the
   * source, because the guard has no child to resolve from its input.
   */
  touchesChildContent: boolean;
  /**
   * Sample INPUTS shown to the model alongside the schema (`input_examples` on
   * the wire). Worth declaring on multi-argument tools, where a schema says what
   * is well-typed but not what a well-formed call looks like — which optional
   * arguments to include, and where a value is supposed to come from.
   *
   * Rule #1: these ride in the tool definition, which is compiled to a grammar
   * and cached OUTSIDE the protections message content gets. An example is
   * therefore always invented — never a real child's name, address, school, or
   * identifier. Each one must also satisfy `inputSchema`; an invalid example is
   * a 400, so the sweep test parses every example against its own schema.
   */
  inputExamples?: ReadonlyArray<Record<string, unknown>>;
  /**
   * This tool hands back NOTHING the answer depends on — it registers an intent
   * (`{promised:true}`, `{offered:true}`) and the model has already finished
   * composing when it calls one.
   *
   * That distinction is what tells a finished answer apart from a preamble, and the
   * agent loop needs it because the model writes both in the same position. Before a
   * tool it is about to READ — `lookup_week`, `find_activities` — the text is "let me
   * check the schedule", scratch the parent must never see. Before a registering tool
   * there is nothing left to wait for, so the text is the whole reply, and on
   * 2026-08-21 the loop threw two of them away: a parent who asked about a named gym
   * got "I'll check back and text you when the dates are up" with the finds deleted,
   * and a second turn emitted whitespace and fell through to the apology template.
   *
   * Declaring it lets `runAgent` end on that turn — the answer is kept and a model
   * round trip a parent was waiting on is not spent re-saying it (see runAgent).
   *
   * OPTIONAL, unlike `monetary` and `touchesChildContent`, and the asymmetry is
   * deliberate: those two decide whether a safety rail runs, so an unstated flag would
   * route around it. Here an unstated flag means "keep looping", which is the old
   * behaviour and the conservative one — the cost of forgetting it is a wasted turn,
   * not a skipped guard.
   *
   * READ BY `runAgent` ONLY. The streaming loop drops a tool-calling turn's text through
   * `onTurnReset` by contract with its consumer, and no streaming skill lists a
   * registering tool today — adding one there means teaching that contract this flag
   * first, or the same answer goes missing from the app's Ask.
   */
  registersOnly?: boolean;
  /**
   * E7. This tool reads and writes nothing another call in the same model step could
   * observe (no draft, no undo, no LAST CALL WINS intent). When every call in one step
   * declares it, `runAgent` runs them at once instead of one after another, so a find
   * beside the week read costs the slower of the two, not both.
   *
   * OPTIONAL. Unstated means "run in order", the old behaviour and the safe one.
   */
  readOnly?: boolean;
  /**
   * A rail the CALLER layers onto a tool for one turn (VIL-616): the coach sets it once
   * `read_email` has handed the turn a stranger's words. `ok:false` refuses on the
   * `untrusted_content` rail. The refused input never lands in a `tool:<name>` audit
   * row. VIL-635 writes a content-free `tool_refused` row (tool, rail, audience) so
   * the attempt outlives the log window. Absent = no such rail on this turn.
   */
  untrustedContentGate?: () => GuardResult;
  /**
   * An input-aware check on the `child_content` rail, for a tool whose free text may
   * name a 13+ child whatever childId it carries (VIL-618: the memory saves). It runs
   * before the `tool:<name>` audit row, so a refused input never lands there (rule #1).
   * VIL-635 writes a content-free `tool_refused` row instead. Absent = the input has
   * no such text to check.
   */
  childContentGate?: (input: TInput, ctx: ToolHandlerContext) => Promise<GuardResult>;
  /**
   * What the model sent, read BEFORE it is validated, so the gates, the audit row and the
   * handler all see the one input (VIL-560: a run that was shown marked text undoes the
   * mark here). Absent = the input is taken as sent.
   */
  readInput?: (rawInput: unknown) => unknown;
  handler: (input: TInput, ctx: ToolHandlerContext) => Promise<TOutput>;
}

/** Per-invocation context the handler receives (family scope + acting agent run). */
export interface ToolHandlerContext {
  familyId: string;
  /** 'system', an agent_run uuid, or a user uuid — written verbatim to audit_log.actor. */
  actor: string;
  /**
   * VIL-635. The adult a `tool_refused` row belongs to. Coach turns pass the
   * signed-in parent as `actor`; when that is a users.id it is used. Cron
   * (`actor: 'system'`) leaves the row with no audience.
   */
  audience?: string | null;
}

/** `defineTool` is identity with inference — it pins the input/output types from the schema/handler. */
export function defineTool<TInput, TOutput>(
  def: ToolDefinition<TInput, TOutput>,
): ToolDefinition<TInput, TOutput> {
  return def;
}

/**
 * What `monetaryCostHook` must return: the dollar amount + category of a monetary
 * tool call so the cap hook can decide. Derived from the (validated) tool input.
 */
export interface MonetaryCost {
  amountUsd: number;
  category: string;
}

/** Outcome of a guardrail hook. `ok:false` REFUSES the tool — the handler never runs. */
export interface GuardResult {
  ok: boolean;
  reason: string;
}

/** Injected dependencies that carry the real safety implementations. */
export interface GuardDeps {
  /**
   * Writes the immutable audit_log row for THIS invocation (rule #6). Called on
   * every tool call, before the handler, with the validated input. Non-optional:
   * there is no path to run a tool without an audit write.
   */
  writeAudit: (entry: AuditEntry) => Promise<void>;
  /**
   * Cap check (rule #7). REQUIRED whenever any monetary tool may run — invokeTool
   * throws if a monetary tool is invoked without it, so a missing wiring fails
   * closed rather than silently skipping the cap.
   */
  checkSpendingCap?: (familyId: string, cost: MonetaryCost) => Promise<GuardResult>;
  /**
   * For a monetary tool, derive {amountUsd, category} from its validated input.
   * REQUIRED alongside checkSpendingCap for monetary tools.
   */
  monetaryCostOf?: (toolName: string, input: unknown) => MonetaryCost;
  /**
   * Teen-redaction / consent check (rule #1/#5). REQUIRED whenever any
   * child-content-touching tool may run; missing wiring fails closed (throws).
   */
  checkChildContentAccess?: (
    familyId: string,
    toolName: string,
    input: unknown,
  ) => Promise<GuardResult>;
}

/**
 * The `audit_log.action_taken` prefix every guarded tool invocation is written
 * under (`tool:<name>`). These rows are internal agent SUB-STEPS of an Ask — the
 * source of truth for identifying them downstream (e.g. excluding them from the
 * parent-facing trail), so the marker lives here rather than as a magic string.
 */
export const AGENT_TOOL_ACTION_PREFIX = 'tool:';

/** The shape written to audit_log. Mirrors packages/db audit_log columns (rule #6). */
export interface AuditEntry {
  familyId: string;
  actor: string;
  actionTaken: string;
  /** The validated tool input, recorded as the "after" payload for right-to-access. */
  after: unknown;
  /** VIL-635. The adult this row belongs to, when it is about one adult. */
  audience?: string | null;
}

/** Raised when a guardrail refuses a tool. The handler did NOT run and nothing changed. */
export class GuardrailError extends Error {
  constructor(
    readonly toolName: string,
    /** `untrusted_content`: the turn read text a stranger wrote, so it may no longer
     * write or send (VIL-615, apps/web read-email-tool.ts). */
    readonly rail: 'spending_cap' | 'child_content' | 'untrusted_content',
    reason: string,
  ) {
    super(`guardrail '${rail}' blocked tool '${toolName}': ${reason}`);
    this.name = 'GuardrailError';
  }
}

/**
 * Run a tool through the rails. Order is deliberate:
 *   1. validate input (reject hallucinated args at the boundary)
 *   2. untrusted-content gate (if the caller set one) — content-free refusal audit, throw
 *   3. spending-cap gate (if monetary) — content-free refusal audit, throw
 *   4. child-content gate (if touchesChildContent) — content-free refusal audit, throw
 *   5. input-aware child-content gate (if the tool declares one) — same
 *   6. ALWAYS write the permitted `tool:<name>` audit row (rule #6)
 *   7. run the handler
 *
 * Audit is written AFTER the gates pass and BEFORE the handler runs: a permitted
 * call is recorded the instant it is authorized, so a handler crash can never
 * leave an authorized action unlogged. A refused call writes a content-free
 * `tool_refused` row (tool name, rail, audience — never the input) and throws
 * GuardrailError (VIL-635).
 */
export async function invokeTool<TInput, TOutput>(
  tool: ToolDefinition<TInput, TOutput>,
  rawInput: unknown,
  ctx: ToolHandlerContext,
  deps: GuardDeps,
): Promise<TOutput> {
  const input = tool.inputSchema.parse(tool.readInput ? tool.readInput(rawInput) : rawInput);

  if (tool.untrustedContentGate) {
    const verdict = tool.untrustedContentGate();
    if (!verdict.ok) {
      await writeRefusalAudit(deps, ctx, tool.name, 'untrusted_content');
      throw new GuardrailError(tool.name, 'untrusted_content', verdict.reason);
    }
  }

  if (tool.monetary) {
    if (!deps.checkSpendingCap || !deps.monetaryCostOf) {
      throw new Error(
        `invokeTool: monetary tool '${tool.name}' requires checkSpendingCap + monetaryCostOf hooks (rule #7)`,
      );
    }
    const cost = deps.monetaryCostOf(tool.name, input);
    const verdict = await deps.checkSpendingCap(ctx.familyId, cost);
    if (!verdict.ok) {
      await writeRefusalAudit(deps, ctx, tool.name, 'spending_cap');
      throw new GuardrailError(tool.name, 'spending_cap', verdict.reason);
    }
  }

  if (tool.touchesChildContent) {
    if (!deps.checkChildContentAccess) {
      throw new Error(
        `invokeTool: child-content tool '${tool.name}' requires checkChildContentAccess hook (rule #1/#5)`,
      );
    }
    const verdict = await deps.checkChildContentAccess(ctx.familyId, tool.name, input);
    if (!verdict.ok) {
      await writeRefusalAudit(deps, ctx, tool.name, 'child_content');
      throw new GuardrailError(tool.name, 'child_content', verdict.reason);
    }
  }

  if (tool.childContentGate) {
    const verdict = await tool.childContentGate(input, ctx);
    if (!verdict.ok) {
      await writeRefusalAudit(deps, ctx, tool.name, 'child_content');
      throw new GuardrailError(tool.name, 'child_content', verdict.reason);
    }
  }

  await deps.writeAudit({
    familyId: ctx.familyId,
    actor: ctx.actor,
    actionTaken: `${AGENT_TOOL_ACTION_PREFIX}${tool.name}`,
    after: input,
  });

  return tool.handler(input, ctx);
}

/** A users.id is a UUID. 'system' and agent-run ids are not, so they are not an audience. */
const USER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function refusalAudience(ctx: ToolHandlerContext): string | null {
  if (ctx.audience !== undefined) return ctx.audience;
  return USER_UUID.test(ctx.actor) ? ctx.actor : null;
}

async function writeRefusalAudit(
  deps: GuardDeps,
  ctx: ToolHandlerContext,
  toolName: string,
  rail: GuardrailError['rail'],
): Promise<void> {
  await deps.writeAudit({
    familyId: ctx.familyId,
    actor: ctx.actor,
    actionTaken: 'tool_refused',
    after: { tool: toolName, rail },
    audience: refusalAudience(ctx),
  });
}
