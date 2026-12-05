import { invoiceFactsFromBolt11 } from "../src/bolt11.js";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import http from "node:http";
import { createHash } from "node:crypto";
import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { ArkAddress, UnifiedHTLC, toXOnly } from "@arkade-os/sdk";
import { createOfflineSwapCoordinator, type IntentSwapSettings, type OfflineSwapCreator } from "../src/services/offline-swaps.js";
import { httpTransport, unilateralClaimDelay, unilateralRefundDelay, unilateralRefundWithoutReceiverDelay } from "@arkade-os/swap/protocol";
import { UNIFIED_HTLC_V1 } from "@arkade-os/swap/rfq-contract";
import type { SolverCandidate } from "../src/services/solver-discovery.js";
import { buildInvoice } from "./helpers/bolt11.js";
import { solverCard } from "./fixtures/solver-cards.js";

// Integration test of the real corridor creator against fake solver and
// operator services over real HTTP (repo style, no module mocks). The fake solver
// derives the same covenant a real solver would, from the request's profile fields.

const UNILATERAL_EXIT_DELAY = 86400;
const solverPub = hex.encode(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
const operatorPub = hex.encode(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
const rotatedOperatorPub = hex.encode(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
const operatorXonly = toXOnly(hex.decode(operatorPub), "operator");
let activeOperatorPub = operatorPub;
const solverRefundPkScript = new Uint8Array([0x51, 0x20, ...secp256k1.utils.randomSecretKey()]);
const RECEIVE = new ArkAddress(secp256k1.utils.randomSecretKey(), secp256k1.utils.randomSecretKey(), "tark").encode();
const CLAIM_PUBKEY = hex.encode(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));

function serve(handler: http.RequestListener): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) });
    });
  });
}

function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => resolve(JSON.parse(d)));
  });
}

interface FakeSolver {
  baseUrl: string;
  requests: Record<string, any>[];
  statuses: Map<string, string>;
  mode: { wrongHash?: boolean; legacyQuote?: boolean; fromAmountDelta?: number; toAmountDelta?: number; bogusLockup?: boolean; amountsAsStrings?: boolean; expired?: boolean; refundSoon?: boolean; invoiceExpirySeconds?: number; fractionalInvoice?: boolean };
  /** Unix seconds the last quote was stamped at. */
  issuedAt?: number;
  close: () => Promise<void>;
}

async function startFakeSolver(netFeeSat = 1): Promise<FakeSolver> {
  const requests: Record<string, any>[] = [];
  const statuses = new Map<string, string>();
  const mode: FakeSolver["mode"] = {};
  const fake: Partial<FakeSolver> = {};
  const { baseUrl, close } = await serve(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && req.url === "/v1/swap") {
      const r = await readBody(req);
      requests.push(r);
      const now = Math.floor(Date.now() / 1000);
      fake.issuedAt = now;
      const validUntil = mode.expired ? now - 1 : now + 600;
      const refundLocktime = mode.refundSoon ? validUntil + 1_799 : now + 7200;
      const paymentHash = mode.wrongHash ? "ff".repeat(32) : r.profile.payment_hash;
      const from = r.amount_side === "to" ? r.amount + netFeeSat : r.amount;
      const to = r.amount_side === "to" ? r.amount : r.amount - 1;
      const invoice = buildInvoice(paymentHash, {
        amountHrp: `${from * 10000 + (mode.fractionalInvoice ? 10 : 0)}p`,
        timestamp: now,
        ...(mode.invoiceExpirySeconds ? { expirySeconds: mode.invoiceExpirySeconds } : {}),
      });
      const claimDelay = unilateralClaimDelay(UNILATERAL_EXIT_DELAY);
      const soloRefundDelay = Math.max(unilateralRefundWithoutReceiverDelay(claimDelay), 7680);
      const seconds = (value: number) => ({ type: "seconds" as const, value: BigInt(value) });
      const script = UnifiedHTLC.script({
        rail: "arkade",
        sender: toXOnly(hex.decode(solverPub), "solver"),
        receiver: hex.decode(r.profile.payout_pubkey),
        operatorKey: operatorXonly,
        preimageHash: ripemd160(hex.decode(r.profile.payment_hash)),
        refundLocktime: BigInt(refundLocktime),
        claimDelay: seconds(claimDelay),
        jointRefundDelay: seconds(unilateralRefundDelay(claimDelay)),
        soloRefundDelay: seconds(soloRefundDelay),
        senderScript: solverRefundPkScript.slice(2),
        receiverScript: ArkAddress.decode(r.profile.payout_address).pkScript.slice(2),
        minClaimSat: BigInt(to),
        claimFeeCapSat: 0n,
      });
      const lockupAddress = mode.bogusLockup ? "tark1qbogus" : script.address("tark", operatorXonly).encode();
      res.end(
        JSON.stringify({
          v: 1,
          type: "rfq_quote",
          ...(mode.legacyQuote ? {} : { contract_version: UNIFIED_HTLC_V1 }),
          rfq_id: r.rfq_id,
          pair: r.pair,
          from_amount: mode.amountsAsStrings
            ? String(from + (mode.fromAmountDelta ?? 0))
            : from + (mode.fromAmountDelta ?? 0),
          to_amount: mode.amountsAsStrings ? String(to + (mode.toAmountDelta ?? 0)) : to + (mode.toAmountDelta ?? 0),
          solver_pubkey: solverPub,
          valid_until: validUntil,
          refund_locktime: refundLocktime,
          profile: {
            amount: String(to),
            refund_without_receiver_delay: soloRefundDelay,
            payment_hash: r.profile.payment_hash,
            invoice,
            solver_refund_pk_script: hex.encode(solverRefundPkScript),
            lockup_address: lockupAddress,
          },
        }),
      );
      return;
    }
    const statusMatch = /^\/v1\/rfq\/([0-9a-f]+)$/.exec(req.url ?? "");
    if (req.method === "GET" && statusMatch) {
      const state = statuses.get(statusMatch[1]);
      if (!state) {
        res.statusCode = 404;
        res.end("{}");
        return;
      }
      res.end(JSON.stringify({ v: 1, type: "rfq_status", rfq_id: statusMatch[1], state, updated_at: Math.floor(Date.now() / 1000), profile: {} }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  return Object.assign(fake, { baseUrl, requests, statuses, mode, close }) as FakeSolver;
}

let operator: { baseUrl: string; close: () => Promise<void> };
let solver: FakeSolver;
let creator: OfflineSwapCreator;

function candidate(name = "registry"): SolverCandidate {
  return {
    name,
    discoveryPubkey: solverPub.slice(2),
    relays: ["wss://relay.invalid"],
    source: `manual:${name}`,
    sourceType: "local",
    market: {
      ...solverCard("registry", 30, "mutinynet").markets[0]!,
      solver: name,
      discovery_pubkey: solverPub.slice(2),
      transports: { nostr: { relays: ["wss://relay.invalid"] } },
      source: `manual:${name}`,
      sourceType: "local",
    },
  };
}

function swapSettings(overrides: Partial<IntentSwapSettings> = {}): IntentSwapSettings {
  return {
    discovery: { selectLightningReceive: () => [candidate()] },
    arkServerUrl: operator.baseUrl,
    transportFactory: () => httpTransport(solver.baseUrl),
    ...overrides,
  };
}

beforeAll(async () => {
  [operator, solver] = await Promise.all([
    serve((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/info") {
        res.end(JSON.stringify({ network: "mutinynet", signerPubkey: activeOperatorPub, unilateralExitDelay: String(UNILATERAL_EXIT_DELAY) }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    }),
    startFakeSolver(),
  ]);
  creator = await createOfflineSwapCoordinator(swapSettings());
});

afterAll(async () => {
  await Promise.all([operator.close(), solver.close()]);
});

describe("createOfflineSwapCoordinator", () => {
  it("uses discovery order when solver ranking fails", async () => {
    const error = new Error("ranking unavailable");
    const backup = candidate("backup");
    Object.defineProperty(backup.market, "base_asset", { get: () => { throw error; } });
    const attempts: string[] = [];
    const warn = vi.fn();
    const coordinated = await createOfflineSwapCoordinator(swapSettings({
      discovery: { selectLightningReceive: () => [candidate(), backup] },
      routing: { mode: "cost" },
      logger: { info: vi.fn(), warn, error: vi.fn() },
      transportFactory: (target) => {
        attempts.push(target.name);
        return httpTransport(solver.baseUrl);
      },
    }));
    try {
      const swap = await coordinated.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
      expect(attempts).toEqual(["registry"]);
      expect(swap.recovery.solverName).toBe("registry");
      expect(warn).toHaveBeenCalledWith("solver_routing_ranking_failed", { error });
    } finally {
      await coordinated.close?.();
    }
  });

  it.each(["transport setup", "quote request"])("fails over after a %s failure and pins the successful solver", async (failure) => {
    const attempts: string[] = [];
    const preferredPubkey = "aa".repeat(32);
    const candidates = ["registry", "unavailable"].map((name): SolverCandidate => ({
      name,
      discoveryPubkey: name === "unavailable" ? preferredPubkey : solverPub.slice(2),
      relays: ["wss://relay.invalid"],
      source: `manual:${name}`,
      sourceType: "local",
      market: {
        ...solverCard("registry", 30, "mutinynet").markets[0]!,
        solver: name,
        discovery_pubkey: name === "unavailable" ? preferredPubkey : solverPub.slice(2),
        transports: { nostr: { relays: ["wss://relay.invalid"] } },
        source: `manual:${name}`,
        sourceType: "local",
      },
    }));
    const failover = await createOfflineSwapCoordinator({
      discovery: { selectLightningReceive: () => candidates },
      routing: { mode: "cost", preferFirst: preferredPubkey },
      arkServerUrl: operator.baseUrl,
      transportFactory: (candidate) => {
        attempts.push(candidate.name);
        if (candidate.name === "unavailable" && failure === "transport setup") throw new Error("invalid transport key");
        return {
          requestQuote: async (request) => {
            if (candidate.name === "unavailable") throw new Error("timeout");
            const transport = (await import("@arkade-os/swap/protocol")).httpTransport(solver.baseUrl);
            try { return await transport.requestQuote(request); } finally { await transport.close(); }
          },
          status: async () => null,
          close: async () => {},
        };
      },
    });

    const swap = await failover.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
    expect(attempts).toEqual(["unavailable", "registry"]);
    expect(swap.recovery).toMatchObject({ version: 2, solverName: "registry", solverPubkey: solverPub.slice(2), rfqId: swap.swapId });
    await failover.close?.();
  });

  it("quotes a corridor receive and returns the solver's hold invoice", async () => {
    const swap = await creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });

    expect(swap.preimageHash).toBe(createHash("sha256").update(Buffer.from(swap.preimage, "hex")).digest("hex"));
    expect(swap.swapId).toMatch(/^[0-9a-f]{64}$/);
    expect(swap.invoice).toMatch(/^lnbc500000p1/);

    const r = solver.requests.at(-1)!;
    expect(r.type).toBe("rfq_request");
    expect(r.pair).toBe("lightning:BTC->arkade:BTC");
    expect(r.amount_side).toBe("from");
    expect(r.amount).toBe(50);
    expect(r.profile.payment_hash).toBe(swap.preimageHash);
    expect(r.profile.payout_address).toBe(RECEIVE);
    expect(r.profile.payout_pubkey).toBe(CLAIM_PUBKEY.slice(2));
    expect(r.profile.claim_packet).toBeUndefined();
    expect(r.contract_versions).toEqual([UNIFIED_HTLC_V1]);
    expect(r.profile.emulator_pubkey).toBeUndefined();
    // The covenant derivation agrees with the solver's, so the quoted lockup passes.
    expect(swap.lockupAddress).toMatch(/^tark1/);
  });

  it("returns the invoice pay deadline as invoiceExpiresAt", async () => {
    // The default invoice lives 3600s against a quote valid for 600s.
    const swap = await creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
    expect(swap.invoiceExpiresAt).toBe(solver.issuedAt! + 600);
  });

  it("invoiceExpiresAt is the earlier of the invoice expiry and the quote's valid_until", async () => {
    solver.mode.invoiceExpirySeconds = 300;
    try {
      const swap = await creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
      expect(swap.invoiceExpiresAt).toBe(solver.issuedAt! + 300);
    } finally {
      solver.mode.invoiceExpirySeconds = undefined;
    }
  });

  it("registers the lockup for self-claim without touching the quote's receiver role", async () => {
    const registrations: { swapId: string; expectedAmount: number; lockup: string }[] = [];
    const selfClaiming = await createOfflineSwapCoordinator(swapSettings({
      selfClaimer: {
        register: (r) =>
          registrations.push({ swapId: r.swapId, expectedAmount: r.expectedAmount, lockup: r.script.address("tark", operatorXonly).encode() }),
        claim: async () => ({ state: "skipped", reason: "unfunded" }),
      },
    }));

    const swap = await selfClaiming.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });

    const r = solver.requests.at(-1)!;
    // The user keeps the receiver role, and with it their own claim paths.
    expect(r.profile.payout_pubkey).toBe(CLAIM_PUBKEY.slice(2));
    expect(r.profile.payout_address).toBe(RECEIVE);
    expect(registrations).toEqual([{ swapId: swap.swapId, expectedAmount: 49, lockup: swap.lockupAddress }]);
    expect(typeof selfClaiming.selfClaim).toBe("function");
    // Absent without a claimer, so the poller can tell the two builds apart.
    expect(creator.selfClaim).toBeUndefined();
  });

  it("restores self-claim with the operator key committed in the recovery script", async () => {
    const swap = await creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
    const register = vi.fn();
    const claim = vi.fn(async () => ({ state: "skipped", reason: "unfunded" } as const));
    activeOperatorPub = rotatedOperatorPub;
    try {
      const restarted = await createOfflineSwapCoordinator(swapSettings({
        discovery: { selectLightningReceive: () => [] },
        selfClaimer: { register, claim },
      }));

      await expect(restarted.selfClaim!(swap.swapId, swap.preimage, swap.recovery)).resolves.toEqual({ state: "skipped", reason: "unfunded" });
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ swapId: swap.swapId, expectedAmount: swap.recovery.expectedAmount }));
      expect(claim).toHaveBeenCalledWith(swap.swapId, swap.preimage);
      await restarted.close?.();
    } finally {
      activeOperatorPub = operatorPub;
    }
  });

  it("reports the solver's own state for a swap, unknown as undefined", async () => {
    const swap = await creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
    expect(await creator.status!(swap.swapId)).toBeUndefined();
    solver.statuses.set(swap.swapId, "expired");
    expect(await creator.status!(swap.swapId)).toBe("expired");
    expect(await creator.isSettled(swap.swapId)).toBe(false);
  });

  it("follows solver status for isSettled", async () => {
    const swap = await creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
    expect(await creator.isSettled(swap.swapId)).toBe(false); // 404 → unknown
    solver.statuses.set(swap.swapId, "funded");
    expect(await creator.isSettled(swap.swapId)).toBe(false);
    solver.statuses.set(swap.swapId, "settled");
    expect(await creator.isSettled(swap.swapId)).toBe(true);

    const endpoints: unknown[] = [];
    const restarted = await createOfflineSwapCoordinator(swapSettings({
      discovery: { selectLightningReceive: () => [] },
      transportFactory: (endpoint) => { endpoints.push(endpoint); return httpTransport(solver.baseUrl); },
    }));
    expect(await restarted.isSettled(swap.swapId, swap.recovery)).toBe(true);
    expect(endpoints).toEqual([expect.objectContaining({
      name: swap.recovery.solverName,
      discoveryPubkey: swap.recovery.solverPubkey,
      relays: swap.recovery.relays,
    })]);
    await restarted.close?.();
  });

  it("retries a failed status read with a new transport to the persisted solver", async () => {
    const swap = await creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
    const error = new Error("no relay accepted the RFQ message");
    const failedStatus = vi.fn().mockRejectedValue(error);
    const close = vi.fn(async () => {});
    const discover = vi.fn(() => []);
    const transportFactory = vi.fn()
      .mockReturnValueOnce({ ...httpTransport(solver.baseUrl), status: failedStatus, close })
      .mockImplementation(() => httpTransport(solver.baseUrl));
    const restarted = await createOfflineSwapCoordinator(swapSettings({
      discovery: { selectLightningReceive: discover },
      transportFactory,
    }));
    try {
      await expect(restarted.status!(swap.swapId, swap.recovery)).rejects.toBe(error);
      expect(close).toHaveBeenCalledTimes(1);
      solver.statuses.set(swap.swapId, "expired");
      await expect(restarted.status!(swap.swapId, swap.recovery)).resolves.toBe("expired");
      const endpoint = { name: swap.recovery.solverName, discoveryPubkey: swap.recovery.solverPubkey, relays: swap.recovery.relays };
      expect(transportFactory.mock.calls).toEqual([[endpoint], [endpoint]]);
      expect(failedStatus).toHaveBeenCalledWith(swap.swapId);
      expect(discover).not.toHaveBeenCalled();
    } finally {
      await restarted.close?.();
    }
  });

  it("closes a terminal swap transport once and removes it from the pinned set", async () => {
    const close = vi.fn(async () => {});
    const bounded = await createOfflineSwapCoordinator(swapSettings({
      transportFactory: () => ({ ...httpTransport(solver.baseUrl), close }),
    }));
    const swap = await bounded.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
    await bounded.release?.(swap.swapId);
    await bounded.release?.(swap.swapId);
    await bounded.prune?.([]);
    expect(close).toHaveBeenCalledTimes(1);
    await bounded.close?.();
  });

  it("refuses an invoice on a different payment hash", async () => {
    solver.mode.wrongHash = true;
    try {
      await expect(creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/pays/);
    } finally {
      solver.mode.wrongHash = false;
    }
  });

  it.each([
    { amountSide: "from" as const, maxPayAmountSat: 999 },
    { maxPayAmountSat: 1050 },
    { amountSide: "to" as const },
    { amountSide: "to" as const, maxPayAmountSat: 1000.5 },
  ])("rejects invalid payer-ceiling arguments before requesting a quote: %j", async (params) => {
    const before = solver.requests.length;
    await expect(creator.create({ amountSat: 1000, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY, ...params })).rejects.toThrow(/payer|maximum/i);
    expect(solver.requests).toHaveLength(before);
  });

  it("targets net receive amount and returns a higher invoice without changing the payout", async () => {
    const [swap, other] = await Promise.all([0, 1].map(() => creator.create({ amountSat: 1000, amountSide: "to", maxPayAmountSat: 1050, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })));
    expect(swap.invoice).not.toBe(other.invoice);
    expect(swap.preimageHash).not.toBe(other.preimageHash);
    expect(solver.requests.at(-1)).toMatchObject({ amount: 1000, amount_side: "to" });
    expect(swap.recovery.expectedAmount).toBe(1000);
    expect(invoiceFactsFromBolt11(swap.invoice).amountSats).toBe(1001);
  });

  it.each([
    { invalidInvoice: "below the payer floor", minPayAmountSat: 1_005, fractionalInvoice: false },
    { invalidInvoice: "fractional", minPayAmountSat: 1_000, fractionalInvoice: true },
  ])("tries another quote when the preferred solver's invoice is $invalidInvoice", async ({ minPayAmountSat, fractionalInvoice }) => {
    const other = await startFakeSolver(8);
    const preferred = candidate("preferred");
    const backup = candidate("backup");
    const coordinated = await createOfflineSwapCoordinator(swapSettings({
      discovery: { selectLightningReceive: () => [preferred, backup] },
      routing: { mode: "cost", preferFirst: preferred.discoveryPubkey },
      transportFactory: (target) => httpTransport(target.name === "preferred" ? solver.baseUrl : other.baseUrl),
    }));
    solver.mode.fractionalInvoice = fractionalInvoice;
    try {
      const swap = await coordinated.create({
        amountSat: 1_000, amountSide: "to", minPayAmountSat, maxPayAmountSat: 1_020,
        receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY,
      });
      expect(invoiceFactsFromBolt11(swap.invoice).amountSats).toBe(1_008);
      expect(swap.recovery.solverName).toBe("backup");
      expect(swap.recovery.expectedAmount).toBe(1_000);
    } finally {
      solver.mode.fractionalInvoice = undefined;
      await coordinated.close?.();
      await other.close();
    }
  });

  it("rejects an excessive payer amount and a net quote that changes the receive amount", async () => {
    await expect(creator.create({ amountSat: 1000, amountSide: "to", maxPayAmountSat: 1000, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/maximum/);
    await expect(creator.create({ amountSat: 100000, amountSide: "to", maxPayAmountSat: 100001, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/payer bounds/);
    solver.mode.toAmountDelta = -1;
    try {
      await expect(creator.create({ amountSat: 1000, amountSide: "to", maxPayAmountSat: 1050, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/to_amount/);
    } finally { solver.mode.toAmountDelta = undefined; }
  });

  it("refuses a quote whose from_amount is not the requested amount", async () => {
    solver.mode.fromAmountDelta = 7;
    try {
      await expect(creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/from_amount/);
    } finally {
      solver.mode.fromAmountDelta = undefined;
    }
  });

  it("accepts canonical string amounts in a unified quote", async () => {
    solver.mode.amountsAsStrings = true;
    try {
      await expect(creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY }))
        .resolves.toMatchObject({ recovery: { expectedAmount: 49 } });
    } finally {
      solver.mode.amountsAsStrings = undefined;
    }
  });

  it("refuses a quote without the requested contract version before registering a claim", async () => {
    const register = vi.fn();
    const current = await createOfflineSwapCoordinator(swapSettings({
      selfClaimer: { register, claim: async () => ({ state: "skipped", reason: "unfunded" }) },
    }));
    solver.mode.legacyQuote = true;
    try {
      await expect(current.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY }))
        .rejects.toThrow(/did not quote unified-htlc-v1/);
      expect(register).not.toHaveBeenCalled();
    } finally {
      solver.mode.legacyQuote = undefined;
      await current.close?.();
    }
  });

  it("refuses a quote whose pay deadline has passed, before registering anything", async () => {
    const createContract = vi.fn(async () => ({}) as never);
    const gated = await createOfflineSwapCoordinator(swapSettings({ contracts: { createContract } }));
    solver.mode.expired = true;
    try {
      await expect(gated.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/expired at/);
    } finally {
      solver.mode.expired = false;
    }
    expect(createContract).not.toHaveBeenCalled();
  });

  it("refuses a quote whose refund opens under 30 minutes after the pay deadline", async () => {
    const createContract = vi.fn(async () => ({}) as never);
    const gated = await createOfflineSwapCoordinator(swapSettings({ contracts: { createContract } }));
    solver.mode.refundSoon = true;
    try {
      await expect(gated.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/refund_window check/);
    } finally {
      solver.mode.refundSoon = false;
    }
    expect(createContract).not.toHaveBeenCalled();
  });

  it("refuses a quote whose lockup address doesn't match the local derivation", async () => {
    solver.mode.bogusLockup = true;
    try {
      await expect(creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow();
    } finally {
      solver.mode.bogusLockup = false;
    }
  });

  it("rejects a malformed claimPublicKey and a wrong-network address", async () => {
    const requestsBefore = solver.requests.length;
    await expect(creator.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: "04" + "ab".repeat(32) })).rejects.toThrow(/claimPublicKey/);
    const mainnetAddr = new ArkAddress(secp256k1.utils.randomSecretKey(), secp256k1.utils.randomSecretKey(), "ark").encode();
    await expect(creator.create({ amountSat: 50, receiveAddress: mainnetAddr, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/prefix|network/i);
    expect(solver.requests).toHaveLength(requestsBefore); // neither attempt reached the solver
  });

  it("rejects amounts unsupported by every discovered card", async () => {
    const discovered = await createOfflineSwapCoordinator(swapSettings({
      discovery: { selectLightningReceive: () => [] },
    }));
    await expect(discovered.create({ amountSat: 500, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY })).rejects.toThrow(/no solver card supports/);
  });

  it("does not try a backup after accepting a validated invoice", async () => {
    const attempts: string[] = [];
    const noRequote = await createOfflineSwapCoordinator(swapSettings({
      discovery: { selectLightningReceive: () => [candidate("primary"), candidate("backup")] },
      transportFactory: (selected) => {
        attempts.push(selected.name);
        return httpTransport(solver.baseUrl);
      },
    }));
    await noRequote.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });
    expect(attempts).toEqual(["primary"]);
  });

  it("registers the lockup so the contract manager watches it", async () => {
    const createContract = vi.fn(async () => ({}) as never);
    const watched = await createOfflineSwapCoordinator(swapSettings({ contracts: { createContract } }));

    const swap = await watched.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });

    expect(createContract).toHaveBeenCalledWith(expect.objectContaining({
      type: "arkade",
      address: swap.lockupAddress,
      script: hex.encode(ArkAddress.decode(swap.lockupAddress).pkScript),
    }));
  });

  it("still hands over the invoice when the contract store refuses the lockup", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const degraded = await createOfflineSwapCoordinator(swapSettings({
      contracts: { createContract: async () => { throw new Error("disk full"); } },
    }));

    const swap = await degraded.create({ amountSat: 50, receiveAddress: RECEIVE, claimPublicKey: CLAIM_PUBKEY });

    expect(swap.invoice).toMatch(/^lnbc/);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"offline_lockup_register_failed"'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"swapRef":"${swap.swapId.slice(0, 12)}"`));
    warn.mockRestore();
  });
});
