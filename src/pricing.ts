/**
 * Model pricing, in exact integer units.
 *
 * The temptation is to store dollars as a float and multiply. Do that and
 * a million small charges drift: `0.1 + 0.2 !== 0.3`, and the error
 * compounds in the direction of whatever rounding you happened to get.
 * For a number a customer is billed from, that is not acceptable.
 *
 * So rates are held in NANO-CENTS per token — an integer — and every
 * charge is computed with integer arithmetic. A nano-cent is 1e-9 of a
 * cent, which is fine-grained enough that even a $0.008-per-million-token
 * embedding model has an exact representation.
 */

/** Cents × 1e9. One cent is 1_000_000_000 nano-cents. */
export const NANOCENTS_PER_CENT = 1_000_000_000;
export const NANOCENTS_PER_USD = NANOCENTS_PER_CENT * 100;

export class PricingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PricingError';
  }
}

export interface ModelRate {
  provider: string;
  /** Nano-cents per input token. */
  inputPerToken: number;
  /** Nano-cents per output token. */
  outputPerToken: number;
  /**
   * Flat charge per request, in nano-cents. Some providers (search-backed
   * models especially) bill per call on top of per token, and a table that
   * only models tokens under-reports them silently.
   */
  perRequest?: number;
  /**
   * Nano-cents per input token that was served from the provider's own
   * prompt cache. Usually a large discount, and omitting it makes caching
   * look like it saved nothing.
   */
  cachedInputPerToken?: number;
}

/**
 * Convert the unit vendors actually publish — dollars per million tokens —
 * into exact nano-cents per token.
 *
 * $3.00 per 1M tokens is 300 cents per 1e6 tokens, so 300e9 nano-cents per
 * 1e6 tokens, so 300_000 nano-cents per token. Exact, with no float in the
 * result.
 */
export function usdPerMillionTokens(usd: number): number {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new PricingError(`Rate must be a non-negative finite number, got ${usd}`);
  }
  const nanocents = (usd * NANOCENTS_PER_USD) / 1_000_000;
  // The multiplication happens in floating point because the published
  // rate is a decimal, so the result is rounded to an integer here rather
  // than carried forward as a fraction of a nano-cent.
  const rounded = Math.round(nanocents);
  if (!Number.isSafeInteger(rounded)) {
    throw new PricingError(`Rate ${usd}/1M tokens does not fit in a safe integer`);
  }
  return rounded;
}

export function usdPerRequest(usd: number): number {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new PricingError(`Rate must be a non-negative finite number, got ${usd}`);
  }
  const rounded = Math.round(usd * NANOCENTS_PER_USD);
  if (!Number.isSafeInteger(rounded)) {
    throw new PricingError(`Rate ${usd}/request does not fit in a safe integer`);
  }
  return rounded;
}

export type RateTable = Record<string, ModelRate>;

/**
 * Every rate component must be a non-negative safe integer.
 *
 * A negative rate produces a NEGATIVE hold, which increases the reported
 * remaining budget and lets other calls through the cap. A fractional one
 * breaks the integer invariant the whole module rests on, and only
 * sometimes — whenever the multiplication happens to land on a whole
 * number, it looks fine.
 */
export function validateRate(model: string, rate: ModelRate): void {
  if (typeof rate?.provider !== 'string' || rate.provider === '') {
    throw new PricingError(`Rate for "${model}" needs a provider`);
  }
  const components: Array<[string, number | undefined]> = [
    ['inputPerToken', rate.inputPerToken],
    ['outputPerToken', rate.outputPerToken],
    ['perRequest', rate.perRequest],
    ['cachedInputPerToken', rate.cachedInputPerToken],
  ];
  for (const [name, value] of components) {
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new PricingError(
        `Rate "${model}".${name} must be a non-negative safe integer in nano-cents, got ${value}`,
      );
    }
  }
}

/**
 * Illustrative rates. Vendors change prices, so this is a starting point
 * to be overridden, not a source of truth — which is why every entry is
 * declared through `usdPerMillionTokens` rather than as a magic integer.
 */
export const EXAMPLE_RATES: RateTable = {
  'text-embedding-3-small': {
    provider: 'openai',
    inputPerToken: usdPerMillionTokens(0.02),
    outputPerToken: 0,
  },
  'deepseek-chat': {
    provider: 'deepseek',
    inputPerToken: usdPerMillionTokens(0.27),
    outputPerToken: usdPerMillionTokens(1.1),
    cachedInputPerToken: usdPerMillionTokens(0.07),
  },
  'claude-sonnet': {
    provider: 'anthropic',
    inputPerToken: usdPerMillionTokens(3),
    outputPerToken: usdPerMillionTokens(15),
    cachedInputPerToken: usdPerMillionTokens(0.3),
  },
  'claude-opus': {
    provider: 'anthropic',
    inputPerToken: usdPerMillionTokens(15),
    outputPerToken: usdPerMillionTokens(75),
    cachedInputPerToken: usdPerMillionTokens(1.5),
  },
  'sonar-pro': {
    provider: 'perplexity',
    inputPerToken: usdPerMillionTokens(3),
    outputPerToken: usdPerMillionTokens(15),
    perRequest: usdPerRequest(0.005),
  },
};

export interface TokenCounts {
  input?: number;
  output?: number;
  /** Input tokens served from the provider's prompt cache. */
  cachedInput?: number;
}

function requireCount(value: number | undefined, name: string): number {
  const count = value ?? 0;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new PricingError(`${name} must be a non-negative safe integer, got ${value}`);
  }
  return count;
}

/**
 * Exact cost in nano-cents.
 *
 * Cached input tokens are billed at the cached rate and NOT also at the
 * full rate. Counting them twice is the common bug, and it makes prompt
 * caching appear to increase spend.
 */
export function costNanocents(rate: ModelRate, tokens: TokenCounts): number {
  const input = requireCount(tokens.input, 'input');
  const output = requireCount(tokens.output, 'output');
  const cached = requireCount(tokens.cachedInput, 'cachedInput');

  if (cached > input) {
    throw new PricingError(
      `cachedInput (${cached}) cannot exceed input (${input}) — ` +
        'cached tokens are a subset of the input, not an addition to it',
    );
  }

  const uncachedInput = input - cached;
  const cachedRate = rate.cachedInputPerToken ?? rate.inputPerToken;

  const total =
    uncachedInput * rate.inputPerToken +
    cached * cachedRate +
    output * rate.outputPerToken +
    (rate.perRequest ?? 0);

  // Independent of rate validation: a caller can hand-build a ModelRate
  // that never went through validateRate, and a negative cost silently
  // creates budget rather than consuming it.
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new PricingError(`Cost must be a non-negative safe integer, got ${total}`);
  }
  return total;
}

/**
 * Format nano-cents as USD, rounding half-up.
 *
 * Done with integer arithmetic. Dividing to a float and calling `toFixed`
 * rounds half-to-even on the binary representation: 100.5 cents formats as
 * $1.00 rather than $1.01, and the printed total then disagrees with the
 * exact amount actually stored.
 */
export function formatUsd(nanocents: number, fractionDigits = 4): string {
  if (!Number.isFinite(nanocents)) return 'NaN';
  if (!Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 12) {
    throw new PricingError(`fractionDigits must be an integer in 0..12, got ${fractionDigits}`);
  }
  const negative = nanocents < 0;
  const magnitude = BigInt(Math.round(Math.abs(nanocents)));
  const scale = 10n ** BigInt(fractionDigits);
  const perUsd = BigInt(NANOCENTS_PER_USD);

  // Half-up: add half a unit of the last printed digit before truncating.
  const scaled = (magnitude * scale * 2n + perUsd) / (perUsd * 2n);
  const whole = scaled / scale;
  const fraction = scaled % scale;
  const decimals = fractionDigits === 0 ? '' : `.${fraction.toString().padStart(fractionDigits, '0')}`;
  return `${negative ? '-' : ''}$${whole}${decimals}`;
}

/** Nano-cents as a plain USD number, for display only — never for math. */
export function toUsd(nanocents: number): number {
  return nanocents / NANOCENTS_PER_USD;
}
