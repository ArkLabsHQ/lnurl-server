import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { createServer } from "../src/http/server.js";
import { openDb, type Db } from "../src/db/connection.js";
import { runMigrations } from "../src/db/migrations.js";
import { createRepositories, type Repositories } from "../src/db/repositories/index.js";
import { MemorySettlementStore } from "../src/settlement-store.js";
import type { OfflineSwapCreator } from "../src/services/offline-swaps.js";
import type { LnurlServiceConfig } from "../src/types/index.js";
import type { CovenantDestinationProvider } from "../src/covenant/destination.js";
import { BOARD_TO_TEMPLATE_ID, type OnchainDeposits } from "../src/covenant/onchain-deposit.js";

const CONFIG: LnurlServiceConfig = { port: 0, baseUrl: "", minSendable: 1000, maxSendable: 100_000_000, invoiceTimeoutMs: 3000 };
const ARK = "ark1qexampledestination";
const CLAIMPK = "02" + "ab".repeat(32); // 33-byte compressed pubkey (66 hex chars)

const fakeSwapCreator: OfflineSwapCreator = {
  create: async () => ({ swapId: "swap-1", invoice: "lnbc1offline", preimage: "ab".repeat(32), preimageHash: "cd".repeat(32), lockupAddress: ARK, recovery: { version: 1, solverName: "fake", solverPubkey: "11".repeat(32), relays: [], rfqId: "swap-1", lockupAddress: ARK, expectedAmount: 1, script: {} } }),
  isSettled: async () => false,
  observePayout: async () => undefined,
};

function start(
  repos: Repositories,
  settlements?: MemorySettlementStore,
  offlineSwapCreator?: OfflineSwapCreator,
  covenantDestinations?: CovenantDestinationProvider,
  onchainDeposits?: OnchainDeposits,
) {
  const server = http.createServer();
  return new Promise<{ baseUrl: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.on(
        "request",
        createServer(
          { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` },
          { repos, ...(settlements ? { settlements } : {}), ...(offlineSwapCreator ? { offlineSwapCreator } : {}), ...(covenantDestinations ? { covenantDestinations } : {}), ...(onchainDeposits ? { onchainDeposits } : {}) },
        ),
      );
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) });
    });
  });
}
function getJson(url: string, host: string) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    http.get(url, { headers: { Host: host } }, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve(JSON.parse(d))); }).on("error", reject);
  });
}

let db: Db; let repos: Repositories; let ctx: Awaited<ReturnType<typeof start>>; let domainId: number;
beforeEach(async () => {
  db = openDb(":memory:"); runMigrations(db); repos = createRepositories(db);
  domainId = repos.domains.create({ domain: "domain.com", allocationModes: ["self"] }).id;
  ctx = await start(repos);
});
afterEach(async () => { await ctx.close(); db.close(); });

function addr(username: string, withArkade: boolean) {
  const a = repos.addresses.create({ domainId, username, status: "active", sessionId: `sess-${username}` });
  if (withArkade) repos.addresses.setOfflineReceive(a.id, ARK, CLAIMPK);
  return a;
}

function aliceWithShieldedMethod(): number {
  const { id } = addr("alice", true);
  repos.addresses.setPaymentMethods(id, [{ type: "shielded", destination: "shrol21abc" }]);
  return id;
}
const registeredCallback = (query: string) =>
  getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?${query}&paymentOption=registered:shielded`, "domain.com");

describe("LUD-XX paymentOptions", () => {
  it("advertises lightning + arkade when an Arkade identity is registered", async () => {
    addr("alice", true);
    const meta = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice`, "domain.com");
    expect(meta.paymentOptions).toEqual([
      { id: "lightning", type: "lightning", verifiable: true },
      { id: "arkade", type: "arkade", verifiable: false },
    ]);
  });

  it("advertises a registered method after the rails and leaves the bounds and units alone", async () => {
    repos.addresses.setPaymentMethods(addr("alice", true).id, [{ type: "shielded", destination: "shrol21abc" }]);
    const meta = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice`, "domain.com");
    expect(meta.paymentOptions).toEqual([
      { id: "lightning", type: "lightning", verifiable: true },
      { id: "arkade", type: "arkade", verifiable: false },
      { id: "registered:shielded", type: "shielded", verifiable: false },
    ]);
    expect(meta).toMatchObject({ minSendable: 1000, maxSendable: 100_000_000 });
    expect(meta.units).toBeUndefined();
  });

  it("omits paymentOptions without an Arkade identity (pure LUD-06)", async () => {
    addr("bob", false);
    const meta = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/bob`, "domain.com");
    expect(meta.paymentOptions).toBeUndefined();
    expect(meta.tag).toBe("payRequest");
  });

  it("keeps a comment of up to 140 characters, counting an emoji as one, and refuses a longer one", async () => {
    const settlements = new MemorySettlementStore(60_000);
    await ctx.close();
    ctx = await start(repos, settlements);
    addr("alice", true);
    const pay = (comment: string) =>
      getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=arkade&comment=${encodeURIComponent(comment)}`, "domain.com");
    expect(await pay("🙂".repeat(141))).toMatchObject({ status: "ERROR", reason: "Comment must be at most 140 characters" });
    expect(await pay("🙂".repeat(140))).toMatchObject({ status: "OK" });
    expect(settlements.listRecent(10, { option: "arkade" }).map((r) => r.comment)).toEqual(["🙂".repeat(140)]);
  });

  it("serves the arkade destination + a non-pr verify record", async () => {
    const settlements = new MemorySettlementStore(60_000);
    await ctx.close();
    ctx = await start(repos, settlements);
    addr("alice", true);
    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=arkade`, "domain.com");
    expect(cb).toMatchObject({ status: "OK", paymentOption: "arkade", paymentDestination: ARK });
    // The record exists and is queryable; what the static destination does not
    // get is a URL handed to the payer, since it cannot tell two same-amount
    // payments apart. Only a covenant destination earns that.
    expect(cb.verify).toBeUndefined();

    const verifyId = settlements.listRecent(10, { option: "arkade" })[0]!.paymentHash;
    const v = await getJson(`${ctx.baseUrl}/lnurl/verify/${verifyId}`, "domain.com");
    expect(v).toMatchObject({
      status: "OK",
      settled: false,
      paymentOption: "arkade",
      paymentDestination: ARK,
      paymentReference: null,
    });
    expect(v.pr).toBeUndefined();
  });

  it("hands out a per-payment covenant address, and records it for attribution", async () => {
    const settlements = new MemorySettlementStore(60_000);
    let n = 0;
    const provider: CovenantDestinationProvider = {
      derive: async () => {
        n += 1;
        return {
          address: `tark1derived${n}`,
          script: `5120${n}`,
          preimage: `${n}`.repeat(64),
          tapTree: `ee${n}`,
          payoutScript: `5120${"00".repeat(32)}`,
        };
      },
    };
    await ctx.close();
    ctx = await start(repos, settlements, undefined, provider);
    addr("alice", true);

    const first = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=arkade`, "domain.com");
    const second = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=arkade`, "domain.com");

    // Two payers, same amount, same user — the case the static address cannot tell apart.
    expect(first.paymentDestination).toBe("tark1derived1");
    expect(second.paymentDestination).toBe("tark1derived2");
    expect(first.paymentDestination).not.toBe(second.paymentDestination);
    const rec = settlements.get(String(first.verify).split("/").pop()!);
    expect(rec).toMatchObject({ paymentDestination: "tark1derived1", covenantScript: "51201" });
  });

  it("falls back to the static address when derivation fails, rather than refusing to be paid", async () => {
    const settlements = new MemorySettlementStore(60_000);
    const provider: CovenantDestinationProvider = {
      derive: async () => {
        throw new Error("arkd unreachable");
      },
    };
    await ctx.close();
    ctx = await start(repos, settlements, undefined, provider);
    addr("alice", true);

    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=arkade`, "domain.com");

    expect(cb).toMatchObject({ status: "OK", paymentDestination: ARK });
    // Fell back to the static address, so no verify is advertised either.
    expect(cb.verify).toBeUndefined();
    const fallbackId = settlements.listRecent(10, { option: "arkade" })[0]!.paymentHash;
    expect(settlements.get(fallbackId)?.covenantScript).toBeNull();
  });

  it("advertises onchain and pays the boarding address, without a verify URL", async () => {
    addr("alice", true);
    const a = repos.addresses.getByDomainAndUsername(repos.domains.getByDomain("domain.com")!.id, "alice")!;
    repos.addresses.setBoardingAddress(a.id, "tb1qboarding");

    const meta = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice`, "domain.com");
    expect((meta.paymentOptions as { id: string }[]).map((o) => o.id)).toEqual(["lightning", "arkade", "onchain"]);

    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=onchain`, "domain.com");
    expect(cb).toMatchObject({ status: "OK", paymentOption: "onchain", paymentDestination: "tb1qboarding" });
    // Nothing here watches Bitcoin, so this payment never settles server-side.
    // A verify URL would be answerable only with a permanent "not settled".
    expect(cb.verify).toBeUndefined();
  });

  it("does not hand the onchain rail a covenant address when covenant is wired", async () => {
    // The covenant provider serves the arkade rail. Without gating on the
    // selected option it overrode every destination rail, so onchain answered
    // with an Arkade covenant address and a verify URL -- paying the wrong
    // chain entirely. Only a live instance had the provider wired, so no test
    // here saw it.
    const settlements = new MemorySettlementStore(60_000);
    const provider: CovenantDestinationProvider = {
      derive: async () => ({ address: "tark1covenant", script: "51201" }),
    };
    await ctx.close();
    ctx = await start(repos, settlements, undefined, provider);
    addr("alice", true);
    const a = repos.addresses.getByDomainAndUsername(repos.domains.getByDomain("domain.com")!.id, "alice")!;
    repos.addresses.setBoardingAddress(a.id, "tb1qboarding");

    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=onchain`, "domain.com");

    expect(cb).toMatchObject({ status: "OK", paymentOption: "onchain", paymentDestination: "tb1qboarding" });
    expect(cb.verify).toBeUndefined();
  });

  describe("with onchain deposits", () => {
    const covenant = "5120" + "cd".repeat(32);
    const terms = (program: string) => ({
      templateId: BOARD_TO_TEMPLATE_ID, owner: CLAIMPK, boardingExitDelay: 4195485, program, maxFee: 500,
      operatorPubkey: "11".repeat(32), emulatorPubkey: "02" + "22".repeat(32),
    });
    const withDeposits = async (issue: OnchainDeposits["issue"]) => {
      const settlements = new MemorySettlementStore(60_000);
      await ctx.close();
      ctx = await start(repos, settlements, undefined, { derive: async () => ({ address: "tark1covenant", script: covenant }) }, { issue });
      const { id } = addr("alice", true);
      repos.addresses.setBoardingAddress(id, "tb1qboarding");
      return settlements;
    };
    const callback = () => getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=onchain`, "domain.com");

    it("hands out a deposit that boards into a covenant destination, with verify", async () => {
      const issued: unknown[] = [];
      const settlements = await withDeposits(async (p) => {
        issued.push(p);
        return { address: "tb1pdeposit", terms: terms(p.covenantScript.slice(4)), payBy: 1_900_000_000_000 };
      });

      const meta = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice`, "domain.com");
      expect((meta.paymentOptions as { id: string; verifiable: boolean }[]).find((o) => o.id === "onchain")?.verifiable).toBe(true);
      const cb = await callback();

      expect(cb).toMatchObject({ status: "OK", paymentOption: "onchain", paymentDestination: "tb1pdeposit", expiresAt: 1_900_000_000 });
      expect(String(cb.paymentURI)).toMatch(/^bitcoin:tb1pdeposit\?amount=/);
      expect(String(cb.verify)).toMatch(/\/lnurl\/verify\/[0-9a-f]{32}$/);
      expect(issued).toEqual([{ owner: CLAIMPK, covenantScript: covenant, watchMs: 604_800_000 }]);
      expect(settlements.listRecent(10, { option: "onchain" })[0]).toMatchObject({
        paymentDestination: "tb1pdeposit", covenantScript: covenant, amountMsat: 50_000, onchainDeposit: terms("cd".repeat(32)),
      });
    });

    it("keeps the boarding address, without verify, when the executor refuses", async () => {
      const settlements = await withDeposits(async () => { throw new Error("executor down"); });

      const cb = await callback();

      expect(cb).toMatchObject({ status: "OK", paymentOption: "onchain", paymentDestination: "tb1qboarding" });
      expect(cb.verify).toBeUndefined();
      expect(cb.expiresAt).toBeUndefined();
      expect(settlements.listRecent(10, { option: "onchain" })[0]).toMatchObject({ covenantScript: null, paymentDestination: "tb1qboarding" });
    });
  });

  it("keeps onchain off an address that registered no boarding address", async () => {
    addr("alice", true);

    const meta = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice`, "domain.com");
    expect((meta.paymentOptions as { id: string }[]).map((o) => o.id)).not.toContain("onchain");

    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=onchain`, "domain.com");
    expect(cb.status).toBe("ERROR");
  });

  it("errors on an unknown paymentOption", async () => {
    addr("alice", true);
    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=onchain`, "domain.com");
    expect(cb.status).toBe("ERROR");
    expect(String(cb.reason)).toMatch(/unsupported/i);
  });

  it("errors when arkade is selected but no identity is registered", async () => {
    addr("bob", false);
    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/bob/callback?amount=50000&paymentOption=arkade`, "domain.com");
    expect(cb.status).toBe("ERROR");
  });

  it("persists the agreed amount on the destination record", async () => {
    const settlements = new MemorySettlementStore(60_000);
    await ctx.close();
    ctx = await start(repos, settlements);
    addr("alice", true);
    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=arkade`, "domain.com");
    expect(cb.verify).toBeUndefined();
    const verifyId = settlements.listRecent(10, { option: "arkade" })[0]!.paymentHash;
    expect(settlements.get(verifyId)).toMatchObject({ amountMsat: 50000, paymentOption: "arkade", paymentDestination: ARK });
  });

  it("serves the arkade destination for a sessionless address (no SSE needed)", async () => {
    const a = repos.addresses.create({ domainId, username: "carol", status: "active" }); // no sessionId
    repos.addresses.setOfflineReceive(a.id, ARK, CLAIMPK);
    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/carol/callback?amount=50000&paymentOption=arkade`, "domain.com");
    expect(cb).toMatchObject({ status: "OK", paymentOption: "arkade", paymentDestination: ARK });
    // ...but the default lightning rail still can't run without a session
    const ln = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/carol/callback?amount=50000`, "domain.com");
    expect(ln.status).toBe("ERROR");
    expect(String(ln.reason)).toMatch(/offline/i);
  });

  it("matches paymentOption case-insensitively", async () => {
    addr("alice", true);
    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=Arkade`, "domain.com");
    expect(cb).toMatchObject({ status: "OK", paymentOption: "arkade" });
  });

  it("rejects sub-satoshi amounts on the destination rail (LUD-XX: no rounding)", async () => {
    addr("alice", true);
    const cb = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50500&paymentOption=arkade`, "domain.com");
    expect(cb.status).toBe("ERROR");
    expect(String(cb.reason)).toMatch(/whole number of satoshis/i);
  });

  it("rate-limits the destination branch per IP", async () => {
    addr("alice", true);
    let last: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) {
      last = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=arkade`, "domain.com");
      expect(last.status).toBe("OK");
    }
    const res = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      http.get(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=arkade`, { headers: { Host: "domain.com" } }, (r) => {
        let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => resolve({ status: r.statusCode ?? 0, body: JSON.parse(d) }));
      }).on("error", reject);
    });
    expect(res.status).toBe(429);
  });

  it("echoes paymentOption on the pr response only when explicitly selected", async () => {
    await ctx.close();
    ctx = await start(repos, new MemorySettlementStore(60_000), fakeSwapCreator);
    addr("alice", true); // wallet session exists but is offline → corridor swap serves
    const explicit = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000&paymentOption=lightning`, "domain.com");
    expect(explicit).toMatchObject({ pr: "lnbc1offline", paymentOption: "lightning" });
    const implicit = await getJson(`${ctx.baseUrl}/.well-known/lnurlp/alice/callback?amount=50000`, "domain.com");
    expect(implicit.pr).toBe("lnbc1offline");
    expect(implicit.paymentOption).toBeUndefined();
  });

  it("answers a registered callback with the destination and nothing the server cannot stand behind", async () => {
    aliceWithShieldedMethod();
    expect(await registeredCallback("amount=1000")).toEqual({ status: "OK", paymentOption: "registered:shielded", paymentDestination: "shrol21abc" });
  });

  it("writes no settlement record for a registered callback", async () => {
    const settlements = new MemorySettlementStore(60_000);
    await ctx.close();
    ctx = await start(repos, settlements);
    const id = aliceWithShieldedMethod();
    expect((await registeredCallback("amount=1000")).status).toBe("OK");
    expect(settlements.listByAddress(id, 10)).toHaveLength(0);
  });

  it("refuses a registered callback the operator disabled for this address", async () => {
    repos.addresses.setDisabledRails(aliceWithShieldedMethod(), ["registered"]);
    expect((await registeredCallback("amount=1000")).reason).toMatch(/registered:shielded is disabled/);
  });

  it("refuses a unit-denominated registered callback", async () => {
    aliceWithShieldedMethod();
    expect((await registeredCallback("amount=100&unit=USD")).reason).toBe("unit is not supported for this paymentOption");
  });

  it("refuses a sub-satoshi and an out-of-range amount on a registered callback", async () => {
    aliceWithShieldedMethod();
    expect((await registeredCallback("amount=1500")).reason).toBe("Amount must be a whole number of satoshis");
    expect((await registeredCallback("amount=1")).reason).toMatch(/Amount must be between/);
    expect((await registeredCallback("amount=100001000")).reason).toMatch(/Amount must be between/);
  });

  it("does not let the arkade rail's policy gate a registered callback", async () => {
    repos.addresses.setDisabledRails(aliceWithShieldedMethod(), ["arkade"]);
    expect((await registeredCallback("amount=1000")).status).toBe("OK");
  });
});
