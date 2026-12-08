import { createHash } from 'node:crypto';

/**
 * Loop guard: blocks the model from spinning on the same tool call.
 *
 * A stuck agent typically retries identical arguments or repeats a failing tool
 * until the step budget burns out. Blocking *before* execution and returning a
 * corrective message is far cheaper than letting the loop run.
 */
export class RunLoopGuard {
  private lastCallSig = '';
  private repeatCount = 0;
  private toolErrorStreak = new Map<string, number>();
  private lastAndroidScreenHash = '';
  private sameScreenCount = 0;

  constructor(
    private readonly options: {
      /** How many identical consecutive calls before blocking (spec: 1 repeat). */
      maxRepeats?: number;
      /** Consecutive errors of one tool before circuit-breaking. */
      maxToolErrors?: number;
      /** Same Android screen hash repeats before aborting the automation. */
      maxSameScreen?: number;
    } = {},
  ) {}

  beforeToolCall(toolName: string, args: unknown): { blocked: boolean; reason?: string } {
    const maxRepeats = this.options.maxRepeats ?? 1;
    const maxToolErrors = this.options.maxToolErrors ?? 3;

    const signature = createHash('sha1')
      .update(`${toolName}:${stableStringify(args ?? {})}`)
      .digest('hex');

    if (signature === this.lastCallSig) {
      this.repeatCount += 1;
      if (this.repeatCount >= maxRepeats) {
        return {
          blocked: true,
          reason: `已拦截重复调用：工具 ${toolName} 刚使用完全相同参数执行过，禁止死循环重试，请更换思路或向用户说明卡点。`,
        };
      }
    } else {
      this.lastCallSig = signature;
      this.repeatCount = 0;
    }

    if ((this.toolErrorStreak.get(toolName) ?? 0) >= maxToolErrors) {
      return {
        blocked: true,
        reason: `工具 ${toolName} 已连续失败 ${maxToolErrors} 次，触发熔断，请立即停止尝试并告知用户。`,
      };
    }

    return { blocked: false };
  }

  recordToolResult(
    toolName: string,
    ok: boolean,
    androidScreenHash?: string,
  ): { abortAndroid?: boolean; reason?: string } {
    // The first observation sets the baseline, so 2 repeats = 3 identical screens.
    const maxSameScreen = this.options.maxSameScreen ?? 2;

    if (ok) this.toolErrorStreak.set(toolName, 0);
    else this.toolErrorStreak.set(toolName, (this.toolErrorStreak.get(toolName) ?? 0) + 1);

    if (androidScreenHash) {
      if (androidScreenHash === this.lastAndroidScreenHash) {
        this.sameScreenCount += 1;
        if (this.sameScreenCount >= maxSameScreen) {
          return {
            abortAndroid: true,
            reason: '安卓界面连续多步没有变化，已停止自动点击，请人工接管。',
          };
        }
      } else {
        this.lastAndroidScreenHash = androidScreenHash;
        this.sameScreenCount = 0;
      }
    }

    return {};
  }

  reset(): void {
    this.lastCallSig = '';
    this.repeatCount = 0;
    this.toolErrorStreak.clear();
    this.lastAndroidScreenHash = '';
    this.sameScreenCount = 0;
  }
}

/** Key-order independent stringify so identical args always hash the same. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`;
}

/** One guard per agent run; keyed by runId so parallel lanes stay independent. */
const guards = new Map<string, RunLoopGuard>();

export function guardFor(runId: string): RunLoopGuard {
  let guard = guards.get(runId);
  if (!guard) {
    guard = new RunLoopGuard();
    guards.set(runId, guard);
  }
  return guard;
}

export function releaseGuard(runId: string): void {
  guards.delete(runId);
}
