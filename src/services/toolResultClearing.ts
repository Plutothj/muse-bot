/**
 * Tool-result clearing.
 *
 * Long tool returns (web page bodies, mailbox dumps, file reads) are poison for
 * the context: they are consumed once and then sit in history forever. The
 * memory spec asks for two passes:
 *
 *   1. in-turn: a single result over the cap is truncated, with the full text
 *      handed to the caller to persist in the sandbox;
 *   2. across turns: results older than the last two rounds are replaced by a
 *      one-line placeholder so the model still knows a call happened.
 *
 * Everything here is pure so it can run before the prompt is assembled.
 */

export const TOOL_RESULT_CHAR_CAP = Number(process.env.TOOL_RESULT_CHAR_CAP ?? 8_000);
export const KEEP_RECENT_TURNS = 2;

export type ClearableMessage = {
  role: string;
  content: unknown;
  [key: string]: unknown;
};

export type ClearResult<T extends ClearableMessage> = {
  messages: T[];
  /** Full bodies that were truncated, keyed by toolCallId. */
  spilled: Array<{ toolCallId: string; toolName: string; body: string }>;
  cleared: number;
  truncated: number;
};

function isToolResultPart(part: Record<string, unknown>): boolean {
  const type = String(part.type ?? '');
  // Two shapes exist in this codebase:
  //  - AI SDK UIMessage style: `{ type: 'tool-result', ... }`
  //  - Mastra's own persistence style: `{ type: 'tool-invocation', toolInvocation: { state: 'result', … } }`
  // Only matching the first was why clearing never actually cleared anything
  // when run over real stored history.
  if (type === 'tool-result' || type === 'tool_result') return true;
  if (type === 'tool-invocation' || type === 'tool-invocation-part') {
    const invocation = part.toolInvocation as { state?: string } | undefined;
    return invocation?.state === 'result' || invocation?.state === 'output-error';
  }
  return false;
}

/**
 * Reads/writes whichever payload fields this shape uses.
 *
 * A `tool-invocation` nests its payload inside `toolInvocation`, so a naive
 * top-level read returns undefined and the part looks empty.
 */
function readPayload(part: Record<string, unknown>): unknown {
  const invocation = part.toolInvocation as Record<string, unknown> | undefined;
  if (invocation) return invocation.result ?? invocation.output;
  return part.output ?? part.result;
}

function writePayload(part: Record<string, unknown>, value: string, extra: Record<string, unknown>) {
  const invocation = part.toolInvocation as Record<string, unknown> | undefined;
  if (invocation) {
    return { ...part, toolInvocation: { ...invocation, result: value, ...extra } };
  }
  return { ...part, output: value, result: value, ...extra };
}

function toolNameOf(part: Record<string, unknown>): string {
  const invocation = part.toolInvocation as Record<string, unknown> | undefined;
  return String(invocation?.toolName ?? part.toolName ?? part.name ?? 'tool');
}

function toolCallIdOf(part: Record<string, unknown>): string {
  const invocation = part.toolInvocation as Record<string, unknown> | undefined;
  return String(invocation?.toolCallId ?? part.toolCallId ?? '');
}

function placeholder(toolName: string): string {
  return `[历史工具结果已清理：${toolName || 'tool'}。如需该内容请重新调用。]`;
}

/**
 * Truncates oversized tool results in the messages that are about to be sent.
 * `spillSink` receives the full body so the caller can write it to the sandbox.
 */
export function clearToolResults<T extends ClearableMessage>(
  messages: T[],
  options: {
    charCap?: number;
    keepRecentTurns?: number;
    /** Injected so the caller can persist bodies to the sandbox. */
    spill?: (entry: { toolCallId: string; toolName: string; body: string }) => void;
  } = {},
): ClearResult<T> {
  const charCap = options.charCap ?? TOOL_RESULT_CHAR_CAP;
  const keepRecentTurns = options.keepRecentTurns ?? KEEP_RECENT_TURNS;

  // Index of the message that starts the oldest "recent" round we must keep.
  const assistantIndexes = messages
    .map((message, index) => ({ message, index }))
    .filter((entry) => entry.message.role === 'assistant')
    .map((entry) => entry.index);
  const recentBoundary =
    assistantIndexes.length > keepRecentTurns
      ? assistantIndexes[assistantIndexes.length - keepRecentTurns]
      : 0;

  const spilled: ClearResult<T>['spilled'] = [];
  let cleared = 0;
  let truncated = 0;

  const next = messages.map((message, index) => {
    if (!Array.isArray(message.content)) return message;

    const content = message.content.map((raw) => {
      if (!raw || typeof raw !== 'object') return raw;
      const part = raw as Record<string, unknown>;
      if (!isToolResultPart(part)) return raw;

      const toolName = toolNameOf(part);
      const toolCallId = toolCallIdOf(part);

      // Old rounds: keep the call record, drop the payload entirely.
      if (index < recentBoundary) {
        cleared += 1;
        const note = placeholder(toolName);
        return writePayload(part, note, { cleared: true });
      }

      // Recent rounds: keep the payload but cap its size.
      const output = readPayload(part);
      const body =
        typeof output === 'string' ? output : output === undefined ? '' : JSON.stringify(output);
      if (body.length <= charCap) return raw;

      truncated += 1;
      const entry = { toolCallId, toolName, body };
      spilled.push(entry);
      options.spill?.(entry);

      const head = body.slice(0, charCap);
      const notice = `\n…[结果过长已截断 ${body.length - charCap} 字符，完整内容已落盘，可用文件工具重新读取]`;
      return writePayload(part, `${head}${notice}`, {
        truncated: true,
        fullLength: body.length,
      });
    });

    return { ...message, content };
  });

  return { messages: next as T[], spilled, cleared, truncated };
}

/** Convenience for logging. */
export function describeClearResult(result: ClearResult<ClearableMessage>): string {
  return `cleared ${result.cleared} old result(s), truncated ${result.truncated}`;
}
