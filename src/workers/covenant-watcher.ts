// Settlement for per-payment covenant destinations. The script belongs to exactly one
// record, so a payment there needs no correlation — and the contract manager already
// pushes an event when one lands, so nothing here polls.
//
// The static-address rail still needs arkade-watcher.ts: those payments arrive at an
// address the server does not control, with only amount and arrival time to go on.

import { isContractVtxoEvent, type IContractManager } from "@arkade-os/sdk";
import type { SettlementStore } from "../settlement-store.js";
import { COVENANT_CONTRACT_TYPE } from "../covenant/contract.js";
import { startCatchUpLoop } from "./catch-up-loop.js";
import { activeCovenantFilters, resolveCovenants, scopeShortfall, scopeSize } from "./covenant-retirement.js";

/** Settle `record` from any output at its script that covers the agreed amount. */
function settleFrom(
  store: SettlementStore,
  script: string,
  vtxos: readonly { txid: string; value: number }[],
): number {
  const record = store.pendingByCovenantScript(script);
  if (!record) return 0;
  for (const v of vtxos) {
    // An under-payment must never flip `settled`, exactly as on the static rail.
    // ponytail: a deposit settles up to its boarding allowance short, since the VTXO hides
    // what the payer sent; check the deposit itself if that slack ever matters.
    if (v.value * 1000 < record.amountMsat - (record.feeAllowanceMsat ?? 0)) continue;
    if (store.markObserved(record.paymentHash, v.txid)) return 1;
  }
  return 0;
}

/**
 * Subscribe for covenant-destination payments. Returns an unsubscribe function.
 *
 * The catch-up pass repeats for two reasons rather than one: a payment landing while
 * the process is down produces no event when it comes back, and the SDK subscription
 * drops and reconnects in normal operation, so an arrival inside that window is never
 * pushed either. Re-armed after each pass finishes, not on a fixed interval, so a
 * slow pass cannot stack on itself.
 */
export function startCovenantWatcher(
  store: SettlementStore,
  contracts: IContractManager,
  catchUpIntervalMs = 15_000,
  onFunded: () => void = () => {},
): () => void {
  const unsubscribe = contracts.onContractEvent((event) => {
    if (event.type !== "vtxo_received" || !isContractVtxoEvent(event) || event.contract.type !== COVENANT_CONTRACT_TYPE) return;
    // Bookkeeping must not cost the recipient the sweep; a throw here once did.
    try {
      settleFrom(store, event.contractScript, event.vtxos);
    } catch (err) {
      console.warn("covenant watcher: settling the record failed; sweeping anyway:", err);
    }
    // Funded is also sweepable, and the sweep is what the recipient can spend.
    onFunded();
  });

  const loop = startCatchUpLoop({
    pass: () => catchUp(store, contracts),
    intervalMs: catchUpIntervalMs,
    onError: (err) => console.warn("covenant watcher: catch-up pass failed; retrying:", err),
    immediate: true,
  });

  return () => {
    loop.stop();
    unsubscribe();
  };
}

/** Settle anything already funded at subscribe time — the events for those are gone.
 *  Every record this pass could settle is in the active scope: settling needs
 *  `settled = 0`, and such a record cannot already have been swept. */
export async function catchUp(store: SettlementStore, contracts: IContractManager): Promise<number> {
  let settled = 0;
  let asked = 0;
  let found = 0;
  for (const scope of activeCovenantFilters(store)) {
    const resolved = await resolveCovenants(contracts, scope);
    asked += scopeSize(scope);
    found += resolved.length;
    for (const { contract, vtxos } of resolved) {
      settled += settleFrom(store, contract.script, vtxos);
    }
  }
  const shortfall = scopeShortfall(asked, found);
  if (shortfall) console.warn(`covenant watcher: ${shortfall}`);
  return settled;
}
