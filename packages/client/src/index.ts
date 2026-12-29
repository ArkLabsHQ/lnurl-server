import { LnurlError, LnurlTransportError, LnurlTimeoutError } from "./errors.js";
import type { FetchImpl } from "./http.js";
import { resolve, requestInvoice, pollVerify, verifyStatusIsFor } from "./payer.js";
import { arkadeAssetOptions, requestArkadeAssetPayment, type ArkadeAssetPayment, type RequestArkadeAssetPaymentOptions } from "./arkade-asset-payment.js";
import { batchVerify, openVerifyBatchStream } from "./verify-batch.js";
import type {
  BatchVerifyOptions,
  OpenVerifyBatchStreamOptions,
  VerifyBatchResult,
  VerifyBatchStream,
  VerifyBatchStreamHandlers,
} from "./verify-batch.js";
import { openSession } from "./session.js";
import type { InvoiceResponder, LnurlSession, OpenSessionOptions, SessionHandlers } from "./session.js";
import { deriveSessionToken, deriveSessionTokenWithSigner, deriveSessionId } from "./token.js";
// Exported because a consumer validates user input before it has a client:
// the wallet's send form and its tests need isValidLnUrl on its own.
import { isLnAddress, isLnUrl, isValidLnUrl, toPayRequestUrl } from "./encoding.js";
import type { LnurlSurface } from "./encoding.js";
import {
  domainCapabilities,
  listAddresses,
  listPayments,
  registerAddress,
  registerArkadeIdentity,
  setContactRequests,
  revokeAddress,
  upgradeAddress,
} from "./addresses.js";
import { syncPayments } from "./sync.js";
import { chainName, isTokenAddress, tokenOptions } from "./token-options.js";
import type { TokenAsset, TokenOption, TokenUnit } from "./token-options.js";
import type { PaymentSyncStore, PaymentSyncTarget, StoredPayment } from "./sync.js";
import type {
  AddressListEntry,
  SetContactRequests,
  DomainCapabilities,
  RegisterAddressRequest,
  RegisterArkadeIdentityRequest,
  RegisteredAddress,
} from "./addresses.js";
import type {
  AmountObject,
  Bolt11Activity,
  Bolt11Result,
  Bolt11VerifyStatus,
  ContactRequests,
  DestinationActivity,
  DestinationResult,
  DestinationVerifyStatus,
  InvoiceResult,
  PayRequest,
  PaymentActivity,
  PaymentOption,
  PaymentPage,
  PaymentQuote,
  PollVerifyOptions,
  QuotedAmount,
  RequestInvoiceOptions,
  Unit,
  UnitAmount,
  VerifyExpectation,
  VerifyStatus,
} from "./types.js";

/**
 * Options for `createLnurlClient`. Everything is optional: payer-only
 * callers omit `baseUrl` entirely and inject nothing when the global `fetch`
 * will do.
 */
export interface LnurlClientOptions {
  /**
   * Server root, needed ONLY for receiver/management calls (`openSession`,
   * `registerAddress`, `listAddresses`, `revokeAddress`,
   * `registerArkadeIdentity`). The payer surface is host-agnostic — an
   * address resolves against its own domain and a bech32 LNURL against its
   * decoded URL — so `createLnurlClient()` with no argument is valid for
   * payer-only use. Those methods throw `LnurlError` when it is missing.
   */
  baseUrl?: string;
  /**
   * `fetch` implementation to call. Defaults to resolving `globalThis.fetch`
   * per call, not once at construction, so a client built at module scope
   * still sees a fetch installed later (mock, polyfill, service worker).
   */
  fetchImpl?: FetchImpl;
}

/**
 * The single facade both roles use: host-agnostic payer calls plus
 * `baseUrl`-bound receiver/management calls sharing one `fetch`.
 */
export interface LnurlClient {
  /**
   * Fetches the payRequest for a lightning address or bech32 LNURL.
   *
   * @param input - A lightning address or bech32 LNURL.
   * @returns The payRequest with its fetch source attached.
   */
  resolve(input: string): Promise<PayRequest>;
  /**
   * Asks the payRequest callback for an invoice or payment destination.
   *
   * @param payRequest - The payRequest from `resolve`.
   * @param opts - `amountSat` plus optional comment, rail and unit selection.
   * @returns A BOLT11 invoice or a destination to pay on the selected rail.
   */
  requestInvoice(payRequest: PayRequest, opts: RequestInvoiceOptions): Promise<InvoiceResult>;
  /** Asks for direct native Arkade asset payment instructions in atomic units. */
  requestArkadeAssetPayment(payRequest: PayRequest, opts: RequestArkadeAssetPaymentOptions): Promise<ArkadeAssetPayment>;
  /**
   * Polls a verify URL until the payment settles, the deadline passes, or the
   * caller aborts.
   *
   * @param verifyUrl - The verify URL from the invoice result.
   * @param opts - Optional interval, timeout, per-poll callback and abort signal.
   * @returns The settled verify status.
   */
  pollVerify(verifyUrl: string, opts?: PollVerifyOptions): Promise<VerifyStatus>;
  /**
   * One-shot LUD-XX verifyBatch: N invoice statuses on one GET.
   *
   * @param verifyBatchUrl - The endpoint advertised next to the verify URLs.
   * @param verifyUrls - The verify URLs currently pending, grouped by endpoint.
   * @param opts - Optional abort signal and `fetch` override.
   */
  batchVerify(
    verifyBatchUrl: string,
    verifyUrls: readonly string[],
    opts?: BatchVerifyOptions & { fetchImpl?: FetchImpl },
  ): Promise<VerifyBatchResult>;
  /**
   * Opens a receiver session as POST-SSE; resolves on `session_created`.
   * Requires `baseUrl`.
   *
   * @param opts - Optional token, abort signal and reconnect policy.
   * @param handlers - Invoice, settlement, error and reconnect callbacks.
   * @returns The opened session once `session_created` arrives.
   */
  openSession(opts: OpenSessionOptions, handlers: SessionHandlers): Promise<LnurlSession>;
  /**
   * LUD-XX verifyBatch stream: snapshot burst first, then live settlements, and
   * in-place tracked-set updates without reopening the connection.
   *
   * @param opts - Endpoint plus the initially pending verify URLs.
   * @param handlers - Frame, removal and close callbacks.
   */
  openVerifyBatchStream(
    opts: OpenVerifyBatchStreamOptions & { fetchImpl?: FetchImpl },
    handlers: VerifyBatchStreamHandlers,
  ): VerifyBatchStream;
  /**
   * Registers a LUD-16 lightning address. Requires `baseUrl`.
   *
   * @param req - Token, optional username/claimCode/domain, and optional API key.
   * @returns The registered address and how to reach it.
   */
  registerAddress(req: RegisterAddressRequest): Promise<RegisteredAddress>;
  upgradeAddress(req: { token: string; handle: string; username?: string; claimCode?: string; domain?: string }): Promise<RegisteredAddress>;
  domainCapabilities(opts?: { domain?: string }): Promise<DomainCapabilities>;
  /**
   * Lists the LUD-16 addresses owned by a token. Requires `baseUrl`.
   *
   * @param token - Token whose addresses to list.
   * @returns The addresses owned by the token.
   */
  listAddresses(token: string): Promise<AddressListEntry[]>;
  setContactRequests(req: SetContactRequests): Promise<{ contactRequests: ContactRequests | null }>;
  /**
   * Revokes one address owned by a token. Requires `baseUrl`.
   *
   * @param token - Token owning the address.
   * @param handle - Handle of the address to revoke.
   * @param opts - Optional domain scoping the revocation.
   * @returns A promise settling when the server revokes the address.
   */
  revokeAddress(token: string, handle: string, opts?: { domain?: string }): Promise<void>;
  /**
   * Binds an Arkade identity to a registered address. Requires `baseUrl`.
   *
   * @param req - Token, handle, Arkade address, claim key, optional boarding address, methods and domain.
   * @returns A promise settling when the server records the identity.
   */
  registerArkadeIdentity(req: RegisterArkadeIdentityRequest): Promise<void>;
  /**
   * Lists the payments made to one address owned by a token. Requires `baseUrl`.
   *
   * @param token - Token owning the address.
   * @param handle - Handle of the address whose payments to list.
   * @param opts - Optional domain, inclusive since cursor and page limit.
   * @returns The payment page with rail-discriminated activity entries.
   */
  listPayments(token: string, handle: string, opts?: { domain?: string; since?: number; limit?: number }): Promise<PaymentPage>;
}

/**
 * Creates the client both roles share.
 *
 * `baseUrl` is receiver-side state only: the payer surface resolves against
 * the address domain or the decoded LNURL, so payer-only callers pass nothing
 * and only the receiver/management methods demand it. The default `fetch`
 * resolves `globalThis.fetch` per call, not once at construction, so a client
 * built at module scope still sees a fetch installed later.
 *
 * @param opts - Optional `baseUrl` and `fetchImpl`.
 * @returns A client sharing one resolved `fetch` across both roles.
 */
export function createLnurlClient(opts?: LnurlClientOptions): LnurlClient {
  const baseUrl = opts?.baseUrl;
  // Looked up per call, not bound once: a client built at module scope would
  // otherwise capture whatever `fetch` existed at import time, silently ignoring
  // a mock, polyfill or service worker installed later. Called off globalThis so
  // the receiver is right.
  const fetchImpl: FetchImpl = opts?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const needBase = (method: string): string => {
    if (!baseUrl) throw new LnurlError(`baseUrl is required for ${method}`);
    return baseUrl;
  };
  return {
    resolve: (input) => resolve(input, fetchImpl),
    requestInvoice: (payRequest, reqOpts) => requestInvoice(payRequest, reqOpts, fetchImpl),
    requestArkadeAssetPayment: (payRequest, reqOpts) => requestArkadeAssetPayment(payRequest, reqOpts, fetchImpl),
    pollVerify: (verifyUrl, pollOpts) => pollVerify(verifyUrl, pollOpts, fetchImpl),
    batchVerify: (verifyBatchUrl, verifyUrls, opts) => batchVerify(verifyBatchUrl, verifyUrls, opts, opts?.fetchImpl ?? fetchImpl),
    openSession: async (sessionOpts, handlers) =>
      openSession(needBase("openSession"), sessionOpts, handlers, fetchImpl),
    openVerifyBatchStream: (streamOpts, handlers) =>
      openVerifyBatchStream(streamOpts, handlers, streamOpts?.fetchImpl),
    registerAddress: async (req) =>
      registerAddress(needBase("registerAddress"), req, fetchImpl),
    upgradeAddress: async (req) =>
      upgradeAddress(needBase("upgradeAddress"), req, fetchImpl),
    domainCapabilities: async (capOpts) =>
      domainCapabilities(needBase("domainCapabilities"), capOpts, fetchImpl),
    listAddresses: async (token) =>
      listAddresses(needBase("listAddresses"), token, fetchImpl),
    revokeAddress: async (token, handle, revokeOpts) =>
      revokeAddress(needBase("revokeAddress"), token, handle, revokeOpts, fetchImpl),
    registerArkadeIdentity: async (req) =>
      registerArkadeIdentity(needBase("registerArkadeIdentity"), req, fetchImpl),
    setContactRequests: async (req) => setContactRequests(needBase("setContactRequests"), req, fetchImpl),
    listPayments: async (token, handle, listOpts) =>
      listPayments(needBase("listPayments"), token, handle, listOpts, fetchImpl),
  };
}

/** Lower-level functions, also reachable through `createLnurlClient`; documented at their definition sites. */
export {
  arkadeAssetOptions,
  deriveSessionId,
  deriveSessionToken,
  deriveSessionTokenWithSigner,
  domainCapabilities,
  isLnAddress,
  isLnUrl,
  isValidLnUrl,
  toPayRequestUrl,
  listAddresses,
  listPayments,
  LnurlError,
  LnurlTimeoutError,
  LnurlTransportError,
  openSession,
  pollVerify,
  registerAddress,
  registerArkadeIdentity,
  setContactRequests,
  requestArkadeAssetPayment,
  requestInvoice,
  resolve,
  revokeAddress,
  syncPayments,
  batchVerify,
  openVerifyBatchStream,
  upgradeAddress,
  tokenOptions,
  chainName,
  isTokenAddress,
  verifyStatusIsFor,
};
export type { ArkadeAssetOption, ArkadeAssetPayment, RequestArkadeAssetPaymentOptions } from "./arkade-asset-payment.js";
export { browserPaymentStore, forgetStoredPayments, storedPayments } from "./stores.js";
export { CONFIRMATION_TIMEOUT_MS, createPendingConfirmations } from "./confirmations.js";
export type { PendingConfirmations, ReceiverConfirmation } from "./confirmations.js";
export type { LnurlAddressErrorCode } from "./errors.js";
export { clearLnurlPaymentsForReset, createLnurlPaymentRepository } from "./repository.js";
export type { LnurlPaymentRepository, LnurlPaymentStore, LnurlPaymentWatermarkStore } from "./repository.js";
export { formatUnitAmount, parseUnitAmount } from "./units.js";
export { normalizeTokenQuote, payableTokenUri, requestTokenQuote, tokenOptionAccepts } from "./token-quotes.js";
export type { TokenQuote } from "./token-quotes.js";
export type {
  AddressListEntry,
  SetContactRequests,
  ContactRequests,
  AmountObject,
  Bolt11Activity,
  Bolt11Result,
  Bolt11VerifyStatus,
  DestinationActivity,
  DestinationResult,
  DestinationVerifyStatus,
  DomainCapabilities,
  FetchImpl,
  InvoiceResponder,
  InvoiceResult,
  LnurlSession,
  LnurlSurface,
  OpenSessionOptions,
  PayRequest,
  PaymentActivity,
  PaymentOption,
  PaymentPage,
  PaymentQuote,
  PollVerifyOptions,
  VerifyExpectation,
  RegisterAddressRequest,
  RegisterArkadeIdentityRequest,
  RegisteredAddress,
  PaymentSyncStore,
  PaymentSyncTarget,
  RequestInvoiceOptions,
  StoredPayment,
  SessionHandlers,
  TokenAsset,
  TokenOption,
  TokenUnit,
  QuotedAmount,
  Unit,
  UnitAmount,
  VerifyStatus,
};
export type { PaymentMethod } from "./addresses.js";
export type {
  BatchVerifyOptions,
  OpenVerifyBatchStreamOptions,
  VerifyBatchResult,
  VerifyBatchResultItem,
  VerifyBatchStream,
  VerifyBatchStreamHandlers,
} from "./verify-batch.js";
