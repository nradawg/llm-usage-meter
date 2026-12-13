import { describe, expect, it } from 'vitest';
import { PricingError, costNanocents, tokensFromUsage, usdPerMillionTokens } from '../src/index.js';

const rate = {
  provider: 'test',
  inputPerToken: usdPerMillionTokens(3),
  outputPerToken: usdPerMillionTokens(15),
  cachedInputPerToken: usdPerMillionTokens(0.3),
};

describe('tokensFromUsage', () => {
  it('shows the trap: raw Anthropic numbers cannot be priced directly', () => {
    // input_tokens excludes cache reads, so the "obvious" mapping throws.
    expect(() => costNanocents(rate, { input: 12, output: 50, cachedInput: 5000 })).toThrow(PricingError);
  });

  it('adds Anthropic cache read and cache creation tokens into input', () => {
    const usage = {
      input_tokens: 12,
      output_tokens: 50,
      cache_read_input_tokens: 5000,
      cache_creation_input_tokens: 300,
    };
    const n = tokensFromUsage(usage);
    expect(n.shape).toBe('anthropic');
    expect(n.tokens).toEqual({ input: 5312, output: 50, cachedInput: 5000 });
    expect(n.cacheWriteInput).toBe(300);
    expect(costNanocents(rate, n.tokens)).toBe(312 * 300_000 + 5000 * 30_000 + 50 * 1_500_000);
  });

  it('accepts a whole Anthropic response and null cache fields', () => {
    const response = {
      id: 'msg_1',
      type: 'message',
      usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: null, cache_creation_input_tokens: null },
    };
    const n = tokensFromUsage(response);
    expect(n.shape).toBe('anthropic');
    expect(n.tokens).toEqual({ input: 10, output: 4, cachedInput: 0 });
  });

  it('reads a plain Anthropic block with no cache fields', () => {
    expect(tokensFromUsage({ input_tokens: 7, output_tokens: 3 })).toEqual({
      tokens: { input: 7, output: 3, cachedInput: 0 },
      cacheWriteInput: 0,
      shape: 'anthropic',
    });
  });

  it('does not double count OpenAI Chat cached tokens', () => {
    const n = tokensFromUsage({
      prompt_tokens: 2000,
      completion_tokens: 100,
      total_tokens: 2100,
      prompt_tokens_details: { cached_tokens: 1500 },
    });
    expect(n.shape).toBe('openai-chat');
    expect(n.tokens).toEqual({ input: 2000, output: 100, cachedInput: 1500 });
  });

  it('reads OpenAI Responses usage', () => {
    const n = tokensFromUsage({
      input_tokens: 900,
      output_tokens: 40,
      total_tokens: 940,
      input_tokens_details: { cached_tokens: 600 },
      output_tokens_details: { reasoning_tokens: 10 },
    });
    expect(n.shape).toBe('openai-responses');
    expect(n.tokens).toEqual({ input: 900, output: 40, cachedInput: 600 });
  });

  it('reads AI SDK usage in both naming generations', () => {
    expect(tokensFromUsage({ inputTokens: 30, outputTokens: 9, cachedInputTokens: 20 }).tokens).toEqual({
      input: 30,
      output: 9,
      cachedInput: 20,
    });
    const old = tokensFromUsage({ promptTokens: 11, completionTokens: 2 });
    expect(old.shape).toBe('ai-sdk');
    expect(old.tokens).toEqual({ input: 11, output: 2, cachedInput: 0 });
  });

  it('honors an explicit shape over detection', () => {
    const n = tokensFromUsage({ input_tokens: 5, output_tokens: 1, total_tokens: 6 }, { shape: 'anthropic' });
    expect(n.shape).toBe('anthropic');
  });

  it('rejects unknown shapes and bad counts', () => {
    expect(() => tokensFromUsage({ tokens: 5 })).toThrow(PricingError);
    expect(() => tokensFromUsage(null)).toThrow(PricingError);
    expect(() => tokensFromUsage({ input_tokens: -1, output_tokens: 1 })).toThrow(PricingError);
    expect(() => tokensFromUsage({ input_tokens: 1.5, output_tokens: 1 })).toThrow(PricingError);
    expect(() => tokensFromUsage({ prompt_tokens: '10', completion_tokens: 1 })).toThrow(PricingError);
    expect(() => tokensFromUsage({ inputTokens: 5, outputTokens: 1, cachedInputTokens: 9 })).toThrow(/shape/);
  });
});
