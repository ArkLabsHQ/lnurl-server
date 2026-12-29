import { Router, type Request, type Response } from "express";
import { randomBytes } from "node:crypto";
import type { Repositories } from "../../db/repositories/index.js";
import { RateLimiter } from "../../rate-limit.js";
import { resolvePaymentOption } from "../../payment-options.js";
import {
  advertisedBounds,
  advertisedRailOptions,
  effectiveRails,
  optionBounds,
  railBounds,
  type AddressRailState,
  type Bounds,
  type RailAddress,
  type ServerRailCaps,
} from "../../rails.js";
import { applyQuote, type PaymentQuote, type QuotedAmount } from "../../quote-provider.js";
import { ffOptionBounds, withTokenUnits } from "../../rails/fixedfloat/options.js";
import { Strikes } from "../../rails/fixedfloat/client.js";
import type { DerivedDestination } from "../../covenant/destination.js";
import type { AddressRow, DomainRow, LnurlPayDestinationResponse, LnurlPayMetadata } from "../../types/index.js";
import { LnurlError } from "../errors.js";
import { COMMENT_ALLOWED, commentParam, domainFor, msatParam, originOf, payerIdentifierParam, strParam } from "../params.js";
import { buildMetadata, createFixedFloatDestination, createOfflineSwapInvoice, destinationUri, payerFields, requestSessionInvoice } from "../../services/pay-flow.js";
import type { ServerContext } from "../server-context.js";
import { isNameless } from "../../services/addresses.js";
import { BATCH_PATH } from "../../services/verify-batch.js";
import { arkadeAssetOptionId, isArkadeAssetId } from "../../arkade-assets.js";

const DEFAULT_DESTINATION_WATCH_MS = 604_800_000;

const railStatesFor = (address: RailAddress, caps: ServerRailCaps): Map<string, AddressRailState> =>
  new Map(effectiveRails(address, caps).map((s) => [s.id, s]));

function assetOriginOf(req: Request, domain: DomainRow): string {
  const origin = originOf(req, domain);
  const port = Number(req.get("host")?.match(/:(\d{1,5})$/)?.[1]);
  return port > 0 && port <= 65535 ? `${origin}:${port}` : origin;
}

/** LUD-16 `user@domain`, and a flagged address at its session LNURL: the pay request and its
 *  callback, across every rail an address has. */
export function wellKnownRoutes(ctx: ServerContext, repos: Repositories): Router {
  const {
    config, sessions, store, settings, logger, currentRailCaps,
    offlineSwapCreator: creator, offlineSwaps, quoteProvider, covenantDestinations, onDestinationIssued, fixedFloat,
  } = ctx;
  // Tighter per-IP guard on callback branches that cost resources without a live
  // wallet session: each offline-swap hit asks the solver for a fresh quote, and
  // each destination hit writes a store record.
  const addressCallbackLimiter = new RateLimiter(config.callbackRateLimitPerMin ?? 30, 60_000);
  let offlineQuotes = 0;
  let assetReceipts = 0;
  // Each token callback spends one of a handful of provider orders a minute, so one IP or
  // one receiver must not be able to hold them all.
  const tokenIpLimiter = fixedFloat ? new RateLimiter(fixedFloat.ordersPerIp, fixedFloat.ipWindowSeconds * 1000) : undefined;
  // Two invoices the provider cannot route for one receiver close it for ten minutes, so
  // each new payer does not spend an order learning the same thing.
  const unroutable = new Strikes(2, 600_000);
  let tokenQuotes = 0;
  const tokenQuotesByAddress = new Map<number, number>();
  const r = Router();

  const activeAddress = (host: string | undefined, rawUsername: string) => {
    const domain = domainFor(repos, host);
    if (!domain || !domain.enabled) throw new LnurlError("Unknown or disabled domain");
    const username = rawUsername.toLowerCase();
    const address = repos.addresses.getByDomainAndUsername(domain.id, username);
    if (!address || address.status !== "active" || isNameless(address)) throw new LnurlError("Unknown LN address");
    return { domain, username, address };
  };

  // Only an active flagged row on the Host's enabled domain; anything else stays a plain session LNURL.
  const sessionLnurlRow = (req: Request, id: string): { domain: DomainRow; address: AddressRow } | undefined => {
    const domain = domainFor(repos, req.get("host"));
    if (!domain || !domain.enabled) return undefined;
    const address = repos.addresses.getSessionLnurl(domain.id, id);
    return address ? { domain, address } : undefined;
  };

  const envelope = (domain: DomainRow, address: AddressRow) => ({
    railAddress: { arkadeAddress: address.arkadeAddress, claimPublicKey: address.claimPublicKey, boardingAddress: address.boardingAddress, disabledRails: address.disabledRails, paymentMethods: address.paymentMethods, arkadeAssets: address.arkadeAssets },
    base: { min: domain.minSendable ?? settings.minSendable(), max: domain.maxSendable ?? settings.maxSendable() } as Bounds,
  });

  const payRequest = (req: Request, res: Response, domain: DomainRow, address: AddressRow, callbackPath: string): void => {
    const { railAddress, base } = envelope(domain, address);
    const railCaps = currentRailCaps();
    const assetCallback = `${assetOriginOf(req, domain)}${callbackPath}/arkade-asset`;
    const { options, units } = withTokenUnits(advertisedRailOptions(railAddress, railCaps, base, assetCallback), quoteProvider?.units() ?? []);
    const advertised = advertisedBounds(railAddress, railCaps, base);
    const contactRequests = req.params.username && address.contactRequests?.network === railCaps.network
      ? address.contactRequests : undefined;
    res.set("Cache-Control", "no-store");
    res.json({
      tag: "payRequest",
      ...(contactRequests ? { contactRequests, payerData: { identifier: { mandatory: false } } } : {}),
      callback: `${originOf(req, domain)}${callbackPath}`,
      minSendable: advertised.min,
      maxSendable: advertised.max,
      metadata: buildMetadata(isNameless(address) ? undefined : `${address.username}@${domain.domain}`),
      commentAllowed: COMMENT_ALLOWED,
      ...(options.length ? { paymentOptions: options } : {}),
      ...(units.length ? { units } : {}),
      ...(railStatesFor(railAddress, railCaps).get("offline-swap")?.available ? { receiveAmountAllowed: true } : {}),
    } satisfies LnurlPayMetadata);
  };

  const assetCallback = async (req: Request, res: Response, domain: DomainRow, address: AddressRow): Promise<void> => {
    if (!addressCallbackLimiter.allow(req.ip ?? "unknown")) throw new LnurlError("Too many requests", 429);
    const { assetId, amount, receipt } = (req.body ?? {}) as { assetId?: unknown; amount?: unknown; receipt?: unknown };
    if (!isArkadeAssetId(assetId)) throw new LnurlError("Invalid Arkade asset ID");
    if (typeof amount !== "string" || !/^[1-9][0-9]{0,19}$/.test(amount) || amount.trim() !== amount || BigInt(amount) > 0xffffffffffffffffn) {
      throw new LnurlError("Asset amount must be a positive uint64 string in base units");
    }
    if (receipt !== undefined && receipt !== true) throw new LnurlError("receipt must be true when supplied");

    const caps = currentRailCaps();
    const rails = railStatesFor(address, caps);
    const destination = address.arkadeAddress;
    if (!caps.network || !destination || !rails.get("arkade-asset")?.available || !address.arkadeAssets?.includes(assetId)) {
      throw new LnurlError("This Arkade asset is unavailable for this address");
    }
    const payment = {
      status: "OK",
      paymentOption: arkadeAssetOptionId(assetId),
      paymentDestination: destination,
      network: caps.network,
      assetId,
      assetAmount: amount,
    };
    if (!receipt) {
      res.json(payment);
      return;
    }
    if (!covenantDestinations?.assetReceipts || !rails.get("covenant")?.available || !address.claimPublicKey) {
      throw new LnurlError("Arkade asset receipts are unavailable for this address");
    }
    if (assetReceipts >= (config.maxConcurrentOfflineQuotes ?? 20)) throw new LnurlError("Asset receipt capacity reached", 429);
    assetReceipts++;
    try {
      const derived = await covenantDestinations.derive({ arkadeAddress: destination, claimPublicKey: address.claimPublicKey });
      const verifyId = randomBytes(16).toString("hex");
      const expiresAt = Math.floor((Date.now() + (config.destinationWatchMs ?? DEFAULT_DESTINATION_WATCH_MS)) / 1000);
      store.create({
        paymentHash: verifyId,
        pr: "",
        sessionId: address.sessionId ?? `addr:${address.id}`,
        addressId: address.id,
        paymentOption: payment.paymentOption,
        paymentDestination: derived.address,
        arkadeAssetAmount: amount,
        covenantScript: derived.script,
        expiresAt: expiresAt * 1000,
      });
      res.json({
        ...payment,
        paymentDestination: derived.address,
        expiresAt,
        verify: `${assetOriginOf(req, domain)}/lnurl/verify/${verifyId}`,
      });
    } finally {
      assetReceipts--;
    }
  };

  const offlineInvoice = async (req: Request, res: Response, domain: DomainRow, address: AddressRow, amountMsat: number,
    options: Pick<Parameters<typeof createOfflineSwapInvoice>[0], "receiveAmountMsat" | "paymentQuote" | "quoted" | "comment" | "payerIdentifier" | "echoLightningOption"> = {}) => {
    if (!creator || !address.arkadeAddress || !address.claimPublicKey) throw new LnurlError("Offline receive is unavailable");
    const { railAddress, base } = envelope(domain, address);
    const railCaps = currentRailCaps();
    const railStates = railStatesFor(railAddress, railCaps);
    // Sessionless receive is the offline-swap rail: a disabled policy or an
    // unready discovery fails loudly per request while the process keeps
    // serving interactive sessions (never a silent stall).
    if (railStates.get("offline-swap")?.enabled === false) throw new LnurlError("offline receive is disabled for this address");
    if (!railCaps.discoveryReady) {
      throw new LnurlError(`offline receive unavailable: ${railCaps.discoveryReason ?? "no usable lightning-receive solver cards"}`);
    }
    if (!addressCallbackLimiter.allow(req.ip ?? "unknown")) throw new LnurlError("Too many requests", 429);
    const swapBounds = railBounds("offline-swap", railCaps, base);
    if (amountMsat < swapBounds.min || amountMsat > swapBounds.max) {
      throw new LnurlError(`Amount must be between ${swapBounds.min} and ${swapBounds.max} millisats`);
    }
    // The corridor deals in whole sats; reject before reserving capacity.
    if (amountMsat % 1000 !== 0) throw new LnurlError("Amount must be a whole number of satoshis");
    if (offlineQuotes >= (config.maxConcurrentOfflineQuotes ?? 20)) throw new LnurlError("Offline quote capacity reached", 429);
    offlineQuotes++;
    try {
      res.json(await createOfflineSwapInvoice({
        creator, store, offlineSwaps, baseUrl: settings.baseUrl(), amountMsat, minPayAmountMsat: swapBounds.min,
        receiveAddress: address.arkadeAddress, claimPublicKey: address.claimPublicKey, addressId: address.id, ...options,
        logger, requestId: res.locals.requestId as string,
      }));
    } finally {
      offlineQuotes--;
    }
  };

  const payCallback = async (req: Request, res: Response, domain: DomainRow, address: AddressRow): Promise<void> => {
    // `base` is the envelope only. Each branch below narrows it to what its own rail
    // can carry, because the rail that serves decides the real bound.
    const { railAddress, base } = envelope(domain, address);
    const offlineReason = isNameless(address) ? "This LNURL is currently offline" : `${address.username}@${domain.domain} is currently offline`;
    const requested = msatParam(req.query.amount);
    const comment = commentParam(req.query.comment);
    if (requested === undefined) throw new LnurlError("Missing or invalid amount parameter");
    let amountMsat = requested;
    const paymentOptionId = strParam(req.query.paymentOption);
    // Non-positive amounts are refused before the quote/provider path.
    if (amountMsat <= 0) throw new LnurlError(`Amount must be between ${base.min} and ${base.max} millisats`);

    // LUD-XX paymentOptions: resolve the wallet's selected rail. "lightning" (or absent)
    // falls through to the BOLT11 flow below; a destination rail (arkade) returns the
    // registered address + a non-`pr` verify record.
    const railCaps = currentRailCaps();
    const payerIdentifier = payerIdentifierParam(req.query.payerdata,
      Boolean(req.params.username && address.contactRequests && address.contactRequests.network === railCaps.network));
    const resolved = resolvePaymentOption(paymentOptionId, address, railCaps.fixedFloat?.rails ?? [], railCaps.network);
    if (resolved.kind === "error") throw new LnurlError(resolved.reason);
    // Per-address rail policy: a disabled rail fails loudly instead of serving.
    const railStates = railStatesFor(address, railCaps);
    if (resolved.kind === "destination" && railStates.get(resolved.paymentOption)?.enabled === false) {
      throw new LnurlError(`paymentOption ${resolved.paymentOption} is disabled for this address`);
    }
    if (resolved.kind === "registered" && railStates.get("registered")?.enabled === false) {
      throw new LnurlError(`paymentOption ${resolved.paymentOption} is disabled for this address`);
    }

    // LUD-XX paymentQuote: a unit-denominated request is quoted to a msat amount by the
    // injected provider. Absent unit ⇒ amount stays msat.
    const unit = strParam(req.query.unit);
    const receiveUnit = strParam(req.query.receiveUnit);
    // LUD-XX receiveAmount: the receiver nets exactly this and `amount` becomes the payer's ceiling.
    // Only the offline swap can price it; refusing beats a relay invoicing plain `amount`.
    const receiveAmountMsat = req.query.receiveAmount === undefined ? undefined : msatParam(req.query.receiveAmount) ?? 0;
    if (receiveAmountMsat !== undefined) {
      if (unit !== undefined || receiveUnit !== undefined || resolved.kind !== "lightning") {
        throw new LnurlError("receiveAmount is priced in millisats on the lightning option only");
      }
      if (receiveAmountMsat <= 0 || receiveAmountMsat % 1000 !== 0 || receiveAmountMsat > amountMsat) {
        throw new LnurlError("receiveAmount must be a whole number of satoshis, in millisats, no more than amount");
      }
      if (!creator || !address.arkadeAddress || !address.claimPublicKey) throw new LnurlError("receiveAmount is unavailable for this address");
    }
    let paymentQuote: PaymentQuote | undefined;
    let quoted: QuotedAmount | undefined;
    if (unit !== undefined || receiveUnit !== undefined) {
      // A token rail quotes its own payment and a registered one is never priced here, so both take millisats only.
      if (resolved.kind === "fixedfloat" || resolved.kind === "registered") throw new LnurlError("unit is not supported for this paymentOption");
      const q = applyQuote(quoteProvider, { amount: amountMsat, unit, receiveUnit, paymentOption: paymentOptionId?.includes(":") ? "lightning" : paymentOptionId });
      if (!q.ok) throw new LnurlError(q.reason);
      amountMsat = q.amountMsat;
      paymentQuote = q.paymentQuote;
      quoted = q.quoted;
    }

    if (resolved.kind === "fixedfloat") {
      const rail = railCaps.fixedFloat?.rails.find((r) => r.optionId === resolved.optionId);
      if (!fixedFloat || !creator || !rail || !address.arkadeAddress || !address.claimPublicKey || !railStates.get("fixedfloat")?.available) {
        throw new LnurlError(`paymentOption ${resolved.optionId} is currently unavailable`);
      }
      if (!addressCallbackLimiter.allow(req.ip ?? "unknown")) throw new LnurlError("Too many requests", 429);
      const bounds = ffOptionBounds(rail, railBounds("offline-swap", railCaps, base));
      if (!bounds) throw new LnurlError(`paymentOption ${resolved.optionId} cannot take any amount right now`);
      if (amountMsat < bounds.min || amountMsat > bounds.max) throw new LnurlError(`Amount must be between ${bounds.min} and ${bounds.max} millisats`);
      if (amountMsat % 1000 !== 0) throw new LnurlError("Amount must be a whole number of satoshis");
      const receiver = String(address.id);
      if (unroutable.closedUntil(receiver)) throw new LnurlError(`paymentOption ${resolved.optionId} is unavailable for this receiver right now`);
      if (!tokenIpLimiter!.allow(req.ip ?? "unknown")) throw new LnurlError("Too many token deposit requests from this IP, try again later", 429);
      const nowSec = Math.floor(Date.now() / 1000);
      const openHere = tokenQuotesByAddress.get(address.id) ?? 0;
      if (openHere + fixedFloat.orders.countAwaitingDeposit(nowSec, address.id) >= fixedFloat.maxOpenOrdersPerAddress) {
        throw new LnurlError("This receiver has too many unpaid token deposits open, try again shortly", 429);
      }
      if (tokenQuotes + fixedFloat.orders.countAwaitingDeposit(nowSec) >= fixedFloat.maxOpenOrders) {
        throw new LnurlError("Token deposit capacity reached, try again shortly", 429);
      }
      tokenQuotes++;
      tokenQuotesByAddress.set(address.id, openHere + 1);
      try {
        res.json(await createFixedFloatDestination({
          ff: fixedFloat, rail, creator, amountMsat, receiveAddress: address.arkadeAddress, claimPublicKey: address.claimPublicKey,
          addressId: address.id, comment, payerIdentifier, baseUrl: settings.baseUrl(), logger, requestId: res.locals.requestId as string,
          onUnroutable: () => unroutable.fail(receiver),
        }));
        unroutable.pass(receiver);
      } finally {
        tokenQuotes--;
        const left = (tokenQuotesByAddress.get(address.id) ?? 1) - 1;
        if (left > 0) tokenQuotesByAddress.set(address.id, left);
        else tokenQuotesByAddress.delete(address.id);
      }
      return;
    }

    if (resolved.kind === "registered") {
      if (!addressCallbackLimiter.allow(req.ip ?? "unknown")) throw new LnurlError("Too many requests", 429);
      if (amountMsat < base.min || amountMsat > base.max) throw new LnurlError(`Amount must be between ${base.min} and ${base.max} millisats`);
      if (amountMsat % 1000 !== 0) throw new LnurlError("Amount must be a whole number of satoshis");
      res.json({ status: "OK", paymentOption: resolved.paymentOption, paymentDestination: resolved.paymentDestination } satisfies LnurlPayDestinationResponse);
      return;
    }

    if (resolved.kind === "destination") {
      // Unauthed store-writing branch — same per-IP guard as the offline-swap branch.
      if (!addressCallbackLimiter.allow(req.ip ?? "unknown")) throw new LnurlError("Too many requests", 429);
      const bounds = optionBounds(resolved.paymentOption, railAddress, railCaps, base) ?? base;
      if (amountMsat < bounds.min || amountMsat > bounds.max) {
        throw new LnurlError(`Amount must be between ${bounds.min} and ${bounds.max} millisats`);
      }
      // LUD-XX (lnurl/luds#303): a non-pr option MUST honor the requested amount
      // exactly and MUST NOT round — a sub-satoshi amount is not exactly
      // representable in a whole-sat destination payment, so reject it.
      if (amountMsat % 1000 !== 0) throw new LnurlError("Amount must be a whole number of satoshis");
      // The payer pays the destination directly, so the server isn't in the payment path:
      // `verify` records the agreed amount, but `settled` only flips once an Arkade watcher
      // observes the payment (follow-up). Keyed by an opaque verify id (not a payment hash).
      // No SSE session needed on a destination rail — the record keeps one only for shape.
      const verifyId = randomBytes(16).toString("hex");
      // The script identifies the payment outright. On failure fall back to the
      // static address: ambiguous, but being paid beats refusing.
      let derived: DerivedDestination | undefined;
      // Only the arkade rail: a covenant address is an Arkade destination, so
      // deriving one for any other destination rail replaces that rail's own
      // address with one on the wrong chain. The onchain rail pays a boarding
      // address and must keep it.
      if (
        resolved.paymentOption === "arkade" &&
        covenantDestinations && railStates.get("covenant")?.available && address.arkadeAddress && address.claimPublicKey
      ) {
        try {
          derived = await covenantDestinations.derive({
            arkadeAddress: address.arkadeAddress,
            claimPublicKey: address.claimPublicKey,
          });
        } catch (err) {
          console.warn(`covenant destination: derivation failed, using the static address:`, err);
        }
      }
      store.create({
        paymentHash: verifyId,
        pr: "",
        sessionId: address.sessionId ?? `addr:${address.id}`,
        addressId: address.id,
        paymentOption: resolved.paymentOption,
        paymentDestination: derived?.address ?? resolved.paymentDestination,
        amountMsat,
        // The script alone: it is the attribution key, and the contract registered
        // at derivation owns the preimage, the taptree and the payout script.
        ...(derived ? { covenantScript: derived.script } : {}),
        ...(quoted ? { quote: quoted } : {}),
        ...payerFields({ comment, payerIdentifier }),
      });
      // Only the static rail: a covenant destination is watched as a contract.
      if (resolved.paymentOption === "arkade" && !derived) {
        onDestinationIssued?.(resolved.paymentDestination);
      }
      const destination = derived?.address ?? resolved.paymentDestination;
      res.json({
        status: "OK",
        paymentOption: resolved.paymentOption,
        paymentDestination: destination,
        ...(destination ? { paymentURI: destinationUri(resolved.paymentOption, destination, amountMsat) } : {}),
        ...(paymentQuote ? { paymentQuote } : {}),
        // Only for rails this server watches. The onchain rail is a static
        // boarding address nothing here observes, so it has no window to end.
        ...(resolved.paymentOption === "onchain"
          ? {}
          : { expiresAt: Math.floor((Date.now() + (config.destinationWatchMs ?? DEFAULT_DESTINATION_WATCH_MS)) / 1000) }),
        // Only when the destination identifies the payment. A covenant script
        // does; the static fallback is one address reused for every payment and
        // settled by amount/window correlation, so two concurrent payments of
        // the same size cannot be told apart and a payer polling verify could
        // be told someone else's arrived. The record is still written — the
        // watcher settles it and the activity list shows it — but the payer is
        // not handed a URL whose answer the server cannot stand behind.
        ...(derived ? { verify: `${settings.baseUrl()}/lnurl/verify/${verifyId}`, verifyBatch: `${settings.baseUrl()}${BATCH_PATH}` } : {}),
      } satisfies LnurlPayDestinationResponse);
      return;
    }

    // Not dead code: a new paymentOption kind with no branch above fails type-check here instead of being sent an invoice.
    resolved satisfies { kind: "lightning" };

    // Offline receive: no live SSE session for this address, but it opted in with an
    // Arkade identity, so the server quotes a corridor swap paying it (this server claims it).
    // The corridor never touches the session, so a sessionless address is served too.
    if (creator && address.arkadeAddress && address.claimPublicKey &&
        (receiveAmountMsat !== undefined || !address.sessionId || !sessions.isActive(address.sessionId))) {
      await offlineInvoice(req, res, domain, address, amountMsat, { receiveAmountMsat, paymentQuote, quoted, comment, payerIdentifier, echoLightningOption: Boolean(paymentOptionId) });
      return;
    }

    // The lightning relay needs a live session to request the invoice from.
    if (!address.sessionId) throw new LnurlError(offlineReason);
    if (railStates.get("interactive-lightning")?.enabled === false) throw new LnurlError("lightning receive is disabled for this address");

    const interactiveBounds = railBounds("interactive-lightning", railCaps, base);
    res.json(await requestSessionInvoice({
      sessions, sessionId: address.sessionId, addressId: address.id, amountMsat, comment, payerIdentifier,
      min: interactiveBounds.min, max: interactiveBounds.max, timeoutMs: settings.invoiceTimeoutMs(),
      offlineReason,
      store, baseUrl: settings.baseUrl(), paymentQuote, quoted, echoLightningOption: Boolean(paymentOptionId),
      logger, requestId: res.locals.requestId as string,
    }));
  };

  r.get("/.well-known/lnurlp/:username", (req, res) => {
    const { domain, username, address } = activeAddress(req.get("host"), req.params.username);
    payRequest(req, res, domain, address, `/.well-known/lnurlp/${username}/callback`);
  });

  r.get("/.well-known/lnurlp/:username/callback", async (req, res) => {
    const { domain, address } = activeAddress(req.get("host"), req.params.username);
    await payCallback(req, res, domain, address);
  });

  r.post("/.well-known/lnurlp/:username/callback/arkade-asset", async (req, res) => {
    const { domain, address } = activeAddress(req.get("host"), req.params.username);
    await assetCallback(req, res, domain, address);
  });

  // Mounted before the session routes; any id that is not a flagged address falls through to them.
  r.get("/lnurl/:id", (req, res, next) => {
    const flagged = sessionLnurlRow(req, req.params.id);
    if (!flagged) return next();
    payRequest(req, res, flagged.domain, flagged.address, `/lnurl/${req.params.id}/callback`);
  });

  r.get("/lnurl/:id/callback", async (req, res, next) => {
    const flagged = sessionLnurlRow(req, req.params.id);
    if (!flagged) return next();
    await payCallback(req, res, flagged.domain, flagged.address);
  });

  r.post("/lnurl/:id/callback/arkade-asset", async (req, res) => {
    const flagged = sessionLnurlRow(req, req.params.id);
    if (!flagged) throw new LnurlError("Unknown LN address");
    await assetCallback(req, res, flagged.domain, flagged.address);
  });

  return r;
}
