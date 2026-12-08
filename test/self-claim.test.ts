import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { base64, hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  ArkAddress,
  ConditionWitness,
  CSVMultisigTapscript,
  Extension,
  PrevArkTxField,
  RestIndexerProvider,
  Transaction,
  getArkPsbtFields,
  scriptFromTapLeafScript,
  toXOnly,
  UnifiedHTLC,
} from "@arkade-os/sdk";
import { createSelfClaimer, observeLockupPayout } from "../src/covenant/self-claim.js";
import { lightningReceiveContract, unilateralClaimDelay } from "@arkade-os/swap/protocol";
import { ripemd160 } from "@noble/hashes/legacy.js";

// Against a fake Arkade operator + emulator over real HTTP, repo style. The fake
// echoes, so what these prove is the tx WE build: leaf, destination, no signature.

const UNILATERAL_EXIT_DELAY = 86_400;
const operatorPub = hex.encode(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
const operatorXonly = toXOnly(hex.decode(operatorPub), "operator");
const emulatorXonly = toXOnly(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true), "emulator");
const solverXonly = toXOnly(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true), "solver");
const solverRefundPkScript = new Uint8Array([0x51, 0x20, ...secp256k1.utils.randomSecretKey()]);
// A real x-only point: this becomes a taproot OUTPUT, and btc-signer rejects the
// off-curve key that 32 random bytes are half the time.
const payoutXonly = toXOnly(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true), "payout");
const PAYOUT = new ArkAddress(operatorXonly, payoutXonly, "tark").encode();
const PAYOUT_PKSCRIPT = ArkAddress.decode(PAYOUT).pkScript;
const ELSEWHERE_PKSCRIPT = new ArkAddress(
  operatorXonly,
  toXOnly(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true), "elsewhere"),
  "tark",
).pkScript;
const CHECKPOINT_TAPSCRIPT = hex.encode(
  CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: 1024n }, pubkeys: [operatorXonly] }).script,
);

const PREIMAGE = randomBytes(32);
const PAYMENT_HASH = createHash("sha256").update(PREIMAGE).digest("hex");
const REFUND_LOCKTIME = Math.floor(Date.now() / 1000) + 7200;

let ark: { baseUrl: string; close: () => Promise<void> };
let vtxos: ReturnType<typeof wireVtxo>[];
let virtualTxs: Map<string, string>;
let submitted: { arkTx: string; checkpointTxs: string[] }[];
let signedArkTxOverride: string | undefined;

/** Keyed by the txid it actually hashes to, so PrevArkTx resolution can find it. */
function fundingTx(lockupPkScript: Uint8Array, valueSat: number): { txid: string; psbt: string } {
  const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({ txid: randomBytes(32), index: 0 });
  tx.addOutput({ script: lockupPkScript, amount: BigInt(valueSat) });
  return { txid: tx.id, psbt: base64.encode(tx.toPSBT()) };
}

function wireVtxo(opts: { txid: string; valueSat: number; script: string }) {
  return {
    outpoint: { txid: opts.txid, vout: 0 },
    amount: String(opts.valueSat),
    createdAt: String(Math.floor(Date.now() / 1000)),
    script: opts.script,
    isSpent: false,
    isSwept: false,
    isPreconfirmed: true,
    commitmentTxids: [],
    spentBy: "",
    settledBy: "",
    arkTxid: opts.txid,
    isUnrolled: false,
    expiresAt: String(Math.floor(Date.now() / 1000) + 86_400),
  };
}

function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => resolve(JSON.parse(d)));
  });
}

beforeAll(async () => {
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const url = new URL(req.url ?? "", "http://x");
    if (url.pathname === "/v1/info") {
      res.end(
        JSON.stringify({
          network: "mutinynet",
          signerPubkey: operatorPub,
          forfeitPubkey: operatorPub,
          unilateralExitDelay: String(UNILATERAL_EXIT_DELAY),
          checkpointTapscript: CHECKPOINT_TAPSCRIPT,
        }),
      );
      return;
    }
    if (url.pathname === "/v1/indexer/vtxos") {
      const scripts = url.searchParams.getAll("scripts");
      const live = url.searchParams.get("spendableOnly") === "true";
      res.end(JSON.stringify({ vtxos: vtxos.filter((v) => scripts.includes(v.script) && !(live && v.isSpent)), page: { current: 1, next: 1, total: 1 } }));
      return;
    }
    const virtual = /^\/v1\/indexer\/virtualTx\/(.+)$/.exec(url.pathname);
    if (virtual) {
      const txs = decodeURIComponent(virtual[1]!).split(",").map((id) => virtualTxs.get(id)).filter(Boolean);
      res.end(JSON.stringify({ txs, page: { current: 1, next: 1, total: 1 } }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/tx") {
      const body = (await readBody(req)) as { arkTx: string; checkpointTxs: string[] };
      submitted.push(body);
      res.end(JSON.stringify({ signedArkTx: signedArkTxOverride ?? body.arkTx, signedCheckpointTxs: body.checkpointTxs }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  ark = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
      });
    });
  });
});
afterAll(() => ark.close());
beforeEach(() => {
  vtxos = [];
  virtualTxs = new Map();
  submitted = [];
  signedArkTxOverride = undefined;
});

/** A claimer plus the lockup a solver would have funded for it. */
function registered(opts: {
  swapId: string;
  expectedAmount: number;
  refundLocktime?: number;
  emulator?: { submitTx(arkTx: string, checkpointTxs: string[]): Promise<{ signedArkTx: string; signedCheckpointTxs: string[] }> };
}) {
  const claimer = createSelfClaimer({
    arkServerUrl: ark.baseUrl,
    emulatorUrl: ark.baseUrl,
    ...(opts.emulator ? { emulator: opts.emulator } : {}),
  });
  const script = lightningReceiveContract({
    solverPubkey: solverXonly,
    refundLocktime: opts.refundLocktime ?? REFUND_LOCKTIME,
    operatorPubkey: operatorXonly,
    paymentHash: PAYMENT_HASH,
    claimDelay: unilateralClaimDelay(UNILATERAL_EXIT_DELAY),
    emulatorPubkey: emulatorXonly,
    solverRefundPkScript,
    payoutPubkey: payoutXonly,
    payoutPkScript: PAYOUT_PKSCRIPT,
  });
  claimer.register({ swapId: opts.swapId, script, expectedAmount: opts.expectedAmount });
  return { claimer, script, lockupScript: hex.encode(script.pkScript) };
}

/** One more solver-funded output at the lockup — piecemeal funding is a real state. */
function addOutput(r: ReturnType<typeof registered>, valueSat: number): string {
  const { txid, psbt } = fundingTx(r.script.pkScript, valueSat);
  virtualTxs.set(txid, psbt);
  vtxos.push(wireVtxo({ txid, valueSat, script: r.lockupScript }));
  return txid;
}

function funded(opts: Parameters<typeof registered>[0] & { valueSat: number }) {
  const r = registered(opts);
  return { ...r, txid: addOutput(r, opts.valueSat) };
}

/** The lockup spent by an ark tx this server did not build, paying `to`. */
function alreadySpent(r: { script: { pkScript: Uint8Array }; lockupScript: string }, valueSat: number, to: { script: Uint8Array; amount: bigint }): string {
  const { txid } = fundingTx(r.script.pkScript, valueSat);
  const checkpointId = hex.encode(randomBytes(32));
  const spend = new Transaction({ version: 3, allowUnknownOutputs: true });
  spend.addInput({ txid: hex.decode(checkpointId), index: 0 });
  spend.addOutput(to);
  virtualTxs.set(spend.id, base64.encode(spend.toPSBT()));
  vtxos.push({ ...wireVtxo({ txid, valueSat, script: r.lockupScript }), isSpent: true, spentBy: checkpointId, arkTxid: spend.id });
  return spend.id;
}

describe("createSelfClaimer", () => {
  it("pushes the covenant-pinned nonInteractiveClaim leaf, signing nothing itself", async () => {
    const { claimer, script, txid } = funded({ swapId: "swap-1", expectedAmount: 4_900, valueSat: 4_900 });

    const outcome = await claimer.claim("swap-1", hex.encode(PREIMAGE));

    expect(outcome).toMatchObject({ state: "claimed" });
    expect(submitted).toHaveLength(1);

    const checkpoint = Transaction.fromPSBT(base64.decode(submitted[0].checkpointTxs[0]));
    expect(hex.encode(checkpoint.getInput(0).txid!)).toBe(txid);
    const [nicLeaf, arkadeScript] = script.nonInteractiveClaim();
    expect(hex.encode(scriptFromTapLeafScript(checkpoint.getInput(0).tapLeafScript![0]))).toBe(
      hex.encode(scriptFromTapLeafScript(nicLeaf)),
    );
    // Not the unconstrained collaborative leaf, which would let us pay anywhere.
    expect(hex.encode(scriptFromTapLeafScript(nicLeaf))).not.toBe(hex.encode(scriptFromTapLeafScript(script.claim())));

    const arkTx = Transaction.fromPSBT(base64.decode(submitted[0].arkTx));
    // No key of ours is in the leaf, so nothing here is ours to sign.
    expect(arkTx.getInput(0).tapScriptSig ?? []).toHaveLength(0);
    expect(getArkPsbtFields(arkTx, 0, ConditionWitness)[0]?.map(hex.encode)).toEqual([hex.encode(PREIMAGE)]);
    expect(getArkPsbtFields(checkpoint, 0, ConditionWitness)[0]?.map(hex.encode)).toEqual([hex.encode(PREIMAGE)]);
    expect(getArkPsbtFields(arkTx, 0, PrevArkTxField)).toHaveLength(1);

    // Output 0 is what the covenant checks, and it is the covenant's own receiverPkScript.
    expect(hex.encode(arkTx.getOutput(0).script!)).toBe(
      hex.encode(script.options.nonInteractiveParameters!.receiverPkScript),
    );
    expect(hex.encode(arkTx.getOutput(0).script!)).toBe(hex.encode(PAYOUT_PKSCRIPT));
    expect(arkTx.getOutput(0).amount).toBe(4_900n);

    // Output 1 carries the emulator packet naming the covenant script it must run.
    const ext = arkTx.getOutput(1).script!;
    expect(Extension.isExtension(ext)).toBe(true);
    const entries = Extension.fromBytes(ext).getEmulatorPacket()!.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].vin).toBe(0);
    expect(hex.encode(entries[0].script)).toBe(hex.encode(arkadeScript));
  });

  it("skips, and submits nothing, when the lockup is not yet funded", async () => {
    const { claimer } = registered({ swapId: "swap-2", expectedAmount: 4_900 });

    expect(await claimer.claim("swap-2", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "unfunded" });
    expect(submitted).toHaveLength(0);
  });

  it("reports the claim an earlier pass landed, off the spend rather than a lost reply", async () => {
    const r = funded({ swapId: "swap-13", expectedAmount: 4_900, valueSat: 2_500 });
    addOutput(r, 2_400);
    const landed = await r.claimer.claim("swap-13", hex.encode(PREIMAGE));
    const arkTx = Transaction.fromPSBT(base64.decode(submitted[0].arkTx));
    const checkpoints = submitted[0].checkpointTxs.map((c) => Transaction.fromPSBT(base64.decode(c)).id);
    virtualTxs.set(arkTx.id, submitted[0].arkTx);
    vtxos = vtxos.map((v, i) => ({ ...v, isSpent: true, spentBy: checkpoints[i]!, arkTxid: arkTx.id }));
    submitted = [];
    r.claimer.register({ swapId: "swap-13", script: r.script, expectedAmount: 4_900 });

    expect(landed).toEqual({ state: "claimed", arkTxid: arkTx.id });
    expect(await r.claimer.claim("swap-13", hex.encode(PREIMAGE))).toEqual(landed);
    expect(submitted).toHaveLength(0);
  });

  it("reports the claim it built when the emulator fails after arkd took the tx", async () => {
    let sent: string | undefined;
    const r = funded({
      swapId: "swap-14",
      expectedAmount: 4_900,
      valueSat: 4_900,
      emulator: {
        submitTx: async (arkTx, checkpointTxs) => {
          const spend = Transaction.fromPSBT(base64.decode(arkTx));
          sent = spend.id;
          virtualTxs.set(spend.id, arkTx);
          const spentBy = Transaction.fromPSBT(base64.decode(checkpointTxs[0]!)).id;
          vtxos = vtxos.map((v) => ({ ...v, isSpent: true, spentBy, arkTxid: spend.id }));
          throw new Error("Failed to submit tx to emulator: internal error");
        },
      },
    });

    expect(await r.claimer.claim("swap-14", hex.encode(PREIMAGE))).toEqual({ state: "claimed", arkTxid: sent });
  });

  it("still reports the emulator's failure when the claim did not land", async () => {
    const r = funded({
      swapId: "swap-15",
      expectedAmount: 4_900,
      valueSat: 4_900,
      emulator: { submitTx: async () => { throw new Error("Failed to submit tx to emulator: internal error"); } },
    });

    await expect(r.claimer.claim("swap-15", hex.encode(PREIMAGE))).rejects.toMatchObject({
      message: "Failed to submit tx to emulator: internal error",
    });
  });

  it("never reports a claim for a spend paying anywhere but the covenant's receiver", async () => {
    const r = registered({ swapId: "swap-16", expectedAmount: 4_900 });
    alreadySpent(r, 4_900, { script: ELSEWHERE_PKSCRIPT, amount: 4_900n });

    expect(await r.claimer.claim("swap-16", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "unfunded" });
    expect(submitted).toHaveLength(0);
  });

  it("never reports a claim for a spend paying the receiver less than it took", async () => {
    const r = registered({ swapId: "swap-17", expectedAmount: 4_900 });
    alreadySpent(r, 4_900, { script: PAYOUT_PKSCRIPT, amount: 4_899n });

    expect(await r.claimer.claim("swap-17", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "unfunded" });
    expect(submitted).toHaveLength(0);
  });

  it("is idempotent: a retry after a successful claim submits nothing more", async () => {
    const { claimer } = funded({ swapId: "swap-3", expectedAmount: 4_900, valueSat: 4_900 });

    expect((await claimer.claim("swap-3", hex.encode(PREIMAGE))).state).toBe("claimed");
    expect(await claimer.claim("swap-3", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "unregistered" });
    expect(submitted).toHaveLength(1);
  });

  it("refuses to reveal the preimage for a lockup funded below the quoted amount", async () => {
    const { claimer } = funded({ swapId: "swap-4", expectedAmount: 4_900, valueSat: 4_899 });

    expect(await claimer.claim("swap-4", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "underfunded" });
    expect(submitted).toHaveLength(0);
  });

  it("refuses a multi-output lockup whose outputs SUM below the quote", async () => {
    const r = funded({ swapId: "swap-6", expectedAmount: 4_900, valueSat: 2_400 });
    addOutput(r, 2_400);

    expect(await r.claimer.claim("swap-6", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "underfunded" });
    expect(submitted).toHaveLength(0);
  });

  it("aggregates a piecemeal-funded lockup into one claim, output i paying input i's value", async () => {
    const r = funded({ swapId: "swap-8", expectedAmount: 4_900, valueSat: 2_500 });
    const second = addOutput(r, 3_100);

    expect(await r.claimer.claim("swap-8", hex.encode(PREIMAGE))).toMatchObject({ state: "claimed" });

    expect(submitted).toHaveLength(1);
    expect(submitted[0].checkpointTxs).toHaveLength(2);
    const arkTx = Transaction.fromPSBT(base64.decode(submitted[0].arkTx));
    expect(arkTx.inputsLength).toBe(2);
    // Two payouts, then the packet, then buildOffchainTx's own P2A.
    expect(arkTx.outputsLength).toBe(4);
    expect([0, 1].map((i) => hex.encode(arkTx.getOutput(i).script!))).toEqual([
      hex.encode(PAYOUT_PKSCRIPT),
      hex.encode(PAYOUT_PKSCRIPT),
    ]);
    // The covenant reads output[i] against input[i], so these may not be merged or reordered.
    expect([arkTx.getOutput(0).amount, arkTx.getOutput(1).amount]).toEqual([2_500n, 3_100n]);
    expect(submitted[0].checkpointTxs.map((c) => hex.encode(Transaction.fromPSBT(base64.decode(c)).getInput(0).txid!))).toEqual([
      r.txid,
      second,
    ]);

    const ext = arkTx.getOutput(2).script!;
    expect(Extension.isExtension(ext)).toBe(true);
    expect(Extension.fromBytes(ext).getEmulatorPacket()!.entries.map((e) => e.vin)).toEqual([0, 1]);

    for (const i of [0, 1]) {
      expect(getArkPsbtFields(arkTx, i, ConditionWitness)[0]?.map(hex.encode)).toEqual([hex.encode(PREIMAGE)]);
      expect(getArkPsbtFields(arkTx, i, PrevArkTxField)).toHaveLength(1);
      const checkpoint = Transaction.fromPSBT(base64.decode(submitted[0].checkpointTxs[i]));
      expect(getArkPsbtFields(checkpoint, 0, ConditionWitness)[0]?.map(hex.encode)).toEqual([hex.encode(PREIMAGE)]);
    }
  });

  it("refuses to publish the preimage once the solver's refund deadline has passed", async () => {
    const { claimer } = funded({
      swapId: "swap-9",
      expectedAmount: 4_900,
      valueSat: 4_900,
      refundLocktime: Math.floor(Date.now() / 1000) - 60,
    });

    expect(await claimer.claim("swap-9", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "expired", funded: true });
    expect(submitted).toHaveLength(0);
  });

  it("reports an expired lockup nobody funded as unpaid, then forgets the swap", async () => {
    const { claimer } = registered({ swapId: "swap-11", expectedAmount: 4_900, refundLocktime: Math.floor(Date.now() / 1000) - 60 });

    expect(await claimer.claim("swap-11", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "expired", funded: false });
    expect(await claimer.claim("swap-11", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "unregistered" });
  });

  it("counts an expired lockup the solver already reclaimed as funded", async () => {
    const r = registered({ swapId: "swap-12", expectedAmount: 4_900, refundLocktime: Math.floor(Date.now() / 1000) - 60 });
    const { txid } = fundingTx(r.script.pkScript, 4_900);
    vtxos.push({ ...wireVtxo({ txid, valueSat: 4_900, script: r.lockupScript }), isSpent: true, spentBy: "ab".repeat(32) });

    expect(await r.claimer.claim("swap-12", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "expired", funded: true });
  });

  it("recognises a claim that landed before a refund deadline the server slept through", async () => {
    const r = registered({ swapId: "swap-18", expectedAmount: 4_900, refundLocktime: Math.floor(Date.now() / 1000) - 60 });
    const arkTxid = alreadySpent(r, 4_900, { script: PAYOUT_PKSCRIPT, amount: 4_900n });

    expect(await r.claimer.claim("swap-18", hex.encode(PREIMAGE))).toEqual({ state: "claimed", arkTxid });
    expect(submitted).toHaveLength(0);
  });

  it("still claims under a block-height refund locktime, which is no wall-clock deadline", async () => {
    const { claimer } = funded({ swapId: "swap-10", expectedAmount: 4_900, valueSat: 4_900, refundLocktime: 900_000 });

    expect((await claimer.claim("swap-10", hex.encode(PREIMAGE))).state).toBe("claimed");
    expect(submitted).toHaveLength(1);
  });

  it("skips a swap it never quoted (nothing to rebuild the covenant from)", async () => {
    const { claimer } = registered({ swapId: "swap-5", expectedAmount: 4_900 });

    expect(await claimer.claim("never-seen", hex.encode(PREIMAGE))).toEqual({ state: "skipped", reason: "unregistered" });
    expect(submitted).toHaveLength(0);
  });

  it("reports the txid of the transaction it built, not one read back from the emulator", async () => {
    const { claimer } = funded({ swapId: "swap-7", expectedAmount: 4_900, valueSat: 4_900 });
    // The emulator only adds witness data, which cannot change a txid, so the reply
    // is not a source of truth for it — garbage here must not matter.
    signedArkTxOverride = "not-a-psbt";

    const outcome = await claimer.claim("swap-7", hex.encode(PREIMAGE));

    expect(submitted).toHaveLength(1);
    expect(outcome).toEqual({
      state: "claimed",
      arkTxid: Transaction.fromPSBT(base64.decode(submitted[0].arkTx)).id,
    });
  });
});

// What the poller reads: no registration, no emulator, no key.
describe("observeLockupPayout", () => {
  const indexer = () => new RestIndexerProvider(ark.baseUrl);

  it("proves a unified payout from a full-value input even when other deposits share the lockup", async () => {
    const script = UnifiedHTLC.script({
      rail: "arkade",
      sender: solverXonly,
      receiver: payoutXonly,
      operatorKey: operatorXonly,
      preimageHash: ripemd160(hex.decode(PAYMENT_HASH)),
      refundLocktime: BigInt(REFUND_LOCKTIME),
      claimDelay: { type: "seconds", value: 1024n },
      jointRefundDelay: { type: "seconds", value: 1536n },
      soloRefundDelay: { type: "seconds", value: 7680n },
      senderScript: solverRefundPkScript.slice(2),
      receiverScript: PAYOUT_PKSCRIPT.slice(2),
      minClaimSat: 4900n,
      claimFeeCapSat: 0n,
    });
    const lockup = { script, lockupScript: hex.encode(script.pkScript) };
    alreadySpent(lockup, 200, { script: PAYOUT_PKSCRIPT, amount: 200n });
    alreadySpent(lockup, 5_000, { script: ELSEWHERE_PKSCRIPT, amount: 5_000n });
    expect(await observeLockupPayout(script, indexer())).toBeUndefined();
    const payout = alreadySpent(lockup, 4_900, { script: PAYOUT_PKSCRIPT, amount: 4_900n });
    expect(await observeLockupPayout(script, indexer())).toBe(payout);
  });

  it("reports a payout pushed by someone else, keyed off the spend", async () => {
    const r = registered({ swapId: "swap-observed", expectedAmount: 4_900 });
    const spendId = alreadySpent(r, 4_900, { script: PAYOUT_PKSCRIPT, amount: 4_900n });

    expect(await observeLockupPayout(r.script, indexer())).toBe(spendId);
  });

  it("reports nothing for a spend paying anywhere but the covenant's receiver", async () => {
    const r = registered({ swapId: "swap-refunded", expectedAmount: 4_900 });
    alreadySpent(r, 4_900, { script: ELSEWHERE_PKSCRIPT, amount: 4_900n });

    expect(await observeLockupPayout(r.script, indexer())).toBeUndefined();
  });

  it("reports nothing for a lockup the solver funded and nobody has claimed", async () => {
    const r = funded({ swapId: "swap-open", expectedAmount: 4_900, valueSat: 4_900 });

    expect(await observeLockupPayout(r.script, indexer())).toBeUndefined();
  });
});
