/**
 * Turn the `usage` block a provider SDK actually returns into the
 * `TokenCounts` this library prices.
 *
 * The shapes disagree about what "input" means, and getting it wrong is
 * silent in one direction and a thrown error in the other:
 *
 * - Anthropic Messages: `input_tokens` EXCLUDES `cache_read_input_tokens`
 *   and `cache_creation_input_tokens`. Total input is the sum of the three.
 * - OpenAI Chat Completions: `prompt_tokens` INCLUDES
 *   `prompt_tokens_details.cached_tokens`.
 * - OpenAI Responses: `input_tokens` INCLUDES
 *   `input_tokens_details.cached_tokens`.
 * - Vercel AI SDK: `inputTokens`/`outputTokens`/`cachedInputTokens`
 *   (or the older `promptTokens`/`completionTokens`), treated as inclusive.
 *
 * `TokenCounts.input` is inclusive (cached tokens are a subset of it), so
 * Anthropic's numbers have to be added together before they are priced.
 */
import { PricingError, type TokenCounts } from './pricing.js';

export type UsageShape = 'anthropic' | 'openai-chat' | 'openai-responses' | 'ai-sdk';

export interface NormalizedUsage {
  /** Ready to return from a `meter()` runner or pass to `costNanocents`. */
  tokens: Required<TokenCounts>;
  /**
   * Input tokens written to the provider's prompt cache on this call
   * (Anthropic `cache_creation_input_tokens`). They are already inside
   * `tokens.input` and are priced at the normal input rate; providers that
   * charge a premium for cache writes are under-counted by that premium.
   */
  cacheWriteInput: number;
  shape: UsageShape;
}

export interface FromUsageOptions {
  /** Skip detection and read the block as this shape. */
  shape?: UsageShape;
}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(source: Obj | undefined, key: string): number {
  const value = source?.[key];
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PricingError(`usage.${key} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

function sub(source: Obj, key: string): Obj | undefined {
  const value = source[key];
  return isObj(value) ? value : undefined;
}

function detect(u: Obj): UsageShape {
  if ('prompt_tokens' in u || 'completion_tokens' in u) return 'openai-chat';
  if ('cache_read_input_tokens' in u || 'cache_creation_input_tokens' in u) return 'anthropic';
  if ('input_tokens' in u || 'output_tokens' in u) {
    return 'total_tokens' in u || 'input_tokens_details' in u || 'output_tokens_details' in u
      ? 'openai-responses'
      : 'anthropic';
  }
  if ('inputTokens' in u || 'outputTokens' in u || 'promptTokens' in u || 'completionTokens' in u) {
    return 'ai-sdk';
  }
  throw new PricingError(
    'Unrecognized usage shape: expected Anthropic Messages, OpenAI Chat, OpenAI Responses, or AI SDK usage',
  );
}

/**
 * Accepts either the usage block itself or a whole response object that
 * carries one under `usage`.
 */
export function tokensFromUsage(raw: unknown, options: FromUsageOptions = {}): NormalizedUsage {
  if (!isObj(raw)) {
    throw new PricingError('usage must be an object');
  }
  const u = isObj(raw.usage) ? raw.usage : raw;
  const shape = options.shape ?? detect(u);

  let input: number;
  let output: number;
  let cachedInput: number;
  let cacheWriteInput = 0;

  switch (shape) {
    case 'anthropic': {
      cachedInput = count(u, 'cache_read_input_tokens');
      cacheWriteInput = count(u, 'cache_creation_input_tokens');
      input = count(u, 'input_tokens') + cachedInput + cacheWriteInput;
      output = count(u, 'output_tokens');
      break;
    }
    case 'openai-chat': {
      input = count(u, 'prompt_tokens');
      output = count(u, 'completion_tokens');
      cachedInput = count(sub(u, 'prompt_tokens_details'), 'cached_tokens');
      break;
    }
    case 'openai-responses': {
      input = count(u, 'input_tokens');
      output = count(u, 'output_tokens');
      cachedInput = count(sub(u, 'input_tokens_details'), 'cached_tokens');
      break;
    }
    case 'ai-sdk': {
      input = 'inputTokens' in u ? count(u, 'inputTokens') : count(u, 'promptTokens');
      output = 'outputTokens' in u ? count(u, 'outputTokens') : count(u, 'completionTokens');
      cachedInput = count(u, 'cachedInputTokens');
      break;
    }
    default:
      throw new PricingError(`Unknown usage shape: ${String(shape)}`);
  }

  if (!Number.isSafeInteger(input)) {
    throw new PricingError(`Total input tokens must be a safe integer, got ${input}`);
  }
  if (cachedInput > input) {
    throw new PricingError(
      `cached input (${cachedInput}) exceeds input (${input}) for shape "${shape}"; ` +
        'if this block reports cached tokens separately from input, pass the correct { shape }',
    );
  }
  return { tokens: { input, output, cachedInput }, cacheWriteInput, shape };
}
