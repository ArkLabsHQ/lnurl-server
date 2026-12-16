import type { Db } from "./db/connection.js";
import { ArkAddress, type Outpoint } from "@arkade-os/sdk";
import type { QuotedAmount } from "./quote-provider.js";
import { ARKADE_ASSET_OPTION_PREFIX } from "./arkade-assets.js";
import type { OnchainDepositTerms } from "./covenant/onchain-deposit.js";

const destinationKey = (destination: string): string => {
  try { return Buffer.from(ArkAddress.decode(destination).pkScript).toString("hex"); }
  catch { return destination.toLowerCase(); }
};

const encodeOutpoint = (outpoint: Outpoint | null): string | null => {
  if (!outpoint) return null;
  if (!/^[0-9a-f]{64}$/.test(outpoint.txid) || !Number.isInteger(outpoint.vout) || outpoint.vout < 0 || outpoint.vout > 0xffffffff) {
    throw new Error("invalid covenant outpoint");
  }
  return JSON.stringify({ txid: outpoint.txid, vout: outpoint.vout });
};

/** A record of one invoice handed to a payer, tracking LUD-21 settlement state. */
export interface SettlementRecord {
  /** bolt11 payment hash (hex) — the verify URL key. */
  paymentHash: string;
  /** The bolt11 handed to the payer. */
  pr: string;
  /** Session that issued the invoice (only that session may report settlement). */
  sessionId: string;
  settled: boolean;
  /** For relay invoices, revealed only once settled. For offline swaps the server
   *  holds it from creation, but the verify route still gates exposure on `settled`. */
  preimage: string | null;
  /** RFQ id of a server-created offline-receive swap; null for relay invoices. */
  swapId: string | null;
  /** LUD-XX payment rail. "lightning" (BOLT11) is the default; e.g. "arkade" for a direct destination. */
  paymentOption: string;
  /** Non-`pr` destination (e.g. an Arkade address) for a destination-based option; null for lightning. */
  paymentDestination: string | null;
  /** Method-specific settlement reference (e.g. a txid) once the service observes it; null until then. */
  paymentReference: string | null;
  /** The Arkade txid that credited the user's OWN address — not always the one
   *  observed. @see markPaidOut */
  payoutReference: string | null;
  covenantOutpoint?: Outpoint | null;
  /** The agreed amount. Recorded so a future Arkade watcher can correlate the observed
   *  payment against it — without it an under-payment would flip settled just the same. */
  amountMsat: number | null;
  arkadeAssetAmount?: string;
  /** The deposit an onchain payment boards from, into `covenantScript`. */
  onchainDeposit?: OnchainDepositTerms;
  /** Set on destination records with a per-payment covenant address; null for the
   *  static-address shape and for lightning. @see covenant/destination.ts */
  covenantScript: string | null;
  /** What the payer asked to pay in a LUD-XX unit, when the callback was quoted. */
  quote: QuotedAmount | null;
  /** The payer's LUD-12 comment, when they sent one. */
  comment: string | null;
  addressId: number | null;
  createdAt: number;
  settledAt: number | null;
  /** The last write to the record: the owner's payments sync pages on it. */
  updatedAt: number;
  /** Unix ms the payer was told to pay by (a BOLT11's expiry, a token quote's), when the rail states one. */
  expiresAt: number | null;
}

export function arkadeAssetReceiptTerms(record: SettlementRecord): { assetId: string; assetAmount: string } | undefined {
  if (!record.arkadeAssetAmount || !record.paymentOption.startsWith(ARKADE_ASSET_OPTION_PREFIX)) return undefined;
  return { assetId: record.paymentOption.slice(ARKADE_ASSET_OPTION_PREFIX.length), assetAmount: record.arkadeAssetAmount };
}

/** A pending offline-receive swap awaiting solver settlement, for the poller. */
export interface PendingSwap {
  swapId: string;
  paymentHash: string;
  preimage: string;
}

/** A pending destination-rail record awaiting an observed Arkade payment, for the watcher. */
export interface PendingDestination {
  /** The opaque verify id (destination records are not keyed by a real payment hash). */
  paymentHash: string;
  paymentDestination: string;
  amountMsat: number;
  createdAt: number;
  /** The LUD-XX rail this record was quoted on. Not every non-lightning rail is
   *  watched the same way — an onchain destination is a Bitcoin address no
   *  Arkade watcher can decode, let alone settle. */
  paymentOption: string;
  /** hex pkScript of this record's own destination. Present makes attribution exact:
   *  a VTXO there belongs to this record and to no other. */
  covenantScript: string | null;
  /** Boarding fee an onchain deposit may lose on its way to `covenantScript`; the receiver bears it. */
  feeAllowanceMsat?: number;
}

/** A lapsed covenant destination, and the next page's keyset: `covenantScript` is
 *  uniquely indexed, so the pair is a total order. */
export interface LapsedCovenant {
  covenantScript: string;
  createdAt: number;
}

/** What `create` accepts. Covenant fields arrive together or not at all. */
export interface NewSettlement {
  paymentHash: string;
  pr: string;
  sessionId: string;
  preimage?: string;
  swapId?: string;
  paymentOption?: string;
  paymentDestination?: string;
  amountMsat?: number;
  arkadeAssetAmount?: string;
  covenantScript?: string;
  onchainDeposit?: OnchainDepositTerms;
  quote?: QuotedAmount;
  comment?: string;
  addressId?: number;
  expiresAt?: number;
}

export interface SettlementStore {
  setCovenantOutpoint(paymentHash: string, outpoint: Outpoint, expected: Outpoint | null): boolean;
  markArkadeAssetFunded(paymentHash: string, funding: Outpoint, fundedAt: number): boolean;
  markArkadeAssetPaidOut(paymentHash: string, funding: Outpoint, payoutTxid: string): boolean;
  /** Record a new invoice. Idempotent: a repeated paymentHash is ignored (never resets settled).
   *  Offline swaps pass `preimage` + `swapId` up front (held privately until settled). */
  create(rec: NewSettlement): void;
  /** Mark an invoice settled with its preimage. Returns false if the hash is unknown. */
  markSettled(paymentHash: string, preimage: string): boolean;
  /** Mark a destination record settled from an observed payment — reference is the
   *  method-specific proof (the Arkade txid), never a preimage. */
  markObserved(paymentHash: string, reference: string): boolean;
  /** Record the covenant sweep, or the claim on an offline swap. First writer
   *  wins, so a repeated sweep pass cannot rewrite it. */
  markPaidOut(paymentHash: string, reference: string): boolean;
  /** Any record with this script, settled or not — the sweep runs after settlement,
   *  so the watcher's pending-only lookup cannot serve it. */
  findByCovenantScript(script: string): SettlementRecord | undefined;
  /** Covenant destinations still owed work, read by the sweeper, the catch-up and
   *  retirement: unswept, and either settled or still inside the attribution window.
   *  Settled outlives the window because money that arrived must always be swept; unpaid
   *  does not, since sweeping past it moves funds `verify` still reports as unpaid —
   *  {@link listLapsedCovenantScripts} is where those go for a bounded tail. */
  listActiveCovenantScripts(): string[];
  /** One page of the tail past {@link listActiveCovenantScripts}: never-paid covenant
   *  destinations created in `(now - watch - tailMs, now - watch]`, ordered by
   *  `(createdAt, covenantScript)` and bounded by `limit` in the query itself. Disjoint
   *  from the active set. Pass the last row back as `after` for the next page. */
  listLapsedCovenantScripts(tailMs: number, opts: { limit: number; after?: LapsedCovenant }): LapsedCovenant[];
  /** Fetch a record, or undefined if unknown or expired. */
  get(paymentHash: string): SettlementRecord | undefined;
  /** Unsettled offline swaps (have a swapId) for the settlement poller. */
  listPendingSwaps(): PendingSwap[];
  /** Unsettled static-address arkade records with an amount: the arkade watcher's whole
   *  set. A covenant destination is found by its script instead. */
  listPendingDestinations(): PendingDestination[];
  /** One pending record by its covenant script — the covenant rail's attribution
   *  key, uniquely indexed. The covenant watcher has a script in hand for every
   *  contract and every event, so scanning the whole pending set to find its
   *  record made a catch-up pass cost contracts x open payments. */
  pendingByCovenantScript(script: string): PendingDestination | undefined;
  /** Whether a reference already settled a record, optionally scoped to an output script. */
  isReferenceUsed(reference: string, destinationScript?: string): boolean;
  /** Newest-first audit view for the admin API (no TTL filter — history, not polling).
   *  Filters are pushed into the query so a filtered page isn't silently truncated.
   *  `expired` narrows to unsettled records that are (true) or are not (false) `isExpired`. */
  listRecent(limit: number, opts?: { settled?: boolean; option?: string; expired?: boolean }): SettlementRecord[];
  /** Unsettled, and past the deadline the payer was given or the window the server honours it.
   *  A label only: `get` keeps a record until its window ends, so workers and verify still see it. */
  isExpired(r: SettlementRecord): boolean;
  /** A record still on file that `isExpired` calls expired. Verify asks only once `get` has missed. */
  lapsed(paymentHash: string): boolean;
  listByAddress(addressId: number, limit: number, opts?: { since?: number }): SettlementRecord[];
}

/** A stored quote, or null for one that is absent or not the shape this server writes. */
function quoteOf(raw: string | null): QuotedAmount | null {
  if (!raw) return null;
  try {
    const q = JSON.parse(raw) as Partial<QuotedAmount>;
    const ok = typeof q.amount === "string" && /^\d+$/.test(q.amount) && typeof q.unit === "string" && Number.isInteger(q.decimals) && q.decimals! >= 0;
    return ok ? { amount: q.amount!, unit: q.unit!, decimals: q.decimals! } : null;
  } catch {
    return null;
  }
}

const hasAssetFunding = (r: SettlementRecord): boolean => Boolean(r.arkadeAssetAmount && r.covenantOutpoint);
/** Money arrived at its covenant and no sweep is recorded: expiry must never reclaim it. */
const owesSweep = (r: SettlementRecord): boolean => Boolean(r.covenantScript && (r.settled || hasAssetFunding(r)) && !r.payoutReference);

/** The preimage public `verify`/`verifyBatch` may publish — proof the receive arrived. A swap
 *  needs an observed payout behind it: P is what pays the solver reporting it settled. */
export const revealedPreimage = (r: SettlementRecord): string | null =>
  r.settled && (r.swapId === null || r.payoutReference !== null) ? r.preimage : null;

/** The planner matches a partial index by spelling, so this is written as idx_settlements_unsettled_created is, and
 *  as a literal (a bound `?` reads as a scan in EXPLAIN). The worker reads say `= 0`, so they keep their own indexes. */
const UNSETTLED = "settled < 1";

/** A bolt11 invoice is dead at the verify TTL; a destination stays payable until the watch window closes. */
const lifetimeOf = (option: string | null | undefined, ttlMs: number, watchMs: number): number =>
  option && option !== "lightning" ? watchMs : ttlMs;

const expiredAt = (r: SettlementRecord, now: number, ttlMs: number, watchMs: number): boolean =>
  !r.settled && (now - r.createdAt >= lifetimeOf(r.paymentOption, ttlMs, watchMs) || (r.expiresAt !== null && now >= r.expiresAt));

/** In-memory store used in library / no-DB mode. Expiry hides on read; an
 *  opportunistic sweep on create keeps the map bounded under create-only traffic. */
export class MemorySettlementStore implements SettlementStore {
  private map = new Map<string, SettlementRecord>();
  private calls = 0;

  constructor(
    private ttlMs: number,
    private now: () => number = () => Date.now(),
    private destinationWatchMs: number = ttlMs,
  ) {}

  create(rec: NewSettlement): void {
    if (++this.calls % 1000 === 0) this.sweep();
    if (rec.arkadeAssetAmount && (this.map.has(rec.paymentHash) || (rec.covenantScript && this.findByCovenantScript(rec.covenantScript)))) {
      throw new Error("Arkade asset receipt destination is already in use");
    }
    if (this.map.has(rec.paymentHash)) return;
    const at = this.now();
    this.map.set(rec.paymentHash, {
      paymentHash: rec.paymentHash,
      pr: rec.pr,
      sessionId: rec.sessionId,
      settled: false,
      preimage: rec.preimage ?? null,
      swapId: rec.swapId ?? null,
      paymentOption: rec.paymentOption ?? "lightning",
      paymentDestination: rec.paymentDestination ?? null,
      paymentReference: null,
      payoutReference: null,
      amountMsat: rec.amountMsat ?? null,
      ...(rec.arkadeAssetAmount ? { arkadeAssetAmount: rec.arkadeAssetAmount } : {}),
      covenantScript: rec.covenantScript ?? null,
      ...(rec.onchainDeposit ? { onchainDeposit: rec.onchainDeposit } : {}),
      quote: rec.quote ?? null,
      comment: rec.comment ?? null,
      addressId: rec.addressId ?? null,
      createdAt: at,
      settledAt: null,
      updatedAt: at,
      expiresAt: rec.expiresAt ?? null,
    });
  }

  markSettled(paymentHash: string, preimage: string): boolean {
    const r = this.get(paymentHash);
    if (!r || r.settled || r.arkadeAssetAmount) return false;
    r.settled = true;
    r.preimage = preimage;
    r.settledAt = this.now();
    r.updatedAt = r.settledAt;
    return true;
  }

  get(paymentHash: string): SettlementRecord | undefined {
    const r = this.map.get(paymentHash);
    if (!r) return undefined;
    // Same rule as the DB store: hidden past its window, never deleted by a read.
    return !hasAssetFunding(r) && this.now() - r.createdAt >= lifetimeOf(r.paymentOption, this.ttlMs, this.destinationWatchMs) ? undefined : r;
  }

  listPendingSwaps(): PendingSwap[] {
    const out: PendingSwap[] = [];
    const t = this.now();
    for (const r of this.map.values()) {
      // Past-TTL records stop being polled — their invoices expired long ago.
      if (t - r.createdAt >= this.ttlMs) continue;
      if (r.swapId && !r.settled && r.preimage) {
        out.push({ swapId: r.swapId, paymentHash: r.paymentHash, preimage: r.preimage });
      }
    }
    return out;
  }

  listPendingDestinations(): PendingDestination[] {
    const out: PendingDestination[] = [];
    const t = this.now();
    for (const r of this.map.values()) {
      // destinationWatchMs, not ttlMs: a hold invoice really does expire, so
      // dropping it is safe. A destination stays payable forever and the
      // callback advertises no expiry, so giving up on it means a payment that
      // does arrive is never observed, never swept, and never reaches its
      // owner's history.
      if (t - r.createdAt >= this.destinationWatchMs) continue;
      if (r.paymentOption !== "arkade" || r.covenantScript !== null) continue;
      const pending = this.asPendingDestination(r);
      if (pending) out.push(pending);
    }
    return out;
  }

  /** The watcher's view of a record, or undefined when it is not one it can act
   *  on. amountMsat missing → an observed payment can never be amount-checked,
   *  so skip rather than flip on any payment. Option missing == lightning. */
  private asPendingDestination(r: SettlementRecord): PendingDestination | undefined {
    if (this.now() - r.createdAt >= this.destinationWatchMs) return undefined;
    if (r.paymentOption == null || r.paymentOption === "lightning") return undefined;
    if (r.settled || !r.paymentDestination || r.amountMsat == null) return undefined;
    return {
      paymentHash: r.paymentHash,
      paymentDestination: r.paymentDestination,
      amountMsat: r.amountMsat,
      createdAt: r.createdAt,
      paymentOption: r.paymentOption,
      covenantScript: r.covenantScript,
      ...(r.onchainDeposit ? { feeAllowanceMsat: r.onchainDeposit.maxFee * 1000 } : {}),
    };
  }

  pendingByCovenantScript(script: string): PendingDestination | undefined {
    // Walks the map rather than building the whole pending list first: the
    // watcher asks once per contract, and materialising every open payment each
    // time is the cost this method exists to remove.
    for (const r of this.map.values()) {
      if (r.covenantScript !== script) continue;
      return this.asPendingDestination(r);
    }
    return undefined;
  }

  markObserved(paymentHash: string, reference: string): boolean {
    const r = this.get(paymentHash);
    if (!r || r.settled || r.arkadeAssetAmount) return false;
    r.settled = true;
    r.paymentReference = reference;
    // Derived from the record, so no caller can pass the wrong answer in.
    if (!r.covenantScript) r.payoutReference = reference;
    r.settledAt = this.now();
    r.updatedAt = r.settledAt;
    return true;
  }

  markPaidOut(paymentHash: string, reference: string): boolean {
    // Straight from the map, matching the DB store's unwindowed UPDATE: through `get` a
    // sweep landing after the window was dropped, leaving the record active for good.
    const r = this.map.get(paymentHash);
    if (!r || r.payoutReference || r.arkadeAssetAmount) return false;
    r.payoutReference = reference;
    r.updatedAt = this.now();
    return true;
  }

  markArkadeAssetFunded(paymentHash: string, funding: Outpoint, fundedAt: number): boolean {
    const row = this.map.get(paymentHash);
    if (!row?.arkadeAssetAmount || row.covenantOutpoint || !row.expiresAt || fundedAt > row.expiresAt) return false;
    encodeOutpoint(funding);
    row.covenantOutpoint = { ...funding };
    row.updatedAt = this.now();
    return true;
  }

  markArkadeAssetPaidOut(paymentHash: string, funding: Outpoint, payoutTxid: string): boolean {
    const row = this.map.get(paymentHash);
    if (!row || !hasAssetFunding(row) || row.settled) return false;
    encodeOutpoint(funding);
    row.covenantOutpoint = { ...funding };
    row.paymentReference = funding.txid;
    row.payoutReference = payoutTxid;
    row.settled = true;
    row.settledAt = this.now();
    row.updatedAt = row.settledAt;
    return true;
  }

  setCovenantOutpoint(paymentHash: string, outpoint: Outpoint, expected: Outpoint | null): boolean {
    const row = this.map.get(paymentHash);
    if (!row?.settled || !row.covenantScript || row.payoutReference || encodeOutpoint(row.covenantOutpoint ?? null) !== encodeOutpoint(expected)) return false;
    row.covenantOutpoint = { ...outpoint };
    row.updatedAt = this.now();
    return true;
  }

  findByCovenantScript(script: string): SettlementRecord | undefined {
    for (const r of this.map.values()) if (r.covenantScript === script) return r;
    return undefined;
  }

  listActiveCovenantScripts(): string[] {
    // Walks the map, not `get`, which expires a settled record whose money is still there.
    const now = this.now();
    const horizon = now - this.destinationWatchMs;
    const out: string[] = [];
    for (const r of this.map.values()) {
      if (!r.covenantScript) continue;
      if (r.payoutReference) {
        if (r.arkadeAssetAmount && r.expiresAt !== null && r.expiresAt > now) out.push(r.covenantScript);
        continue;
      }
      if (r.settled || hasAssetFunding(r) || r.createdAt > horizon) out.push(r.covenantScript);
    }
    return out;
  }

  listLapsedCovenantScripts(tailMs: number, opts: { limit: number; after?: LapsedCovenant }): LapsedCovenant[] {
    if (tailMs <= 0 || opts.limit <= 0) return [];
    const horizon = this.now() - this.destinationWatchMs;
    const out: LapsedCovenant[] = [];
    for (const r of this.map.values()) {
      if (!r.covenantScript || r.payoutReference || r.settled || hasAssetFunding(r)) continue;
      if (r.createdAt > horizon || r.createdAt <= horizon - tailMs) continue;
      out.push({ covenantScript: r.covenantScript, createdAt: r.createdAt });
    }
    const after = opts.after;
    return out
      .sort((a, b) => a.createdAt - b.createdAt || (a.covenantScript < b.covenantScript ? -1 : 1))
      .filter((r) => after === undefined || r.createdAt > after.createdAt ||
        (r.createdAt === after.createdAt && r.covenantScript > after.covenantScript))
      .slice(0, opts.limit);
  }

  isReferenceUsed(reference: string, destinationScript?: string): boolean {
    for (const r of this.map.values()) {
      if (r.paymentReference === reference && (destinationScript === undefined || (r.paymentDestination !== null && destinationKey(r.paymentDestination) === destinationScript))) return true;
    }
    return false;
  }

  listByAddress(addressId: number, limit: number, opts?: { since?: number }): SettlementRecord[] {
    return [...this.map.values()]
      .filter((r) => r.addressId === addressId && (opts?.since === undefined || r.updatedAt >= opts.since))
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.paymentHash < b.paymentHash ? -1 : 1))
      .slice(0, limit);
  }

  listRecent(limit: number, opts?: { settled?: boolean; option?: string; expired?: boolean }): SettlementRecord[] {
    return [...this.map.values()]
      .filter((r) => (opts?.settled === undefined || r.settled === opts.settled) && (opts?.option === undefined || r.paymentOption === opts.option))
      .filter((r) => opts?.expired === undefined || (!r.settled && this.isExpired(r) === opts.expired))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  isExpired(r: SettlementRecord): boolean {
    return expiredAt(r, this.now(), this.ttlMs, this.destinationWatchMs);
  }

  lapsed(paymentHash: string): boolean {
    const r = this.map.get(paymentHash);
    return r !== undefined && this.isExpired(r);
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, r] of this.map) {
      if (t - r.createdAt >= this.ttlMs && (r.addressId === null || r.addressId === undefined) && !owesSweep(r)) this.map.delete(k);
    }
  }
}

interface SettlementRow {
  payment_hash: string;
  pr: string;
  session_id: string;
  settled: number;
  preimage: string | null;
  swap_id: string | null;
  payment_option: string | null;
  payment_destination: string | null;
  payment_reference: string | null;
  payout_reference: string | null;
  covenant_outpoint: string | null;
  amount_msat: number | null;
  arkade_asset_amount: string | null;
  covenant_script: string | null;
  onchain_deposit: string | null;
  quote_json: string | null;
  comment: string | null;
  address_id: number | null;
  created_at: number;
  settled_at: number | null;
  updated_at: number | null;
  expires_at: number | null;
}

/** SQLite-backed store (migration 003). Survives restart and outlives the SSE
 *  session — a payer may poll `verify` after the wallet disconnects. Expiry is
 *  lazy on read. */
export class DbSettlementStore implements SettlementStore {
  constructor(
    private db: Db,
    private ttlMs: number,
    private now: () => number = () => Date.now(),
    private destinationWatchMs: number = ttlMs,
  ) {}

  create(rec: NewSettlement): void {
    const at = this.now();
    const info = this.db
      .prepare(
        "INSERT OR IGNORE INTO settlements (payment_hash, pr, session_id, settled, preimage, swap_id, payment_option, payment_destination, amount_msat, arkade_asset_amount, covenant_script, onchain_deposit, quote_json, comment, address_id, created_at, settled_at, updated_at, expires_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
      )
      .run(
        rec.paymentHash,
        rec.pr,
        rec.sessionId,
        rec.preimage ?? null,
        rec.swapId ?? null,
        rec.paymentOption ?? "lightning",
        rec.paymentDestination ?? null,
        rec.amountMsat ?? null,
        rec.arkadeAssetAmount ?? null,
        rec.covenantScript ?? null,
        rec.onchainDeposit ? JSON.stringify(rec.onchainDeposit) : null,
        rec.quote ? JSON.stringify(rec.quote) : null,
        rec.comment ?? null,
        rec.addressId ?? null,
        at,
        at,
        rec.expiresAt ?? null,
      );
    // A paymentHash collision on the offline path would leave `verify` polling the
    // OLD record while the payer got the NEW invoice — cryptographically negligible,
    // but loud if it ever happens.
    if (info.changes === 0 && rec.swapId) {
      console.warn(`settlements: insert ignored for existing paymentHash ${rec.paymentHash} (offline swap ${rec.swapId})`);
    }
    // OR IGNORE swallows the unique index, and an ignored insert would hand a payer
    // an address whose record does not exist.
    if (info.changes === 0 && rec.covenantScript) {
      throw new Error(`settlements: covenant script ${rec.covenantScript} is already in use`);
    }
  }

  markSettled(paymentHash: string, preimage: string): boolean {
    // `created_at >` keeps this in step with `get`, which treats an expired
    // record as absent — settling one nothing can read afterwards is a lie.
    const at = this.now();
    const info = this.db
      .prepare(
        "UPDATE settlements SET settled = 1, preimage = ?, settled_at = ?, updated_at = ? WHERE payment_hash = ? AND settled = 0 AND arkade_asset_amount IS NULL AND created_at > ?",
      )
      .run(preimage, at, at, paymentHash, at - this.ttlMs);
    return info.changes > 0;
  }

  get(paymentHash: string): SettlementRecord | undefined {
    const row = this.db.prepare("SELECT * FROM settlements WHERE payment_hash = ?").get(paymentHash) as unknown as
      | SettlementRow
      | undefined;
    if (!row) return undefined;
    // A record stays readable for as long as the server will still honour it.
    // A bolt11 invoice is dead at the verify TTL; a destination is live until
    // the watch window closes, and telling a payer "unknown" about a payment
    // the watcher would still settle is the wrong answer.
    // Expiry only hides it: a delete here let any payer's verify poll erase a record.
    if (!(row.arkade_asset_amount && row.covenant_outpoint) && this.now() - row.created_at >= lifetimeOf(row.payment_option, this.ttlMs, this.destinationWatchMs)) return undefined;
    return this.toRecord(row);
  }

  private toRecord(row: SettlementRow): SettlementRecord {
    return {
      paymentHash: row.payment_hash,
      pr: row.pr,
      sessionId: row.session_id,
      settled: !!row.settled,
      preimage: row.preimage ?? null,
      swapId: row.swap_id ?? null,
      paymentOption: row.payment_option ?? "lightning",
      paymentDestination: row.payment_destination ?? null,
      paymentReference: row.payment_reference ?? null,
      payoutReference: row.payout_reference ?? null,
      covenantOutpoint: row.covenant_outpoint ? JSON.parse(row.covenant_outpoint) as Outpoint : null,
      amountMsat: row.amount_msat ?? null,
      ...(row.arkade_asset_amount ? { arkadeAssetAmount: row.arkade_asset_amount } : {}),
      covenantScript: row.covenant_script ?? null,
      ...(row.onchain_deposit ? { onchainDeposit: JSON.parse(row.onchain_deposit) as OnchainDepositTerms } : {}),
      quote: quoteOf(row.quote_json),
      comment: row.comment ?? null,
      addressId: row.address_id ?? null,
      createdAt: row.created_at,
      settledAt: row.settled_at ?? null,
      // NULL on a row an older build wrote after migration 16 ran.
      updatedAt: row.updated_at ?? row.created_at,
      expiresAt: row.expires_at ?? null,
    };
  }

  listPendingSwaps(): PendingSwap[] {
    const rows = this.db
      .prepare(
        // Past-TTL records stop being polled — their invoices expired long ago.
        "SELECT payment_hash, preimage, swap_id FROM settlements WHERE swap_id IS NOT NULL AND settled = 0 AND preimage IS NOT NULL AND created_at > ?",
      )
      .all(this.now() - this.ttlMs) as unknown as { payment_hash: string; preimage: string; swap_id: string }[];
    return rows.map((r) => ({ swapId: r.swap_id, paymentHash: r.payment_hash, preimage: r.preimage }));
  }

  listPendingDestinations(): PendingDestination[] {
    const rows = this.db
      .prepare(
        "SELECT payment_hash, payment_destination, amount_msat, created_at, payment_option, covenant_script FROM settlements WHERE settled = 0 AND payment_option = 'arkade' AND covenant_script IS NULL AND payment_destination IS NOT NULL AND amount_msat IS NOT NULL AND created_at > ?",
      )
      // See the memory store: a destination outlives the verify TTL because it
      // stays payable and nothing tells the payer otherwise.
      .all(this.now() - this.destinationWatchMs) as unknown as {
      payment_hash: string;
      payment_destination: string;
      amount_msat: number;
      created_at: number;
      payment_option: string;
      covenant_script: string | null;
    }[];
    return rows.map((r) => ({
      paymentHash: r.payment_hash,
      paymentDestination: r.payment_destination,
      amountMsat: r.amount_msat,
      createdAt: r.created_at,
      paymentOption: r.payment_option,
      covenantScript: r.covenant_script,
    }));
  }

  pendingByCovenantScript(script: string): PendingDestination | undefined {
    // Served by uq_settlements_covenant_script; the remaining predicates filter
    // the single row it can return rather than driving the scan.
    const row = this.db
      .prepare(
        "SELECT payment_hash, payment_destination, amount_msat, created_at, payment_option, covenant_script, onchain_deposit FROM settlements WHERE covenant_script = ? AND settled = 0 AND payment_option IS NOT NULL AND payment_option != 'lightning' AND payment_destination IS NOT NULL AND amount_msat IS NOT NULL AND created_at > ?",
      )
      .get(script, this.now() - this.destinationWatchMs) as unknown as
      | { payment_hash: string; payment_destination: string; amount_msat: number; created_at: number; payment_option: string; covenant_script: string | null; onchain_deposit: string | null }
      | undefined;
    if (!row) return undefined;
    return {
      paymentHash: row.payment_hash,
      paymentDestination: row.payment_destination,
      amountMsat: row.amount_msat,
      createdAt: row.created_at,
      paymentOption: row.payment_option,
      covenantScript: row.covenant_script,
      ...(row.onchain_deposit ? { feeAllowanceMsat: (JSON.parse(row.onchain_deposit) as OnchainDepositTerms).maxFee * 1000 } : {}),
    };
  }

  markObserved(paymentHash: string, reference: string): boolean {
    // Idempotent: a second observation must not overwrite the first's reference.
    const at = this.now();
    const info = this.db
      .prepare(
        // payout_reference only where the observed payment IS the credit.
        "UPDATE settlements SET settled = 1, payment_reference = ?, settled_at = ?, updated_at = ?," +
          " payout_reference = CASE WHEN covenant_script IS NULL THEN ? ELSE payout_reference END" +
          " WHERE payment_hash = ? AND settled = 0 AND arkade_asset_amount IS NULL AND created_at > ?",
      )
      // Both callers are destination watchers, so this tracks the watch window
      // rather than the verify TTL. Gating it on the shorter one meant the
      // watcher could find a late payment and then fail to record it, which
      // reads as "no payment" from every angle a caller can see.
      .run(reference, at, at, reference, paymentHash, at - this.destinationWatchMs);
    return info.changes > 0;
  }

  markPaidOut(paymentHash: string, reference: string): boolean {
    const info = this.db
      .prepare("UPDATE settlements SET payout_reference = ?, updated_at = ? WHERE payment_hash = ? AND payout_reference IS NULL AND arkade_asset_amount IS NULL")
      .run(reference, this.now(), paymentHash);
    return info.changes > 0;
  }

  markArkadeAssetFunded(paymentHash: string, funding: Outpoint, fundedAt: number): boolean {
    return this.db.prepare(
      "UPDATE settlements SET covenant_outpoint = ?, updated_at = ? WHERE payment_hash = ?" +
      " AND arkade_asset_amount IS NOT NULL AND covenant_outpoint IS NULL AND settled = 0 AND expires_at >= ?",
    ).run(encodeOutpoint(funding), this.now(), paymentHash, fundedAt).changes > 0;
  }

  markArkadeAssetPaidOut(paymentHash: string, funding: Outpoint, payoutTxid: string): boolean {
    const at = this.now();
    return this.db.prepare(
      "UPDATE settlements SET settled = 1, payment_reference = ?, payout_reference = ?, covenant_outpoint = ?, settled_at = ?, updated_at = ?" +
      " WHERE payment_hash = ? AND arkade_asset_amount IS NOT NULL AND covenant_outpoint IS NOT NULL AND settled = 0 AND payout_reference IS NULL",
    ).run(funding.txid, payoutTxid, encodeOutpoint(funding), at, at, paymentHash).changes > 0;
  }

  findByCovenantScript(script: string): SettlementRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM settlements WHERE covenant_script = ? LIMIT 1")
      .get(script) as unknown as SettlementRow | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  setCovenantOutpoint(paymentHash: string, outpoint: Outpoint, expected: Outpoint | null): boolean {
    return this.db.prepare(
      "UPDATE settlements SET covenant_outpoint = ?, updated_at = ? WHERE payment_hash = ?" +
      " AND settled = 1 AND covenant_script IS NOT NULL AND payout_reference IS NULL AND covenant_outpoint IS ?",
    ).run(encodeOutpoint(outpoint), this.now(), paymentHash, encodeOutpoint(expected)).changes > 0;
  }

  listActiveCovenantScripts(): string[] {
    // Separate reads keep each range on its partial index. The native scopes also
    // retain old funded receipts and watch paid destinations until their deadline.
    const scoped = "SELECT covenant_script FROM settlements WHERE covenant_script IS NOT NULL AND payout_reference IS NULL";
    const now = this.now();
    const horizon = now - this.destinationWatchMs;
    const settled = this.db.prepare(`${scoped} AND settled = 1`).all() as unknown as { covenant_script: string }[];
    const open = this.db
      .prepare(`${scoped} AND settled = 0 AND created_at > ?`)
      .all(horizon) as unknown as { covenant_script: string }[];
    const assetFunded = this.db.prepare(
      "SELECT covenant_script FROM settlements INDEXED BY idx_settlements_funded_arkade_assets" +
      " WHERE arkade_asset_amount IS NOT NULL AND covenant_outpoint IS NOT NULL AND payout_reference IS NULL AND created_at <= ?",
    ).all(horizon) as unknown as { covenant_script: string }[];
    const assetPaid = this.db.prepare(
      "SELECT covenant_script FROM settlements INDEXED BY idx_settlements_paid_arkade_assets" +
      " WHERE arkade_asset_amount IS NOT NULL AND payout_reference IS NOT NULL AND created_at > ? AND expires_at > ?",
    ).all(horizon, now) as unknown as { covenant_script: string }[];
    return [...settled, ...open, ...assetFunded, ...assetPaid].map((r) => r.covenant_script);
  }

  listLapsedCovenantScripts(tailMs: number, opts: { limit: number; after?: LapsedCovenant }): LapsedCovenant[] {
    if (tailMs <= 0 || opts.limit <= 0) return [];
    // `settled = 0` spelled as idx_settlements_active_covenants has it, LIMIT in the
    // query (the whole tail blocked the loop 216 ms at 200k rows), and the cursor
    // REPLACING the window's lower bound so it stays the single seek term on created_at
    // — as a row value it read as a filter and re-walked the range, 73 ms a page 100k in.
    const horizon = this.now() - this.destinationWatchMs;
    const after = opts.after;
    const rows = this.db
      .prepare(
        "SELECT covenant_script, created_at FROM settlements WHERE covenant_script IS NOT NULL" +
          " AND payout_reference IS NULL AND settled = 0" +
          " AND (arkade_asset_amount IS NULL OR covenant_outpoint IS NULL)" +
          (after
            ? " AND created_at >= ? AND created_at <= ? AND (created_at > ? OR covenant_script > ?)"
            : " AND created_at > ? AND created_at <= ?") +
          " ORDER BY created_at, covenant_script LIMIT ?",
      )
      .all(
        ...(after
          ? [after.createdAt, horizon, after.createdAt, after.covenantScript, opts.limit]
          : [horizon - tailMs, horizon, opts.limit]),
      ) as unknown as { covenant_script: string; created_at: number }[];
    return rows.map((r) => ({ covenantScript: r.covenant_script, createdAt: r.created_at }));
  }

  isReferenceUsed(reference: string, destinationScript?: string): boolean {
    if (destinationScript !== undefined) {
      const rows = this.db.prepare("SELECT payment_destination FROM settlements WHERE payment_reference = ?").all(reference) as { payment_destination: string | null }[];
      return rows.some((r) => r.payment_destination !== null && destinationKey(r.payment_destination) === destinationScript);
    }
    return Boolean(this.db.prepare("SELECT 1 FROM settlements WHERE payment_reference = ? LIMIT 1").get(reference));
  }

  listRecent(limit: number, opts?: { settled?: boolean; option?: string; expired?: boolean }): SettlementRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.settled !== undefined) where.push(opts.settled ? "settled = 1" : UNSETTLED);
    if (opts?.expired !== undefined) {
      const at = this.now();
      const ttlCut = at - this.ttlMs;
      const watchCut = at - this.destinationWatchMs;
      const cut = "CASE WHEN payment_option IS NULL OR payment_option = 'lightning' THEN ? ELSE ? END";
      if (opts.settled !== false) where.push(UNSETTLED);
      if (opts.expired) {
        where.push(`(created_at <= ${cut} OR expires_at <= ?)`);
        params.push(ttlCut, watchCut, at);
      } else {
        // The loosest window as a plain range, so the walk ends at the oldest record that can still be live.
        where.push("created_at > ?", `created_at > ${cut}`, "(expires_at IS NULL OR expires_at > ?)");
        params.push(Math.min(ttlCut, watchCut), ttlCut, watchCut, at);
      }
    }
    if (opts?.option !== undefined) {
      where.push("payment_option = ?");
      params.push(opts.option);
    }
    const rows = this.db
      .prepare(`SELECT * FROM settlements${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as SettlementRow[];
    return rows.map((row) => this.toRecord(row));
  }

  isExpired(r: SettlementRecord): boolean {
    return expiredAt(r, this.now(), this.ttlMs, this.destinationWatchMs);
  }

  lapsed(paymentHash: string): boolean {
    const row = this.db.prepare("SELECT * FROM settlements WHERE payment_hash = ?").get(paymentHash) as unknown as SettlementRow | undefined;
    return row !== undefined && this.isExpired(this.toRecord(row));
  }

  listByAddress(addressId: number, limit: number, opts?: { since?: number }): SettlementRecord[] {
    const where: string[] = ["address_id = ?"];
    const params: (string | number)[] = [addressId];
    if (opts?.since !== undefined) {
      where.push("updated_at >= ?");
      params.push(opts.since);
    }
    const rows = this.db
      .prepare(`SELECT * FROM settlements WHERE ${where.join(" AND ")} ORDER BY updated_at ASC, payment_hash ASC LIMIT ?`)
      .all(...params, limit) as unknown as SettlementRow[];
    return rows.map((row) => this.toRecord(row));
  }
}
