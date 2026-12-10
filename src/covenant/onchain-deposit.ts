// Onchain payments that verify: a per-payment deposit address the executor boards,
// unattended, into a fresh covenant destination. The covenant identifies the payment
// and forwards it to the receiver, exactly as on the arkade rail.

import { createHash } from "node:crypto";
import { arkade, ExecutorRequestError, timelockToSequence, type RestExecutorProvider, type Network } from "@arkade-os/sdk";
import { ScriptNum } from "@scure/btc-signer";
import { hex } from "@scure/base";
import { toCompressed, toXOnly } from "./destination.js";

const SDK_BOARDING_TEMPLATE_ID = "2f8b8761c3d98230cbb170814643f591c29f737c0cf68f600f81920024dccbf8";
const SDK_BOARDING_ARTIFACT_ID = "e3c0fa053fbb529a252a1025e3453a41f01949f4e49d50de7dfe5d3510470ed3";
export const BOARD_TO_TEMPLATE_ID = "0f1f8e186fc25f449a8f7ecec9add809e247d6151a8448c2b076f0140f2e486a";

/** executord expires a delegation that never held a coin after 7 days, whatever its `expires_at`. */
export const DEPOSIT_LIFETIME_MS = 7 * 86_400_000;
/** Kept between the payer's deadline and the end of attribution, for a confirmation and a batch. */
export const BOARDING_MARGIN_MS = 86_400_000;

/** All a deposit commits to. Stored with the payment: a deposit the executor never
 *  boards leaves only the owner's `exit` leaf, and spending it needs every field. */
export interface OnchainDepositTerms {
  templateId: string;
  /** The receiver's claim key, compressed hex. */
  owner: string;
  /** BIP68 sequence. */
  boardingExitDelay: number;
  /** The covenant destination's witness program, hex. */
  program: string;
  maxFee: number;
  /** x-only hex. */
  operatorPubkey: string;
  /** Compressed hex. */
  emulatorPubkey: string;
}

export interface OnchainDeposit {
  address: string;
  terms: OnchainDepositTerms;
  /** Unix ms. */
  payBy: number;
}

export interface OnchainDeposits {
  issue(p: { owner: string; covenantScript: string; watchMs: number }): Promise<OnchainDeposit>;
}

type BoardingExecutor = Pick<RestExecutorProvider, "getArtifact" | "getTemplate" | "registerTemplate" | "registerDelegation">;

function documentId(document: object): string {
  const canonical = JSON.stringify(document, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
      : value);
  return createHash("sha256").update(canonical).digest("hex");
}

async function ensureBoardingTemplate(executor: BoardingExecutor, signal: AbortSignal): Promise<void> {
  let template;
  try {
    template = await executor.getTemplate(BOARD_TO_TEMPLATE_ID, { signal });
  } catch (error) {
    if (!(error instanceof ExecutorRequestError && error.status === 404)) throw error;
    const stock = await executor.getTemplate(SDK_BOARDING_TEMPLATE_ID, { signal });
    const board = JSON.parse(stock.document) as {
      variables: Record<string, string>;
      inputs: [{ contract: { arguments: Record<string, unknown> } }];
      outputs: [{ locking: unknown }];
    };
    if (stock.id !== SDK_BOARDING_TEMPLATE_ID || documentId(board) !== SDK_BOARDING_TEMPLATE_ID) {
      throw new Error("executor returned a different SDK boarding template");
    }

    // Keep the SDK template's input, spend path and schedule. Bind its payout to our covenant.
    delete board.variables.exit_delay;
    delete board.variables.renewal_window;
    board.variables.program = "bytes32";
    board.inputs[0].contract.arguments.renewalProgram = "<program>";
    board.outputs[0].locking = "5120<program>";
    if (documentId(board) !== BOARD_TO_TEMPLATE_ID) throw new Error("unexpected LNURL boarding template ID");
    template = await executor.registerTemplate(board, { signal });
  }
  if (template.id !== BOARD_TO_TEMPLATE_ID || template.status !== "active" ||
      documentId(JSON.parse(template.document)) !== BOARD_TO_TEMPLATE_ID) {
    throw new Error("executor does not serve the active LNURL boarding template");
  }
}

async function loadBoardingProgram(executor: BoardingExecutor, signal: AbortSignal): Promise<arkade.Program> {
  const response = await executor.getArtifact(SDK_BOARDING_ARTIFACT_ID, { signal });
  const artifact: unknown = JSON.parse(response.document);
  if (response.id !== SDK_BOARDING_ARTIFACT_ID || !arkade.isCompilerArtifact(artifact) ||
      documentId(artifact) !== SDK_BOARDING_ARTIFACT_ID) {
    throw new Error("executor returned a different SDK boarding artifact");
  }
  return arkade.programFromArtifact(artifact, { singleOperatorKey: false });
}

function depositScript(program: arkade.Program, terms: OnchainDepositTerms): InstanceType<typeof arkade.ArkadeProgramScript> {
  const operatorKey = hex.decode(terms.operatorPubkey);
  return new arkade.ArkadeProgramScript(program, {
    operatorKey,
    owner: hex.decode(terms.owner).subarray(1),
    boardingExitDelay: terms.boardingExitDelay,
    renewalProgram: hex.decode(terms.program),
    maxFee: terms.maxFee,
  }, { operatorKey, emulatorKey: hex.decode(terms.emulatorPubkey) });
}

const scriptNum = (n: number): string => hex.encode(ScriptNum().encode(BigInt(n)));

const depositVariables = (t: OnchainDepositTerms): Record<string, string> => ({
  owner: t.owner,
  boarding_exit_delay: scriptNum(t.boardingExitDelay),
  program: t.program,
  max_fee: scriptNum(t.maxFee),
});

export async function createOnchainDeposits(opts: {
  executor: BoardingExecutor;
  network: Network;
  /** The covenant provider's keys, so a deposit and the destination it boards into name the same signers. */
  keys: () => Promise<{ serverPubkey: Uint8Array; emulatorPubkey: Uint8Array }>;
  /** arkd's `boardingExitDelay`. */
  boardingExitDelay: bigint;
  maxFeeSats: number;
  requestTimeoutMs?: number;
  now?: () => number;
}): Promise<OnchainDeposits> {
  if (!Number.isSafeInteger(opts.maxFeeSats) || opts.maxFeeSats <= 0) throw new Error("maxFeeSats must be a positive integer");
  const delay = opts.boardingExitDelay;
  const boardingExitDelay = Number(timelockToSequence({ value: delay, type: delay < 512n ? "blocks" : "seconds" }));
  const now = opts.now ?? (() => Date.now());
  const requestTimeoutMs = opts.requestTimeoutMs ?? 5_000;
  const signal = AbortSignal.timeout(requestTimeoutMs);
  const program = await loadBoardingProgram(opts.executor, signal);
  await ensureBoardingTemplate(opts.executor, signal);
  return {
    async issue({ owner, covenantScript, watchMs }) {
      if (!/^5120[0-9a-f]{64}$/.test(covenantScript)) throw new Error("covenant script must be a P2TR pkScript");
      const lifetime = Math.min(watchMs, DEPOSIT_LIFETIME_MS);
      if (lifetime <= BOARDING_MARGIN_MS) throw new Error("DESTINATION_WATCH_MS leaves no time to pay a deposit and board it");
      const { serverPubkey, emulatorPubkey } = await opts.keys();
      const terms: OnchainDepositTerms = {
        templateId: BOARD_TO_TEMPLATE_ID,
        owner: hex.encode(toCompressed(hex.decode(owner))),
        boardingExitDelay,
        program: covenantScript.slice(4),
        maxFee: opts.maxFeeSats,
        operatorPubkey: hex.encode(toXOnly(serverPubkey)),
        emulatorPubkey: hex.encode(toCompressed(emulatorPubkey)),
      };
      const script = depositScript(program, terms);
      const address = script.onchainAddress(opts.network);
      const issuedAt = now();
      const delegation = await opts.executor.registerDelegation(BOARD_TO_TEMPLATE_ID, depositVariables(terms), {
        expiresAt: Math.floor((issuedAt + lifetime) / 1000),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      const input = delegation.inputs[0];
      if (delegation.status !== "active" || delegation.templateId !== BOARD_TO_TEMPLATE_ID ||
          !input?.onchain || input.script !== hex.encode(script.pkScript) || input.address !== address) {
        throw new Error("executor did not activate a watch for this deposit script");
      }
      return { address, terms, payBy: issuedAt + lifetime - BOARDING_MARGIN_MS };
    },
  };
}
