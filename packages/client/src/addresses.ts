import { apiFetch, type FetchImpl } from "./http.js";
import { isPayerIdentifier } from "./encoding.js";
import type { Bolt11Activity, DestinationActivity, PaymentActivity, PaymentPage, QuotedAmount } from "./types.js";
import { LnurlError } from "./errors.js";
import { isArkadeAssetAmount, isArkadeAssetId } from "./arkade-asset-payment.js";
import { deriveSessionId } from "./token.js";
import type { ContactRequests } from "./types.js";

/**
 * What registering a LUD-16 lightning address needs. `token` owns the
 * address: the server derives the session id from it and keys ownership off
 * that id, so the same token lists and revokes what it registered.
 */
export interface RegisterAddressRequest {
  /** Token owning the address; doubles as the Bearer credential. */
  token: string;
  /** Desired username; server-assigned when omitted. */
  username?: string;
  /** Claim code from the operator: alone it claims the reserved name it unlocks; a free-name code needs `username`. */
  claimCode?: string;
  /** Receiving domain; the server default when omitted. */
  domain?: string;
  /** Sent as `X-API-Key` on domains that require one. */
  apiKey?: string;
  /** Registers a nameless receiver instead; mutually exclusive with `username`/`claimCode`. */
  nameless?: boolean;
}

/** A freshly registered LUD-16 lightning address and how to reach it. */
export interface RegisteredAddress {
  /** The `user@domain` address payers use; null for a nameless receiver. */
  lightningAddress: string | null;
  /** The bech32 LNURL encoding of the payRequest URL. */
  lnurl: string;
  /** Username part of the address; null for a nameless receiver. */
  username: string | null;
  /** The username, or the session id while nameless; changes on upgrade. */
  handle: string;
  /** Domain part of the address. */
  domain: string;
  /** Registration status reported by the server. */
  status: string;
  nameless: boolean;
  sessionLnurl: string | null;
}

/** A destination the owner registers under a type of their choosing; payers receive it verbatim, never interpreted. */
export interface PaymentMethod {
  type: string;
  destination: string;
}

/** One address owned by a token, as listed by the server; same nullability as `RegisteredAddress`. */
export interface AddressListEntry {
  contactRequests?: ContactRequests | null;
  username: string | null;
  /** Domain part of the address. */
  domain: string;
  /** Registration status reported by the server. */
  status: string;
  /** Creation timestamp reported by the server. */
  createdAt: number;
  lightningAddress: string | null;
  /** The bech32 LNURL encoding of the payRequest URL. */
  lnurl: string;
  handle: string;
  nameless: boolean;
  /** Survives a later upgrade to a name. */
  sessionLnurl: string | null;
  /** Where the bound identity is paid; null until bound. An older server omits all three. */
  arkadeAddress?: string | null;
  claimPublicKey?: string | null;
  boardingAddress?: string | null;
  /** Methods registered on this address; an older server omits it. */
  paymentMethods?: PaymentMethod[] | null;
  /** Native Arkade assets selected for this address. Omitted by older servers. */
  arkadeAssets?: string[];
}

/** What a domain allows, discoverable before calling any of its routes. */
export interface DomainCapabilities {
  domain: string;
  allocationModes: string[];
  usernameRules: { minLen: number; maxLen: number; pattern: string };
  requireApiKey: boolean;
}

/**
 * What binding an Arkade identity to an address needs. `claimPublicKey` must
 * be a compressed 33-byte key and is checked locally; the Arkade address
 * itself is NOT validated client-side because that would need the SDK, which
 * is deliberately not a dependency.
 */
export interface RegisterArkadeIdentityRequest {
  /** Token owning the address; sent as the Bearer credential. */
  token: string;
  /** Handle of the already-registered address. */
  handle: string;
  domain?: string;
  /** Arkade address receiving offline payments; validated server-side. */
  arkadeAddress: string;
  /** Compressed 33-byte public key: `02`/`03` prefix plus 64 hex chars. */
  claimPublicKey: string;
  /** Boarding address the onchain rail pays; omit it to leave a registered one alone. */
  boardingAddress?: string;
  /** Replaces the registered methods whole; omit it to leave them alone, `[]` withdraws them all. */
  methods?: PaymentMethod[];
  /** Replaces the native asset list. Omit it to preserve the list or pass `[]` to clear it. */
  arkadeAssets?: string[];
}

export function sameArkadeAssets(listed: unknown, wanted: readonly string[]): boolean {
  return Array.isArray(listed) && listed.length === wanted.length && new Set(listed).size === wanted.length &&
    new Set(wanted).size === wanted.length &&
    wanted.every((assetId) => listed.includes(assetId));
}

function rootOf(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

export interface SetContactRequests {
  token: string;
  domain: string;
  handle: string;
  contactRequests: ContactRequests | null;
}

export function setContactRequests(baseUrl: string, req: SetContactRequests, fetchImpl: FetchImpl) {
  const { token, domain, handle, contactRequests } = req;
  return apiFetch<{ contactRequests: ContactRequests | null }>(
    `${rootOf(baseUrl)}/lnurl/address/${encodeURIComponent(handle)}/contact-requests`,
    {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ domain, contactRequests }),
    },
    fetchImpl,
  );
}

/** A server predating nameless receivers omits these; every row it has is named. */
const asRegistered = (a: RegisteredAddress): RegisteredAddress => ({
  ...a, handle: a.handle ?? a.username!, nameless: a.nameless ?? false, sessionLnurl: a.sessionLnurl ?? null,
});
const asListed = (a: AddressListEntry): AddressListEntry => ({
  ...a, handle: a.handle ?? a.username!, nameless: a.nameless ?? false, sessionLnurl: a.sessionLnurl ?? null,
});

/**
 * Registers a LUD-16 lightning address owned by `req.token`.
 *
 * @param baseUrl - Server root, e.g. `https://lnurl.example.com`.
 * @param req - Token, optional username/claimCode/domain, and optional API key.
 * @param fetchImpl - The injected `fetch` implementation to call.
 * @returns The registered address and how to reach it.
 */
export function registerAddress(
  baseUrl: string,
  req: RegisterAddressRequest,
  fetchImpl: FetchImpl,
): Promise<RegisteredAddress> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (req.apiKey !== undefined) headers["X-API-Key"] = req.apiKey;
  const body: Record<string, string | boolean> = { token: req.token };
  if (req.username !== undefined) body["username"] = req.username;
  if (req.claimCode !== undefined) body["claimCode"] = req.claimCode;
  if (req.domain !== undefined) body["domain"] = req.domain;
  if (req.nameless !== undefined) body["nameless"] = req.nameless;
  return apiFetch<RegisteredAddress>(`${rootOf(baseUrl)}/lnurl/address`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, fetchImpl).then(asRegistered);
}

/**
 * Lists the LUD-16 addresses owned by a token.
 *
 * @param baseUrl - Server root, e.g. `https://lnurl.example.com`.
 * @param token - Token whose addresses to list; sent as the Bearer credential.
 * @param fetchImpl - The injected `fetch` implementation to call.
 * @returns The addresses owned by the token.
 */
export function listAddresses(
  baseUrl: string,
  token: string,
  fetchImpl: FetchImpl,
): Promise<AddressListEntry[]> {
  return apiFetch<AddressListEntry[]>(`${rootOf(baseUrl)}/lnurl/address`, {
    headers: { Authorization: `Bearer ${token}` },
  }, fetchImpl).then((entries) => entries.map(asListed));
}

/** Upgrades a nameless receiver in place to a named one; everything handed out while nameless keeps working. */
export function upgradeAddress(
  baseUrl: string,
  req: { token: string; handle: string; username?: string; claimCode?: string; domain?: string },
  fetchImpl: FetchImpl,
): Promise<RegisteredAddress> {
  const body: Record<string, string> = {};
  if (req.username !== undefined) body["username"] = req.username;
  if (req.claimCode !== undefined) body["claimCode"] = req.claimCode;
  const query = req.domain !== undefined ? `?domain=${encodeURIComponent(req.domain)}` : "";
  return apiFetch<RegisteredAddress>(`${rootOf(baseUrl)}/lnurl/address/${encodeURIComponent(req.handle)}${query}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", Authorization: `Bearer ${req.token}` },
    body: JSON.stringify(body),
  }, fetchImpl).then(asRegistered);
}

export function domainCapabilities(
  baseUrl: string,
  opts: { domain?: string } | undefined,
  fetchImpl: FetchImpl,
): Promise<DomainCapabilities> {
  const query = opts?.domain !== undefined ? `?domain=${encodeURIComponent(opts.domain)}` : "";
  return apiFetch<DomainCapabilities>(`${rootOf(baseUrl)}/lnurl/domain${query}`, undefined, fetchImpl);
}

/** One settlement row as the payments route serves it. */
interface AddressPaymentRow {
  paymentHash: string;
  pr: string;
  preimage: string | null;
  swapId: string | null;
  paymentOption: string;
  paymentDestination: string | null;
  covenantScript: string | null;
  paymentReference: string | null;
  payoutReference: string | null;
  settled: boolean;
  amountMsat: number | null;
  assetId?: string | null;
  assetAmount?: string | null;
  createdAt: number;
  settledAt: number | null;
  /** Absent from a server older than the quote history. */
  quote?: QuotedAmount | null;
  /** Absent from a server older than the comment history. */
  comment?: string | null;
  payerIdentifier?: string;
}

function toActivity(row: AddressPaymentRow): PaymentActivity {
  // The rail tag decides, like parseVerifyStatus in payer.ts: "lightning" is
  // a real BOLT11 hash, anything else is an opaque destination verify id.
  if (row.paymentOption === "lightning") {
    const activity: Bolt11Activity = {
      kind: "bolt11",
      paymentHash: row.paymentHash,
      pr: row.pr,
      preimage: row.preimage,
      swapId: row.swapId,
      payoutReference: row.payoutReference ?? null,
      settled: row.settled,
      amountMsat: row.amountMsat,
      createdAt: row.createdAt,
      settledAt: row.settledAt,
      ...(row.quote ? { quote: row.quote } : {}),
      ...(row.comment ? { comment: row.comment } : {}),
      ...(isPayerIdentifier(row.payerIdentifier) ? { payerIdentifier: row.payerIdentifier } : {}),
    };
    return activity;
  }
  const activity: DestinationActivity = {
    kind: "destination",
    verifyId: row.paymentHash,
    paymentOption: row.paymentOption,
    paymentDestination: row.paymentDestination,
    covenantScript: row.covenantScript,
    paymentReference: row.paymentReference,
    payoutReference: row.payoutReference ?? null,
    settled: row.settled,
    amountMsat: row.amountMsat,
    ...(isArkadeAssetId(row.assetId) && isArkadeAssetAmount(row.assetAmount) ? { assetId: row.assetId, assetAmount: row.assetAmount } : {}),
    createdAt: row.createdAt,
    settledAt: row.settledAt,
    ...(row.quote ? { quote: row.quote } : {}),
    ...(row.comment ? { comment: row.comment } : {}),
    ...(isPayerIdentifier(row.payerIdentifier) ? { payerIdentifier: row.payerIdentifier } : {}),
  };
  return activity;
}

/**
 * Lists the payments made to one address owned by a token, oldest first.
 *
 * @param baseUrl - Server root, e.g. `https://lnurl.example.com`.
 * @param token - Token owning the address; sent as the Bearer credential.
 * @param handle - Handle of the address whose payments to list.
 * @param opts - Optional domain, inclusive since cursor and page limit.
 * @param fetchImpl - The injected `fetch` implementation to call.
 * @returns The payment page with rail-discriminated activity entries.
 */
export async function listPayments(
  baseUrl: string,
  token: string,
  handle: string,
  opts: { domain?: string; since?: number; limit?: number } | undefined,
  fetchImpl: FetchImpl,
): Promise<PaymentPage> {
  const params = new URLSearchParams();
  if (opts?.domain !== undefined) params.set("domain", opts.domain);
  if (opts?.since !== undefined) params.set("since", String(opts.since));
  if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
  const query = params.size > 0 ? `?${params.toString()}` : "";
  const page = await apiFetch<{ source: PaymentPage["source"]; payments: AddressPaymentRow[]; nextSince: number }>(
    `${rootOf(baseUrl)}/lnurl/address/${encodeURIComponent(handle)}/payments${query}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    },
    fetchImpl,
  );
  return {
    source: { ...page.source, handle: page.source.handle ?? handle },
    payments: page.payments.map(toActivity),
    nextSince: page.nextSince,
  };
}

/**
 * Revokes one address owned by a token.
 *
 * @param baseUrl - Server root, e.g. `https://lnurl.example.com`.
 * @param token - Token owning the address; sent as the Bearer credential.
 * @param handle - Handle of the address to revoke.
 * @param opts - Optional domain scoping the revocation.
 * @param fetchImpl - The injected `fetch` implementation to call.
 * @returns A promise settling when the server revokes the address.
 */
export async function revokeAddress(
  baseUrl: string,
  token: string,
  handle: string,
  opts: { domain?: string } | undefined,
  fetchImpl: FetchImpl,
): Promise<void> {
  const query = opts?.domain !== undefined ? `?domain=${encodeURIComponent(opts.domain)}` : "";
  await apiFetch<unknown>(`${rootOf(baseUrl)}/lnurl/address/${encodeURIComponent(handle)}${query}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  }, fetchImpl);
}

const COMPRESSED_KEY = /^0[23][0-9a-f]{64}$/i;

/**
 * Binds an Arkade identity to a registered address for offline receive.
 *
 * `claimPublicKey` must be a compressed 33-byte key and is rejected locally
 * before any network call; the Arkade address itself is NOT validated
 * client-side because that would need the SDK, which is deliberately not a
 * dependency, so a malformed one fails server-side instead.
 *
 * `boardingAddress` is unvalidated for a stronger reason — it is a Bitcoin
 * address on the operator's network, which this package cannot know — and
 * omitting it sends no field, read server-side as "leave the onchain rail".
 * `methods` is validated server-side and sent whenever defined, `[]` included.
 * When changing native assets, read back the owner's record to confirm the server applied the change.
 *
 * @param baseUrl - Server root, e.g. `https://lnurl.example.com`.
 * @param req - Token, handle, Arkade address, claim key, optional boarding address, methods and domain.
 * @param fetchImpl - The injected `fetch` implementation to call.
 * @returns A promise settling when the server records the identity.
 */
export async function registerArkadeIdentity(
  baseUrl: string,
  req: RegisterArkadeIdentityRequest,
  fetchImpl: FetchImpl,
): Promise<void> {
  // Free to check locally and it is the covenant receiver role; the Arkade
  // address itself is left to the server, validating it needs @arkade-os/sdk.
  if (!COMPRESSED_KEY.test(req.claimPublicKey)) {
    throw new LnurlError("claimPublicKey must be a compressed 33-byte public key (02/03 prefix plus 64 hex chars)");
  }
  const assets = req.arkadeAssets;
  if (assets !== undefined && (!Array.isArray(assets) || assets.length > 16 ||
      Array.from(assets).some((assetId) => !isArkadeAssetId(assetId)) || new Set(assets).size !== assets.length)) {
    throw new LnurlError("arkadeAssets must contain at most 16 distinct canonical Arkade asset IDs");
  }
  const arkadeAssets = assets?.slice();
  const body: Record<string, string | string[] | PaymentMethod[]> = { arkadeAddress: req.arkadeAddress, claimPublicKey: req.claimPublicKey };
  if (req.boardingAddress !== undefined) body["boardingAddress"] = req.boardingAddress;
  if (req.methods !== undefined) body["methods"] = req.methods;
  if (arkadeAssets !== undefined) body["arkadeAssets"] = arkadeAssets;
  if (req.domain !== undefined) body["domain"] = req.domain;
  await apiFetch<unknown>(`${rootOf(baseUrl)}/lnurl/address/${encodeURIComponent(req.handle)}/arkade`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${req.token}` },
    body: JSON.stringify(body),
  }, fetchImpl);
  if (arkadeAssets !== undefined) {
    const domain = (req.domain ?? new URL(baseUrl).hostname).toLowerCase();
    const handle = req.handle.toLowerCase();
    const entries = await listAddresses(baseUrl, req.token, fetchImpl);
    const address = entries.find((a) => a.domain.toLowerCase() === domain && a.status === "active" &&
      (a.handle === handle || (a.sessionLnurl !== null && handle === deriveSessionId(req.token))));
    if (!address || address.arkadeAddress !== req.arkadeAddress || address.claimPublicKey?.toLowerCase() !== req.claimPublicKey.toLowerCase() ||
        !sameArkadeAssets(address.arkadeAssets, arkadeAssets)) {
      throw new LnurlError("The server did not confirm the registered Arkade assets");
    }
  }
}
