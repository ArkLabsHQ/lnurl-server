import { ArkAddress } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import type { Db } from "./db/connection.js";
import type { OfflineSwapRecovery } from "./services/offline-swaps.js";
import { MalformedRecordError } from "./errors.js";
import type { QuotedAmount } from "./quote-provider.js";

export interface AcceptedOfflineSwap {
  paymentHash: string;
  pr: string;
  sessionId: string;
  preimage: string;
  amountMsat: number;
  quote?: QuotedAmount;
  comment?: string;
  payerIdentifier?: string;
  /** Address earning this receive. Offline swaps always have one — the payer
   *  reached a LUD-16 address — so omitting it here is what would leave the
   *  one rail the receiver cannot witness unattributable. */
  addressId?: number;
  /** Unix ms the payer must pay by. */
  expiresAt?: number;
  recovery: OfflineSwapRecovery;
}

export interface PendingOfflineSwap {
  paymentHash: string;
  preimage: string;
  recovery: OfflineSwapRecovery;
}

interface PendingRow {
  payment_hash: string;
  preimage: string;
  rfq_id: string;
  solver_name: string;
  solver_pubkey: string;
  relays_json: string;
  recovery_version: number;
  recovery_json: string;
  lockup_address: string;
  expected_amount: number;
}

function isRelayUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === "ws:" || protocol === "wss:";
  } catch {
    return false;
  }
}

function recoveryOf(row: PendingRow): OfflineSwapRecovery {
  const relays = JSON.parse(row.relays_json) as unknown;
  const body = JSON.parse(row.recovery_json) as { script?: unknown };
  if (row.recovery_version !== 1 && row.recovery_version !== 2) {
    throw new MalformedRecordError(`unsupported offline swap recovery version ${row.recovery_version}`);
  }
  if (!Array.isArray(relays) || relays.length === 0 || !relays.every(isRelayUrl)) throw new MalformedRecordError("invalid offline swap relays");
  if (!body.script || typeof body.script !== "object" || Array.isArray(body.script)) throw new MalformedRecordError("invalid offline swap script recovery");
  if (!Object.values(body.script).every((value) => typeof value === "string")) throw new MalformedRecordError("invalid offline swap script parameter");
  return {
    version: row.recovery_version,
    solverName: row.solver_name,
    solverPubkey: row.solver_pubkey,
    relays,
    rfqId: row.rfq_id,
    lockupAddress: row.lockup_address,
    expectedAmount: row.expected_amount,
    script: body.script as Record<string, string>,
  };
}

/** The restart-recovery row for a corridor swap; the caller owns the transaction. */
export function insertOfflineSwap(db: Db, paymentHash: string, recovery: OfflineSwapRecovery, createdAt: number): void {
  db.prepare(
    "INSERT INTO offline_swaps (payment_hash, rfq_id, solver_name, solver_pubkey, relays_json, recovery_version, recovery_json, lockup_address, expected_amount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    paymentHash,
    recovery.rfqId,
    recovery.solverName,
    recovery.solverPubkey,
    JSON.stringify(recovery.relays),
    recovery.version,
    JSON.stringify({ script: recovery.script }),
    recovery.lockupAddress,
    recovery.expectedAmount,
    createdAt,
  );
}

export class OfflineSwapStore {
  constructor(private db: Db, private ttlMs: number, private now: () => number = Date.now) {}

  createAccepted(record: AcceptedOfflineSwap): void {
    const createdAt = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "INSERT INTO settlements (payment_hash, pr, session_id, settled, preimage, swap_id, payment_option, amount_msat, quote_json, comment, payer_identifier, address_id, created_at, updated_at, expires_at) VALUES (?, ?, ?, 0, ?, ?, 'lightning', ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(record.paymentHash, record.pr, record.sessionId, record.preimage, record.recovery.rfqId, record.amountMsat, record.quote ? JSON.stringify(record.quote) : null, record.comment ?? null, record.payerIdentifier ?? null, record.addressId ?? null, createdAt, createdAt, record.expiresAt ?? null);
      insertOfflineSwap(this.db, record.paymentHash, record.recovery, createdAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listPending(): PendingOfflineSwap[] {
    // Recovery shares the settlement TTL. Swaps that expire while this process
    // is down are intentionally not resumed on restart. `swap_id IS NOT NULL` drops no
    // row (it is written with the recovery row) but lets the pending-swap index serve this.
    const rows = this.db.prepare(
      `SELECT s.payment_hash, s.preimage, o.rfq_id, o.solver_name, o.solver_pubkey,
              o.relays_json, o.recovery_version, o.recovery_json, o.lockup_address, o.expected_amount
       FROM settlements s JOIN offline_swaps o ON o.payment_hash = s.payment_hash
       WHERE s.swap_id IS NOT NULL AND s.settled = 0 AND s.preimage IS NOT NULL AND s.created_at > ?`,
    ).all(this.now() - this.ttlMs) as unknown as PendingRow[];
    return rows.map((row) => ({ paymentHash: row.payment_hash, preimage: row.preimage, recovery: recoveryOf(row) }));
  }

  hasPendingLegacyClaims(): boolean {
    return this.db.prepare(
      `SELECT 1 FROM settlements s JOIN offline_swaps o ON o.payment_hash = s.payment_hash
       WHERE s.swap_id IS NOT NULL AND s.settled = 0 AND s.preimage IS NOT NULL AND s.created_at > ?
         AND o.recovery_version = 1 LIMIT 1`,
    ).get(this.now() - this.ttlMs) !== undefined;
  }

  /** Settled swaps inside {@link listPending}'s window that recorded no payout — a claim
   *  whose reply was lost settles the swap, and the pending read never returns to it. Driven
   *  from the recovery rows: no index keys a settled settlement by its window. */
  listUnrecordedPayouts(): PendingOfflineSwap[] {
    const rows = this.db.prepare(
      `SELECT s.payment_hash, s.preimage, o.rfq_id, o.solver_name, o.solver_pubkey,
              o.relays_json, o.recovery_version, o.recovery_json, o.lockup_address, o.expected_amount
       FROM offline_swaps o JOIN settlements s ON s.payment_hash = o.payment_hash
       WHERE s.settled = 1 AND s.payout_reference IS NULL AND s.preimage IS NOT NULL AND o.created_at > ?`,
    ).all(this.now() - this.ttlMs) as unknown as PendingRow[];
    return rows.map((row) => ({ paymentHash: row.payment_hash, preimage: row.preimage, recovery: recoveryOf(row) }));
  }

  solverUsage(): ReadonlyMap<string, number> {
    const rows = this.db.prepare(
      `SELECT lower(o.solver_pubkey) AS solver_pubkey, COUNT(*) AS uses
       FROM offline_swaps o JOIN settlements s ON s.payment_hash = o.payment_hash
       WHERE o.created_at > ? AND s.settled = 1 AND s.payout_reference <> ''
       GROUP BY lower(o.solver_pubkey)`,
    ).all(this.now() - this.ttlMs) as unknown as { solver_pubkey: string; uses: number }[];
    return new Map(rows.map((row) => [row.solver_pubkey, row.uses]));
  }

  /** Lockup pkScripts still worked: unsettled and inside {@link listPending}'s window, so
   *  retirement never outlives a claim attempt. `swap_id IS NOT NULL` is implied by the
   *  join, but stated so idx_settlements_pending_swaps_created serves the range. */
  listActiveLockupScripts(): string[] {
    const rows = this.db.prepare(
      `SELECT o.lockup_address
       FROM settlements s JOIN offline_swaps o ON o.payment_hash = s.payment_hash
       WHERE s.swap_id IS NOT NULL AND s.settled = 0 AND s.preimage IS NOT NULL AND s.created_at > ?`,
    ).all(this.now() - this.ttlMs) as unknown as { lockup_address: string }[];
    const scripts: string[] = [];
    for (const row of rows) {
      try {
        scripts.push(hex.encode(ArkAddress.decode(row.lockup_address).pkScript));
      } catch {
        // Costs this lockup its watch, the fast path, never the whole pass.
      }
    }
    return scripts;
  }

  markSettled(paymentHash: string, preimage: string): boolean {
    const at = this.now();
    return this.db.prepare(
      "UPDATE settlements SET settled = 1, preimage = ?, settled_at = ?, updated_at = ? WHERE payment_hash = ? AND settled = 0 AND created_at > ?",
    ).run(preimage, at, at, paymentHash, at - this.ttlMs).changes > 0;
  }
}
