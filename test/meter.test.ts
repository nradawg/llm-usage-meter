import { describe, expect, it } from 'vitest';
import {
  EXAMPLE_RATES,
  MemoryUsageStore,
  NANOCENTS_PER_CENT,
  NANOCENTS_PER_USD,
  PricingError,
  UsageError,
  UsageMeter,
  DispatchedCallError,
  DuplicateRequestError,
  ReleaseFailedError,
  validateRate,
  costNanocents,
  formatUsd,
  startOfMonth,
  startOfNextMonth,
  toUsd,
  usdPerMillionTokens,
  usdPerRequest,
  type RateTable,
  type UsageStore,
} from '../src/index.js';

const RATES: RateTable = {
  cheap: { provider: 'test', inputPerToken: usdPerMillionTokens(1), outputPerToken: usdPerMillionTokens(2) },
  pricey: { provider: 'test', inputPerToken: usdPerMillionTokens(15), outputPerToken: usdPerMillionTokens(75) },
  cached: {
    provider: 'test',
    inputPerToken: usdPerMillionTokens(3),
    outputPerToken: usdPerMillionTokens(15),
    cachedInputPerToken: usdPerMillionTokens(0.3),
  },
  flat: {
    provider: 'test',
    inputPerToken: 0,
    outputPerToken: 0,
    perRequest: usdPerRequest(0.005),
  },
};

function meterAt(
  iso: string,
  extra: {
    monthlyCapNanocents?: Record<string, number>;
    defaultMonthlyCapNanocents?: number;
    timeZone?: string;
  } = {},
) {
  const { monthlyCapNanocents, defaultMonthlyCapNanocents, ...rest } = extra;
  // Caps live on the store, which is the authority for them.
  const store = new MemoryUsageStore({
    ...(monthlyCapNanocents === undefined ? {} : { monthlyCapNanocents }),
    ...(defaultMonthlyCapNanocents === undefined ? {} : { defaultMonthlyCapNanocents }),
  });
  const clock = { now: new Date(iso) };
  const meter = new UsageMeter({ rates: RATES, store, now: () => clock.now, ...rest });
  return { meter, store, clock };
}

// ---------------------------------------------------------------------------
// Money is integer arithmetic
// ---------------------------------------------------------------------------

describe('pricing', () => {
  it('converts the unit vendors publish into exact integers', () => {
    // $3.00 per 1M tokens = 300_000 nano-cents per token, exactly.
    expect(usdPerMillionTokens(3)).toBe(300_000);
    expect(usdPerMillionTokens(0.02)).toBe(2_000);
    expect(usdPerMillionTokens(0)).toBe(0);
    expect(Number.isSafeInteger(usdPerMillionTokens(0.008))).toBe(true);
  });

  it('keeps a fine-grained embedding rate exactly representable', () => {
    // $0.008/1M is 0.8 nano-cents per token, which rounds to 1 rather
    // than collapsing to zero.
    expect(usdPerMillionTokens(0.008)).toBe(800);
  });

  it('does not drift over a million charges', () => {
    // The float version of this ($0.000003 summed 1e6 times) lands off by
    // a fraction of a cent, in whatever direction the rounding went.
    const rate = RATES['cheap']!;
    let total = 0;
    for (let i = 0; i < 1_000_000; i++) total += costNanocents(rate, { input: 1 });
    expect(total).toBe(1_000_000 * usdPerMillionTokens(1));
    expect(Number.isSafeInteger(total)).toBe(true);
    expect(toUsd(total)).toBeCloseTo(1, 10);
  });

  it('bills cached input at the cached rate and not twice', () => {
    // Counting cached tokens at both rates makes prompt caching look like
    // it increased spend.
    const rate = RATES['cached']!;
    const cost = costNanocents(rate, { input: 1000, cachedInput: 900, output: 100 });
    const expected = 100 * rate.inputPerToken + 900 * rate.cachedInputPerToken! + 100 * rate.outputPerToken;
    expect(cost).toBe(expected);
    // And caching must be cheaper than not caching.
    expect(cost).toBeLessThan(costNanocents(rate, { input: 1000, output: 100 }));
  });

  it('rejects more cached tokens than input tokens', () => {
    expect(() => costNanocents(RATES['cached']!, { input: 10, cachedInput: 11 })).toThrow(
      /cannot exceed input/,
    );
  });

  it('falls back to the full input rate when no cached rate is set', () => {
    const rate = RATES['cheap']!;
    expect(costNanocents(rate, { input: 100, cachedInput: 100 })).toBe(100 * rate.inputPerToken);
  });

  it('adds a per-request charge that a token-only table would miss', () => {
    expect(costNanocents(RATES['flat']!, { input: 0, output: 0 })).toBe(usdPerRequest(0.005));
    expect(costNanocents(RATES['flat']!, { input: 1000, output: 1000 })).toBe(usdPerRequest(0.005));
  });

  it('rejects token counts that are not non-negative safe integers', () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => costNanocents(RATES['cheap']!, { input: bad })).toThrow(PricingError);
    }
  });

  it('rejects a nonsensical published rate', () => {
    expect(() => usdPerMillionTokens(-1)).toThrow(/non-negative/);
    expect(() => usdPerMillionTokens(Number.NaN)).toThrow(PricingError);
    expect(() => usdPerRequest(Number.POSITIVE_INFINITY)).toThrow(PricingError);
  });

  it('formats for display without being used for math', () => {
    expect(formatUsd(NANOCENTS_PER_USD)).toBe('$1.0000');
    expect(formatUsd(NANOCENTS_PER_USD / 2, 2)).toBe('$0.50');
    expect(formatUsd(0)).toBe('$0.0000');
    expect(formatUsd(NANOCENTS_PER_USD, 0)).toBe('$1');
  });

  it('rounds half-up rather than half-to-even on the binary value', () => {
    // 100.5 cents through a float and toFixed prints $1.00, so the shown
    // total disagrees with the exact amount stored.
    const halfCent = NANOCENTS_PER_CENT / 2;
    expect(formatUsd(100 * NANOCENTS_PER_CENT + halfCent, 2)).toBe('$1.01');
    expect(formatUsd(101 * NANOCENTS_PER_CENT + halfCent, 2)).toBe('$1.02');
    expect(formatUsd(NANOCENTS_PER_CENT * 2.5, 2)).toBe('$0.03');
  });

  it('rejects a nonsensical precision', () => {
    expect(() => formatUsd(1, -1)).toThrow(PricingError);
    expect(() => formatUsd(1, 99)).toThrow(/0\.\.12/);
  });

  it('ships an example table whose entries are all exact integers', () => {
    for (const [model, rate] of Object.entries(EXAMPLE_RATES)) {
      expect(Number.isSafeInteger(rate.inputPerToken), model).toBe(true);
      expect(Number.isSafeInteger(rate.outputPerToken), model).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Billing periods are a timezone question
// ---------------------------------------------------------------------------

describe('billing periods', () => {
  it('finds the month start in UTC', () => {
    const start = startOfMonth(new Date('2026-03-17T12:00:00Z'), 'UTC');
    expect(start.toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });

  it('finds the month start in a zone behind UTC', () => {
    // Denver is UTC-7 in March, so the local month begins at 07:00Z.
    const start = startOfMonth(new Date('2026-03-17T12:00:00Z'), 'America/Denver');
    expect(start.toISOString()).toBe('2026-03-01T07:00:00.000Z');
  });

  it('finds the month start in a zone ahead of UTC', () => {
    const start = startOfMonth(new Date('2026-03-17T12:00:00Z'), 'Asia/Tokyo');
    expect(start.toISOString()).toBe('2026-02-28T15:00:00.000Z');
  });

  it('disagrees with UTC in the hours around the boundary, which is the point', () => {
    // 2026-04-01T02:00Z is April in UTC but still March in Denver.
    const instant = new Date('2026-04-01T02:00:00Z');
    expect(startOfMonth(instant, 'UTC').toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(startOfMonth(instant, 'America/Denver').toISOString()).toBe('2026-03-01T07:00:00.000Z');
  });

  it('handles a month that begins on a DST transition', () => {
    // Lord Howe changes offset by 30 minutes; a fixed-offset subtraction
    // lands on the wrong instant.
    const start = startOfMonth(new Date('2026-10-15T00:00:00Z'), 'Australia/Lord_Howe');
    expect(start.getUTCDate()).toBe(30);
    expect(startOfNextMonth(new Date('2026-10-15T00:00:00Z'), 'Australia/Lord_Howe').getTime()).
      toBeGreaterThan(start.getTime());
  });

  it('finds the first valid instant when local midnight does not exist', () => {
    // Asunción springs forward at midnight on 1 October, so 00:00 that day
    // is skipped and the first valid instant of the month is 01:00 local.
    // An offset subtraction lands on 23:00 the previous day, resetting the
    // cap an hour early and pulling September records into October.
    const start = startOfMonth(new Date('2023-10-15T12:00:00Z'), 'America/Asuncion');
    expect(start.toISOString()).toBe('2023-10-01T04:00:00.000Z');

    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Asuncion',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    expect(formatter.format(start)).toBe('2023-10-01');
    // And one minute earlier is still September.
    expect(formatter.format(new Date(start.getTime() - 60_000))).toBe('2023-09-30');
  });

  it('rolls the year over in December', () => {
    const next = startOfNextMonth(new Date('2026-12-20T00:00:00Z'), 'UTC');
    expect(next.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('makes the period half-open so the boundary instant is not double counted', async () => {
    const { meter, store, clock } = meterAt('2026-03-31T23:59:59Z');
    const hold = await meter.reserve('t', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 0 });
    await meter.settle('t', hold, { tokens: { input: 10 } });

    clock.now = new Date('2026-04-01T00:00:00Z');
    const april = await meter.status('t');
    expect(april.spentNanocents).toBe(0);
    expect(store.size).toBe(1);
  });

  it('rejects an unknown time zone at construction', () => {
    expect(() => new UsageMeter({ rates: RATES, store: new MemoryUsageStore(), timeZone: 'Mars/Olympus' })).toThrow(/Unknown time zone/);
  });
});

// ---------------------------------------------------------------------------
// The cap is checked before the spend
// ---------------------------------------------------------------------------

describe('budget caps', () => {
  const cap = usdPerRequest(1); // $1.00 in nano-cents

  it('reports remaining budget', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', {
      monthlyCapNanocents: { acme: cap },
    });
    const status = await meter.status('acme');
    expect(status.capNanocents).toBe(cap);
    expect(status.remainingNanocents).toBe(cap);
    expect(status.exhausted).toBe(false);
  });

  it('refuses a call that would exceed the cap, before it happens', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', {
      monthlyCapNanocents: { acme: usdPerRequest(0.000_1) },
    });
    await expect(
      meter.reserve('acme', { model: 'pricey', expectedInputTokens: 1_000_000, maxOutputTokens: 1000 }),
    ).rejects.toThrow(/would exceed its monthly cap/);
  });

  it('does not let two concurrent reservations both consume the same headroom', async () => {
    // Both read the same spend, so a check-then-act without a synchronous
    // hold lets both proceed and blow through the cap together.
    const { meter } = meterAt('2026-03-17T12:00:00Z', {
      monthlyCapNanocents: { acme: 2 * usdPerMillionTokens(1) * 1000 },
    });
    const call = { model: 'cheap' as const, expectedInputTokens: 1000, maxOutputTokens: 0 };
    const results = await Promise.allSettled([
      meter.reserve('acme', call),
      meter.reserve('acme', call),
      meter.reserve('acme', call),
    ]);
    const granted = results.filter((r) => r.status === 'fulfilled');
    expect(granted).toHaveLength(2);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('enforces the cap across two meters sharing one store', async () => {
    // Holding reservations in a field on the meter protects exactly one
    // JavaScript object. Two workers on one database both read the same
    // spend, both see no local holds, and both grant the last of the
    // budget — the cap stops existing the moment you scale past a process.
    const store = new MemoryUsageStore();
    const now = () => new Date('2026-03-17T12:00:00Z');
    const budget = 2 * usdPerMillionTokens(1) * 1000;
    const capped = new MemoryUsageStore({ monthlyCapNanocents: { acme: budget } });
    const config = { rates: RATES, store: capped, now };
    const workerA = new UsageMeter(config);
    const workerB = new UsageMeter(config);

    const call = { model: 'cheap' as const, expectedInputTokens: 1000, maxOutputTokens: 0 };
    const results = await Promise.allSettled([
      workerA.reserve('acme', call),
      workerB.reserve('acme', call),
      workerA.reserve('acme', call),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(
      await capped.sumHeld(
        'acme',
        new Date('2026-03-01T00:00:00Z'),
        new Date('2026-04-01T00:00:00Z'),
      ),
    ).toBe(budget);
  });

  it('applies the default cap to a prototype-named tenant', async () => {
    // caps['__proto__'] on a plain object returns the inherited prototype
    // rather than undefined, so the comparison is NaN-false and the cap
    // silently does not apply.
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: 0 });
    for (const tenantId of ['__proto__', 'constructor', 'toString', 'valueOf']) {
      expect(await meter.capFor(tenantId)).toBe(0);
      await expect(
        meter.reserve(tenantId, { model: 'cheap', expectedInputTokens: 1, maxOutputTokens: 1 }),
      ).rejects.toThrow(/exceed its monthly cap/);
    }
  });

  it('counts open reservations against the budget', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', { monthlyCapNanocents: { acme: cap } });
    await meter.reserve('acme', { model: 'cheap', expectedInputTokens: 1_000_000, maxOutputTokens: 0 });
    const status = await meter.status('acme');
    expect(status.reservedNanocents).toBeGreaterThan(0);
    expect(status.remainingNanocents).toBeLessThan(cap);
  });

  it('reserves input at the full rate even when a cache hit is expected', async () => {
    // A cache hit is not confirmed until the provider answers. Discounted
    // holds let a burst in together, and a cold cache then blows the cap.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const withCache = await meter.reserve('acme', {
      model: 'cached',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
      cachedInputTokens: 900,
    });
    const withoutCache = await meter.reserve('acme', {
      model: 'cached',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });
    expect(withCache.amountNanocents).toBe(withoutCache.amountNanocents);

    // The discount is still applied at settlement, where it is real.
    const record = await meter.settle('acme', withCache, {
      tokens: { input: 1000, cachedInput: 900 },
    });
    expect(record.costNanocents).toBeLessThan(withCache.amountNanocents);
  });

  it('reserves the MAXIMUM output, not an optimistic guess', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 100,
      maxOutputTokens: 4000,
    });
    // A burst of long generations must not be able to slip past together.
    expect(hold.amountNanocents).toBe(
      100 * RATES['cheap']!.inputPerToken + 4000 * RATES['cheap']!.outputPerToken,
    );
  });

  it('frees the held budget once the call settles for less', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', { monthlyCapNanocents: { acme: cap } });
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 100,
      maxOutputTokens: 4000,
    });
    await meter.settle('acme', hold, { tokens: { input: 100, output: 12 } });

    const status = await meter.status('acme');
    expect(status.reservedNanocents).toBe(0);
    expect(status.spentNanocents).toBe(
      100 * RATES['cheap']!.inputPerToken + 12 * RATES['cheap']!.outputPerToken,
    );
  });

  it('leaves a tenant with no cap uncapped', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const status = await meter.status('anyone');
    expect(status.capNanocents).toBeUndefined();
    expect(status.remainingNanocents).toBeUndefined();
    expect(status.exhausted).toBe(false);
  });

  it('applies the default cap to a tenant without a specific one', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', {
      monthlyCapNanocents: { vip: usdPerRequest(100) },
      defaultMonthlyCapNanocents: usdPerRequest(1),
    });
    expect((await meter.status('vip')).capNanocents).toBe(usdPerRequest(100));
    expect((await meter.status('someone')).capNanocents).toBe(usdPerRequest(1));
    expect(await meter.capFor('vip')).toBe(usdPerRequest(100));
  });

  it('isolates tenants from each other', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: cap });
    const hold = await meter.reserve('a', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });
    await meter.settle('a', hold, { tokens: { input: 1000 } });

    expect((await meter.status('a')).spentNanocents).toBeGreaterThan(0);
    expect((await meter.status('b')).spentNanocents).toBe(0);
  });

  it('resets the budget at the start of the next month', async () => {
    const { meter, clock } = meterAt('2026-03-31T12:00:00Z', { defaultMonthlyCapNanocents: cap });
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });
    await meter.settle('acme', hold, { tokens: { input: 1000 } });
    expect((await meter.status('acme')).spentNanocents).toBeGreaterThan(0);

    clock.now = new Date('2026-04-01T12:00:00Z');
    expect((await meter.status('acme')).spentNanocents).toBe(0);
  });

  it('records an overage when the provider bills more than was reserved', async () => {
    // The charge is real and cannot be refused, so it is recorded and
    // surfaced — and the higher spend counts against later reservations.
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: usdPerRequest(1) });
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 10,
    });
    const record = await meter.settle('acme', hold, { tokens: { input: 10_000, output: 10_000 } });

    expect(record.overageNanocents).toBeGreaterThan(0);
    expect(record.reservedNanocents).toBe(hold.amountNanocents);
    expect((await meter.status('acme')).spentNanocents).toBe(record.costNanocents);
  });

  it('records no overage when the call comes in under the reservation', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 100,
      maxOutputTokens: 4000,
    });
    const record = await meter.settle('acme', hold, { tokens: { input: 100, output: 12 } });
    expect(record.overageNanocents).toBe(0);
  });

  it('rejects a negative rate that would create budget instead of consuming it', () => {
    // A negative hold increases the reported headroom and lets other
    // calls through the cap.
    expect(
      () =>
        new UsageMeter({
          rates: { bad: { provider: 'x', inputPerToken: -1, outputPerToken: 0 } },
          store: new MemoryUsageStore(),
        }),
    ).toThrow(/non-negative safe integer/);
    expect(() =>
      validateRate('bad', { provider: 'x', inputPerToken: 1.5, outputPerToken: 0 }),
    ).toThrow(PricingError);
    expect(() =>
      validateRate('bad', { provider: '', inputPerToken: 0, outputPerToken: 0 }),
    ).toThrow(/needs a provider/);
  });

  it('rejects a negative total even from a hand-built rate', () => {
    // A caller can construct a ModelRate that never went through
    // validateRate.
    expect(() =>
      costNanocents({ provider: 'x', inputPerToken: 0, outputPerToken: 0, perRequest: -5 }, {}),
    ).toThrow(/non-negative safe integer/);
  });

  it('rejects a nonsensical cap at construction', () => {
    // Caps are validated where they live: on the store.
    expect(() => new MemoryUsageStore({ monthlyCapNanocents: { a: -1 } })).toThrow(
      /non-negative safe integer/,
    );
    expect(() => new MemoryUsageStore({ defaultMonthlyCapNanocents: 1.5 })).toThrow(UsageError);
    expect(() => new MemoryUsageStore({ defaultMonthlyCapNanocents: -1 })).toThrow(UsageError);
  });

  it('refuses caps configured in two places at once', () => {
    // A stale worker running last week's larger cap admits calls the
    // current one would reject, and atomicity inside the store cannot save
    // a limit supplied from outside it.
    expect(
      () =>
        new UsageMeter({
          rates: RATES,
          store: new MemoryUsageStore(),
          defaultMonthlyCapNanocents: usdPerRequest(1),
        }),
    ).toThrow(/Caps belong to the store/);
  });

  it('requires an explicit store rather than silently using memory', () => {
    // A default in-memory store would mean every worker enforces the cap
    // against its own isolated balance and a restart erases the month.
    // The requirement is enforced by the type system, so this asserts the
    // shape rather than a runtime throw.
    const options: ConstructorParameters<typeof UsageMeter>[0] = {
      rates: RATES,
      store: new MemoryUsageStore(),
    };
    expect(options.store).toBeInstanceOf(MemoryUsageStore);
  });

  it('takes the cap from the store, not from the worker', async () => {
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: 0 });
    const staleWorker = new UsageMeter({ rates: RATES, store, now: () => new Date('2026-03-17T12:00:00Z') });
    await expect(
      staleWorker.reserve('acme', { model: 'cheap', expectedInputTokens: 1, maxOutputTokens: 0 }),
    ).rejects.toThrow(/exceed its monthly cap/);
  });
});

// ---------------------------------------------------------------------------
// Reservations must not leak
// ---------------------------------------------------------------------------

describe('reservations', () => {
  it('releases the hold when the call throws', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: usdPerRequest(1) });
    await expect(
      meter.meter(
        'acme',
        { model: 'cheap', expectedInputTokens: 100, maxOutputTokens: 100 },
        async (ctx) => {
          ctx.failedBeforeDispatch();
          throw new Error('provider exploded');
        },
      ),
    ).rejects.toThrow('provider exploded');

    // A leaked hold permanently shrinks the budget with no record of why.
    expect((await meter.status('acme')).reservedNanocents).toBe(0);
    expect((await meter.status('acme')).reservedNanocents).toBe(0);
  });

  it('records the call on the happy path', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const { value, record } = await meter.meter(
      'acme',
      { model: 'cheap', expectedInputTokens: 100, maxOutputTokens: 100 },
      async () => ({ value: 'answer', tokens: { input: 90, output: 20 }, latencyMs: 42 }),
      { workflow: 'bid-reader.extract' },
    );
    expect(value).toBe('answer');
    expect(record).toMatchObject({ workflow: 'bid-reader.extract', latencyMs: 42, provider: 'test' });
    expect((await meter.status('acme')).reservedNanocents).toBe(0);
  });

  it('is idempotent on a retried settle rather than billing twice', async () => {
    // A settle retried after a timeout must return the original record.
    const { meter, store } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    const first = await meter.settle('acme', hold, { tokens: { input: 10 } });
    const second = await meter.settle('acme', hold, { tokens: { input: 10 } });
    expect(second).toEqual(first);
    expect(store.size).toBe(1);
    expect((await meter.status('acme')).spentNanocents).toBe(first.costNanocents);
  });

  it('refuses to settle a hold that was abandoned', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    // Ordinary release refuses a dispatched hold; abandoning is audited.
    expect(await meter.release('acme', hold)).toBe(false);
    expect(await meter.abandon('acme', hold, 'never sent')).toBe(true);
    await expect(meter.settle('acme', hold, { tokens: { input: 10 } })).rejects.toThrow(/not open/);
  });

  it('keeps the hold when settlement is rejected as malformed', async () => {
    // Releasing before validating would lose the hold AND the record, and
    // the retry would then fail with badReservation.
    const { meter, store } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    await expect(meter.settle('acme', hold, { tokens: { input: 10 }, costNanocents: -1 })).rejects.toThrow();
    expect(store.openHolds).toBe(1);
    // The retry with a good value still works.
    await expect(meter.settle('acme', hold, { tokens: { input: 10 } })).resolves.toBeTruthy();
  });

  it('carries the real usage on the error so it can be reconciled', async () => {
    // The retained hold only holds the ESTIMATE, so without the actual
    // tokens the reconciliation has to invent a number.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const broken: UsageStore = Object.create(store);
    broken.settleHold = async () => {
      throw new Error('store unreachable');
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: broken,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const failure = (await meter
      .meter(
        'acme',
        { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 100 },
        async () => ({ value: 'ok', tokens: { input: 11, output: 7 }, latencyMs: 88 }),
        { workflow: 'extract' },
      )
      .catch((error: unknown) => error)) as DispatchedCallError;

    expect(failure.pending).toBeDefined();
    expect(failure.pending!.draft.tokens).toEqual({ input: 11, output: 7, cachedInput: 0 });
    expect(failure.pending!.draft.workflow).toBe('extract');

    // And the retry path records exactly that, idempotently.
    const healthy = new UsageMeter({ rates: RATES, store, now: () => new Date('2026-03-17T12:00:00Z') });
    const record = await healthy.reconcile('acme', failure.pending!);
    expect(record.tokens.input).toBe(11);
    expect(await healthy.reconcile('acme', failure.pending!)).toEqual(record);
    expect(store.size).toBe(1);
  });

  it('refuses a reconciliation payload naming a different tenant', async () => {
    // The payload is data that sat in a queue; trusting its identity lets
    // anyone with a leaked id settle a victim's reservation.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('victim', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    const payload = {
      holdId: hold.id,
      tenantId: 'victim',
      attemptDurable: false,
      draft: {
        provider: 'test',
        tokens: { input: 0, output: 0, cachedInput: 0 },
        costNanocents: 0,
        at: new Date('2026-03-17T12:00:00Z'),
      },
    };
    await expect(meter.reconcile('attacker', payload)).rejects.toThrow(/different tenant/);
    await expect(
      meter.reconcile('attacker', { ...payload, tenantId: 'attacker' }),
    ).rejects.toThrow(/different tenant/);
  });

  it('revalidates a malformed reconciliation payload', async () => {
    // A negative cost replayed from a queue would become a durable charge
    // that hands budget back.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    const base = {
      holdId: hold.id,
      tenantId: 'acme',
      attemptDurable: false,
      draft: {
        provider: 'test',
        tokens: { input: 10, output: 0, cachedInput: 0 },
        costNanocents: 100,
        at: new Date('2026-03-17T12:00:00Z'),
      },
    };
    // With no durable write-ahead, a payload cost that token pricing does
    // not reproduce is refused rather than silently trusted or silently
    // repriced — both would be wrong without an operator saying which.
    await expect(
      meter.reconcile('acme', { ...base, draft: { ...base.draft, costNanocents: 0 } }),
    ).rejects.toThrow(/acceptUntrustedCost/);

    const accepted = await meter.reconcile(
      'acme',
      { ...base, draft: { ...base.draft, costNanocents: 0 } },
      { acceptUntrustedCost: true },
    );
    expect(accepted.costNanocents).toBe(0);
    // Token counts are still validated, since they drive the recompute.
    const second = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    await expect(
      meter.reconcile('acme', {
        holdId: second.id,
        tenantId: 'acme',
        attemptDurable: false,
        draft: { ...base.draft, tokens: { input: 1, output: 0, cachedInput: 5 } },
      }),
    ).rejects.toThrow(/cannot exceed input/);
    // Idempotent, so the good payload returns the same record.
    expect((await meter.reconcile('acme', base)).costNanocents).toBe(accepted.costNanocents);
  });

  it('does not double-reserve when a request id is retried', async () => {
    // A store can commit the hold and then fail to answer. The retry must
    // not create a second hold — and must not let the caller dispatch
    // again either, so it is refused with the original hold's id.
    const { meter } = meterAt('2026-03-17T12:00:00Z', {
      defaultMonthlyCapNanocents: usdPerMillionTokens(1) * 1000,
    });
    const call = {
      model: 'cheap' as const,
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
      requestId: 'req-42',
    };
    const first = await meter.reserve('acme', call);
    // reserve IS the dispatch claim, so a second one is a duplicate.
    await expect(meter.reserve('acme', call)).rejects.toBeInstanceOf(DuplicateRequestError);
    expect((await meter.status('acme')).reservedNanocents).toBe(first.amountNanocents);
  });

  it('resumes a hold whose creation response was lost', async () => {
    // tryHold committed but its answer never arrived, so the caller never
    // claimed dispatch. The retry should pick that orphan up rather than
    // reserving a second time.
    const { meter, store } = meterAt('2026-03-17T12:00:00Z', {
      defaultMonthlyCapNanocents: usdPerMillionTokens(1) * 1000,
    });
    const call = {
      model: 'cheap' as const,
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
      requestId: 'orphan',
    };
    // Simulate the lost response: the hold exists, undispatched.
    const orphan = await store.tryHold({
      requestId: 'orphan',
      tenantId: 'acme',
      model: 'cheap',
      amountNanocents: 1000 * RATES['cheap']!.inputPerToken,
      periodStart: new Date('2026-03-01T00:00:00Z'),
      periodEnd: new Date('2026-04-01T00:00:00Z'),
      rate: RATES['cheap']!,
    });

    const resumed = await meter.reserve('acme', call);
    expect(resumed.id).toBe(orphan!.hold.id);
    expect(resumed.dispatchedAt).toBeDefined();
    expect((await meter.status('acme')).reservedNanocents).toBe(orphan!.hold.amountNanocents);
  });

  it('hands back the hold id when the dispatch mark commits and then times out', async () => {
    // Release refuses the now-dispatched hold, and rethrowing the bare
    // store error would lose the only handle to a reservation that is
    // consuming the tenant's cap.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const flaky: UsageStore = Object.create(store);
    flaky.markDispatched = async (holdId, tenantId, at) => {
      await store.markDispatched(holdId, tenantId, at);
      throw new Error('mark committed then timed out');
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: flaky,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const failure = (await meter
      .reserve('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 0 })
      .catch((error: unknown) => error)) as DispatchedCallError;

    expect(failure).toBeInstanceOf(DispatchedCallError);
    expect((failure.cause as Error).message).toBe('mark committed then timed out');
    expect((await meter.openHolds('acme')).map((h) => h.id)).toContain(failure.holdId);
  });

  it('exposes the request id so it can be the provider idempotency key', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
      requestId: 'my-key',
    });
    expect(hold.requestId).toBe('my-key');
  });

  it('reports both causes when dispatch marking and cleanup both fail', async () => {
    // The mark may have committed before timing out, so a silently
    // discarded release error leaves a hold that looks possibly billed.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const broken: UsageStore = Object.create(store);
    broken.markDispatched = async () => {
      throw new Error('mark timed out');
    };
    broken.releaseHold = async () => {
      throw new Error('release failed too');
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: broken,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const failure = (await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async () => ({
        value: 'x',
        tokens: { input: 10, output: 0 },
      }))
      .catch((error: unknown) => error)) as ReleaseFailedError;

    expect(failure).toBeInstanceOf(ReleaseFailedError);
    expect((failure.cause as Error).message).toBe('mark timed out');
    expect((failure.releaseCause as Error).message).toBe('release failed too');
    expect(failure.holdId).toBeTruthy();
  });

  it('returns the committed record when a settlement retry races the original', async () => {
    // Separate settledRecord and getHold reads let one caller see neither,
    // turning a successful settle into an intermittent failure.
    const { meter, store } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    const [a, b] = await Promise.all([
      meter.settle('acme', hold, { tokens: { input: 10 } }),
      meter.settle('acme', hold, { tokens: { input: 10 } }),
    ]);
    expect(a).toEqual(b);
    expect(store.size).toBe(1);
  });

  it('refuses to hand out a hold that was already dispatched', async () => {
    const { meter, store } = meterAt('2026-03-17T12:00:00Z');
    const call = {
      model: 'cheap' as const,
      expectedInputTokens: 10,
      maxOutputTokens: 0,
      requestId: 'in-flight',
    };
    await meter.reserve('acme', call);
    await expect(meter.reserve('acme', call)).rejects.toBeInstanceOf(DuplicateRequestError);
  });

  it('does not contact the provider when the dispatch mark cannot be stored', async () => {
    // Running anyway leaves a possibly-billed call the store has no record
    // of, indistinguishable from an unsent reservation.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const broken: UsageStore = Object.create(store);
    broken.markDispatched = async () => {
      throw new Error('store unreachable');
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: broken,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    let ran = false;
    await expect(
      meter.meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async () => {
        ran = true;
        return { value: 'x', tokens: { input: 10, output: 0 } };
      }),
    ).rejects.toThrow('store unreachable');

    expect(ran).toBe(false);
    // Safe cleanup: nothing was sent, so the budget goes back.
    expect((await meter.status('acme')).reservedNanocents).toBe(0);
  });

  it('does not let a separator-bearing request id collide across tenants', async () => {
    // Concatenating tenant and request with any separator is ambiguous:
    // ('a', 'b\u0000c') and ('a\u0000b', 'c') produce the same key.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const call = { model: 'cheap' as const, expectedInputTokens: 10, maxOutputTokens: 0 };
    const first = await meter.reserve('a', { ...call, requestId: 'b\u0000c' });
    const second = await meter.reserve('a\u0000b', { ...call, requestId: 'c' });

    expect(first.id).not.toBe(second.id);
    expect(first.tenantId).toBe('a');
    expect(second.tenantId).toBe('a\u0000b');
  });

  it('runs a duplicate requestId exactly once', async () => {
    // Returning the existing hold and letting the duplicate run makes two
    // provider calls while settlement records only one.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    let runs = 0;
    const call = {
      model: 'cheap' as const,
      expectedInputTokens: 10,
      maxOutputTokens: 10,
      requestId: 'once',
    };
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = meter.meter('acme', call, async () => {
      runs++;
      await gate;
      return { value: 'a', tokens: { input: 10, output: 5 } };
    });
    const second = meter
      .meter('acme', call, async () => {
        runs++;
        return { value: 'b', tokens: { input: 10, output: 5 } };
      })
      .catch((error: unknown) => error);

    const duplicate = await second;
    release();
    await first;

    expect(runs).toBe(1);
    expect(duplicate).toBeInstanceOf(DuplicateRequestError);
  });

  it('scopes request ids by tenant', async () => {
    // A global index hands two tenants the same hold, and the second call
    // then fails settlement because the hold belongs to the first.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const call = { model: 'cheap' as const, expectedInputTokens: 10, maxOutputTokens: 0, requestId: 'shared' };
    const a = await meter.reserve('tenant-a', call);
    const b = await meter.reserve('tenant-b', call);

    expect(a.id).not.toBe(b.id);
    expect(a.tenantId).toBe('tenant-a');
    expect(b.tenantId).toBe('tenant-b');
  });

  it('rejects reusing a request id for a different call', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
      requestId: 'req-1',
    });
    await expect(
      meter.reserve('acme', {
        model: 'pricey',
        expectedInputTokens: 999,
        maxOutputTokens: 0,
        requestId: 'req-1',
      }),
    ).rejects.toThrow(/already used for a different call/);
  });

  it('gives distinct holds to distinct request ids', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const a = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
      requestId: 'a',
    });
    const b = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
      requestId: 'b',
    });
    expect(a.id).not.toBe(b.id);
  });

  it('reconciles from the write-ahead record, not the queued payload', async () => {
    // Zeroed token counts in a queued payload would settle the hold and
    // permanently underreport what the provider charged.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const broken: UsageStore = Object.create(store);
    let allowSettle = false;
    broken.settleHold = async (holdId, tenantId, draft) => {
      if (!allowSettle) throw new Error('store unreachable');
      return store.settleHold(holdId, tenantId, draft);
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: broken,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const failure = (await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 100 }, async () => ({
        value: 'ok',
        tokens: { input: 500, output: 250 },
      }))
      .catch((error: unknown) => error)) as DispatchedCallError;

    allowSettle = true;
    const tampered = {
      ...failure.pending!,
      draft: { ...failure.pending!.draft, tokens: { input: 0, output: 0, cachedInput: 0 } },
    };
    const record = await meter.reconcile('acme', tampered);

    // The real counts, taken from the write-ahead record.
    expect(record.tokens).toEqual({ input: 500, output: 250, cachedInput: 0 });
    expect(record.tenantId).toBe('acme');
    expect(record.costNanocents).toBe(
      500 * RATES['cheap']!.inputPerToken + 250 * RATES['cheap']!.outputPerToken,
    );
  });

  it('preserves an authoritative provider cost through reconciliation', async () => {
    // Recomputing from tokens would file a different charge than the
    // provider actually made.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const broken: UsageStore = Object.create(store);
    let allowSettle = false;
    broken.settleHold = async (holdId, tenantId, draft) => {
      if (!allowSettle) throw new Error('store unreachable');
      return store.settleHold(holdId, tenantId, draft);
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: broken,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const failure = (await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 100 }, async () => ({
        value: 'ok',
        tokens: { input: 500, output: 250 },
        costNanocents: 123_456,
      }))
      .catch((error: unknown) => error)) as DispatchedCallError;

    allowSettle = true;
    const record = await meter.reconcile('acme', failure.pending!);
    expect(record.costNanocents).toBe(123_456);
  });

  it('durably marks dispatch so recovery can tell billed from unbilled', async () => {
    // A crash between the reservation and the response leaves a hold that
    // an operator must classify; without this flag they either strand the
    // budget forever or release real spend.
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: usdPerRequest(1) });
    // reserve claims dispatch, so anything handed to a caller is marked.
    const claimed = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
      requestId: 'claimed',
    });
    expect(claimed.dispatchedAt).toBeDefined();

    await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10, requestId: 'sent' }, async () => {
        throw new Error('connection reset');
      })
      .catch(() => undefined);

    const open = await meter.openHolds('acme');
    expect(open).toHaveLength(2);
    for (const held of open) {
      expect(held.dispatchedAt!.toISOString()).toBe('2026-03-17T12:00:00.000Z');
    }
  });

  it('does not let a caller mutate stored tokens after settling', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    const tokens = { input: 10, output: 0, cachedInput: 0 };
    await meter.settle('acme', hold, { tokens });
    tokens.input = 999_999;

    const [row] = await meter.breakdown('acme');
    expect(row!.tokens).toBe(10);
  });

  it('still reports raw usage when the provider response is malformed', async () => {
    // draftFor throws before a settlement draft exists, but the hold is
    // retained because the call happened — so the raw response has to
    // survive for an operator to correct.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const meter = new UsageMeter({
      rates: RATES,
      store,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const failure = (await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async () => ({
        value: 'ok',
        tokens: { input: -5, output: Number.NaN },
      }))
      .catch((error: unknown) => error)) as DispatchedCallError;

    expect(failure).toBeInstanceOf(DispatchedCallError);
    expect(failure.pending).toBeUndefined();
    expect(failure.rawUsage).toMatchObject({ tokens: { input: -5 } });
    expect((await meter.status('acme')).reservedNanocents).toBeGreaterThan(0);
  });

  it('recovers a settlement that committed and then failed to answer', async () => {
    // The record exists and the hold is gone; reporting it unrecorded
    // sends the caller off to repeat a provider call already billed.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const flaky: UsageStore = Object.create(store);
    flaky.settleHold = async (holdId, tenantId, draft) => {
      await store.settleHold(holdId, tenantId, draft);
      throw new Error('response timed out after commit');
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: flaky,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const { value, record } = await meter.meter(
      'acme',
      { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 },
      async () => ({ value: 'the answer', tokens: { input: 10, output: 5 } }),
    );
    expect(value).toBe('the answer');
    expect(record.costNanocents).toBeGreaterThan(0);
    expect(store.size).toBe(1);
  });

  it('reads spend, holds, and cap from one consistent snapshot', async () => {
    // Three separate awaits let a settlement land between them: the record
    // is missing from the spend figure and the hold is already gone from
    // the held figure, so the same budget reads as free twice.
    const { meter, store } = meterAt('2026-03-17T12:00:00Z', {
      defaultMonthlyCapNanocents: usdPerRequest(1),
    });
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });
    const cost = 1000 * RATES['cheap']!.inputPerToken;

    const [status] = await Promise.all([
      meter.status('acme'),
      meter.settle('acme', hold, { tokens: { input: 1000 } }),
    ]);
    // Whichever side of the settlement the snapshot landed on, the budget
    // is accounted for exactly once.
    expect(status.spentNanocents + status.reservedNanocents).toBe(cost);
    expect(store.size).toBe(1);
  });

  it('refuses to release another tenant\'s hold', async () => {
    // A hold id travels through error messages, logs, and reconciliation
    // queues; an id alone must not cancel a reservation whose provider
    // call is still in flight.
    const { meter, store } = meterAt('2026-03-17T12:00:00Z', {
      defaultMonthlyCapNanocents: usdPerRequest(1),
    });
    const victim = await meter.reserve('victim', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });
    // The trusted identity comes from the caller's auth context, so
    // forging the tenant on the Hold object achieves nothing.
    expect(await meter.release('attacker', { ...victim, tenantId: 'attacker' })).toBe(false);
    expect(await meter.abandon('attacker', victim, 'stolen')).toBe(false);
    expect((await meter.status('victim')).reservedNanocents).toBeGreaterThan(0);
    // The owner can abandon it, and that decision is recorded.
    expect(await meter.abandon('victim', victim, 'never sent')).toBe(true);
    expect(store.abandonedHolds).toContainEqual({
      holdId: victim.id,
      tenantId: 'victim',
      reason: 'never sent',
    });
  });

  it('keeps both causes when cleanup fails after a pre-dispatch error', async () => {
    // A throwing release would otherwise replace the original failure, and
    // the hold stays open with neither cause recorded.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const brittle: UsageStore = Object.create(store);
    // The hold is already marked dispatched, so the cleanup path is the
    // audited abandon rather than an ordinary release.
    brittle.abandonHold = async () => {
      throw new Error('store unreachable');
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: brittle,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const failure = await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async (ctx) => {
        ctx.failedBeforeDispatch();
        throw new Error('bad request, never sent');
      })
      .catch((error: unknown) => error as ReleaseFailedError);

    expect(failure).toBeInstanceOf(ReleaseFailedError);
    expect((failure.cause as Error).message).toBe('bad request, never sent');
    expect((failure.releaseCause as Error).message).toBe('store unreachable');
    expect(failure.holdId).toBeTruthy();
  });

  it('makes releasing an already-settled hold a no-op', async () => {
    // The natural finally runs after both paths, and a throw there would
    // mask the original error.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    await meter.settle('acme', hold, { tokens: { input: 10 } });
    expect(await meter.release('acme', hold)).toBe(false);
  });

  it('does not let a returned record mutate the store', async () => {
    // Handing back the stored object lets a caller zero its cost, or move
    // its date out of the period, and reclaim budget it already spent.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });
    const record = await meter.settle('acme', hold, { tokens: { input: 1000 } });
    const realCost = record.costNanocents;

    record.costNanocents = 0;
    record.tokens.input = 0;
    record.periodStart.setFullYear(1999);

    expect((await meter.status('acme')).spentNanocents).toBe(realCost);
    const [stored] = await meter.breakdown('acme');
    expect(stored!.tokens).toBe(1000);
  });

  it('refuses to settle another tenant\'s hold', async () => {
    // Possession of an id is not authority: settling a victim's hold with
    // zero tokens deletes it, and the real settlement then returns the
    // fabricated record through the idempotency path.
    const { meter, store } = meterAt('2026-03-17T12:00:00Z');
    const victim = await meter.reserve('victim', {
      model: 'pricey',
      expectedInputTokens: 1000,
      maxOutputTokens: 1000,
    });
    const forged = { ...victim, tenantId: 'attacker' };

    await expect(meter.settle('acme', forged, { tokens: {}, costNanocents: 0 })).rejects.toThrow(
      /different tenant/,
    );
    // The victim's hold survives and still settles for real.
    const record = await meter.settle('victim', victim, { tokens: { input: 1000, output: 1000 } });
    expect(record.costNanocents).toBeGreaterThan(0);
    expect(store.size).toBe(1);
  });

  it('uses unguessable hold ids', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const ids = new Set<string>();
    for (let i = 0; i < 25; i++) {
      const hold = await meter.reserve('acme', {
        model: 'cheap',
        expectedInputTokens: 1,
        maxOutputTokens: 0,
      });
      ids.add(hold.id);
      // A sequential id is enumerable by anyone who holds one.
      expect(hold.id).not.toMatch(/^hold_\d+$/);
      expect(hold.id.length).toBeGreaterThan(20);
    }
    expect(ids.size).toBe(25);
  });

  it('settles at the rate quoted when the budget was granted', async () => {
    // A call held across a price change would otherwise be billed at a
    // rate that was never quoted.
    const rates: RateTable = {
      cheap: { provider: 'test', inputPerToken: usdPerMillionTokens(1), outputPerToken: 0 },
    };
    const store = new MemoryUsageStore();
    const now = () => new Date('2026-03-17T12:00:00Z');
    const before = new UsageMeter({ rates, store, now });
    const hold = await before.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });

    // A rolling deploy brings up a worker with a 10x price.
    const after = new UsageMeter({
      rates: { cheap: { provider: 'test', inputPerToken: usdPerMillionTokens(10), outputPerToken: 0 } },
      store,
      now,
    });
    const record = await after.settle('acme', hold, { tokens: { input: 1000 } });
    expect(record.costNanocents).toBe(1000 * usdPerMillionTokens(1));
  });

  it('still settles a hold whose model was removed from the table', async () => {
    const store = new MemoryUsageStore();
    const now = () => new Date('2026-03-17T12:00:00Z');
    const before = new UsageMeter({ rates: RATES, store, now });
    const hold = await before.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 100,
      maxOutputTokens: 0,
    });

    const after = new UsageMeter({ rates: { other: RATES['pricey']! }, store, now });
    const record = await after.settle('acme', hold, { tokens: { input: 100 } });
    expect(record.model).toBe('cheap');
    expect(record.costNanocents).toBe(100 * RATES['cheap']!.inputPerToken);
  });

  it('prices from the stored model, not a forged one', async () => {
    // A cloned hold swapping an expensive model for a cheap one would be
    // attributed to the expensive model while charged at the cheap rate.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'pricey',
      expectedInputTokens: 1000,
      maxOutputTokens: 1000,
    });
    const forged = { ...hold, model: 'cheap' };
    const record = await meter.settle('acme', forged, { tokens: { input: 1000, output: 1000 } });

    expect(record.model).toBe('pricey');
    expect(record.costNanocents).toBe(
      1000 * RATES['pricey']!.inputPerToken + 1000 * RATES['pricey']!.outputPerToken,
    );
  });

  it('attributes a call that straddles the month boundary to the period it was reserved in', async () => {
    // A March reservation completing in April would otherwise land in
    // April AFTER April's reservations were admitted, and April then
    // exceeds its own cap by the size of the straggler.
    const { meter, clock } = meterAt('2026-03-31T23:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });

    clock.now = new Date('2026-04-01T01:00:00Z');
    const record = await meter.settle('acme', hold, { tokens: { input: 1000 } });

    expect(record.periodStart.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(record.at.toISOString()).toBe('2026-04-01T01:00:00.000Z');
    // April is untouched by it.
    expect((await meter.status('acme')).spentNanocents).toBe(0);

    clock.now = new Date('2026-03-15T00:00:00Z');
    expect((await meter.status('acme')).spentNanocents).toBe(record.costNanocents);
  });

  it('retains the hold on an ambiguous failure and hands back its id', async () => {
    // A client timeout does not prove the provider did not serve and bill
    // the request, so the budget must not be handed back to be spent
    // again — but a retained hold with no handle strands it forever.
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: usdPerRequest(1) });
    const failure = await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async (ctx) => {
        // No disclaimer: the default is dispatched.
        void ctx;
        throw new Error('socket timeout');
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DispatchedCallError);
    const dispatchError = failure as DispatchedCallError;
    expect((dispatchError.cause as Error).message).toBe('socket timeout');
    expect((await meter.status('acme')).reservedNanocents).toBeGreaterThan(0);

    // The reconciliation handle.
    const stranded = await meter.openHolds('acme');
    expect(stranded.map((h) => h.id)).toContain(dispatchError.holdId);
  });

  it('still lists a stranded hold after the month rolls over', async () => {
    // Scoping the queue to the current period makes a hold retained on 31
    // March vanish at midnight, and its unrecorded spend is never found.
    const { meter, clock } = meterAt('2026-03-31T23:00:00Z', {
      defaultMonthlyCapNanocents: usdPerRequest(1),
    });
    const failure = await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async (ctx) => {
        // No disclaimer: the default is dispatched.
        void ctx;
        throw new Error('socket timeout');
      })
      .catch((error: unknown) => error as DispatchedCallError);

    clock.now = new Date('2026-04-02T00:00:00Z');
    expect((await meter.openHolds('acme')).map((h) => h.id)).toContain(failure.holdId);
    // Scoped to the current period, it is correctly absent.
    expect(await meter.openHolds('acme', { currentPeriodOnly: true })).toEqual([]);
  });

  it('retains the hold when the runner does not disclaim dispatch', async () => {
    // A runner that ignores ctx, reaches the provider, and then times out
    // would otherwise get its budget back for a request that was billed.
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: usdPerRequest(1) });
    await expect(
      meter.meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async () => {
        throw new Error('connection reset');
      }),
    ).rejects.toBeInstanceOf(DispatchedCallError);
    expect((await meter.status('acme')).reservedNanocents).toBeGreaterThan(0);
  });

  it('releases the hold when the failure precedes dispatch', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: usdPerRequest(1) });
    await expect(
      meter.meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async (ctx) => {
        ctx.failedBeforeDispatch();
        throw new Error('bad request, never sent');
      }),
    ).rejects.toThrow('bad request');
    expect((await meter.status('acme')).reservedNanocents).toBe(0);
  });

  it('ignores a mutated hold and bills the real tenant', async () => {
    // Handing back the live hold object would let a caller rewrite the
    // amount to restore its budget, or the tenant to bill someone else.
    const { meter, store } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });
    // Tenant mismatch is rejected outright, so the remaining attack is to
    // rewrite the model and the reserved amount on one's own hold.
    const tampered = { ...hold, model: 'pricey', amountNanocents: 0 };
    const record = await meter.settle('acme', tampered, { tokens: { input: 1000 } });

    expect(record.tenantId).toBe('acme');
    expect(record.model).toBe('cheap');
    expect(record.reservedNanocents).toBe(hold.amountNanocents);
    expect(record.overageNanocents).toBe(0);
    expect(await store.sumCost('victim', new Date(0), new Date(8.64e15))).toBe(0);
  });

  it('freezes the hold it hands back', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    expect(Object.isFrozen(hold)).toBe(true);
  });

  it('survives a caller mutating the returned hold dates', async () => {
    // Object.freeze does not stop Date.setTime, so a frozen shallow copy
    // still shares mutable Dates with the store — shift periodStart by a
    // millisecond and sumHeld stops counting the reservation.
    const { meter } = meterAt('2026-03-17T12:00:00Z', {
      defaultMonthlyCapNanocents: usdPerMillionTokens(1) * 1000,
    });
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 1000,
      maxOutputTokens: 0,
    });
    hold.periodStart.setFullYear(1999);
    hold.periodEnd.setFullYear(1999);

    expect((await meter.status('acme')).reservedNanocents).toBeGreaterThan(0);
    // And the budget it holds is still unavailable.
    await expect(
      meter.reserve('acme', { model: 'cheap', expectedInputTokens: 1000, maxOutputTokens: 0 }),
    ).rejects.toThrow(/exceed its monthly cap/);
  });

  it('does not let a mutated rate make calls free', async () => {
    // Retaining the caller's rate objects means a rate can be zeroed after
    // validation and the cap stops applying, with no error anywhere.
    const rates: RateTable = {
      cheap: { provider: 'test', inputPerToken: usdPerMillionTokens(1), outputPerToken: 0 },
    };
    const meter = new UsageMeter({
      rates,
      store: new MemoryUsageStore({ defaultMonthlyCapNanocents: 0 }),
      now: () => new Date('2026-03-17T12:00:00Z'),
    });
    rates['cheap']!.inputPerToken = 0;
    meter.rateFor('cheap') as { inputPerToken: number };

    await expect(
      meter.reserve('acme', { model: 'cheap', expectedInputTokens: 1000, maxOutputTokens: 0 }),
    ).rejects.toThrow(/exceed its monthly cap/);
  });

  it('keeps the hold when settlement fails AFTER the provider already spent', async () => {
    // Releasing here restores budget for a call that really happened, so
    // the spend vanishes from the books exactly when the store is already
    // degraded.
    const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: usdPerRequest(1) });
    const failing: UsageStore = Object.create(store);
    failing.settleHold = async () => {
      throw new Error('database unavailable');
    };
    const meter = new UsageMeter({
      rates: RATES,
      store: failing,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });

    const failure = await meter
      .meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async () => ({
        value: 'ok',
        tokens: { input: 10, output: 5 },
      }))
      .catch((error: unknown) => error);

    // The original cause survives on the wrapper.
    expect(failure).toBeInstanceOf(DispatchedCallError);
    expect(((failure as DispatchedCallError).cause as Error).message).toBe('database unavailable');
    // The hold is deliberately retained: the money is gone.
    expect((await meter.status('acme')).reservedNanocents).toBeGreaterThan(0);
  });

  it('still releases the hold when the provider call itself failed', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: usdPerRequest(1) });
    await expect(
      meter.meter('acme', { model: 'cheap', expectedInputTokens: 10, maxOutputTokens: 10 }, async (ctx) => {
        ctx.failedBeforeDispatch();
        throw new Error('provider exploded');
      }),
    ).rejects.toThrow('provider exploded');
    expect((await meter.status('acme')).reservedNanocents).toBe(0);
  });

  it('validates token counts even when the provider supplies the cost', async () => {
    // Skipping validation writes NaN or negative counts into the durable
    // record, and every later breakdown reads or throws on garbage.
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    await expect(
      meter.settle('acme', hold, { tokens: { input: Number.NaN }, costNanocents: 100 }),
    ).rejects.toThrow(/non-negative safe integer/);
    await expect(
      meter.settle('acme', hold, { tokens: { input: -5 }, costNanocents: 100 }),
    ).rejects.toThrow(UsageError);
    await expect(
      meter.settle('acme', hold, { tokens: { input: 1, cachedInput: 2 }, costNanocents: 100 }),
    ).rejects.toThrow(/cannot exceed input/);
  });

  it('prefers a provider-reported cost over the local estimate', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    const record = await meter.settle('acme', hold, { tokens: { input: 10 }, costNanocents: 12345 });
    expect(record.costNanocents).toBe(12345);
  });

  it('rejects a malformed provider-reported cost', async () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    const hold = await meter.reserve('acme', {
      model: 'cheap',
      expectedInputTokens: 10,
      maxOutputTokens: 0,
    });
    await expect(
      meter.settle('acme', hold, { tokens: { input: 10 }, costNanocents: -1 }),
    ).rejects.toThrow(/non-negative safe integer/);
  });
});

// ---------------------------------------------------------------------------
// Unknown models must not be free
// ---------------------------------------------------------------------------

describe('unknown models', () => {
  it('refuses to price a model that is not in the table', () => {
    const { meter } = meterAt('2026-03-17T12:00:00Z');
    expect(() => meter.estimate('mystery', { input: 1 })).toThrow(/No rate configured/);
  });

  it('refuses to reserve for one, rather than recording it as free', async () => {
    // Costing zero is how a spend cap gets bypassed by a model nobody
    // remembered to add to the table.
    const { meter } = meterAt('2026-03-17T12:00:00Z', { defaultMonthlyCapNanocents: 0 });
    await expect(
      meter.reserve('acme', { model: 'mystery', expectedInputTokens: 1, maxOutputTokens: 1 }),
    ).rejects.toThrow(UsageError);
  });
});

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

describe('reporting', () => {
  async function seed() {
    const { meter, clock } = meterAt('2026-03-17T12:00:00Z');
    for (const [model, input, output] of [
      ['cheap', 1000, 500],
      ['cheap', 2000, 100],
      ['pricey', 500, 200],
    ] as const) {
      const hold = await meter.reserve('acme', {
        model,
        expectedInputTokens: input,
        maxOutputTokens: output,
      });
      await meter.settle('acme', hold, { tokens: { input, output } });
    }
    return { meter, clock };
  }

  it('breaks spend down by model, most expensive first', async () => {
    const { meter } = await seed();
    const rows = await meter.breakdown('acme');
    expect(rows.map((r) => r.model)).toEqual(['pricey', 'cheap']);
    expect(rows.find((r) => r.model === 'cheap')!.calls).toBe(2);
    expect(rows.find((r) => r.model === 'cheap')!.tokens).toBe(3600);
  });

  it('answers what one model throughout would have cost', async () => {
    const { meter } = await seed();
    const actual = (await meter.status('acme')).spentNanocents;
    const allPricey = await meter.counterfactual('acme', 'pricey');
    // "We spent X" means nothing without "and the flagship would have
    // cost Y".
    expect(allPricey).toBeGreaterThan(actual);
  });

  it('fails loudly rather than silently losing precision on a huge total', async () => {
    // Nano-cents in a JS number stop being exact at about $90,072. Past
    // that the arithmetic still returns a number, just not the right one.
    const store = new MemoryUsageStore();
    const meter = new UsageMeter({
      rates: { huge: { provider: 'test', inputPerToken: Number.MAX_SAFE_INTEGER - 1, outputPerToken: 0 } },
      store,
      now: () => new Date('2026-03-17T12:00:00Z'),
    });
    for (let i = 0; i < 2; i++) {
      const hold = await meter.reserve('whale', {
        model: 'huge',
        expectedInputTokens: 1,
        maxOutputTokens: 0,
        requestId: `r${i}`,
      });
      await meter.settle('whale', hold, { tokens: { input: 1 } });
    }
    await expect(meter.status('whale')).rejects.toThrow(/exact-integer range/);
  });

  it('reports the same total from status and from the breakdown', async () => {
    const { meter } = await seed();
    const rows = await meter.breakdown('acme');
    const summed = rows.reduce((sum, r) => sum + r.costNanocents, 0);
    expect(summed).toBe((await meter.status('acme')).spentNanocents);
  });

  it('scopes reports to the current period', async () => {
    const { meter, clock } = await seed();
    clock.now = new Date('2026-04-02T12:00:00Z');
    expect(await meter.breakdown('acme')).toEqual([]);
    expect(await meter.counterfactual('acme', 'pricey')).toBe(0);
  });
});
