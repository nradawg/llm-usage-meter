# llm-usage-meter

Per-tenant LLM token accounting and spend caps — **exact integer money**, **caps enforced before the spend**, and a hold lifecycle that survives crashes, timezones, retries, and concurrent workers.

```ts
import { MemoryUsageStore, UsageMeter, usdPerMillionTokens } from 'llm-usage-meter';

const store = new MemoryUsageStore({ defaultMonthlyCapNanocents: 500_000_000_000 }); // $5
const meter = new UsageMeter({ rates, store, timeZone: 'America/Denver' });

const { value, record } = await meter.meter(
  'acme',
  { model: 'claude-sonnet', expectedInputTokens: 4_000, maxOutputTokens: 1_000, requestId: id },
  async () => {
    const res = await callProvider();
    return { value: res.text, tokens: { input: res.usage.in, output: res.usage.out } };
  },
  { workflow: 'bid-reader.extract' },
);

await meter.status('acme');       // spent, held, cap, remaining, exhausted
await meter.breakdown('acme');    // per model, most expensive first
await meter.counterfactual('acme', 'claude-opus');  // what one model throughout would have cost
```

## Money is integer arithmetic

Rates live in **nano-cents** and every charge is computed with integers. Store dollars as a float and a million small charges drift, compounding in whatever direction the rounding happened to go. Rates are declared through `usdPerMillionTokens(3)` — the unit vendors actually publish — which converts to an exact integer.

Cached input is billed at the cached rate and **not also** at the full rate. Counting it twice is the common bug, and it makes prompt caching look like it *increased* spend.

Aggregation uses checked addition. Nano-cents in a JS number stop being exact at about **$90,072**, and past that the arithmetic still returns a number, just not the right one. For a figure someone is billed from, failing loudly is the only acceptable behavior.

## The cap is checked before the spend

Checking afterwards is a budget that *reports* the overrun. So budget is **held** before the call and settled with real token counts after — and the hold is reserved at the **maximum** output, because reserving an optimistic guess lets a burst of long generations through together. Cache discounts are not applied to the hold either: a cache hit isn't confirmed until the provider answers, and a cold cache makes every discounted hold too small.

**The hold lives in the store, not in this process.** This is the part that is easy to get catastrophically wrong. Keeping reservations in a field on the meter protects exactly one JavaScript object: two workers sharing one database both read the same spend, both see no local holds, and both grant the last of the budget. `tryHold` is therefore part of the *store* interface, and its atomicity is the store's contract — a row lock, a conditional update, a transaction. `MemoryUsageStore` satisfies it for one process and says so. There is deliberately **no default store**: silently handing you an in-memory one would mean the cap stops working the moment you scale or restart.

**Caps live in the store too.** If each worker passes its own cap into the hold request, a stale worker running last week's larger limit admits calls the current one would reject — and no amount of atomicity *inside* the transaction saves a limit supplied from outside it.

## The month boundary is a timezone question

"Month to date" in UTC and in `America/Denver` disagree for several hours at every boundary, and a customer whose cap resets at the wrong hour notices. The zone is explicit and the clock is injected.

Local midnight does not always exist: Asunción springs forward at midnight on 1 October, so `00:00` that day is skipped entirely. An offset subtraction lands on 23:00 September 30, resetting the cap an hour early and pulling the prior month's records into the report. The boundary is round-tripped and walked to the earliest instant that really falls on the requested day.

A call reserved on 31 March that returns on 1 April is attributed to **March** — the period its budget was authorized against. Filing it under April lets it land after April's reservations were admitted, and April then exceeds its own cap by the size of the straggler.

## What nineteen rounds of adversarial review changed

This repo went through the Codex adversarial gate nineteen times. Almost every round found something real. The ones worth knowing:

**Reservations were process-local**, so the cap silently stopped existing under any horizontal scaling. Moved into the store interface.

**Possession of a hold id was treated as authority.** Sequential ids let anyone settle another tenant's reservation with zero tokens, and the real settlement then returned the *fabricated* record through the idempotency path. Ids are now unguessable, and identity comes from the caller's authenticated context rather than from the hold object — comparing two caller-supplied values proves nothing.

**Settlement released the hold before the record was durable**, so a concurrent caller could see neither and spend the same budget twice.

**A settle that failed after the provider answered released the budget**, making real spend vanish from the books exactly when the store was already degraded. Dispatch is now conservative by default: a runner that ignores the context object and times out is assumed to have been billed, because being wrong that way strands a hold for review, while the opposite default silently loses money.

**`reserve` and the dispatch claim were two operations**, so two concurrent callers with the same `requestId` could both contact the provider while idempotent settlement collapsed the two charges into one record. They are one exclusive transition now.

**Holds, records, and rates were handed out by reference.** `Object.freeze` doesn't stop `Date.setTime`, so a caller could shift a hold's period by a millisecond and the reservation stopped being counted. A returned record could have its cost zeroed to reclaim spent budget. A rate could be set to zero *after* validation.

**Reconciliation trusted a payload that had been sitting in a queue.** Settlement now write-aheads the real usage, and the retry path reads that rather than the payload; an authoritative provider cost with no durable record requires an explicit `acceptUntrustedCost`.

**`formatUsd` rounded half-to-even on the binary value**, so 100.5 cents printed as `$1.00` and the shown total disagreed with the exact amount stored.

## The limit that is not solvable here

A dispatch claim is written before the request is handed to the provider, so a crash in between leaves a hold marked *possibly billed* that was never actually sent. **No client-side meter can tell that apart** from "sent, and the response was lost" — the information is not on this side of the wire.

The remedy is provider-side: pass `hold.requestId` as the provider's own idempotency key, and a recovery process can ask the provider what became of it instead of guessing. Erring toward "possibly billed" is deliberate: a stranded reservation is recoverable, and silently handing back budget that was really spent is not. `openHolds()` is the reconciliation queue, and it spans **every** period — a hold retained on 31 March would otherwise vanish at midnight.

## Feeding it real provider usage

`TokenCounts.input` is the total input, with cached tokens as a subset of it. Providers do not agree on that. Anthropic's `input_tokens` leaves out `cache_read_input_tokens` and `cache_creation_input_tokens`; OpenAI's `prompt_tokens` and Responses `input_tokens` include the cached tokens. Mapping an Anthropic block field by field either throws (`cachedInput cannot exceed input`) or, if you drop the cache fields, leaves most of the prompt unbilled.

`tokensFromUsage` takes the usage block, or the whole response, and returns counts ready to price:

```ts
import { tokensFromUsage } from 'llm-usage-meter';

await meter.meter('acme', estimate, async () => {
  const res = await anthropic.messages.create(params);
  return { value: res, tokens: tokensFromUsage(res).tokens };
});
```

It recognizes Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, and Vercel AI SDK usage (`inputTokens`/`outputTokens`/`cachedInputTokens`, or the older `promptTokens`/`completionTokens`). Pass `{ shape }` to skip detection. The result also carries `shape` and `cacheWriteInput`.

Known limit: cache-write tokens are priced at the normal input rate. `ModelRate` has no cache-write rate yet, so a provider that charges a premium for cache writes is under-counted by that premium. `cacheWriteInput` is returned so you can see how many tokens that affects.

## Test

```bash
npm install
npm test   # 110 tests: integer money, DST boundaries, concurrency, crash recovery
```

## License

MIT
