import type { PaymentOption } from "../payment-options.js";
import type { Unit, PaymentQuote } from "../quote-provider.js";

/** LNURL-pay first-call response (LUD-06) */
export interface LnurlPayMetadata {
  contactRequests?: import("../contact-requests.js").ContactRequests;
  callback: string;
  minSendable: number;
  maxSendable: number;
  metadata: string;
  tag: "payRequest";
  commentAllowed?: number;
  payerData?: { identifier: { mandatory: false } };
  /** LUD-XX: advertised payment rails. Omitted when only lightning is offered. */
  paymentOptions?: PaymentOption[];
  /** LUD-XX: advertised denomination units. Omitted when no quote provider is configured. */
  units?: Unit[];
  /** LUD-XX: the callback takes `receiveAmount`, what the receiver nets, with `amount` as the payer's ceiling. */
  receiveAmountAllowed?: boolean;
}

/** LNURL-pay callback response (BOLT11 / lightning) */
export interface LnurlPayCallbackResponse {
  pr: string;
  routes: never[];
  /** LUD-21: URL the payer can poll to confirm settlement. Omitted if the bolt11 can't be decoded. */
  verify?: string;
  /** LUD-XX verifyBatch: present exactly when `verify` is, since it only answers verify URLs. */
  verifyBatch?: string;
  /** LUD-XX: echoed when the wallet explicitly selected `paymentOption=lightning` on the callback. */
  paymentOption?: string;
  /** LUD-XX: the quote, when the request was unit-denominated. */
  paymentQuote?: PaymentQuote;
}

/** LUD-XX callback response for a non-`pr` payment option (e.g. a direct Arkade destination). */
export interface LnurlPayDestinationResponse {
  status: "OK";
  paymentOption: string;
  paymentDestination?: string;
  verify?: string;
  /** LUD-XX verifyBatch: batch/stream endpoint covering every verify URL this server issues. */
  verifyBatch?: string;
  /**
   * Unix seconds after which this server stops attributing payments to this
   * quote. A BOLT11 carries its own expiry and an address carries none, so
   * without this the payer cannot know one exists.
   *
   * It is not a deadline on the money: past it a payment still reaches the
   * destination, and on the covenant rail the sweep outlives it for the bounded
   * `DESTINATION_LATE_SWEEP_MS` tail. What lapses is this server's record —
   * `verify` answers Expired and it leaves no trace in the address's history.
   *
   * Absent on rails nothing here watches, where there is no such window.
   */
  expiresAt?: number;
  /** LUD-XX `paymentURI`: the wallet-executable instruction for this destination,
   *  carrying the requested amount, so the payer does not rebuild one from an
   *  address and a number the server already has. The spec requires a successful
   *  non-`pr` response to carry this or `paymentDestination`; we send both. */
  paymentURI?: string;
  /** What the payer actually pays, on a rail priced in something other than msat. Its
   *  `expiresAt` is the payer's deadline; a token answer carries no top-level one. */
  paymentQuote?: PaymentQuote;
  /** A memo the deposit must carry. Never sent yet: no advertised token network uses one. */
  paymentDestinationTag?: string;
  /** The third party the payer hands funds to, on a custodial rail. */
  provider?: string;
}

/** LNURL error response */
export interface LnurlErrorResponse {
  status: "ERROR";
  reason: string;
}
