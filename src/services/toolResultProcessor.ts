import { clearToolResults, describeClearResult, type ClearableMessage } from './toolResultClearing.js';
import { spillToolResult } from './toolResultSpill.js';

/**
 * Runs tool-result clearing where it can actually see tool results.
 *
 * The clearing pass used to be called on the injected `context` array, which
 * only ever holds one or two `role: 'system'` strings — there are no tool
 * results in it, so `cleared` and `truncated` were permanently 0. A whole
 * feature was wired up and never did anything.
 *
 * The fix is to clear inside the agent loop, per step, over the real message
 * list. Oversized bodies are spilled to the sandbox and replaced with a head +
 * pointer, and anything older than the last two rounds collapses to a
 * placeholder.
 */
type MessageLike = ClearableMessage & { content: unknown };

/**
 * Applies clearing to a message array.
 *
 * Exported separately from the processor so it can be unit-tested without
 * standing up a Mastra run.
 */
export function clearMessagesInPlace<T extends MessageLike>(messages: T[]): {
  messages: T[];
  cleared: number;
  truncated: number;
} {
  const cleared = clearToolResults(messages, {
    spill: (entry) => {
      // Fire and forget: a failed spill must not fail the model call. The
      // prompt already says the full body "should be" on disk, so a warning is
      // what tells us that claim was wrong.
      void spillToolResult(entry).catch((error) =>
        console.warn('[toolResultProcessor] spill failed', error),
      );
    },
  });

  if (cleared.cleared > 0 || cleared.truncated > 0) {
    console.log(`[toolResultProcessor] ${describeClearResult(cleared)}`);
  }
  return { messages: cleared.messages, cleared: cleared.cleared, truncated: cleared.truncated };
}

/**
 * Mastra processor: runs before every model step.
 *
 * Registered as `outputProcessors`-adjacent per-step input processing, because
 * the agentic loop appends each tool result and then re-enters the model. That
 * per-step hook is the only place where "the results this round produced" are
 * both present and still prunable.
 */
export const toolResultClearingProcessor = {
  id: 'tool-result-clearing',
  name: 'Tool Result Clearing',
  description:
    'Collapses stale tool results to placeholders and spills oversized ones to the sandbox.',
  processInputStep({ messages, messageList }: { messages: MessageLike[]; messageList: unknown }) {
    // MessageList is mutated in place by the caller; returning it signals
    // "I mutated it" rather than "here is a replacement array".
    const target = Array.isArray(messages) ? messages : [];
    if (target.length === 0) return undefined;
    clearMessagesInPlace(target);
    return messageList as never;
  },
};
