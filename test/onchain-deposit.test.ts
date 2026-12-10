import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { hex } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { ExecutorContractHandler, ExecutorRequestError, getNetwork, timelockToSequence } from "@arkade-os/sdk";
import { BOARDING_ARTIFACT } from "./e2e/support/boarding-artifact.js";
import {
  BOARD_TO_TEMPLATE_ID,
  BOARDING_MARGIN_MS,
  DEPOSIT_LIFETIME_MS,
  createOnchainDeposits,
  type OnchainDepositTerms,
} from "../src/covenant/onchain-deposit.js";

const key = (fill: number) => secp256k1.getPublicKey(new Uint8Array(32).fill(fill), true);
const owner = key(1);
const operator = key(2);
const emulator = key(3);
const sequence = Number(timelockToSequence({ value: 604_672n, type: "seconds" }));

const sdkScript = (template: "renewal" | "boarding") => ExecutorContractHandler.createScript(ExecutorContractHandler.serializeParams({
  template,
  owner,
  exitDelay: Number(timelockToSequence({ value: 86_528n, type: "seconds" })),
  renewalWindow: 3600,
  maxFee: 500,
  ...(template === "boarding" ? { boardingExitDelay: sequence } : {}),
  batchCosignerPubKey: key(4),
  operatorPubKey: operator,
  emulatorPubKey: emulator,
}));

const covenantScript = "5120" + hex.encode(sdkScript("renewal").pkScript.subarray(2));
const terms: OnchainDepositTerms = {
  templateId: BOARD_TO_TEMPLATE_ID,
  owner: hex.encode(owner),
  boardingExitDelay: sequence,
  program: covenantScript.slice(4),
  maxFee: 500,
  operatorPubkey: hex.encode(operator.subarray(1)),
  emulatorPubkey: hex.encode(emulator),
};
const stock = readFileSync(new URL("./e2e/support/sdk-board.json", import.meta.url), "utf8");
const boardTo = readFileSync(new URL("./e2e/support/board_to.json", import.meta.url), "utf8");
const template = { id: BOARD_TO_TEMPLATE_ID, document: boardTo, status: "active", artifactIds: [], params: [], type: "proof" };

const deposits = (registered: (variables: Record<string, string>) => string) => {
  const calls: { variables: Record<string, string>; expiresAt?: number }[] = [];
  const executor: Parameters<typeof createOnchainDeposits>[0]["executor"] = {
    getArtifact: async (id) => ({ id, document: JSON.stringify(BOARDING_ARTIFACT) }),
    getTemplate: async (id) => ({ ...template, id, document: id === BOARD_TO_TEMPLATE_ID ? boardTo : stock }),
    registerTemplate: vi.fn(async () => template),
    registerDelegation: async (templateId, variables, options) => {
      expect(templateId).toBe(BOARD_TO_TEMPLATE_ID);
      calls.push({ variables, ...(options?.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}) });
      return {
        id: 1,
        inputs: [{ name: "deposit", onchain: true, script: registered(variables), address: sdkScript("boarding").onchainAddress(getNetwork("mutinynet")) }],
        status: "active", templateId, variables,
      };
    },
  };
  const issuer = () => createOnchainDeposits({
    executor,
    network: getNetwork("mutinynet"),
    keys: async () => ({ serverPubkey: operator, emulatorPubkey: emulator }),
    boardingExitDelay: 604_672n,
    maxFeeSats: 500,
    now: () => 1_000_000,
  });
  return { issuer, calls, executor };
};
const boardingScript = hex.encode(sdkScript("boarding").pkScript);

describe("onchain deposits", () => {
  it("registers the SDK boarding template with only the LNURL destination binding changed", async () => {
    const { issuer, executor } = deposits(() => boardingScript);
    executor.getTemplate = async (id) => {
      if (id === BOARD_TO_TEMPLATE_ID) throw new ExecutorRequestError("missing", 404);
      return { ...template, id, document: stock };
    };
    await issuer();
    expect(executor.registerTemplate).toHaveBeenCalledOnce();
    expect(executor.registerTemplate).toHaveBeenCalledWith(
      JSON.parse(boardTo),
      { signal: expect.any(AbortSignal) },
    );
  });

  it("refuses a substituted SDK artifact before it can register deposits", async () => {
    const { issuer, executor } = deposits(() => boardingScript);
    executor.getArtifact = async (id) => ({
      id,
      document: JSON.stringify({ ...BOARDING_ARTIFACT, contractName: "Different" }),
    });
    await expect(issuer()).rejects.toThrow(/different SDK boarding artifact/);
    expect(executor.registerTemplate).not.toHaveBeenCalled();
  });

  it("hands out the same address the SDK derives and the executor watches", async () => {
    const { issuer, calls, executor } = deposits(() => boardingScript);
    const deposit = await (await issuer()).issue({ owner: hex.encode(owner), covenantScript, watchMs: 604_800_000 });
    expect(executor.registerTemplate).not.toHaveBeenCalled();
    expect(deposit.terms).toEqual(terms);
    expect(deposit.address).toBe(sdkScript("boarding").onchainAddress(getNetwork("mutinynet")));
    expect(deposit.address.startsWith("tb1p")).toBe(true);
    expect(calls[0]!.variables).toEqual({
      owner: terms.owner,
      boarding_exit_delay: "9d0440", // (1 << 22) | 604672 / 512, little-endian
      program: terms.program,
      max_fee: "f401",
    });
    expect(calls[0]!.expiresAt).toBe(Math.floor((1_000_000 + DEPOSIT_LIFETIME_MS) / 1000));
    expect(deposit.payBy).toBe(1_000_000 + DEPOSIT_LIFETIME_MS - BOARDING_MARGIN_MS);
  });

  it("refuses a deposit the executor derives differently", async () => {
    const { issuer } = deposits(() => "5120" + "00".repeat(32));
    await expect((await issuer()).issue({ owner: hex.encode(owner), covenantScript, watchMs: 604_800_000 })).rejects.toThrow(/watch for this deposit script/);
  });

  it("shortens the deadline to a watch window under the executor's idle expiry", async () => {
    const { issuer, calls } = deposits(() => boardingScript);
    const depositsForWindow = await issuer();
    const deposit = await depositsForWindow.issue({ owner: hex.encode(owner), covenantScript, watchMs: 2 * 86_400_000 });
    expect(calls[0]!.expiresAt).toBe(Math.floor((1_000_000 + 2 * 86_400_000) / 1000));
    expect(deposit.payBy).toBe(1_000_000 + 86_400_000);
    await expect(depositsForWindow.issue({ owner: hex.encode(owner), covenantScript, watchMs: BOARDING_MARGIN_MS })).rejects.toThrow(/no time/);
  });
});
