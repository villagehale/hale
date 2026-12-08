import type { RegisteredTool, ToolHandlerContext } from '@hale/agent';

/**
 * VIL-952 · a search started before the coach's first step, from the arguments the find
 * read guessed. A tool that can run early carries `EARLY_SEARCH`: `read` is the search
 * with NO writes (no offer rows, no turn ledger, nothing sent or queued), and `commit` is
 * everything the normal handler does after the search, run on that read.
 *
 * The early read is used only when the model then calls the tool with exactly the same
 * arguments, once. Any other call, or a turn that never calls it, runs (or skips) the
 * normal handler, and the early read is thrown away: nothing it found reaches the model.
 */
export const EARLY_SEARCH = Symbol.for('hale.earlySearch');

export interface EarlySearch<TInput = unknown, TRead = unknown, TOutput = unknown> {
  read(input: TInput, ctx: ToolHandlerContext): Promise<TRead>;
  commit(read: TRead, input: TInput, ctx: ToolHandlerContext): Promise<TOutput>;
}

type EarlyTool = RegisteredTool & { [EARLY_SEARCH]?: EarlySearch };

export function earlySearchOf(tool: RegisteredTool): EarlySearch | undefined {
  return (tool as EarlyTool)[EARLY_SEARCH];
}

/** Arguments compared as parsed values: key order and omitted fields do not count. */
export function sameArgs(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface StartedEarlySearch {
  /** The tool to offer instead: same definition, its handler takes the early read on a hit. */
  tool: RegisteredTool;
  /** Whether the model's call used the early read. */
  used(): boolean;
}

/**
 * Start `tool`'s early read on `args`, or return null when the tool cannot run early or
 * the guessed arguments do not parse. A read that fails is a miss: the model's call runs
 * the normal handler.
 */
export function startEarlySearch(
  tool: RegisteredTool,
  args: unknown,
  ctx: ToolHandlerContext,
): StartedEarlySearch | null {
  const early = earlySearchOf(tool);
  if (!early) return null;
  const parsed = tool.inputSchema.safeParse(args);
  if (!parsed.success) return null;
  const planned = parsed.data;
  const read = early.read(planned, ctx);
  // Never an unhandled rejection: a failed read is a miss, decided at the call.
  const settled = read.then(
    (value) => ({ ok: true as const, value }),
    (err: unknown) => {
      console.warn(
        { fault: err instanceof Error ? err.name : typeof err },
        'coach: early search failed, the call searches',
      );
      return { ok: false as const };
    },
  );
  let taken = false;
  let hit = false;
  const wrapped: RegisteredTool = {
    ...tool,
    handler: async (input: unknown, handlerCtx: ToolHandlerContext) => {
      if (!taken && sameArgs(input, planned)) {
        taken = true;
        const got = await settled;
        if (got.ok) {
          hit = true;
          return early.commit(got.value, input, handlerCtx);
        }
      }
      return tool.handler(input, handlerCtx);
    },
  };
  return { tool: wrapped, used: () => hit };
}
