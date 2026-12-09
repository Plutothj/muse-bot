import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * Deterministic arithmetic for the finance lane.
 *
 * A small model doing bill totals and month-over-month deltas in prose gets the
 * numbers wrong in ways that are hard to spot. This tool is deliberately not a
 * shell or Python: it only evaluates arithmetic, so it is safe to mount next to
 * a read-only knowledge base and works even when the sandbox is offline.
 *
 * Supported: + - * / % (modulo), ^ (power), parentheses, unary signs, thousands
 * separators. Percentages are written as `(part / total) * 100` — `%` is the
 * remainder operator, not a postfix percent.
 */

function normalize(raw: string): string {
  return raw
    .replace(/[，,]/g, '') // 1,234.56
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/[×xX]/g, '*')
    .replace(/[÷]/g, '/')
    .replace(/[−—]/g, '-')
    .replace(/[％]/g, '%')
    .replace(/\s+/g, '');
}

class ArithmeticParser {
  private index = 0;

  constructor(private readonly input: string) {}

  parse(): number {
    if (!this.input) throw new Error('算式为空');
    const value = this.expression();
    if (this.index < this.input.length) {
      throw new Error(`无法识别的字符：${this.input[this.index]}`);
    }
    return value;
  }

  private expression(): number {
    let value = this.term();
    while (this.peek() === '+' || this.peek() === '-') {
      const op = this.input[this.index++];
      const rhs = this.term();
      value = op === '+' ? value + rhs : value - rhs;
    }
    return value;
  }

  private term(): number {
    let value = this.unary();
    for (;;) {
      const ch = this.peek();
      if (ch === '*') {
        this.index += 1;
        value *= this.unary();
      } else if (ch === '/') {
        this.index += 1;
        const rhs = this.unary();
        if (rhs === 0) throw new Error('除数不能为 0');
        value /= rhs;
      } else if (ch === '%') {
        this.index += 1;
        const rhs = this.unary();
        if (rhs === 0) throw new Error('取余的除数不能为 0');
        value %= rhs;
      } else {
        return value;
      }
    }
  }

  private unary(): number {
    const ch = this.peek();
    if (ch === '+') {
      this.index += 1;
      return this.unary();
    }
    if (ch === '-') {
      this.index += 1;
      return -this.unary();
    }
    return this.power();
  }

  private power(): number {
    const value = this.primary();
    if (this.peek() === '^') {
      this.index += 1;
      // Right-associative, and the exponent may itself be signed: 2^-3.
      return value ** this.unary();
    }
    return value;
  }

  private primary(): number {
    if (this.peek() === '(') {
      this.index += 1;
      const value = this.expression();
      if (this.peek() !== ')') throw new Error('括号不匹配');
      this.index += 1;
      return value;
    }
    return this.number();
  }

  private number(): number {
    const start = this.index;
    let seenDot = false;
    while (this.index < this.input.length) {
      const ch = this.input[this.index];
      if (ch >= '0' && ch <= '9') {
        this.index += 1;
        continue;
      }
      if (ch === '.' && !seenDot) {
        seenDot = true;
        this.index += 1;
        continue;
      }
      break;
    }
    if (this.index === start) {
      throw new Error(`这里需要数字，实际是：${this.input.slice(start, start + 1) || '结尾'}`);
    }
    const value = Number(this.input.slice(start, this.index));
    if (!Number.isFinite(value)) throw new Error('数字格式错误');
    return value;
  }

  private peek(): string | undefined {
    return this.input[this.index];
  }
}

export const calculate = createTool({
  id: 'calculate',
  description:
    'Evaluate an arithmetic expression exactly. Supports + - * / % (modulo), ^, parentheses and thousands separators. Use it for every bill total, category share and month-over-month change instead of doing mental math. Percentages: write (part / total) * 100.',
  inputSchema: z.object({
    expression: z
      .string()
      .min(1)
      .max(500)
      .describe('Pure arithmetic, e.g. (12.9 + 8.8 + 45) / 3 or (120 - 96) / 96 * 100'),
  }),
  outputSchema: z.object({
    expression: z.string(),
    value: z.number(),
  }),
  execute: async ({ expression }) => {
    const value = new ArithmeticParser(normalize(expression)).parse();
    if (!Number.isFinite(value)) throw new Error('计算结果不是有限数');
    return {
      expression,
      // Strip float noise (0.30000000000000004) without hiding real cents.
      value: Number(value.toFixed(6)),
    };
  },
});

export const calculatorTools = { calculate };
