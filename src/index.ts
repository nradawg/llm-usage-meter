/**
 * llm-usage-meter — per-tenant token accounting and spend caps.
 *
 * The job is to answer two questions without lying about either:
 *
 *   "What did tenant X spend this month?"
 *   "Is tenant X allowed to make this call?"
 *
 * Four things make that harder than a running total.
 *
 * MONEY IS INTEGER ARITHMETIC. Rates live in nano-cents and every charge
 * is computed with integers. Float dollars drift, and the drift compounds
 * in whatever direction the rounding happened to go.
 *
 * THE CAP IS CHECKED BEFORE THE SPEND, NOT AFTER. Checking afterwards is a
 * budget that reports the overrun rather than preventing it. So budget is
 * HELD before the call and settled with real token counts after.
 *
 * THE HOLD LIVES IN THE STORE, NOT IN THIS PROCESS. This is the part that
 * is easy to get subtly, catastrophically wrong. Holding reservations in a
 * field on the meter object protects exactly one JavaScript object: two
 * workers sharing one database both read the same spend, both see no local
 * holds, and both grant the last of the budget. The cap silently stops
 * existing the moment you scale past one process. So `tryHold` is part of
 * the STORE interface, and its atomicity is the store's contract to keep —
 * a row lock, a conditional update, a transaction. The in-memory store
 * satisfies it for one process and says so.
 *
 * THE MONTH BOUNDARY IS A TIMEZONE QUESTION. "Month to date" in UTC and in
 * America/Denver disagree for several hours at every boundary, and a
 * customer whose cap resets at the wrong hour notices. The zone is
 * explicit and the clock is injected.
 */

import { randomUUID } from 'node:crypto';

import {
  PricingError,
  costNanocents,
  validateRate,
  type ModelRate,
  type RateTable,
  type TokenCounts,
} from './pricing.js';

export * from './pricing.js';
export * from './adapters.js';

export class UsageError extends Error {
  constructor(
    message: string,
    readonly code: 'unknownModel' | 'overBudget' | 'badReservation' | 'invalidConfig',
  ) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface UsageRecord {
  tenantId: string;
  model: string;
  provider: string;
  /** Which pipeline stage spent this, e.g. 'bid-reader.embed'. */
  workflow?: string;
  tokens: Required<TokenCounts>;
  costNanocents: number;
  /** What was held for this call before it ran. */
  reservedNanocents: number;
  /**
   * How much the actual cost exceeded the reservation.
   *
   * Non-zero means the cap was pre-authorized for less than what the
   * provider actually billed. The charge is real and cannot be refused, so
   * it is recorded and surfaced rather than discarded — and the higher
   * spend then counts against every later reservation.
   */
  overageNanocents: number;
  latencyMs?: number;
  /** Wall-clock instant the call completed, for auditing. */
  at: Date;
  /**
   * The billing period this spend is attributed to — taken from the HOLD,
   * not from `at`.
   *
   * A call reserved on 31 March that returns on 1 April was authorized
   * against March's cap. Filing it under April lets it land after April's
   * reservations were already admitted, and April then exceeds its own
   * cap by the size of the straggler. One reservation, one period, decided
   * when the budget was granted.
   */
  periodStart: Date;
  periodEnd: Date;
}

/** Everything about a settlement except the identity, which the store owns. */
export interface SettlementDraft {
  provider: string;
  tokens: Required<TokenCounts>;
  costNanocents: number;
  workflow?: string;
  latencyMs?: number;
  at: Date;
}

/** Budget held for a call that has not finished yet. */
export interface Hold {
  /**
   * Unguessable, because possession of it authorizes settling this
   * reservation. Sequential ids let one caller settle another tenant's
   * hold with zero tokens, deleting the hold and — through the idempotency
   * path — making the real settlement return the fabricated record.
   */
  id: string;
  tenantId: string;
  model: string;
  amountNanocents: number;
  periodStart: Date;
  periodEnd: Date;
  /**
   * When the request was handed to the provider, if it was.
   *
   * Durable, so recovery after a crash can tell a reservation that is
   * safe to release from one that may already have been billed. Without
   * it an operator either strands budget forever or releases real spend.
   */
  dispatchedAt?: Date;
  /**
   * The caller's idempotency key for this attempt.
   *
   * Pass it to the provider as their idempotency key too. That is what
   * makes a lost response recoverable: the provider can then be asked what
   * happened rather than guessed at.
   */
  requestId: string;
  /**
   * The rate as it stood when the budget was granted.
   *
   * Settlement prices from this snapshot, not from the live table. A call
   * held across a price change, a rolling deploy, or a slow reconciliation
   * would otherwise be billed at a rate that was never quoted — and a
   * model renamed out of the table would strand the hold entirely.
   */
  rate: ModelRate;
}

export interface HoldRequest {
  /**
   * Caller-generated, stable across retries.
   *
   * A remote store can commit the hold and then fail to answer. Without an
   * identity the caller chose up front, retrying creates a SECOND hold and
   * double-reserves the budget, while giving up leaves an unidentifiable
   * hold blocking the tenant indefinitely.
   */
  requestId: string;
  tenantId: string;
  model: string;
  amountNanocents: number;
  periodStart: Date;
  periodEnd: Date;
  /** Pricing snapshot to settle against later. */
  rate: ModelRate;
}

/**
 * A hold, plus whether THIS call is the one that created it.
 *
 * Only the creator may dispatch. Returning an existing hold to a
 * concurrent duplicate and letting it run means two provider calls are
 * made and billed while settlement idempotency records only one.
 */
export interface HoldOutcome {
  hold: Hold;
  created: boolean;
}

/** Per-tenant monthly limits. Owned by the STORE, not by each worker. */
export interface CapPolicy {
  monthlyCapNanocents?: Record<string, number>;
  defaultMonthlyCapNanocents?: number;
}

export interface UsageStore {
  /**
   * The authoritative cap for this tenant.
   *
   * Owned by the store rather than by each worker's config. If every
   * worker passes its own cap into the hold request, a stale worker still
   * running last week's larger cap admits calls the current one would
   * reject — and no amount of atomicity inside the transaction can save a
   * limit that was supplied from outside it.
   */
  capFor(tenantId: string): Promise<number | undefined>;

  /**
   * Check the cap and create a hold, ATOMICALLY per (tenant, period).
   *
   * Returns undefined when the hold would exceed the cap. This method is
   * the only place a cap is actually enforced, so a store that implements
   * it as a separate read and write has no cap at all under concurrency.
   *
   * Idempotent on `requestId`: a retry after an ambiguous failure must
   * return the hold that was already created, not make another one.
   */
  tryHold(request: HoldRequest): Promise<HoldOutcome | undefined>;

  /**
   * Give back a hold for a call that never happened.
   *
   * Takes the tenant so ownership can be verified: a hold id travels
   * through error messages, logs, and reconciliation queues, and an id
   * alone must not let one caller cancel another tenant's reservation
   * while their provider call is still in flight.
   */
  releaseHold(holdId: string, tenantId: string): Promise<boolean>;

  /**
   * Drop a hold that WAS marked dispatched, with a recorded reason.
   *
   * Separate from `releaseHold` on purpose. A dispatched hold is one that
   * may already have been billed, so discarding it is an audited decision
   * rather than ordinary cleanup — otherwise anyone can take a retained
   * hold from the reconciliation queue, delete it, and hand the tenant
   * back budget that was really spent.
   */
  abandonHold(holdId: string, tenantId: string, reason: string): Promise<boolean>;

  /**
   * Spend, holds, and cap from ONE consistent read.
   *
   * Three separate awaits let a settlement land between them: the record
   * is missing from the spend figure and the hold is already gone from the
   * held figure, so the same budget is reported free twice.
   */
  snapshot(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<{ spentNanocents: number; heldNanocents: number; capNanocents: number | undefined }>;

  /**
   * The authoritative hold. Pricing must be derived from this rather than
   * from the caller's copy: a forged `model` on a cloned hold otherwise
   * gets a cheap model's rate while being attributed to the expensive one.
   */
  getHold(holdId: string): Promise<Hold | undefined>;

  /** The record a hold already settled into, if it did. Tenant-scoped. */
  settledRecord(holdId: string, tenantId: string): Promise<UsageRecord | undefined>;

  /**
   * Write-ahead the usage a settlement is about to commit.
   *
   * This is what makes reconciliation trustworthy. Without it the retry
   * path settles from token counts that travelled through a queue, and a
   * zeroed payload silently underreports what the provider charged.
   */
  /**
   * Claim the right to send this request, durably and atomically.
   *
   * Returns false when the hold was ALREADY marked, which is how exactly
   * one caller wins. This doubles as the boundary a crash-recovery process
   * reads: a hold without a mark is safe to release, a hold with one may
   * have been billed.
   */
  markDispatched(holdId: string, tenantId: string, at: Date): Promise<boolean>;

  recordAttempt(holdId: string, tenantId: string, draft: SettlementDraft): Promise<void>;
  getAttempt(holdId: string, tenantId: string): Promise<SettlementDraft | undefined>;

  /**
   * Turn a hold into a durable usage record.
   *
   * Must be IDEMPOTENT on `holdId`: a settle retried after a timeout has
   * to return the original record rather than billing twice. The record
   * must be durable before the hold is released, or a concurrent caller
   * can see neither and spend the same budget again.
   *
   * `tenantId` is the caller's TRUSTED identity — from an authenticated
   * session, not read off the Hold. Comparing two caller-supplied values
   * proves nothing: anyone holding a leaked id can forge the matching
   * tenant and settle a victim's reservation for zero.
   */
  settleHold(holdId: string, tenantId: string, draft: SettlementDraft): Promise<UsageRecord>;

  sumCost(tenantId: string, from: Date, to: Date): Promise<number>;
  /** Total currently held for this tenant in this period. */
  sumHeld(tenantId: string, from: Date, to: Date): Promise<number>;
  list(tenantId: string, from: Date, to: Date): Promise<UsageRecord[]>;

  /**
   * Holds still open for this tenant and period.
   *
   * A dispatched call whose settlement failed deliberately keeps its hold,
   * so without a way to enumerate them that budget is stranded forever.
   * This is the reconciliation handle.
   *
   * Omitting the range returns holds from EVERY period. A hold retained on
   * 31 March otherwise vanishes from the queue at midnight and its
   * unrecorded provider spend is never found.
   */
  listOpenHolds(tenantId: string, range?: { from: Date; to: Date }): Promise<Hold[]>;
}

/**
 * A hold with its own Dates.
 *
 * `Object.freeze` does not stop `Date.prototype.setTime`, so a frozen
 * shallow copy still shares mutable Date objects with the store. A caller
 * can shift `periodStart` by a millisecond, `sumHeld` stops counting the
 * reservation, and the same budget can be reserved twice.
 */
function cloneHold(hold: Hold): Hold {
  return Object.freeze({
    ...hold,
    periodStart: new Date(hold.periodStart.getTime()),
    periodEnd: new Date(hold.periodEnd.getTime()),
    ...(hold.dispatchedAt === undefined
      ? {}
      : { dispatchedAt: new Date(hold.dispatchedAt.getTime()) }),
    rate: Object.freeze({ ...hold.rate }),
  });
}

function cloneRecord(record: UsageRecord): UsageRecord {
  return {
    ...record,
    tokens: { ...record.tokens },
    at: new Date(record.at.getTime()),
    periodStart: new Date(record.periodStart.getTime()),
    periodEnd: new Date(record.periodEnd.getTime()),
  };
}

/**
 * Addition that refuses to leave the exact-integer range.
 *
 * Nano-cents in a JS number run out of exactness at about $90,072. Every
 * individual charge is a safe integer, but a large tenant's monthly total
 * can cross that line by accumulation — and past it the arithmetic stops
 * being exact while still looking like a number. For a figure someone is
 * billed from, failing loudly is the only acceptable behavior.
 */
function addExact(a: number, b: number): number {
  const total = a + b;
  if (!Number.isSafeInteger(total)) {
    throw new UsageError(
      `Monetary total ${total} left the exact-integer range — ` +
        'aggregate spend has exceeded what nano-cents can represent exactly',
      'invalidConfig',
    );
  }
  return total;
}

function requireTokenCount(value: number | undefined, name: string): number {
  const count = value ?? 0;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new UsageError(
      `${name} must be a non-negative safe integer, got ${value}`,
      'badReservation',
    );
  }
  return count;
}

/**
 * Single-process store.
 *
 * Every method body runs to completion without an intervening `await`, so
 * `tryHold` is atomic with respect to other callers in this process. That
 * is the whole guarantee: share this across workers and the cap is gone.
 * A production store implements the same interface over a transaction.
 */
export class MemoryUsageStore implements UsageStore {
  private readonly records: UsageRecord[] = [];
  private readonly holds = new Map<string, Hold>();
  private readonly settled = new Map<string, UsageRecord>();
  /** A Map, so a tenant named `__proto__` reads as unset, not as Object. */
  private readonly caps: Map<string, number>;
  private readonly defaultCap: number | undefined;

  constructor(policy: CapPolicy = {}) {
    this.caps = new Map(Object.entries(policy.monthlyCapNanocents ?? {}));
    this.defaultCap = policy.defaultMonthlyCapNanocents;
    for (const [tenant, cap] of this.caps) {
      if (!Number.isSafeInteger(cap) || cap < 0) {
        throw new UsageError(
          `Cap for "${tenant}" must be a non-negative safe integer`,
          'invalidConfig',
        );
      }
    }
    if (
      this.defaultCap !== undefined &&
      (!Number.isSafeInteger(this.defaultCap) || this.defaultCap < 0)
    ) {
      throw new UsageError('Default cap must be a non-negative safe integer', 'invalidConfig');
    }
  }

  async capFor(tenantId: string): Promise<number | undefined> {
    return this.caps.get(tenantId) ?? this.defaultCap;
  }

  /**
   * Nested by tenant, then request id. Concatenating the two with a
   * separator is ambiguous no matter which separator you pick: tenant "a"
   * with request "b\u0000c" and tenant "a\u0000b" with request "c" produce
   * the same key, and one tenant receives the other's hold.
   */
  private readonly byRequestId = new Map<string, Map<string, string>>();

  async tryHold(request: HoldRequest): Promise<HoldOutcome | undefined> {
    // Scoped BY TENANT. A global index lets two tenants that happen to
    // pick the same id receive the same hold, and the second call then
    // fails settlement because the hold belongs to the first.
    const tenantRequests = this.byRequestId.get(request.tenantId);
    const existingId = tenantRequests?.get(request.requestId);
    if (existingId !== undefined) {
      const existing = this.holds.get(existingId);
      if (existing) {
        // The same key has to mean the same call, or a retry silently
        // executes different work against an unrelated reservation.
        const sameCall =
          existing.model === request.model &&
          existing.amountNanocents === request.amountNanocents &&
          existing.periodStart.getTime() === request.periodStart.getTime() &&
          existing.periodEnd.getTime() === request.periodEnd.getTime();
        if (!sameCall) {
          throw new UsageError(
            `Request "${request.requestId}" was already used for a different call`,
            'badReservation',
          );
        }
        return { hold: cloneHold(existing), created: false };
      }
      throw new UsageError(
        `Request "${request.requestId}" has already been settled or released`,
        'badReservation',
      );
    }
    // No await from here to the `holds.set` below — the cap is read from
    // this store's own state, not from the caller's.
    const capNanocents = this.caps.get(request.tenantId) ?? this.defaultCap;
    if (capNanocents !== undefined) {
      const spent = this.sumCostSync(request.tenantId, request.periodStart, request.periodEnd);
      const held = this.sumHeldSync(request.tenantId, request.periodStart, request.periodEnd);
      if (spent + held + request.amountNanocents > capNanocents) return undefined;
    }
    // Stored with its OWN Dates, so a caller mutating the copy it gets
    // back cannot move this reservation out of the period it is counted in.
    const hold: Hold = {
      id: randomUUID(),
      ...request,
      periodStart: new Date(request.periodStart.getTime()),
      periodEnd: new Date(request.periodEnd.getTime()),
      rate: Object.freeze({ ...request.rate }),
    };
    this.holds.set(hold.id, hold);
    const requests = this.byRequestId.get(request.tenantId) ?? new Map<string, string>();
    requests.set(request.requestId, hold.id);
    this.byRequestId.set(request.tenantId, requests);
    return { hold: cloneHold(hold), created: true };
  }

  async releaseHold(holdId: string, tenantId: string): Promise<boolean> {
    const hold = this.holds.get(holdId);
    // Ownership is verified, not assumed from possession of the id.
    if (!hold || hold.tenantId !== tenantId) return false;
    // A dispatched hold may already have been billed. Ordinary cleanup
    // must not be able to erase it.
    if (hold.dispatchedAt !== undefined) return false;
    return this.holds.delete(holdId);
  }

  private readonly abandoned: Array<{ holdId: string; tenantId: string; reason: string }> = [];

  async abandonHold(holdId: string, tenantId: string, reason: string): Promise<boolean> {
    const hold = this.holds.get(holdId);
    if (!hold || hold.tenantId !== tenantId) return false;
    this.abandoned.push({ holdId, tenantId, reason });
    return this.holds.delete(holdId);
  }

  /** Audit trail of holds discarded after dispatch. */
  get abandonedHolds(): ReadonlyArray<{ holdId: string; tenantId: string; reason: string }> {
    return this.abandoned;
  }

  async getHold(holdId: string): Promise<Hold | undefined> {
    const hold = this.holds.get(holdId);
    return hold ? cloneHold(hold) : undefined;
  }

  async listOpenHolds(tenantId: string, range?: { from: Date; to: Date }): Promise<Hold[]> {
    return [...this.holds.values()]
      .filter((h) => {
        if (h.tenantId !== tenantId) return false;
        if (!range) return true;
        return (
          h.periodStart.getTime() === range.from.getTime() &&
          h.periodEnd.getTime() === range.to.getTime()
        );
      })
      .map(cloneHold);
  }

  async settledRecord(holdId: string, tenantId: string): Promise<UsageRecord | undefined> {
    const record = this.settled.get(holdId);
    if (!record || record.tenantId !== tenantId) return undefined;
    return cloneRecord(record);
  }

  private readonly attempts = new Map<string, { tenantId: string; draft: SettlementDraft }>();

  async markDispatched(holdId: string, tenantId: string, at: Date): Promise<boolean> {
    const hold = this.holds.get(holdId);
    if (!hold || hold.tenantId !== tenantId) {
      throw new UsageError(`Hold ${holdId} is not open`, 'badReservation');
    }
    // Compare-and-set: the first caller to arrive owns the dispatch.
    if (hold.dispatchedAt !== undefined) return false;
    this.holds.set(holdId, { ...hold, dispatchedAt: new Date(at.getTime()) });
    return true;
  }

  async recordAttempt(holdId: string, tenantId: string, draft: SettlementDraft): Promise<void> {
    this.attempts.set(holdId, {
      tenantId,
      draft: { ...draft, tokens: { ...draft.tokens }, at: new Date(draft.at.getTime()) },
    });
  }

  async getAttempt(holdId: string, tenantId: string): Promise<SettlementDraft | undefined> {
    const attempt = this.attempts.get(holdId);
    if (!attempt || attempt.tenantId !== tenantId) return undefined;
    return { ...attempt.draft, tokens: { ...attempt.draft.tokens }, at: new Date(attempt.draft.at.getTime()) };
  }

  async snapshot(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<{ spentNanocents: number; heldNanocents: number; capNanocents: number | undefined }> {
    // One synchronous read of all three.
    return {
      spentNanocents: this.sumCostSync(tenantId, from, to),
      heldNanocents: this.sumHeldSync(tenantId, from, to),
      capNanocents: this.caps.get(tenantId) ?? this.defaultCap,
    };
  }

  async settleHold(
    holdId: string,
    tenantId: string,
    draft: SettlementDraft,
  ): Promise<UsageRecord> {
    const already = this.settled.get(holdId);
    // Idempotent: a retry after a timeout must not bill twice.
    if (already) {
      if (already.tenantId !== tenantId) {
        throw new UsageError(`Hold ${holdId} belongs to a different tenant`, 'badReservation');
      }
      return cloneRecord(already);
    }
    const hold = this.holds.get(holdId);
    if (!hold) {
      throw new UsageError(`Hold ${holdId} is not open`, 'badReservation');
    }
    if (hold.tenantId !== tenantId) {
      throw new UsageError(`Hold ${holdId} belongs to a different tenant`, 'badReservation');
    }
    // Defence in depth: a store must never commit a negative charge, no
    // matter what the layer above validated.
    if (!Number.isSafeInteger(draft.costNanocents) || draft.costNanocents < 0) {
      throw new UsageError('Settled cost must be a non-negative safe integer', 'badReservation');
    }
    // Identity comes from the stored hold, so a mutated caller copy cannot
    // attribute this charge to another tenant or model.
    const record: UsageRecord = {
      tenantId: hold.tenantId,
      model: hold.model,
      provider: draft.provider,
      ...(draft.workflow === undefined ? {} : { workflow: draft.workflow }),
      // A detached copy. Storing the caller's object lets it mutate the
      // durable record afterwards, and cloning on read does not protect
      // the reference already inside the store.
      tokens: { ...draft.tokens },
      costNanocents: draft.costNanocents,
      reservedNanocents: hold.amountNanocents,
      overageNanocents: Math.max(0, draft.costNanocents - hold.amountNanocents),
      ...(draft.latencyMs === undefined ? {} : { latencyMs: draft.latencyMs }),
      at: new Date(draft.at.getTime()),
      // Attributed to the period the budget was granted in.
      periodStart: new Date(hold.periodStart.getTime()),
      periodEnd: new Date(hold.periodEnd.getTime()),
    };
    // Record first, then release — in one synchronous block, so no caller
    // can observe a window with neither the hold nor the spend.
    this.records.push(record);
    this.settled.set(holdId, record);
    this.holds.delete(holdId);
    // A detached copy: handing back the stored object lets a caller zero
    // its cost or move its date and reclaim the budget it just spent.
    return cloneRecord(record);
  }

  async sumCost(tenantId: string, from: Date, to: Date): Promise<number> {
    return this.sumCostSync(tenantId, from, to);
  }

  async sumHeld(tenantId: string, from: Date, to: Date): Promise<number> {
    return this.sumHeldSync(tenantId, from, to);
  }

  async list(tenantId: string, from: Date, to: Date): Promise<UsageRecord[]> {
    return this.inRange(tenantId, from, to).map(cloneRecord);
  }

  private sumCostSync(tenantId: string, from: Date, to: Date): number {
    return this.inRange(tenantId, from, to).reduce((sum, r) => addExact(sum, r.costNanocents), 0);
  }

  private sumHeldSync(tenantId: string, from: Date, to: Date): number {
    let total = 0;
    for (const hold of this.holds.values()) {
      if (hold.tenantId !== tenantId) continue;
      if (hold.periodStart.getTime() !== from.getTime()) continue;
      if (hold.periodEnd.getTime() !== to.getTime()) continue;
      total = addExact(total, hold.amountNanocents);
    }
    return total;
  }

  private inRange(tenantId: string, from: Date, to: Date): UsageRecord[] {
    const start = from.getTime();
    const end = to.getTime();
    // Matched on the record's OWN period rather than on when it completed,
    // so a call that straddles the month boundary stays in the period it
    // was authorized against.
    return this.records.filter(
      (r) =>
        r.tenantId === tenantId &&
        r.periodStart.getTime() === start &&
        r.periodEnd.getTime() === end,
    );
  }

  get size(): number {
    return this.records.length;
  }

  get openHolds(): number {
    return this.holds.size;
  }
}

// ---------------------------------------------------------------------------
// Billing periods
// ---------------------------------------------------------------------------

/**
 * Start of the calendar month containing `instant`, in `timeZone`.
 *
 * Computed by asking Intl what the local date is and then finding the UTC
 * instant of local midnight on the first, rather than by subtracting a
 * fixed offset. A fixed offset is wrong twice a year in any zone with
 * daylight saving, and the error lands exactly on the boundary where a
 * spend cap resets.
 */
export function startOfMonth(instant: Date, timeZone: string): Date {
  const parts = localParts(instant, timeZone);
  return utcInstantOfLocal({ year: parts.year, month: parts.month, day: 1 }, timeZone);
}

export function startOfNextMonth(instant: Date, timeZone: string): Date {
  const parts = localParts(instant, timeZone);
  const year = parts.month === 12 ? parts.year + 1 : parts.year;
  const month = parts.month === 12 ? 1 : parts.month + 1;
  return utcInstantOfLocal({ year, month, day: 1 }, timeZone);
}

interface LocalDate {
  year: number;
  month: number;
  day: number;
}

function localParts(
  instant: Date,
  timeZone: string,
): LocalDate & { hour: number; minute: number; second: number } {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    throw new UsageError(`Unknown time zone "${timeZone}"`, 'invalidConfig');
  }
  const fields: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value);
  }
  return {
    year: fields['year']!,
    month: fields['month']!,
    day: fields['day']!,
    // Intl renders midnight as hour 24 in some zones rather than 0.
    hour: (fields['hour'] ?? 0) % 24,
    minute: fields['minute'] ?? 0,
    second: fields['second'] ?? 0,
  };
}

/**
 * The UTC instant at which the given local day BEGINS.
 *
 * Local midnight does not always exist. Asunción springs forward at
 * midnight on 1 October, so 00:00 that day is skipped entirely and the
 * first valid instant of the month is 01:00 local. An offset subtraction
 * lands on 23:00 the previous day, which resets a spend cap an hour early
 * and pulls the prior month's records into the report.
 *
 * So the offset guess is verified by round-tripping it back to a local
 * date, and then walked to the EARLIEST instant that really falls on the
 * requested day.
 */
function utcInstantOfLocal(date: LocalDate, timeZone: string): Date {
  const target = date.year * 10_000 + date.month * 100 + date.day;
  const guess = Date.UTC(date.year, date.month - 1, date.day, 0, 0, 0);

  // Two passes: the first correction can itself cross a DST transition, so
  // the offset is recomputed at the corrected instant.
  let instant = guess - offsetMs(new Date(guess), timeZone);
  instant = guess - offsetMs(new Date(instant), timeZone);

  const localDayNumber = (ms: number): number => {
    const parts = localParts(new Date(ms), timeZone);
    return parts.year * 10_000 + parts.month * 100 + parts.day;
  };

  const MINUTE = 60_000;
  const LIMIT = 48 * 60;
  let steps = 0;
  while (localDayNumber(instant) < target && steps++ < LIMIT) instant += MINUTE;
  steps = 0;
  while (localDayNumber(instant) > target && steps++ < LIMIT) instant -= MINUTE;
  // Earliest instant still on the target day — which is local midnight
  // when it exists, and the first minute after the gap when it does not.
  steps = 0;
  while (localDayNumber(instant - MINUTE) === target && steps++ < LIMIT) instant -= MINUTE;
  return new Date(instant);
}

/** How far ahead of UTC `timeZone` is at this instant, in milliseconds. */
function offsetMs(instant: Date, timeZone: string): number {
  const local = localParts(instant, timeZone);
  const asUtc = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
    local.second,
  );
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

// ---------------------------------------------------------------------------
// The meter
// ---------------------------------------------------------------------------

export interface MeterOptions extends CapPolicy {
  rates: RateTable;
  /**
   * Where spend, holds, and CAPS live. REQUIRED.
   *
   * Defaulting to an in-memory store would mean every worker enforces the
   * cap against its own isolated balance and a restart erases the month —
   * the advertised limit would stop working under exactly the routine
   * scaling and deploys it is meant to survive. Pass `new
   * MemoryUsageStore(...)` explicitly for development, and mean it.
   *
   * Supplying a store means the caps come from it; passing them here as
   * well would create two sources of truth.
   */
  store: UsageStore;
  /** Injected clock, so period boundaries are testable. */
  now?: () => Date;
  /** IANA zone the billing month is measured in. Defaults to UTC. */
  timeZone?: string;
}

export interface BudgetStatus {
  tenantId: string;
  periodStart: Date;
  periodEnd: Date;
  spentNanocents: number;
  /** Held by open reservations, not yet settled. */
  reservedNanocents: number;
  capNanocents: number | undefined;
  remainingNanocents: number | undefined;
  exhausted: boolean;
}

/**
 * Estimate what a call will cost before making it.
 *
 * Output length is unknown up front, so the caller supplies an expected
 * maximum. Reserving the maximum is the point: reserving an optimistic
 * guess lets a burst of long generations blow through the cap together.
 */
/**
 * Handed to the runner so it can say a failure happened before anything
 * was sent.
 *
 * The default is DISPATCHED. A runner that ignores this object entirely,
 * reaches the provider, and then throws on a timeout would otherwise be
 * treated as having spent nothing — and the budget would be handed back
 * for a request the provider may well have billed. Assuming the expensive
 * case and requiring an explicit disclaimer is the only safe default:
 * being wrong strands a hold for reconciliation, whereas the opposite
 * default silently loses money.
 */
export interface RunContext {
  /** Assert the request never left. Call it only when that is certain. */
  failedBeforeDispatch: () => void;
}

/** What a failed settlement still needs in order to be recorded later. */
export interface PendingSettlement {
  holdId: string;
  tenantId: string;
  draft: SettlementDraft;
  /**
   * Whether the write-ahead record actually landed.
   *
   * False means the only surviving copy of the usage is this payload,
   * which travelled through a queue and is not authenticated. Reconciling
   * an authoritative provider cost from it requires an explicit decision.
   */
  attemptDurable: boolean;
}

/**
 * A call that reached the provider but could not be recorded.
 *
 * The hold is deliberately still open, because the money may well have
 * been spent. Its id is on this error so the caller can reconcile it
 * rather than leaving the tenant's budget quietly smaller forever.
 */
/**
 * A pre-dispatch failure whose cleanup also failed.
 *
 * Carries both causes and the hold id, because the hold is still open and
 * the original error is the one worth reading.
 */
export class ReleaseFailedError extends Error {
  constructor(
    readonly holdId: string,
    readonly tenantId: string,
    override readonly cause: unknown,
    readonly releaseCause: unknown,
  ) {
    super(
      `Call for tenant "${tenantId}" failed and its hold ${holdId} could not be released; ` +
        'the hold is still open and needs reconciliation',
    );
    this.name = 'ReleaseFailedError';
  }
}

/**
 * Another caller already owns this requestId and is executing it.
 *
 * Poll `settledRecord` for its outcome rather than dispatching a second
 * provider call against the same reservation.
 */
export class DuplicateRequestError extends Error {
  constructor(
    readonly holdId: string,
    readonly tenantId: string,
    readonly requestId: string,
  ) {
    super(
      `Request "${requestId}" for tenant "${tenantId}" is already in progress on hold ${holdId}`,
    );
    this.name = 'DuplicateRequestError';
  }
}

export class DispatchedCallError extends Error {
  constructor(
    readonly holdId: string,
    readonly tenantId: string,
    override readonly cause: unknown,
    /**
     * The exact usage that could not be recorded, when the provider did
     * answer. The retained hold only carries the ESTIMATE, so without this
     * the reconciliation has to invent a number or leave the budget
     * stranded.
     *
     * Only the TOKEN COUNTS are used on the retry path — the cost is
     * recomputed from the hold's rate snapshot, because this payload
     * travels through a queue and is not authenticated.
     */
    readonly pending?: PendingSettlement,
    /**
     * The provider's usage exactly as returned, captured before any
     * validation. Present even when the response was malformed enough that
     * no settlement draft could be built.
     */
    readonly rawUsage?: unknown,
  ) {
    super(
      `Call for tenant "${tenantId}" reached the provider but was not recorded; ` +
        `hold ${holdId} is still open and needs reconciliation`,
    );
    this.name = 'DispatchedCallError';
  }
}

export interface CallEstimate {
  model: string;
  expectedInputTokens: number;
  maxOutputTokens: number;
  /**
   * Expected cache hits. Recorded for planning only — the reservation is
   * always taken at the full rate, because the discount is not real until
   * the provider confirms it.
   */
  cachedInputTokens?: number;
  /**
   * Stable id for this attempt. Supply your own to make `reserve` safely
   * retryable after an ambiguous store failure; a generated one is unique
   * per call and therefore not.
   */
  requestId?: string;
}

export class UsageMeter {
  private readonly rates: Map<string, ModelRate>;
  private readonly store: UsageStore;
  private readonly now: () => Date;
  private readonly timeZone: string;
  constructor(options: MeterOptions) {
    // Frozen COPIES. Retaining the caller's objects means a rate can be
    // set to zero after validation, and every later reservation and
    // settlement becomes free — the cap stops applying with no error.
    this.rates = new Map(
      Object.entries(options.rates).map(([model, rate]) => {
        validateRate(model, rate);
        return [model, Object.freeze({ ...rate })];
      }),
    );

    const capsGivenHere =
      options.monthlyCapNanocents !== undefined ||
      options.defaultMonthlyCapNanocents !== undefined;
    if (capsGivenHere) {
      throw new UsageError(
        'Caps belong to the store. Configure them on the store you passed, ' +
          'not here — two sources of truth is exactly how a stale worker ' +
          'admits calls the current one would reject.',
        'invalidConfig',
      );
    }
    this.store = options.store;
    this.now = options.now ?? ((): Date => new Date());
    this.timeZone = options.timeZone ?? 'UTC';
    // Validate the zone once, at construction, rather than on the first
    // request of the month.
    localParts(this.now(), this.timeZone);
  }

  rateFor(model: string): Readonly<ModelRate> {
    const rate = this.rates.get(model);
    if (!rate) {
      // An unpriced model must not be recorded as free. Silently costing
      // zero is how a spend cap gets bypassed by a model nobody added.
      throw new UsageError(`No rate configured for model "${model}"`, 'unknownModel');
    }
    return rate;
  }

  /** The authoritative cap, read from the store rather than from config. */
  async capFor(tenantId: string): Promise<number | undefined> {
    return this.store.capFor(tenantId);
  }

  /** What a set of token counts would cost, without recording anything. */
  estimate(model: string, tokens: TokenCounts): number {
    return costNanocents(this.rateFor(model), tokens);
  }

  private period(): { start: Date; end: Date } {
    const at = this.now();
    return { start: startOfMonth(at, this.timeZone), end: startOfNextMonth(at, this.timeZone) };
  }

  async status(tenantId: string): Promise<BudgetStatus> {
    const { start, end } = this.period();
    // One consistent read, not three.
    const { spentNanocents: spent, heldNanocents: reserved, capNanocents: cap } =
      await this.store.snapshot(tenantId, start, end);

    return {
      tenantId,
      periodStart: start,
      periodEnd: end,
      spentNanocents: spent,
      reservedNanocents: reserved,
      capNanocents: cap,
      remainingNanocents: cap === undefined ? undefined : Math.max(0, cap - spent - reserved),
      exhausted: cap !== undefined && spent + reserved >= cap,
    };
  }

  /** Hold budget for a call that is about to happen. */
  async reserve(tenantId: string, call: CallEstimate): Promise<Hold> {
    return this.acquire(tenantId, call);
  }

  /**
   * Reserve budget AND claim the exclusive right to dispatch.
   *
   * These are one transition, not two. Handing back a reservation without
   * the claim lets two concurrent callers with the same requestId both
   * contact the provider, while idempotent settlement collapses the two
   * charges into one record.
   *
   * KNOWN LIMIT. The claim is written before the request is handed to the
   * provider, so a crash in between leaves a hold marked dispatched that
   * was never actually sent. No client-side meter can tell that apart from
   * "sent, and the response was lost" — the information simply is not on
   * this side of the wire. The remedy is provider-side: pass `hold.
   * requestId` as the provider's own idempotency key, and a recovery
   * process can then ask the provider what became of it instead of
   * guessing. Erring toward "possibly billed" is deliberate: stranding a
   * reservation for review is recoverable, and silently handing back
   * budget that was really spent is not.
   */
  private async acquire(tenantId: string, call: CallEstimate): Promise<Hold> {
    const { hold } = await this.claim(tenantId, call);

    let ownsDispatch: boolean;
    try {
      ownsDispatch = await this.store.markDispatched(hold.id, tenantId, this.now());
    } catch (error) {
      // The provider has NOT been contacted, so this is safe cleanup — but
      // a cleanup that also fails must not vanish: the mark may have
      // committed before timing out, leaving a hold that looks dispatched
      // and therefore possibly billed.
      let released: boolean;
      try {
        released = await this.release(tenantId, hold);
      } catch (releaseError) {
        throw new ReleaseFailedError(hold.id, tenantId, error, releaseError);
      }
      // A false result means the mark COMMITTED and then timed out: the
      // hold is now classified dispatched and ordinary release refuses it.
      // Rethrowing the bare store error would lose the only handle to a
      // reservation that is now consuming the tenant's cap.
      if (!released) {
        throw new DispatchedCallError(hold.id, tenantId, error);
      }
      throw error;
    }
    if (!ownsDispatch) {
      throw new DuplicateRequestError(hold.id, tenantId, call.requestId ?? '');
    }
    // Reflect the claim we just won, so callers see the durable state.
    return (await this.store.getHold(hold.id)) ?? hold;
  }

  /**
   * Discard a dispatched hold, with a reason, once someone has decided the
   * call did not result in a charge. Audited rather than silent.
   */
  async abandon(tenantId: string, hold: Hold, reason: string): Promise<boolean> {
    return this.store.abandonHold(hold.id, tenantId, reason);
  }

  /**
   * Reserve, and report whether this call owns the right to dispatch.
   *
   * `created: false` means a concurrent caller with the same requestId got
   * there first and is already running. Dispatching anyway makes a second
   * provider call that settlement idempotency will never record.
   */
  private async claim(tenantId: string, call: CallEstimate): Promise<HoldOutcome> {
    const rate = this.rateFor(call.model);
    // Reserved at the FULL input rate, with no cache discount applied.
    // A cache hit is not confirmed until the provider answers, and a cold
    // or invalidated cache makes every one of those discounted holds too
    // small — a burst is admitted together and blows the cap together.
    // The discount is real, so it is applied at settlement, where the
    // provider has actually reported it.
    const amountNanocents = costNanocents(rate, {
      input: call.expectedInputTokens,
      output: call.maxOutputTokens,
    });

    const { start, end } = this.period();
    const outcome = await this.store.tryHold({
      tenantId,
      model: call.model,
      amountNanocents,
      periodStart: start,
      periodEnd: end,
      rate,
      requestId: call.requestId ?? randomUUID(),
    });

    if (!outcome) {
      throw new UsageError(
        `Tenant "${tenantId}" would exceed its monthly cap of ` +
          `${await this.store.capFor(tenantId)} nano-cents`,
        'overBudget',
      );
    }
    return outcome;
  }

  /**
   * Record a settlement that failed to land the first time.
   *
   * Idempotent through the store, so retrying after a partial failure
   * returns the original record rather than billing again.
   */
  private draftFor(
    hold: Hold,
    actual: { tokens: TokenCounts; workflow?: string; latencyMs?: number; costNanocents?: number },
  ): SettlementDraft {
    const tokens = {
      input: requireTokenCount(actual.tokens.input, 'input'),
      output: requireTokenCount(actual.tokens.output, 'output'),
      cachedInput: requireTokenCount(actual.tokens.cachedInput, 'cachedInput'),
    };
    return {
      provider: hold.rate.provider,
      tokens,
      costNanocents: actual.costNanocents ?? costNanocents(hold.rate, tokens),
      ...(actual.workflow === undefined ? {} : { workflow: actual.workflow }),
      ...(actual.latencyMs === undefined ? {} : { latencyMs: actual.latencyMs }),
      at: this.now(),
    };
  }

  async reconcile(
    /** The caller's TRUSTED tenant identity, as with `settle`. */
    tenantId: string,
    pending: PendingSettlement,
    options: {
      /**
       * Accept an authoritative provider cost from an unauthenticated
       * payload. Required only when the write-ahead never landed, and it
       * is an operator's explicit decision to trust it.
       */
      acceptUntrustedCost?: boolean;
    } = {},
  ): Promise<UsageRecord> {
    // The payload is data that has been sitting in a queue. Taking the
    // identity from it means anyone holding a leaked id can name the
    // victim and settle their reservation.
    if (pending.tenantId !== tenantId) {
      throw new UsageError('Reconciliation payload names a different tenant', 'badReservation');
    }
    const already = await this.store.settledRecord(pending.holdId, tenantId);
    if (already) return already;

    const canonical = await this.store.getHold(pending.holdId);
    if (!canonical) {
      const raced = await this.store.settledRecord(pending.holdId, tenantId);
      if (raced) return raced;
      throw new UsageError(`Hold ${pending.holdId} is not open`, 'badReservation');
    }
    if (canonical.tenantId !== tenantId) {
      throw new UsageError(`Hold ${pending.holdId} belongs to a different tenant`, 'badReservation');
    }

    // The WRITE-AHEAD record is preferred over the queued payload. The
    // payload is unauthenticated data that has been sitting in a retry
    // queue; zeroed token counts there would settle the hold and
    // permanently underreport what the provider charged. The payload is
    // only a fallback for when even the write-ahead did not land.
    const trusted = await this.store.getAttempt(pending.holdId, tenantId);
    const source = trusted ?? pending.draft;

    const tokens = {
      input: requireTokenCount(source.tokens.input, 'input'),
      output: requireTokenCount(source.tokens.output, 'output'),
      cachedInput: requireTokenCount(source.tokens.cachedInput, 'cachedInput'),
    };
    if (tokens.cachedInput > tokens.input) {
      throw new UsageError('cachedInput cannot exceed input', 'badReservation');
    }
    // The trusted write-ahead keeps whatever cost it recorded, including a
    // provider-authoritative one that token pricing cannot reproduce.
    // Recomputing there would file a different charge than the provider
    // actually made. The untrusted fallback is always repriced, because a
    // tampered zero would otherwise settle the hold and hand back budget
    // that was really spent.
    let cost: number;
    if (trusted) {
      if (!Number.isSafeInteger(trusted.costNanocents) || trusted.costNanocents < 0) {
        throw new UsageError('Recorded cost must be a non-negative safe integer', 'badReservation');
      }
      cost = trusted.costNanocents;
    } else {
      const repriced = costNanocents(canonical.rate, tokens);
      const claimsAuthoritativeCost =
        Number.isSafeInteger(pending.draft.costNanocents) &&
        pending.draft.costNanocents !== repriced;
      if (claimsAuthoritativeCost && !options.acceptUntrustedCost) {
        // Repricing here would quietly drop a surcharge or a negotiated
        // rate; accepting the payload's number would trust a queue.
        // Neither is the library's call to make silently.
        throw new UsageError(
          `No durable record of hold ${pending.holdId}, and the payload carries a provider cost ` +
            'that token pricing does not reproduce. Verify it and pass acceptUntrustedCost.',
          'badReservation',
        );
      }
      cost = claimsAuthoritativeCost ? pending.draft.costNanocents : repriced;
    }

    return this.store.settleHold(pending.holdId, tenantId, {
      provider: canonical.rate.provider,
      tokens,
      costNanocents: cost,
      ...(source.workflow === undefined ? {} : { workflow: source.workflow }),
      ...(source.latencyMs === undefined ? {} : { latencyMs: source.latencyMs }),
      at: source.at,
    });
  }

  /** Settle a hold with the counts the provider actually reported. */
  async settle(
    /** The caller's TRUSTED tenant identity, from its auth context. */
    tenantId: string,
    hold: Hold,
    actual: {
      tokens: TokenCounts;
      workflow?: string;
      latencyMs?: number;
      /** Provider-reported cost, when it is authoritative. */
      costNanocents?: number;
    },
  ): Promise<UsageRecord> {
    // A settle retried after a timeout returns the original record rather
    // than billing again — checked before the hold, which is already gone.
    const already = await this.store.settledRecord(hold.id, tenantId);
    if (already) return already;

    // The CANONICAL hold, not the caller's copy. Pricing off a caller-
    // supplied model lets a cloned hold swap an expensive model for a
    // cheap one: the record is attributed to the expensive model by the
    // store while being charged at the cheap rate.
    const canonical = await this.store.getHold(hold.id);
    if (!canonical) {
      // Re-check: a concurrent retry can commit between the settlement
      // lookup above and this read, and reporting that as a bad
      // reservation turns a successful settle into an intermittent error.
      const raced = await this.store.settledRecord(hold.id, tenantId);
      if (raced) return raced;
      throw new UsageError(`Hold ${hold.id} is not open`, 'badReservation');
    }
    // Checked against the TRUSTED identity, not against the hold's own
    // field: comparing two values the caller supplied proves nothing.
    if (canonical.tenantId !== tenantId) {
      throw new UsageError(`Hold ${hold.id} belongs to a different tenant`, 'badReservation');
    }
    // Priced from the snapshot taken when the budget was granted, so a
    // rate change or a renamed model between reserve and settle cannot
    // rewrite what was quoted.
    const rate = canonical.rate;

    // Token counts are validated whether or not the provider supplied an
    // authoritative cost. Skipping this when a cost is given writes NaN or
    // negative counts into the durable record, and every later breakdown
    // and counterfactual then reads or throws on garbage.
    const tokens = {
      input: requireTokenCount(actual.tokens.input, 'input'),
      output: requireTokenCount(actual.tokens.output, 'output'),
      cachedInput: requireTokenCount(actual.tokens.cachedInput, 'cachedInput'),
    };
    if (tokens.cachedInput > tokens.input) {
      throw new UsageError('cachedInput cannot exceed input', 'badReservation');
    }

    // Validate BEFORE touching the hold: a throw after releasing it would
    // lose the hold and the record together.
    const cost = actual.costNanocents ?? costNanocents(rate, tokens);
    if (!Number.isSafeInteger(cost) || cost < 0) {
      throw new UsageError('Settled cost must be a non-negative safe integer', 'badReservation');
    }

    // The store makes the record durable and drops the hold together, is
    // idempotent on the hold id so a retried settle does not double-bill,
    // and takes the tenant and model from its OWN copy of the hold.
    return this.store.settleHold(hold.id, tenantId, {
      provider: rate.provider,
      tokens,
      costNanocents: cost,
      ...(actual.workflow === undefined ? {} : { workflow: actual.workflow }),
      ...(actual.latencyMs === undefined ? {} : { latencyMs: actual.latencyMs }),
      at: this.now(),
    });
  }

  /**
   * Give back a hold for a call that never happened.
   *
   * Releasing an already-settled hold is a no-op rather than an error,
   * because the natural `finally` runs after both the happy path and the
   * failure — and a release that throws there would mask the original
   * error.
   */
  async release(tenantId: string, hold: Hold): Promise<boolean> {
    return this.store.releaseHold(hold.id, tenantId);
  }

  /**
   * Reserve, run, settle. The `finally` guarantees the hold is released
   * even when the call throws — a leaked hold permanently shrinks the
   * tenant's budget with no record of where it went.
   */
  async meter<T>(
    tenantId: string,
    call: CallEstimate,
    run: (ctx: RunContext) => Promise<{
      value: T;
      tokens: TokenCounts;
      latencyMs?: number;
      costNanocents?: number;
    }>,
    options: { workflow?: string } = {},
  ): Promise<{ value: T; record: UsageRecord }> {
    const hold = await this.acquire(tenantId, call);
    let settled = false;
    // Conservative: assume the request left unless the runner says it did
    // not. See RunContext.
    let dispatched = true;
    let dispatchedValue: unknown;
    let pending: PendingSettlement | undefined;
    let rawUsage: unknown;
    try {
      const result = await run({
        failedBeforeDispatch: () => {
          dispatched = false;
        },
      });
      // From here the money is definitely gone. A settle that fails must
      // NOT release the hold: releasing it restores budget for a call that
      // really happened, so the spend disappears from the books exactly
      // when the store is already degraded.
      dispatched = true;
      dispatchedValue = result.value;
      const actual = {
        tokens: result.tokens,
        ...(options.workflow === undefined ? {} : { workflow: options.workflow }),
        ...(result.latencyMs === undefined ? {} : { latencyMs: result.latencyMs }),
        ...(result.costNanocents === undefined ? {} : { costNanocents: result.costNanocents }),
      };
      // Captured BEFORE validation, so a provider response with malformed
      // counts still produces something an operator can correct and
      // reconcile from rather than stranding the budget.
      rawUsage = actual;
      const draft = this.draftFor(hold, actual);
      // Write-ahead, so reconciliation reads trusted state rather than a
      // payload that travelled through a queue. Its failure is RECORDED
      // rather than swallowed: if it did not land and settlement then
      // fails too, the provider's authoritative cost exists nowhere
      // trustworthy and reconciliation must not quietly invent one.
      const attemptDurable = await this.store
        .recordAttempt(hold.id, tenantId, draft)
        .then(() => true)
        .catch(() => false);
      pending = { holdId: hold.id, tenantId, draft, attemptDurable };
      const record = await this.settle(tenantId, hold, actual);
      settled = true;
      return { value: result.value, record };
    } catch (error) {
      // Only released when the failure is KNOWN to precede dispatch. A
      // client timeout is ambiguous: the provider may have served and
      // billed the request before the response was lost, so the hold is
      // retained for reconciliation rather than handed back to be spent
      // a second time — and its id travels with the error so it can be.
      if (!settled && dispatched) {
        // A store can commit the settlement and then fail to answer. The
        // record exists, the hold is gone, and reporting it as unrecorded
        // would send the caller off to repeat a provider call that was
        // already made and already billed.
        const committed = await this.store
          .settledRecord(hold.id, tenantId)
          .catch(() => undefined);
        if (committed) return { value: dispatchedValue as T, record: committed };
        throw new DispatchedCallError(hold.id, tenantId, error, pending, rawUsage);
      }
      if (!settled) {
        try {
          // The hold is already marked dispatched, so discarding it is the
          // audited operation — the runner has explicitly asserted that
          // nothing was sent.
          await this.store.abandonHold(
            hold.id,
            tenantId,
            'runner asserted the request was never dispatched',
          );
        } catch (releaseError) {
          // A throwing release would otherwise REPLACE the original
          // failure, and the hold stays open with neither cause recorded —
          // during exactly the store degradation that needs both.
          throw new ReleaseFailedError(hold.id, tenantId, error, releaseError);
        }
      }
      throw error;
    }
  }

  /**
   * Holds still open — the reconciliation queue.
   *
   * Defaults to every period, not the current one: a hold retained on 31
   * March would otherwise disappear from the queue at midnight and its
   * unrecorded provider spend would never be found.
   */
  async openHolds(tenantId: string, options: { currentPeriodOnly?: boolean } = {}): Promise<Hold[]> {
    if (!options.currentPeriodOnly) return this.store.listOpenHolds(tenantId);
    const { start, end } = this.period();
    return this.store.listOpenHolds(tenantId, { from: start, to: end });
  }

  /** Spend broken down by model, for the current billing period. */
  async breakdown(tenantId: string): Promise<
    Array<{ model: string; provider: string; calls: number; tokens: number; costNanocents: number }>
  > {
    const { start, end } = this.period();
    const records = await this.store.list(tenantId, start, end);
    const byModel = new Map<
      string,
      { provider: string; calls: number; tokens: number; costNanocents: number }
    >();
    for (const record of records) {
      const entry = byModel.get(record.model) ?? {
        provider: record.provider,
        calls: 0,
        tokens: 0,
        costNanocents: 0,
      };
      entry.calls++;
      entry.tokens = addExact(entry.tokens, record.tokens.input + record.tokens.output);
      entry.costNanocents = addExact(entry.costNanocents, record.costNanocents);
      byModel.set(record.model, entry);
    }
    return [...byModel.entries()]
      .map(([model, entry]) => ({ model, ...entry }))
      .sort((a, b) => b.costNanocents - a.costNanocents || a.model.localeCompare(b.model));
  }

  /**
   * What the same traffic would have cost on one model throughout.
   *
   * This is the number that makes routing legible: "we spent $2.14" means
   * nothing without "and the flagship would have cost $47.80".
   */
  async counterfactual(tenantId: string, model: string): Promise<number> {
    const rate = this.rateFor(model);
    const { start, end } = this.period();
    const records = await this.store.list(tenantId, start, end);
    return records.reduce(
      (sum, record) =>
        addExact(
          sum,
          costNanocents(rate, {
            input: record.tokens.input,
            output: record.tokens.output,
            cachedInput: record.tokens.cachedInput,
          }),
        ),
      0,
    );
  }
}

export { PricingError };
