import { describe, expect, it } from 'vitest';

import { buildThinkingProviderOptions } from '../../src/services/modelConfig.js';

describe('buildThinkingProviderOptions', () => {
  it('returns undefined for models that cannot think', () => {
    expect(
      buildThinkingProviderOptions('tencent-tokenhub/hy4-flash', 'high', false),
    ).toBeUndefined();
  });

  it('disables anthropic thinking when the level is off', () => {
    expect(buildThinkingProviderOptions('anthropic/claude-sonnet-4', 'off', true)).toEqual({
      anthropic: { thinking: { type: 'disabled' } },
    });
  });

  it('maps anthropic levels to thinking token budgets', () => {
    expect(buildThinkingProviderOptions('anthropic/claude-sonnet-4', 'low', true)).toEqual({
      anthropic: {
        sendReasoning: true,
        thinking: { type: 'enabled', budgetTokens: 2048 },
      },
    });
    expect(buildThinkingProviderOptions('anthropic/claude-sonnet-4', 'medium', true)).toEqual({
      anthropic: {
        sendReasoning: true,
        thinking: { type: 'enabled', budgetTokens: 6144 },
      },
    });
    expect(buildThinkingProviderOptions('anthropic/claude-sonnet-4', 'high', true)).toEqual({
      anthropic: {
        sendReasoning: true,
        thinking: { type: 'enabled', budgetTokens: 16384 },
      },
    });
  });

  it('disables google thinking when the level is off', () => {
    expect(buildThinkingProviderOptions('google/gemini-2.5-pro', 'off', true)).toEqual({
      google: { thinkingConfig: { thinkingBudget: 0 } },
    });
  });

  it('maps google levels to thinking budgets', () => {
    expect(buildThinkingProviderOptions('google/gemini-2.5-pro', 'low', true)).toEqual({
      google: { thinkingConfig: { includeThoughts: true, thinkingBudget: 1024 } },
    });
    expect(buildThinkingProviderOptions('google/gemini-2.5-pro', 'medium', true)).toEqual({
      google: { thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 } },
    });
    expect(buildThinkingProviderOptions('google/gemini-2.5-pro', 'high', true)).toEqual({
      google: { thinkingConfig: { includeThoughts: true, thinkingBudget: 12288 } },
    });
  });

  it('enables deepseek thinking with the selected reasoning effort', () => {
    expect(buildThinkingProviderOptions('deepseek/deepseek-chat', 'high', true)).toEqual({
      deepseek: {
        thinking: { type: 'enabled' },
        reasoningEffort: 'high',
      },
    });
  });

  it('returns undefined for off on openai-compatible providers', () => {
    expect(buildThinkingProviderOptions('tencent-tokenhub/hy4-flash', 'off', true)).toBeUndefined();
  });

  it('falls back to the provider id for openai-compatible models', () => {
    expect(buildThinkingProviderOptions('tencent-tokenhub/hy4-flash', 'medium', true)).toEqual({
      'tencent-tokenhub': { reasoningEffort: 'medium' },
    });
    expect(buildThinkingProviderOptions('openai/gpt-5', 'low', true)).toEqual({
      openai: { reasoningEffort: 'low' },
    });
  });
});
