import { describe, it, expect } from "vitest";
import { DbSettlementStore, MemorySettlementStore, type SettlementStore } from "../src/settlement-store.js";
import { openDb } from "../src/db/connection.js";
import { runMigrations } from "../src/db/migrations.js";

/** Both stores: a drift would leave one deployment's activity silently unlabelled. */
const stores: Array<[string, () => SettlementStore]> = [
  ["MemorySettlementStore", () => new MemorySettlementStore(86_400_000)],
  ["DbSettlementStore", () => { const db = openDb(":memory:"); runMigrations(db); return new DbSettlementStore(db, 86_400_000); }],
];

describe.each(stores)("%s payout references", (_name, make) => {
  it("credits the static rail from the observed payment itself", () => {
    const s = make();
    s.create({ paymentHash: "v1", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000 });
    expect(s.markObserved("v1", "tx-a")).toBe(true);
    expect(s.get("v1")).toMatchObject({ paymentReference: "tx-a", payoutReference: "tx-a" });
  });

  it("leaves a covenant payment uncredited until its sweep", () => {
    const s = make();
    s.create({ paymentHash: "v2", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014beef" });
    expect(s.markObserved("v2", "covenant-tx")).toBe(true);
    // Observed at the covenant script, which the user's wallet never holds.
    expect(s.get("v2")).toMatchObject({ paymentReference: "covenant-tx", payoutReference: null });

    expect(s.markPaidOut("v2", "sweep-tx")).toBe(true);
    expect(s.get("v2")).toMatchObject({ paymentReference: "covenant-tx", payoutReference: "sweep-tx" });
  });

  it("keeps the first credit, so a repeated sweep pass cannot rewrite it", () => {
    const s = make();
    s.create({ paymentHash: "v3", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014cafe" });
    expect(s.markPaidOut("v3", "sweep-1")).toBe(true);
    expect(s.markPaidOut("v3", "sweep-2")).toBe(false);
    expect(s.get("v3")).toMatchObject({ payoutReference: "sweep-1" });
    expect(s.markPaidOut("unknown", "tx")).toBe(false);
  });

  it("credits a lightning swap from its claim", () => {
    const s = make();
    s.create({ paymentHash: "aa", pr: "lnbc1", sessionId: "s", swapId: "rfq-1", preimage: "bb" });
    expect(s.get("aa")).toMatchObject({ payoutReference: null });
    expect(s.markPaidOut("aa", "claim-tx")).toBe(true);
    expect(s.get("aa")).toMatchObject({ payoutReference: "claim-tx" });
  });

  it("keeps an onchain deposit's terms and hands the watcher its boarding allowance", () => {
    const s = make();
    const onchainDeposit = { templateId: "t", owner: "02aa", boardingExitDelay: 4195485, program: "cc", maxFee: 500, operatorPubkey: "11", emulatorPubkey: "0222" };
    s.create({ paymentHash: "d1", pr: "", sessionId: "s", paymentOption: "onchain", paymentDestination: "tb1pdeposit", amountMsat: 50_000_000, covenantScript: "5120cc", onchainDeposit });
    s.create({ paymentHash: "d2", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "5120dd" });
    expect(s.get("d1")?.onchainDeposit).toEqual(onchainDeposit);
    expect(s.pendingByCovenantScript("5120cc")?.feeAllowanceMsat).toBe(500_000);
    expect(s.pendingByCovenantScript("5120dd")?.feeAllowanceMsat).toBeUndefined();
  });

  it("still settles a deposit that boards after the payer's deadline, inside the watch window", () => {
    const s = make();
    const onchainDeposit = { templateId: "t", owner: "02aa", boardingExitDelay: 4195485, program: "ee", maxFee: 500, operatorPubkey: "11", emulatorPubkey: "0222" };
    s.create({ paymentHash: "d3", pr: "", sessionId: "s", paymentOption: "onchain", paymentDestination: "tb1plate", amountMsat: 50_000_000, covenantScript: "5120ee", onchainDeposit, expiresAt: Date.now() - 1 });
    expect(s.pendingByCovenantScript("5120ee")?.paymentHash).toBe("d3");
    expect(s.listActiveCovenantScripts()).toContain("5120ee");
  });

  it("finds a covenant record after it has settled, which the pending lookup cannot", () => {
    const s = make();
    s.create({ paymentHash: "v4", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014feed" });
    s.markObserved("v4", "covenant-tx");
    expect(s.pendingByCovenantScript("0014feed")).toBeUndefined();
    expect(s.findByCovenantScript("0014feed")).toMatchObject({ paymentHash: "v4" });
    expect(s.findByCovenantScript("0014none")).toBeUndefined();
  });

  it("holds a covenant script active until its sweep is recorded", () => {
    const s = make();
    s.create({ paymentHash: "v5", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014aa" });
    s.create({ paymentHash: "v6", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014bb" });
    // Settled is not finished: the money sits at the covenant until it is swept.
    s.markObserved("v5", "tx-in");
    expect(s.listActiveCovenantScripts().sort()).toEqual(["0014aa", "0014bb"]);

    s.markPaidOut("v5", "sweep-tx");
    expect(s.listActiveCovenantScripts()).toEqual(["0014bb"]);
  });

  it("never reports a record that has no covenant script", () => {
    const s = make();
    s.create({ paymentHash: "v7", pr: "lnbc1", sessionId: "s" });
    s.create({ paymentHash: "v8", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000 });
    expect(s.listActiveCovenantScripts()).toEqual([]);
  });
});

/** The two halves of the active set answer to different clocks. */
const clocked: Array<[string, (now: () => number, watchMs: number) => SettlementStore]> = [
  ["MemorySettlementStore", (now, watchMs) => new MemorySettlementStore(watchMs, now, watchMs)],
  ["DbSettlementStore", (now, watchMs) => {
    const db = openDb(":memory:");
    runMigrations(db);
    return new DbSettlementStore(db, watchMs, now, watchMs);
  }],
];

describe.each(clocked)("%s active covenant window", (_name, make) => {
  const WATCH = 86_400_000;

  it("drops an unpaid destination the instant a payment there could no longer settle", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    s.create({ paymentHash: "unpaid", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014aa" });
    expect(s.listActiveCovenantScripts()).toEqual(["0014aa"]);

    t = 1000 + WATCH;
    expect(s.listActiveCovenantScripts()).toEqual([]);
    expect(s.markObserved("unpaid", "tx-late")).toBe(false);
  });

  it("keeps a settled destination active past the window until its sweep lands", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    s.create({ paymentHash: "paid", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014bb" });
    expect(s.markObserved("paid", "tx-in")).toBe(true);

    t = 1000 + WATCH * 14;
    expect(s.listActiveCovenantScripts()).toEqual(["0014bb"]);

    expect(s.markPaidOut("paid", "sweep-tx")).toBe(true);
    expect(s.listActiveCovenantScripts()).toEqual([]);
    expect(s.findByCovenantScript("0014bb")).toMatchObject({ payoutReference: "sweep-tx" });
  });

  it("records a sweep that lands after the destination window", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    s.create({ paymentHash: "late", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014cc" });
    s.markObserved("late", "tx-in");

    t = 1000 + WATCH * 3;
    expect(s.markPaidOut("late", "sweep-tx")).toBe(true);
    expect(s.listActiveCovenantScripts()).toEqual([]);
  });

  it("keeps a settled, unswept destination through an expired read", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    s.create({ paymentHash: "owed", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014dd" });
    s.markObserved("owed", "tx-in");

    t = 1000 + WATCH * 3;
    expect(s.get("owed")).toBeUndefined();
    expect(s.listActiveCovenantScripts()).toEqual(["0014dd"]);
    expect(s.markPaidOut("owed", "sweep-tx")).toBe(true);
  });
});

describe.each(clocked)("%s late-sweep tail", (_name, make) => {
  const WATCH = 86_400_000;
  const TAIL = WATCH * 4;
  const PAGE = { limit: 100 };
  const lapsed = (s: SettlementStore, hash: string, script: string) =>
    s.create({ paymentHash: hash, pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: script });
  const scripts = (s: SettlementStore, tailMs = TAIL, opts = PAGE) =>
    s.listLapsedCovenantScripts(tailMs, opts).map((r) => r.covenantScript);

  it("picks up an unpaid destination the moment the attribution window closes", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    lapsed(s, "unpaid", "0014aa");
    // Still attributable, so the ordinary sweep scope owns it, not this one.
    expect(scripts(s)).toEqual([]);

    t = 1000 + WATCH;
    expect(s.listActiveCovenantScripts()).toEqual([]);
    expect(scripts(s)).toEqual(["0014aa"]);
  });

  it("drops it once the tail runs out", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    lapsed(s, "unpaid", "0014aa");

    // Half-open, like the active window: out at created + watch + tail exactly.
    t = 1000 + WATCH + TAIL - 1;
    expect(scripts(s)).toEqual(["0014aa"]);
    t += 1;
    expect(scripts(s)).toEqual([]);
  });

  it("never reports a settled or already-swept destination, which the active scope owns", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    lapsed(s, "settled", "0014bb");
    lapsed(s, "swept", "0014cc");
    s.markObserved("settled", "tx-in");
    s.markPaidOut("swept", "sweep-tx");

    t = 1000 + WATCH;
    expect(scripts(s)).toEqual([]);
  });

  it("reports nothing at all with the tail disabled", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    lapsed(s, "unpaid", "0014aa");

    t = 1000 + WATCH;
    expect(scripts(s, 0)).toEqual([]);
  });

  it("returns at most one page however long the tail is, in (createdAt, script) order", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    for (let i = 0; i < 25; i++) {
      t = 1000 + i;
      lapsed(s, `h-${i}`, `0014${i.toString(16).padStart(4, "0")}`);
    }

    t = 1000 + WATCH + 100;
    const page = s.listLapsedCovenantScripts(TAIL, { limit: 10 });
    expect(page).toHaveLength(10);
    expect(page.map((r) => r.covenantScript)).toEqual(
      Array.from({ length: 10 }, (_, i) => `0014${i.toString(16).padStart(4, "0")}`),
    );
    expect(page[0]).toMatchObject({ createdAt: 1000 });
  });

  it("resumes after a cursor and ends with a short page", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    for (let i = 0; i < 12; i++) {
      t = 1000 + i;
      lapsed(s, `h-${i}`, `0014${i.toString(16).padStart(4, "0")}`);
    }

    t = 1000 + WATCH + 100;
    const first = s.listLapsedCovenantScripts(TAIL, { limit: 10 });
    const second = s.listLapsedCovenantScripts(TAIL, { limit: 10, after: first[first.length - 1]! });
    expect(second.map((r) => r.covenantScript)).toEqual(["0014000a", "0014000b"]);

    // Every row seen exactly once across the two pages.
    expect(new Set([...first, ...second].map((r) => r.covenantScript)).size).toBe(12);
  });

  it("tie-breaks a shared createdAt by script, so no row is skipped or repeated", () => {
    let t = 1000;
    const s = make(() => t, WATCH);
    for (const script of ["0014cc", "0014aa", "0014bb"]) lapsed(s, `h-${script}`, script);

    t = 1000 + WATCH;
    const first = s.listLapsedCovenantScripts(TAIL, { limit: 2 });
    expect(first.map((r) => r.covenantScript)).toEqual(["0014aa", "0014bb"]);
    const second = s.listLapsedCovenantScripts(TAIL, { limit: 2, after: first[1]! });
    expect(second.map((r) => r.covenantScript)).toEqual(["0014cc"]);
  });
});

it("MemorySettlementStore's periodic sweep keeps a destination still owed a sweep", () => {
  let t = 1000;
  const s = new MemorySettlementStore(5000, () => t, 5000);
  s.create({ paymentHash: "owed", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 1000, covenantScript: "0014ee" });
  s.markObserved("owed", "tx-in");

  t = 1000 + 5000 * 3;
  for (let i = 0; i < 1000; i++) s.create({ paymentHash: `fill-${i}`, pr: "lnbc1", sessionId: "s" });
  expect(s.listActiveCovenantScripts()).toEqual(["0014ee"]);
});

describe("MemorySettlementStore", () => {

  it("creates, settles, and expires", () => {
    let t = 1000;
    const s = new MemorySettlementStore(5000, () => t);

    s.create({ paymentHash: "aa", pr: "lnbc1", sessionId: "sess" });
    expect(s.get("aa")).toMatchObject({ settled: false, preimage: null, pr: "lnbc1", sessionId: "sess" });

    // create is idempotent — a second create for the same hash must not overwrite
    s.create({ paymentHash: "aa", pr: "OTHER", sessionId: "x" });
    expect(s.get("aa")!.pr).toBe("lnbc1");

    expect(s.markSettled("missing", "pre")).toBe(false);
    expect(s.markSettled("aa", "deadbeef")).toBe(true);
    expect(s.get("aa")).toMatchObject({ settled: true, preimage: "deadbeef", settledAt: 1000 });

    t = 1000 + 5000; // reach ttl → record is gone
    expect(s.get("aa")).toBeUndefined();
  });

  it("holds an offline swap's preimage + swapId and lists it until settled", () => {
    const s = new MemorySettlementStore(60_000, () => 1000);
    s.create({ paymentHash: "aa", pr: "lnbc1", sessionId: "off:1", preimage: "beef", swapId: "swap-1" });
    // Preimage is held on the record (verify exposure is gated on `settled` at the route).
    expect(s.get("aa")).toMatchObject({ settled: false, preimage: "beef", swapId: "swap-1" });
    expect(s.listPendingSwaps()).toEqual([{ swapId: "swap-1", paymentHash: "aa", preimage: "beef" }]);
    s.markSettled("aa", "beef");
    expect(s.listPendingSwaps()).toEqual([]);
  });

  it("stops listing pending swaps once their record is past TTL", () => {
    let t = 1000;
    const s = new MemorySettlementStore(5000, () => t);
    s.create({ paymentHash: "aa", pr: "lnbc1", sessionId: "off:1", preimage: "beef", swapId: "swap-1" });
    expect(s.listPendingSwaps()).toHaveLength(1);
    t = 1000 + 5000;
    expect(s.listPendingSwaps()).toEqual([]);
  });

  it("holds a non-pr (destination) record and defaults lightning records to `lightning`", () => {
    const s = new MemorySettlementStore(60_000, () => 1000);
    s.create({ paymentHash: "vid1", pr: "", sessionId: "sess", paymentOption: "arkade", paymentDestination: "ark1xyz", amountMsat: 50000 });
    expect(s.get("vid1")).toMatchObject({
      settled: false,
      paymentOption: "arkade",
      paymentDestination: "ark1xyz",
      paymentReference: null,
      amountMsat: 50000,
    });
    // Records without an explicit option are lightning.
    s.create({ paymentHash: "aa", pr: "lnbc1", sessionId: "sess" });
    expect(s.get("aa")).toMatchObject({ paymentOption: "lightning", paymentDestination: null, amountMsat: null });
  });

  it("lists pending destination records and marks them observed with a reference", () => {
    let t = 1000;
    const s = new MemorySettlementStore(5000, () => t);
    s.create({ paymentHash: "vid1", pr: "", sessionId: "sess", paymentOption: "arkade", paymentDestination: "ark1xyz", amountMsat: 50000 });
    s.create({ paymentHash: "vid2", pr: "", sessionId: "sess", paymentOption: "arkade", paymentDestination: "ark1xyz" }); // no amount
    s.create({ paymentHash: "aa", pr: "lnbc1", sessionId: "sess" }); // lightning

    expect(s.listPendingDestinations()).toEqual([{ paymentHash: "vid1", paymentDestination: "ark1xyz", amountMsat: 50000, createdAt: 1000, paymentOption: "arkade", covenantScript: null }]);

    expect(s.markObserved("missing", "tx")).toBe(false);
    expect(s.markObserved("vid1", "txid1")).toBe(true);
    // The static rail's payment lands at the user, so observing it IS the credit.
    expect(s.get("vid1")).toMatchObject({ settled: true, paymentReference: "txid1", payoutReference: "txid1", preimage: null });
    // A second observation never overwrites the first's reference.
    expect(s.markObserved("vid1", "txid2")).toBe(false);
    expect(s.get("vid1")).toMatchObject({ paymentReference: "txid1" });
    expect(s.listPendingDestinations()).toEqual([]);

    // expired records are not listed
    const s2 = new MemorySettlementStore(5000, () => t);
    s2.create({ paymentHash: "vid9", pr: "", sessionId: "sess", paymentOption: "arkade", paymentDestination: "ark1xyz", amountMsat: 1 });
    t = 1000 + 5000;
    expect(s2.listPendingDestinations()).toEqual([]);
  });

  it("lists recent records newest-first for the admin view", () => {
    let t = 1000;
    const s = new MemorySettlementStore(60_000, () => t);
    s.create({ paymentHash: "a1", pr: "ln1", sessionId: "s" });
    t = 2000;
    s.create({ paymentHash: "a2", pr: "ln2", sessionId: "s", preimage: "beef", swapId: "swap-1" });
    t = 3000;
    s.create({ paymentHash: "a3", pr: "", sessionId: "s", paymentOption: "arkade", paymentDestination: "ark1x", amountMsat: 50 });
    expect(s.listRecent(10).map((r) => r.paymentHash)).toEqual(["a3", "a2", "a1"]);
    expect(s.listRecent(2).map((r) => r.paymentHash)).toEqual(["a3", "a2"]);
  });
});
