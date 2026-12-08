import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { MultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { openDb } from "../src/db/connection.js";
import { runMigrations } from "../src/db/migrations.js";
import { OfflineSwapStore } from "../src/offline-swap-store.js";
import { DbSettlementStore } from "../src/settlement-store.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("OfflineSwapStore", () => {
  it("atomically restores accepted swap recovery after reopening SQLite", () => {
    const dir = mkdtempSync(join(tmpdir(), "lnurl-offline-"));
    dirs.push(dir);
    const path = join(dir, "state.sqlite");
    const firstDb = openDb(path);
    runMigrations(firstDb);
    const first = new OfflineSwapStore(firstDb, 60_000, () => 1_000);
    first.createAccepted({
      paymentHash: "aa".repeat(32),
      pr: "lnbc1accepted",
      sessionId: "offline:1",
      preimage: "bb".repeat(32),
      amountMsat: 5_000_000,
      recovery: {
        version: 1,
        solverName: "primary",
        solverPubkey: "11".repeat(32),
        relays: ["wss://relay.example"],
        rfqId: "22".repeat(32),
        lockupAddress: "tark1lockup",
        expectedAmount: 4_999,
        script: { sender: "33".repeat(32) },
      },
    });
    firstDb.close();

    const secondDb = openDb(path);
    runMigrations(secondDb);
    const pending = new OfflineSwapStore(secondDb, 60_000, () => 1_001).listPending();
    expect(pending).toEqual([expect.objectContaining({
      paymentHash: "aa".repeat(32),
      preimage: "bb".repeat(32),
      recovery: expect.objectContaining({ solverName: "primary", relays: ["wss://relay.example"] }),
    })]);
    secondDb.close();
  });

  it("rolls back the settlement when recovery insertion conflicts", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    const store = new OfflineSwapStore(db, 60_000, () => 1_000);
    const accepted = {
      paymentHash: "aa".repeat(32), pr: "lnbc1", sessionId: "offline:1", preimage: "bb".repeat(32), amountMsat: 1_000,
      recovery: { version: 1 as const, solverName: "one", solverPubkey: "11".repeat(32), relays: ["wss://relay.example"], rfqId: "22".repeat(32), lockupAddress: "tark1", expectedAmount: 1, script: {} },
    };
    store.createAccepted(accepted);
    expect(() => store.createAccepted({ ...accepted, paymentHash: "cc".repeat(32) })).toThrow();
    expect(db.prepare("SELECT COUNT(*) AS n FROM settlements").get()).toEqual({ n: 1 });
    db.close();
  });

  it("lists exactly the unsettled swaps inside the window, whatever else the table holds", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    let t = 1_000;
    const store = new OfflineSwapStore(db, 60_000, () => t);
    const settlements = new DbSettlementStore(db, 60_000, () => t);
    const swap = (hash: string, version: 1 | 2 = 1) => store.createAccepted({
      paymentHash: hash, pr: "lnbc1", sessionId: "offline:1", preimage: "bb".repeat(32), amountMsat: 1_000,
      recovery: { version, solverName: "one", solverPubkey: "11".repeat(32), relays: ["wss://relay.example"], rfqId: `rfq-${hash}`, lockupAddress: "tark1", expectedAmount: 1, script: {} },
    });
    swap("expired");
    t = 30_000;
    swap("pending");
    swap("unified", 2);
    swap("settled");
    store.markSettled("settled", "cc".repeat(32));
    settlements.create({ paymentHash: "relay", pr: "lnbc1", sessionId: "s" });
    settlements.create({ paymentHash: "legacy", pr: "lnbc1", sessionId: "offline:1", preimage: "dd".repeat(32), swapId: "legacy-rfq" });
    settlements.create({ paymentHash: "static", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1_000 });
    settlements.create({ paymentHash: "covenant", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1y", amountMsat: 1_000, covenantScript: "5120aa" });
    t = 61_000;

    expect(store.listPending().map((p) => [p.paymentHash, p.recovery.version])).toEqual([["pending", 1], ["unified", 2]]);
    expect(store.hasPendingLegacyClaims()).toBe(true);
    store.markSettled("pending", "cc".repeat(32));
    expect(store.hasPendingLegacyClaims()).toBe(false);
    db.close();
  });

  it("lists a settled swap inside the window whose claim recorded no payout", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    let t = 1_000;
    const store = new OfflineSwapStore(db, 60_000, () => t);
    const settlements = new DbSettlementStore(db, 60_000, () => t);
    const swap = (hash: string) => store.createAccepted({
      paymentHash: hash, pr: "lnbc1", sessionId: "offline:1", preimage: "bb".repeat(32), amountMsat: 1_000,
      recovery: { version: 1, solverName: "one", solverPubkey: "11".repeat(32), relays: ["wss://relay.example"], rfqId: `rfq-${hash}`, lockupAddress: "tark1", expectedAmount: 1, script: {} },
    });
    swap("expired");
    store.markSettled("expired", "cc".repeat(32));
    t = 30_000;
    swap("unrecorded");
    store.markSettled("unrecorded", "cc".repeat(32));
    swap("recorded");
    store.markSettled("recorded", "cc".repeat(32));
    settlements.markPaidOut("recorded", "ark-tx-1");
    swap("pending");
    settlements.create({ paymentHash: "relay", pr: "lnbc1", sessionId: "s" });
    t = 61_000;

    expect(store.listUnrecordedPayouts().map((p) => p.paymentHash)).toEqual(["unrecorded"]);
    db.close();
  });

  it("counts completed payouts in retained history by solver public key", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    let t = 1_000;
    const store = new OfflineSwapStore(db, 60_000, () => t);
    const settlements = new DbSettlementStore(db, 60_000, () => t);
    const primary = "ab".repeat(32);
    const secondary = "cd".repeat(32);
    const swap = (hash: string, solverPubkey: string) => store.createAccepted({
      paymentHash: hash, pr: "lnbc1", sessionId: "offline:1", preimage: "bb".repeat(32), amountMsat: 1_000,
      recovery: { version: 1, solverName: "same display name", solverPubkey, relays: ["wss://relay.example"], rfqId: `rfq-${hash}`, lockupAddress: "tark1", expectedAmount: 1, script: {} },
    });
    const markPayout = (hash: string) => settlements.markPaidOut(hash, `ark-tx-${hash}`);
    const complete = (hash: string, solverPubkey: string) => {
      swap(hash, solverPubkey);
      store.markSettled(hash, "cc".repeat(32));
      markPayout(hash);
    };
    complete("expired", primary);
    t = 30_000;
    complete("first", primary);
    complete("second", primary.toUpperCase());
    complete("third", secondary);
    swap("pending", primary);
    markPayout("pending");
    swap("unrecorded", secondary);
    store.markSettled("unrecorded", "cc".repeat(32));
    settlements.create({ paymentHash: "relay", pr: "lnbc1", sessionId: "s" });
    store.markSettled("relay", "cc".repeat(32));
    markPayout("relay");
    t = 61_000;

    expect(store.solverUsage()).toEqual(new Map([[primary, 2], [secondary, 1]]));
    db.close();
  });

  it.each(["https://relay.example", "not a URL"])("rejects a persisted non-Nostr relay: %s", (relay) => {
    const db = openDb(":memory:");
    runMigrations(db);
    const store = new OfflineSwapStore(db, 60_000, () => 1_000);
    store.createAccepted({
      paymentHash: "aa".repeat(32), pr: "lnbc1", sessionId: "offline:1", preimage: "bb".repeat(32), amountMsat: 1_000,
      recovery: { version: 1, solverName: "one", solverPubkey: "11".repeat(32), relays: ["wss://relay.example"], rfqId: "22".repeat(32), lockupAddress: "tark1", expectedAmount: 1, script: {} },
    });
    db.prepare("UPDATE offline_swaps SET relays_json = ?").run(JSON.stringify([relay]));

    expect(() => store.listPending()).toThrow("invalid offline swap relays");
    db.close();
  });

  it("rejects a persisted recovery with no relays", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    const store = new OfflineSwapStore(db, 60_000, () => 1_000);
    store.createAccepted({
      paymentHash: "aa".repeat(32), pr: "lnbc1", sessionId: "offline:1", preimage: "bb".repeat(32), amountMsat: 1_000,
      recovery: { version: 1, solverName: "one", solverPubkey: "11".repeat(32), relays: ["wss://relay.example"], rfqId: "22".repeat(32), lockupAddress: "tark1", expectedAmount: 1, script: {} },
    });
    db.prepare("UPDATE offline_swaps SET relays_json = '[]'").run();

    expect(() => store.listPending()).toThrow("invalid offline swap relays");
    db.close();
  });
});

/** A real lockup address, so the script derivation under test is the real one. */
const xonly = (fill: number) => secp256k1.getPublicKey(new Uint8Array(32).fill(fill), true).subarray(1);
const lockupScript = new VtxoScript([MultisigTapscript.encode({ pubkeys: [xonly(8), xonly(2)] }).script]);
const LOCKUP = lockupScript.address("tark", xonly(2)).encode();
const LOCKUP_PKSCRIPT = hex.encode(lockupScript.pkScript);

describe("OfflineSwapStore active lockups", () => {
  const swap = (store: OfflineSwapStore, hash: string, address = LOCKUP) =>
    store.createAccepted({
      paymentHash: hash, pr: "lnbc1", sessionId: "offline:1", preimage: "bb".repeat(32), amountMsat: 1_000,
      recovery: { version: 1, solverName: "one", solverPubkey: "11".repeat(32), relays: ["wss://relay.example"], rfqId: `rfq-${hash}`, lockupAddress: address, expectedAmount: 1, script: {} },
    });

  it("reports a pending lockup as the pkScript a contract row is keyed by", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    const store = new OfflineSwapStore(db, 60_000, () => 1_000);
    swap(store, "aa".repeat(32));

    expect(store.listActiveLockupScripts()).toEqual([LOCKUP_PKSCRIPT]);
    db.close();
  });

  it("drops a lockup once its swap settles, which is our claim landing", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    const store = new OfflineSwapStore(db, 60_000, () => 1_000);
    swap(store, "aa".repeat(32));
    expect(store.markSettled("aa".repeat(32), "cc".repeat(32))).toBe(true);

    expect(store.listActiveLockupScripts()).toEqual([]);
    db.close();
  });

  it("drops a lockup past the window the poller works, like listPending", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    let t = 1_000;
    const store = new OfflineSwapStore(db, 60_000, () => t);
    swap(store, "aa".repeat(32));

    t = 1_000 + 60_000;
    expect(store.listPending()).toEqual([]);
    expect(store.listActiveLockupScripts()).toEqual([]);
    db.close();
  });

  it("skips an undecodable lockup address rather than failing the pass", () => {
    const db = openDb(":memory:");
    runMigrations(db);
    const store = new OfflineSwapStore(db, 60_000, () => 1_000);
    swap(store, "aa".repeat(32), "tark1nonsense");
    swap(store, "dd".repeat(32));

    expect(store.listActiveLockupScripts()).toEqual([LOCKUP_PKSCRIPT]);
    db.close();
  });
});
