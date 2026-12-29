export interface PaymentOption {
  /** Rail identifier the callback expects back as `paymentOption`. */
  id: string;
  /** Rail family, e.g. `lightning` or `arkade`. */
  type: string;
  /** The rail as a CAIP-19 asset id; `id` is still what the callback takes back. */
  caip19Id?: string;
  /** Whether the rail can currently be selected. */
  available?: boolean;
  /** Whether callback answers on this rail carry a LUD-21 `verify` URL; absent means unknown. */
  verifiable?: boolean;
  /** Minimum sendable amount on this rail. */
  minSendable?: number;
  /** Maximum sendable amount on this rail. */
  maxSendable?: number;
  /** CAIP-19 id of the token a token option is paid in; its CAIP-2 namespace is `type`.
   *  Read token options through `tokenOptions`, which validates them. */
  asset?: string;
  /** The `units[]` code a token option is quoted in. */
  unit?: string;
  /** The third party the payer hands funds to on this option, e.g. "FixedFloat". */
  provider?: string;
  /** Canonical asset accepted by a native Arkade payment option. */
  assetId?: string;
  /** Callback for native Arkade instructions, using atomic asset units. */
  assetCallback?: string;
}
/**
 * A unit the receiver prices in on the lightning rail (fiat or asset alongside
 * the native `sat`/`msat`). Quoting a non-native unit is what produces the
 * `paymentQuote` echoed on the invoice result.
 */
export interface Unit {
  /** Unit code the callback expects back as `unit`, e.g. `USD`. */
  code: string;
  /** Decimal places amounts in this unit are expressed with. */
  decimals: number;
  /** Human-readable unit name. */
  name?: string;
  /** Display symbol for the unit. */
  symbol?: string;
  /** Asset identifier backing the unit, for asset-denominated units. */
  assetId?: string;
  /** Smallest quotable amount, in the unit's smallest denomination (an integer string). */
  minAmount?: string;
  /** Largest quotable amount, in the unit's smallest denomination (an integer string). */
  maxAmount?: string;
}
/** An amount in one of a payRequest's `units`: `amount` is in that unit's smallest denomination. */
export interface UnitAmount {
  unit: string;
  amount: number;
}
/** What a payment was asked for in a unit, as recorded with it: `amount` in the
 *  unit's smallest denomination, `decimals` to read it ("500", 2 is 5.00). */
export interface QuotedAmount {
  amount: string;
  unit: string;
  decimals: number;
}
/** An amount paired with the unit it is denominated in. */
export interface AmountObject {
  /** Integer string in the smallest denomination of `unit` (cents for USD, millisats for `msat`). */
  amount: string;
  /** Unit code from `Unit.code`. */
  unit: string;
}
/**
 * The server's quote for a unit-converted payment: what was requested, what
 * the payer pays, what the receiver gets, and the fee breakdown in between.
 */
export interface PaymentQuote {
  /** Quote identifier, when the server issues one. */
  id?: string;
  /** Expiry of the quote, when the server bounds it. */
  expiresAt?: string;
  /** Amount the payer asked to deliver. */
  requested: AmountObject;
  /** Amount the payer must actually pay. */
  payment: AmountObject;
  /** Amount the receiver will get after conversion. */
  receive?: AmountObject;
  /** Named fee legs making up the difference. */
  fees?: { name?: string; amount: AmountObject }[];
}
export interface ContactRequests {
  version: 1;
  network: string;
  pubkey: string;
  relays: string[];
}

/** An LUD-06 payRequest plus the `source` (URL and surface) it was fetched from. */
export interface PayRequest {
  contactRequests?: ContactRequests;
  /** LUD-06 tag; `resolve` rejects anything that is not a payRequest. */
  tag: "payRequest";
  /** Callback URL the invoice request is built against. */
  callback: string;
  /** Minimum sendable amount in millisats. */
  minSendable: number;
  /** Maximum sendable amount in millisats. */
  maxSendable: number;
  /** JSON-encoded LUD-06 metadata array. */
  metadata: string;
  /** Maximum comment length in characters, when the receiver accepts one. */
  commentAllowed?: number;
  payerData?: Record<string, { mandatory: boolean }>;
  paymentOptions?: PaymentOption[];
  units?: Unit[];
  /** LUD-XX: the callback takes `receiveAmount`, what the receiver nets, with `amount` as the payer's ceiling. */
  receiveAmountAllowed?: boolean;
  /** Where this payRequest came from; drives the rail guards downstream. */
  source: { url: string; surface: "address" | "session" };
}

/**
 * Options for asking the callback for an invoice or payment destination: an
 * amount in sats, or (lightning rail only) an amount in one of the payRequest's
 * `units`, which the receiver quotes to millisats.
 */
export type RequestInvoiceOptions = {
  /** Optional payer comment, sent when the payRequest allows one. */
  comment?: string;
  /** Supply only with explicit consent. The receiver's provider gets this LUD-18 address at quote time even if no payment follows. */
  payerIdentifier?: string;
  paymentOption?: string;
} & (
  | {
      /** Amount to pay in sats; converted to millisats on the wire. The most to pay, with `receiveAmountSat`. */
      amountSat: number;
      /** What the receiver must net, in sats, where the payRequest has `receiveAmountAllowed`. */
      receiveAmountSat?: number;
      unit?: undefined;
      amount?: undefined;
    }
  | {
      /** A `units[]` code, e.g. `USD`. */
      unit: string;
      /** In the unit's smallest denomination: `500` is $5.00 in a 2-decimal USD. */
      amount: number;
      amountSat?: undefined;
      receiveAmountSat?: undefined;
    }
);
/**
 * What the callback answered: either a BOLT11 invoice to pay, or a
 * destination to pay on a non-lightning rail (e.g. an Arkade address).
 */
export type InvoiceResult = Bolt11Result | DestinationResult;
/**
 * A BOLT11 invoice from the callback. `verify` is optional because the server
 * omits it when the invoice's payment hash will not decode; `pollVerify`
 * refuses a missing one instead of polling `undefined`.
 */
export interface Bolt11Result {
  /** Discriminant for the BOLT11 shape. */
  kind: "bolt11";
  /** The BOLT11 invoice to pay. */
  pr: string;
  /** Verify URL tracking settlement; absent when the server could not decode the payment hash. */
  verify?: string;
  /** LUD-XX verifyBatch: endpoint that batch-styles or streams settlement for a whole tracked set. */
  verifyBatch?: string;
  /** Rail the invoice was issued for, echoed back when one was selected. */
  paymentOption?: string;
  /** Quote for a unit-converted payment, when one was requested. */
  paymentQuote?: PaymentQuote;
}
/**
 * A non-BOLT11 destination from the callback: pay it on the selected rail and
 * then track settlement through `verify`, exactly like the BOLT11 shape.
 */
export interface DestinationResult {
  /** Discriminant for the destination shape. */
  kind: "destination";
  /** The selected rail both sides settle on. */
  paymentOption: string;
  /** Where to pay on that rail, e.g. an Arkade address. */
  paymentDestination?: string;
  /** A memo the payment must carry. A wallet that cannot attach one must not pay. */
  paymentDestinationTag?: string;
  /** Wallet-executable instruction carrying the amount (BIP21, EIP-681, Solana Pay); none on Tron. */
  paymentURI?: string;
  /** What the payer actually pays on a rail priced in a token. Its `expiresAt` is the
   *  payer's deadline: a token answer carries no top-level `expiresAt`. */
  paymentQuote?: PaymentQuote;
  /** Unix seconds after which the server stops attributing payments to this destination. */
  expiresAt?: number;
  /** The third party the payer hands funds to, e.g. "FixedFloat". */
  provider?: string;
  /** Verify URL tracking settlement; absent under the same conditions as the BOLT11 shape. */
  verify?: string;
  /** LUD-XX verifyBatch: batch/stream endpoint covering a whole tracked set. */
  verifyBatch?: string;
}
/** The settlement state `pollVerify` resolves with, in either rail shape. */
export type VerifyStatus = Bolt11VerifyStatus | DestinationVerifyStatus;
/** Settlement state of a BOLT11 payment: `preimage` is null until settled. */
export interface Bolt11VerifyStatus {
  /** Discriminant for the BOLT11 shape. */
  kind: "bolt11";
  /** Whether the invoice has settled. */
  settled: boolean;
  /** Payment preimage once settled, null while pending. */
  preimage: string | null;
  /** The invoice this status belongs to. */
  pr: string;
}
/** Settlement state of a destination-rail payment. */
export interface DestinationVerifyStatus {
  /** Discriminant for the destination shape. */
  kind: "destination";
  /** Whether the payment has settled. */
  settled: boolean;
  /** The rail both sides settled on. */
  paymentOption: string;
  /** Where the payment landed, when the server reports it. */
  paymentDestination?: string;
  /** Server-assigned payment reference, when the server reports one. */
  paymentReference?: string;
  /** Native Arkade receipt terms, in canonical asset ID and atomic units. */
  assetId?: string;
  assetAmount?: string;
}
/**
 * Tuning for `pollVerify`: how often to re-poll, how long to wait overall,
 * what to report per poll, and how to abort early.
 */
export interface PollVerifyOptions {
  /** Milliseconds between polls; defaults to 1000. */
  intervalMs?: number;
  /** Overall deadline in milliseconds; defaults to 120000. */
  timeoutMs?: number;
  /** Called with every polled snapshot, including unsettled ones. */
  onUpdate?: (s: VerifyStatus) => void;
  /** Abort signal for caller-driven cancellation. */
  signal?: AbortSignal;
  /** The payment the verify URL was issued for — the callback's answer will do.
   *  An answer about any other payment then fails instead of resolving. */
  expect?: VerifyExpectation;
}
/** The invoice, or the rail and destination, a verify answer must be about. */
export type VerifyExpectation = Pick<Bolt11Result, "pr"> | (
  Pick<DestinationResult, "paymentOption" | "paymentDestination"> & Pick<DestinationVerifyStatus, "assetId" | "assetAmount">
);

/**
 * One page of address payment activity: what was paid to one address, who it
 * belongs to, and where to resume. nextSince is inclusive, so a client
 * re-fetching from it dedupes on paymentHash/verifyId.
 */
export interface PaymentPage {
  /** Where the payments were earned: domain, full address (null when nameless), and handle. */
  source: { domain: string; lightningAddress: string | null; handle: string };
  /** Activity entries, least recently changed first. */
  payments: PaymentActivity[];
  /** The last row's updatedAt (createdAt on older servers), or the request's since when empty. */
  nextSince: number;
}
/**
 * One payment to an address. The rail decides the shape: only the lightning
 * rail carries a real payment hash, so the arkade rail is keyed by its
 * verify id instead of overloading the hash field.
 */
export type PaymentActivity = Bolt11Activity | DestinationActivity;
/**
 * A lightning-rail payment to the address. paymentHash is a real BOLT11
 * payment hash here.
 */
export interface Bolt11Activity {
  /** Discriminant for the BOLT11 shape. */
  kind: "bolt11";
  /** Real BOLT11 payment hash. */
  paymentHash: string;
  /** The BOLT11 invoice handed to the payer. */
  pr: string;
  /** Payment preimage once settled, null while pending. */
  preimage: string | null;
  /** RFQ id when this was an offline swap, null for relay invoices. */
  swapId: string | null;
  /** Arkade txid of the claim that paid the covenant out to the owner — a swap
   *  settles on a preimage, so this is the only txid their wallet holds. */
  payoutReference: string | null;
  /** Whether the payment has settled. */
  settled: boolean;
  /** Agreed amount in millisats, when recorded. */
  amountMsat: number | null;
  /** Creation timestamp in milliseconds. */
  createdAt: number;
  /** Settlement timestamp in milliseconds, null while pending. */
  settledAt: number | null;
  /** What the payer asked to pay in a LUD-XX unit; absent when they paid in sats. */
  quote?: QuotedAmount;
  /** The payer's LUD-12 comment; absent when they sent none. */
  comment?: string;
  /** Self-reported, never proof of address ownership. */
  payerIdentifier?: string;
}
/**
 * A destination-rail (e.g. arkade/covenant) payment to the address. The
 * server's paymentHash field holds a random verify id on this rail, so it
 * is exposed as verifyId and there is no paymentHash here at all.
 */
export interface DestinationActivity {
  /** Discriminant for the destination shape. */
  kind: "destination";
  /** Opaque verify id minted by the server; NOT a payment hash. */
  verifyId: string;
  /** The rail both sides settled on. */
  paymentOption: string;
  /** Where the payment landed, when the server reports it. */
  paymentDestination: string | null;
  /** Attribution key for per-payment covenant addresses. */
  covenantScript: string | null;
  /** Arkade txid once observed, null until then. */
  paymentReference: string | null;
  /** Arkade txid that credited the owner's own address — the payment itself on
   *  the static rail, the sweep on a covenant one. */
  payoutReference: string | null;
  /** Whether the payment has settled. */
  settled: boolean;
  /** Agreed amount in millisats, when recorded. */
  amountMsat: number | null;
  /** Native Arkade receipt terms, in canonical asset ID and atomic units. */
  assetId?: string;
  assetAmount?: string;
  /** Creation timestamp in milliseconds. */
  createdAt: number;
  /** Settlement timestamp in milliseconds, null while pending. */
  settledAt: number | null;
  /** What the payer asked to pay in a LUD-XX unit; absent when they paid in sats. */
  quote?: QuotedAmount;
  /** The payer's LUD-12 comment; absent when they sent none. */
  comment?: string;
  payerIdentifier?: string;
}
