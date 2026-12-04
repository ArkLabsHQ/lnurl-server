// Onchain payments that verify: a per-payment deposit address the executor boards,
// unattended, into a fresh covenant destination. The covenant identifies the payment
// and forwards it to the receiver, exactly as on the arkade rail.

import { arkade, timelockToSequence, type ExecutorProvider, type Network } from "@arkade-os/sdk";
import { ScriptNum } from "@scure/btc-signer";
import { hex } from "@scure/base";
import { BOARDING_ARTIFACT } from "./boarding-artifact.js";
import { toCompressed, toXOnly } from "./destination.js";

/** executord's emulator `board_to` (arkade-os/executor#31): DelegatedBoarding into the program the delegation names. */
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

const program = arkade.programFromArtifact(BOARDING_ARTIFACT, { singleOperatorKey: false });

/** The SDK's `instantiate` for this artifact, which it does not export. */
export function depositScript(terms: OnchainDepositTerms): InstanceType<typeof arkade.ArkadeProgramScript> {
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

export const depositVariables = (t: OnchainDepositTerms): Record<string, string> => ({
  owner: t.owner,
  boarding_exit_delay: scriptNum(t.boardingExitDelay),
  program: t.program,
  max_fee: scriptNum(t.maxFee),
});

export function createOnchainDeposits(opts: {
  executor: Pick<ExecutorProvider, "registerDelegation">;
  network: Network;
  /** The covenant provider's keys, so a deposit and the destination it boards into name the same signers. */
  keys: () => Promise<{ serverPubkey: Uint8Array; emulatorPubkey: Uint8Array }>;
  /** arkd's `boardingExitDelay`. */
  boardingExitDelay: bigint;
  maxFeeSats: number;
  requestTimeoutMs?: number;
  now?: () => number;
}): OnchainDeposits {
  if (!Number.isSafeInteger(opts.maxFeeSats) || opts.maxFeeSats <= 0) throw new Error("maxFeeSats must be a positive integer");
  const delay = opts.boardingExitDelay;
  const boardingExitDelay = Number(timelockToSequence({ value: delay, type: delay < 512n ? "blocks" : "seconds" }));
  const now = opts.now ?? (() => Date.now());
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
      const script = depositScript(terms);
      const issuedAt = now();
      const delegation = await opts.executor.registerDelegation(BOARD_TO_TEMPLATE_ID, depositVariables(terms), {
        expiresAt: Math.floor((issuedAt + lifetime) / 1000),
        signal: AbortSignal.timeout(opts.requestTimeoutMs ?? 5_000),
      });
      // It boards only what it watches: a deposit it derives differently is never boarded.
      if (delegation.inputs[0]?.script !== hex.encode(script.pkScript)) {
        throw new Error(`executor watches ${delegation.inputs[0]?.script ?? "nothing"}, not this deposit`);
      }
      return { address: script.onchainAddress(opts.network), terms, payBy: issuedAt + lifetime - BOARDING_MARGIN_MS };
    },
  };
}
