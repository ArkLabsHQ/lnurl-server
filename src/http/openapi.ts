import { VERSION } from "../version.js";
import { MAX_ARKADE_ASSETS } from "../arkade-assets.js";

const HANDLE_PARAM =
  "Handle: the username, or the session id while nameless. A row that had a session LNURL still answers to its session id after an upgrade, while it is active.";

const assetAtomicAmount = { type: "string", pattern: "^[1-9][0-9]{0,19}$", description: "Positive uint64 in the asset's base units" };
const assetPayment = {
  summary: "Request native Arkade asset payment instructions",
  description: "Use the advertised `assetCallback`. Request `receipt: true` to require a unique covenant destination and verify URL. Availability is checked at the callback.",
  tags: ["LN Address"],
  requestBody: {
    required: true,
    content: { "application/json": { schema: {
      type: "object", required: ["assetId", "amount"], properties: {
        assetId: { $ref: "#/components/schemas/ArkadeAssetId" },
        amount: assetAtomicAmount,
        receipt: { type: "boolean", enum: [true] },
      },
    } } },
  },
  responses: {
    "200": { description: "Native asset payment instructions or an LNURL error", content: { "application/json": { schema: {
      type: "object", properties: {
        status: { type: "string", enum: ["OK", "ERROR"] },
        reason: { type: "string" },
        paymentOption: { type: "string" },
        paymentDestination: { type: "string" },
        network: { type: "string" },
        assetId: { $ref: "#/components/schemas/ArkadeAssetId" },
        assetAmount: assetAtomicAmount,
        verify: { type: "string", format: "uri" },
        expiresAt: { type: "integer", description: "Receipt funding deadline in Unix seconds" },
      },
    } } } },
    "429": { description: "Request or receipt derivation capacity exceeded" },
  },
};

export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "LNURL Server",
    description:
      "SSE-based LNURL service for amountless Lightning receives. " +
      "Wallets open an SSE session to get an LNURL, and payers use " +
      "standard LNURL-pay (LUD-06) to request invoices. The wallet " +
      "creates reverse swaps on-the-fly and returns bolt11 invoices. " +
      "When persistence is enabled, wallets can also register " +
      "Lightning Addresses (LUD-16) served from the `.well-known` routes.",
    version: VERSION,
    license: { name: "MIT" },
  },
  servers: [{ url: "/" }],
  paths: {
    "/livez": {
      get: {
        summary: "Liveness probe",
        description:
          "Process liveness for orchestrators: 200 while the process is running. " +
          "It makes no statement about dependencies — use `/readyz` for that.",
        tags: ["Health"],
        responses: {
          "200": {
            description: "Process is live",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { status: { type: "string", enum: ["live"] } },
                  required: ["status"],
                },
              },
            },
          },
        },
      },
    },
    "/readyz": {
      get: {
        summary: "Readiness probe",
        description:
          "Reports whether the process is accepting traffic and every registered dependency " +
          "check passes. Returns 503 (with the same body) when a component is not ok or the " +
          "process has begun shutting down.",
        tags: ["Health"],
        responses: {
          "200": {
            description: "Ready — all registered components report ok",
            content: { "application/json": { schema: { $ref: "#/components/schemas/HealthSnapshot" } } },
          },
          "503": {
            description: "Unready — a component reported not ok, or the process is shutting down",
            content: { "application/json": { schema: { $ref: "#/components/schemas/HealthSnapshot" } } },
          },
        },
      },
    },
    "/lnurl/session": {
      post: {
        summary: "Open LNURL session",
        description:
          "Opens an SSE stream (`event: <type>` + `data: <json>`). The first event is " +
          "`session_created` with `{ sessionId, lnurl, token }`. Each `invoice_request` " +
          "carries `{ amountMsat, comment? }` when a payer asks for an invoice, and `error` " +
          "carries `{ error }` (e.g. the stream was closed by an operator). Closing the " +
          "stream deactivates the LNURL.",
        tags: ["Session"],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  token: {
                    type: "string",
                    description:
                      "Optional wallet token (hex, ≥32 chars). When sent, the session id is " +
                      "derived from it, so reconnecting with the same token reuses the LNURL; " +
                      "omitted for an ephemeral random session.",
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "SSE stream opened",
            content: {
              "text/event-stream": {
                schema: { type: "string" },
                example:
                  'event: session_created\ndata: {"sessionId":"abc123","lnurl":"LNURL1...","token":"secret"}\n\n',
              },
            },
          },
          "400": { description: "token must be an even-length hex string of at least 32 characters" },
          "409": { description: "Session ID derived from the token is already in use" },
          "429": { description: "Session limit reached" },
        },
      },
    },
    "/lnurl/session/{id}/invoice": {
      post: {
        summary: "Submit invoice or error",
        description:
          "Wallet posts the bolt11 invoice after creating a swap, " +
          "or an error to reject the payer's request. Requires the " +
          "auth token from the session_created event.",
        tags: ["Session"],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Session ID",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                oneOf: [
                  {
                    type: "object",
                    properties: { pr: { type: "string", description: "BOLT11 invoice" } },
                    required: ["pr"],
                  },
                  {
                    type: "object",
                    properties: {
                      error: { type: "string", description: "Rejection reason" },
                    },
                    required: ["error"],
                  },
                ],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Invoice accepted or error acknowledged",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { ok: { type: "boolean" } },
                },
              },
            },
          },
          "401": { description: "Missing or invalid auth token" },
          "400": { description: "Missing pr field" },
          "404": { description: "No pending invoice request" },
        },
      },
    },
    "/lnurl/{id}": {
      get: {
        summary: "LNURL-pay metadata (LUD-06)",
        description:
          "Returns LNURL-pay metadata including min/max amounts " +
          "and the callback URL. Called by the payer's wallet after scanning the LNURL. " +
          "When `id` is a session ID with an active nameless or upgraded receiver, this " +
          "serves that address (offline-capable, with its `paymentOptions`) instead of " +
          "the plain session; otherwise it behaves as the live session's payRequest.",
        tags: ["LNURL-pay"],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Session ID",
          },
        ],
        responses: {
          "200": {
            description: "LNURL-pay metadata or error",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      type: "object",
                      properties: {
                        tag: { type: "string", enum: ["payRequest"] },
                        callback: { type: "string" },
                        minSendable: { type: "number" },
                        maxSendable: { type: "number" },
                        metadata: { type: "string" },
                        commentAllowed: { type: "number" },
                        receiveAmountAllowed: { type: "boolean", description: "LUD-XX: the callback takes `receiveAmount`; present only while an offline swap can serve this address" },
                        units: { type: "array", description: "LUD-XX: quotable units, present when a quote provider is configured (same shape as the LN-address `units`)", items: { type: "object" } },
                      },
                    },
                    {
                      type: "object",
                      properties: {
                        status: { type: "string", enum: ["ERROR"] },
                        reason: { type: "string" },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
    "/lnurl/{id}/callback": {
      get: {
        summary: "LNURL-pay callback (LUD-06)",
        description:
          "Payer requests an invoice for a specific amount. The server " +
          "notifies the wallet via SSE and holds the response until the " +
          "wallet provides a bolt11 invoice or the request times out. " +
          "When `id` is an active nameless or upgraded receiver's session ID, this can " +
          "also settle offline via that address's rails; otherwise it requires a live " +
          "session.",
        tags: ["LNURL-pay"],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Session ID",
          },
          {
            name: "amount",
            in: "query",
            required: true,
            schema: { type: "number" },
            description: "Amount — millisatoshis, or the smallest unit of `unit` when set",
          },
          {
            name: "comment",
            in: "query",
            required: false,
            schema: { type: "string" },
            description: "Optional payer comment",
          },
          { name: "unit", in: "query", required: false, schema: { type: "string" }, description: "LUD-XX: denomination unit (e.g. `USD`); requires a configured quote provider" },
          { name: "receiveUnit", in: "query", required: false, schema: { type: "string" }, description: "LUD-XX: desired receiver unit; the built-in price-feed provider accepts only `msat`" },
          { name: "receiveAmount", in: "query", required: false, schema: { type: "number" }, description: "LUD-XX: what the receiver nets, in millisats of whole sats; `amount` becomes the payer's ceiling. Offline swap only, where the payRequest has `receiveAmountAllowed`; refused with `unit` or a non-lightning `paymentOption`" },
        ],
        responses: {
          "200": {
            description: "BOLT11 invoice or error",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      type: "object",
                      properties: {
                        pr: { type: "string", description: "BOLT11 invoice" },
                        routes: { type: "array", items: {} },
                        verify: { type: "string", description: "LUD-21 verify URL (present when the bolt11 could be decoded)" },
                        paymentQuote: { $ref: "#/components/schemas/PaymentQuote" },
                      },
                    },
                    {
                      type: "object",
                      properties: {
                        status: { type: "string", enum: ["ERROR"] },
                        reason: { type: "string" },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
    "/lnurl/verify/{paymentHash}": {
      get: {
        summary: "Verify settlement (LUD-21 / LUD-XX)",
        description:
          "Payer polls this to learn whether the invoice settled. Public and unauthed — " +
          "the payment hash is not secret. For lightning, `preimage` is revealed once " +
          "`settled` is true. For a LUD-XX non-`pr` option (e.g. arkade), it reports the " +
          "`paymentOption`, `paymentDestination`, and `paymentReference` instead. An unsettled record past " +
          "its window answers status ERROR with reason `Expired`; a hash this server never issued, `Not found`.",
        tags: ["LNURL-pay"],
        parameters: [
          { name: "paymentHash", in: "path", required: true, schema: { type: "string" }, description: "bolt11 payment hash (hex), or an opaque verify id for non-`pr` options" },
        ],
        responses: {
          "200": {
            description: "Settlement status or error",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      type: "object",
                      properties: {
                        status: { type: "string", enum: ["OK"] },
                        settled: { type: "boolean" },
                        preimage: { type: "string", nullable: true },
                        pr: { type: "string", description: "BOLT11 invoice" },
                      },
                    },
                    {
                      type: "object",
                      description: "LUD-XX non-`pr` option settlement status",
                      properties: {
                        status: { type: "string", enum: ["OK"] },
                        settled: { type: "boolean" },
                        paymentOption: { type: "string" },
                        paymentDestination: { type: "string" },
                        assetId: { $ref: "#/components/schemas/ArkadeAssetId" },
                        assetAmount: assetAtomicAmount,
                        paymentReference: {
                          type: "string",
                          nullable: true,
                          description:
                            "Method-specific reference once settled: the observed Arkade txid, or on a token option the payer's deposit " +
                            "txid on the token chain (0x hex on EVM, base58 on Solana, hex on Tron). A token row can settle before the " +
                            "provider reports the deposit; the reference then follows.",
                        },
                      },
                    },
                    {
                      type: "object",
                      properties: {
                        status: { type: "string", enum: ["ERROR"] },
                        reason: { type: "string" },
                      },
                    },
                  ],
                },
              },
            },
          },
          "429": { description: "Rate limited" },
        },
      },
    },
    "/lnurl/verifyBatch": {
      get: {
        summary: "Batched and streamed settlement checking (LUD-XX verifyBatch)",
        description:
          "One GET answers the settlement state of every presented `verify` URL. " +
          "With `Accept: text/event-stream` the same endpoint instead streams the " +
          "snapshot and later settlement frames (the first frame is the session id). " +
          "A `session` parameter instead updates that stream's tracked set via " +
          "`add`/`remove`. Per-item errors never change the top-level status. " +
          "Only URLs this server issued are answerable; none are ever fetched.",
        tags: ["LNURL-pay"],
        parameters: [
          { name: "verify", in: "query", required: true, schema: { type: "array", items: { type: "string" } }, description: "LUD-21 verify URLs, repeated once each (duplicates collapse)" },
          { name: "session", in: "query", schema: { type: "string" }, description: "Batch-stream session token; present it to update that stream's tracked set via `add`/`remove`" },
          { name: "add", in: "query", schema: { type: "array", items: { type: "string" } }, description: "Verify URLs to start tracking (session update)" },
          { name: "remove", in: "query", schema: { type: "array", items: { type: "string" } }, description: "Verify URLs to stop tracking (session update)" },
        ],
        responses: {
          "200": {
            description: "One-shot snapshot, update ack, or stream",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      type: "object",
                      properties: {
                        status: { type: "string", enum: ["OK"] },
                        results: {
                          type: "object",
                          description: "Keyed by the exact verify URL presented",
                          additionalProperties: true,
                        },
                      },
                    },
                    {
                      type: "object",
                      properties: {
                        status: { type: "string", enum: ["OK"] },
                      },
                    },
                    {
                      type: "object",
                      properties: {
                        status: { type: "string", enum: ["ERROR"] },
                        reason: { type: "string" },
                      },
                    },
                  ],
                },
              },
            },
          },
          "4xx": { description: "Malformed request or unknown session" },
          "429": { description: "Rate limited or stream cap reached" },
        },
      },
    },
    "/lnurl/session/{id}/settled": {
      post: {
        summary: "Report settlement (LUD-21)",
        description:
          "Wallet reports the preimage once its invoice settles. Authed by the session " +
          "token. The server checks `sha256(preimage)` against a payment hash the session " +
          "issued, then flips the matching verify record to settled.",
        tags: ["Session"],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" }, description: "Session ID" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { preimage: { type: "string", description: "32-byte payment preimage (hex)" } },
                required: ["preimage"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Settlement recorded",
            content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
          },
          "400": { description: "Missing or invalid preimage" },
          "401": { description: "Missing or invalid auth token" },
          "404": { description: "No settlement record for this session matches the preimage" },
        },
      },
    },
    "/lnurl/address": {
      post: {
        summary: "Register or claim an LN address (LUD-16)",
        description:
          "Provisions a Lightning Address bound to the wallet's session token. The " +
          "domain comes from the `domain` body field or the Host header. Behaviour " +
          "follows the domain's allocation policy: send a `username` to self-claim " +
          "(when `self` is allowed), omit it for a random username (when `random` is " +
          "allowed), send a reserved name's `claimCode` (alone or beside that `username`) to " +
          "claim it, send `username` + a free-name `claimCode` to claim any available name " +
          "(even without `self`; the code is spent), or " +
          "send `nameless: true` (when `session` is allowed) for a receiver with no " +
          "lightning address, reachable only at its session LNURL — mutually exclusive " +
          "with `username`/`claimCode`. Returns 200 (not 201) when the call repeats: " +
          "a nameless call, or a named one from the session that already owns that " +
          "username, gets the existing row back idempotently — another session still " +
          "gets 409. " +
          "Include `X-API-Key` when the domain requires one.",
        tags: ["LN Address"],
        parameters: [
          {
            name: "X-API-Key",
            in: "header",
            required: false,
            schema: { type: "string" },
            description: "Required only when the domain has require-API-key enabled",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  token: { type: "string", description: "Wallet session token (hex, ≥32 chars)" },
                  username: { type: "string", description: "Desired username; omit for random allocation" },
                  claimCode: { type: "string", description: "Operator claim code: alone it claims the reserved name it unlocks; a free-name code needs `username`" },
                  domain: { type: "string", description: "Target domain (defaults to the Host header)" },
                  nameless: { type: "boolean", description: "Register with no lightning address (requires `session` mode); cannot combine with `username`/`claimCode`" },
                },
                required: ["token"],
              },
            },
          },
        },
        responses: {
          "200": { description: "An existing row owned by this session was returned idempotently", content: { "application/json": { schema: { $ref: "#/components/schemas/OwnedAddress" } } } },
          "201": { description: "Address registered", content: { "application/json": { schema: { $ref: "#/components/schemas/OwnedAddress" } } } },
          "400": { description: "Missing token, invalid token/username, `nameless` combined with `username`/`claimCode`, or a free-name `claimCode` without `username` (`username_required`)" },
          "401": { description: "Missing/invalid X-API-Key, or a claim code that matches nothing or was already spent" },
          "403": { description: "Allocation mode not permitted for this domain" },
          "404": { description: "Unknown or disabled domain" },
          "409": { description: "Username already taken or blacklisted" },
          "429": { description: "Rate limited, or per-wallet address limit reached" },
        },
      },
      get: {
        summary: "List your LN addresses",
        description: "Returns the addresses owned by the bearer token, each with the destination its Arkade identity is bound to.",
        tags: ["LN Address"],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Owned addresses",
            content: {
              "application/json": {
                schema: { type: "array", items: { allOf: [{ $ref: "#/components/schemas/OwnedAddress" }, { type: "object", properties: {
                  createdAt: { type: "number" },
                  arkadeAddress: { type: "string", nullable: true, description: "Bound Arkade address; null until an identity is bound" },
                  claimPublicKey: { type: "string", nullable: true, description: "Bound claim key; null when arkadeAddress is" },
                  boardingAddress: { type: "string", nullable: true, description: "Bound onchain destination; null when none is registered" },
                  paymentMethods: { type: "array", items: { $ref: "#/components/schemas/PaymentMethod" }, description: "Methods registered on this address; empty when none" },
                  contactRequests: { allOf: [{ $ref: "#/components/schemas/ContactRequests" }], nullable: true },
                  arkadeAssets: { type: "array", items: { $ref: "#/components/schemas/ArkadeAssetId" }, description: "Arkade assets registered on this address. Empty when none." },
                } }] } },
              },
            },
          },
          "401": { description: "Missing or invalid auth token" },
          "404": { description: "Address provisioning not enabled (no persistence configured)" },
        },
      },
    },
    "/lnurl/address/{handle}": {
      patch: {
        summary: "Upgrade a nameless receiver to a named LN address",
        description:
          "Gives a nameless row (registered with `nameless: true`) a name, in place: id, " +
          "session id, offline-receive identity, rail policy and payment history all carry " +
          "over. Same allocation rules as registration — `username` needs `self`, an " +
          "omitted name needs `random`, a reserved name's `claimCode` (alone or beside that `username`) " +
          "claims it, keeping the reservation's rail policy too, and a free-name `claimCode` claims the " +
          "`username` beside it. A row that already has a name refuses with `already_named`.",
        tags: ["LN Address"],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "handle", in: "path", required: true, schema: { type: "string" }, description: "The nameless row's handle (its session id)" },
          { name: "domain", in: "query", required: false, schema: { type: "string" }, description: "Target domain (defaults to the body `domain` or the Host header)" },
        ],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  username: { type: "string", description: "Desired username; omit for random allocation" },
                  claimCode: { type: "string", description: "Operator claim code: alone it claims the reserved name it unlocks; a free-name code needs `username`" },
                  domain: { type: "string", description: "Target domain (defaults to the Host header)" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Address upgraded", content: { "application/json": { schema: { $ref: "#/components/schemas/OwnedAddress" } } } },
          "400": { description: "Invalid token or username, or a free-name `claimCode` without `username` (`username_required`)" },
          "401": { description: "A claim code that is missing, matches nothing, or was already spent" },
          "403": { description: "Allocation mode not permitted for this domain" },
          "404": { description: "Unknown or disabled domain, or the handle not found / not owned by this token" },
          "409": { description: "Username already taken, blacklisted, or the row already has a name" },
          "429": { description: "Rate limited" },
        },
      },
      delete: {
        summary: "Revoke one of your LN addresses",
        tags: ["LN Address"],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "handle", in: "path", required: true, schema: { type: "string" }, description: HANDLE_PARAM },
          { name: "domain", in: "query", required: false, schema: { type: "string" }, description: "Target domain (defaults to the Host header)" },
        ],
        responses: {
          "200": {
            description: "Address revoked",
            content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
          },
          "401": { description: "Missing or invalid auth token" },
          "404": { description: "Unknown domain, or address not found / not owned by this token" },
        },
      },
    },
    "/lnurl/domain": {
      get: {
        summary: "Domain capabilities",
        description:
          "Public capability discovery for a domain's provisioning policy, so a wallet can " +
          "learn what it may do before calling anything else. Read-only; no auth.",
        tags: ["LN Address"],
        parameters: [
          { name: "domain", in: "query", required: false, schema: { type: "string" }, description: "Target domain (defaults to the Host header)" },
        ],
        responses: {
          "200": {
            description: "Domain policy",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    domain: { type: "string" },
                    allocationModes: { type: "array", items: { type: "string" } },
                    usernameRules: {
                      type: "object",
                      properties: { minLen: { type: "number" }, maxLen: { type: "number" }, pattern: { type: "string" } },
                    },
                    requireApiKey: { type: "boolean" },
                  },
                },
              },
            },
          },
          "404": { description: "Unknown or disabled domain" },
        },
      },
    },
    "/lnurl/address/{handle}/contact-requests": {
      post: {
        summary: "Publish or remove the public inbox for a named Lightning address",
        tags: ["LN Address"],
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "handle", in: "path", required: true, schema: { type: "string" }, description: "Active username" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object", required: ["contactRequests"],
                properties: {
                  domain: { type: "string" },
                  contactRequests: { allOf: [{ $ref: "#/components/schemas/ContactRequests" }], nullable: true, description: "Send null to unpublish" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Saved contactRequests object or null, returned under contactRequests" },
          "400": { description: "Invalid inbox or network" },
          "401": { description: "Missing or invalid bearer token" },
          "404": { description: "Unknown, inactive or unowned name" },
        },
      },
    },
    "/lnurl/address/{handle}/arkade": {
      post: {
        summary: "Register Arkade receive identity (offline receive)",
        description:
          "Sets the Arkade address + claim public key the server uses to quote a solver-mediated " +
          "corridor swap for this address when the wallet is offline. Requires the owning session token. " +
          "An optional `boardingAddress` registers the `onchain` rail in the same call, and an optional " +
          "`methods` list registers the owner's own payment methods, advertised to payers as `registered:<type>` " +
          "options only while the operator has not disabled the `registered` rail for the address.",
        tags: ["LN Address"],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "handle", in: "path", required: true, schema: { type: "string" }, description: HANDLE_PARAM },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  arkadeAddress: { type: "string", description: "Arkade address to receive funds" },
                  claimPublicKey: { type: "string", description: "Compressed claim public key (66 hex chars)" },
                  boardingAddress: {
                    type: "string",
                    description:
                      "Optional Arkade boarding address. Present, the address advertises the `onchain` " +
                      "payment option. Deliberately unvalidated: it is an ordinary Bitcoin address on the " +
                      "operator's network, which this server does not police. Omitting it leaves any " +
                      "existing one alone.",
                  },
                  methods: {
                    type: "array",
                    maxItems: 8,
                    items: { $ref: "#/components/schemas/PaymentMethod" },
                    description:
                      "Optional. The owner's own payment methods, each advertised to payers as a `registered:<type>` " +
                      "payment option and answered with its `destination` exactly as given, both only while the " +
                      "operator has not disabled the `registered` rail for the address. The server never " +
                      "interprets, watches or verifies a destination. Omitting the field leaves any registered list " +
                      "alone; a list replaces the stored one whole, and `[]` withdraws every method. At most 8 entries, " +
                      "no two with the same `type`. A list with an invalid entry refuses the whole call with 400 and " +
                      "stores nothing.",
                  },
                  arkadeAssets: {
                    type: "array",
                    maxItems: MAX_ARKADE_ASSETS,
                    uniqueItems: true,
                    items: { $ref: "#/components/schemas/ArkadeAssetId" },
                    description: "Assets accepted at the registered Arkade address. Omit to preserve the current list or pass [] to clear it.",
                  },
                  domain: { type: "string", description: "Target domain (defaults to the Host header)" },
                },
                required: ["arkadeAddress", "claimPublicKey"],
              },
            },
          },
        },
        responses: {
          "200": { description: "Identity stored", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } } },
          "400": { description: "Missing arkadeAddress, a non-compressed/invalid claimPublicKey, a malformed arkadeAddress, or an invalid `methods` list" },
          "401": { description: "Missing auth token" },
          "404": { description: "Unknown domain, or address not found / not owned by this token" },
        },
      },
    },
    "/lnurl/address/{handle}/payments": {
      get: {
        summary: "List payments received by one of your LN addresses",
        description:
          "Sync source for the owner payment activity, least recently changed first. " +
          "Pass the returned nextSince back as since to page forward; the cursor is " +
          "inclusive, so the boundary row is re-fetched and deduped on paymentHash. " +
          "A payment that settles or records its payout later is listed again after that change. " +
          "A payment the payer denominated in a LUD-XX unit carries `quote: { amount, unit, decimals }` " +
          "(amount in the unit's smallest denomination) beside its `amountMsat`; otherwise `quote` is null. " +
          "`comment` is the payer's LUD-12 comment, on every rail that keeps a record; otherwise null. " +
          "Optional `payerIdentifier` is a self-reported LUD-18 address, never proof of identity. " +
          "Native Arkade asset receipt rows include `assetId` and `assetAmount` in base units. " +
          "`expiresAt` is the deadline the payer was given, in Unix ms, when the rail states one; otherwise null.",
        tags: ["LN Address"],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "handle", in: "path", required: true, schema: { type: "string" }, description: HANDLE_PARAM },
          { name: "domain", in: "query", required: false, schema: { type: "string" }, description: "Target domain (defaults to the Host header)" },
          { name: "since", in: "query", required: false, schema: { type: "integer" }, description: "Only rows changed at or after since (ms, a row's updatedAt); absent or non-numeric starts from the beginning" },
          { name: "limit", in: "query", required: false, schema: { type: "integer" }, description: "Max rows returned; default 50, clamped to 1..200" },
        ],
        responses: {
          "200": {
            description: "Payment page, least recently changed first",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    source: {
                      type: "object",
                      properties: {
                        domain: { type: "string" },
                        lightningAddress: { type: "string", nullable: true, description: "null for a nameless address" },
                        handle: { type: "string", description: "Username, or the session id for a nameless address" },
                      },
                    },
                    payments: { type: "array", items: { type: "object" } },
                    nextSince: { type: "number", description: "updatedAt of the last row, or since when the page is empty" },
                  },
                },
              },
            },
          },
          "401": { description: "Missing auth token" },
          "404": { description: "Unknown or disabled domain, or address not found / not owned by this token" },
        },
      },
    },
    "/.well-known/lnurlp/{username}": {
      get: {
        summary: "LN Address pay metadata (LUD-16)",
        description:
          "LUD-16 well-known endpoint. The Host header selects the domain. Returns " +
          "LNURL-pay metadata for the address, or an error if it is unknown or disabled.",
        tags: ["LN Address"],
        parameters: [
          { name: "username", in: "path", required: true, schema: { type: "string" }, description: "LN address local part" },
        ],
        responses: {
          "200": {
            description: "LNURL-pay metadata or error",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      type: "object",
                      properties: {
                        tag: { type: "string", enum: ["payRequest"] },
                        callback: { type: "string" },
                        minSendable: { type: "number" },
                        maxSendable: { type: "number" },
                        metadata: { type: "string" },
                        commentAllowed: { type: "number" },
                        contactRequests: { $ref: "#/components/schemas/ContactRequests" },
                        payerData: { type: "object", description: "LUD-18 offer of an optional identifier" },
                        receiveAmountAllowed: { type: "boolean", description: "LUD-XX: the callback takes `receiveAmount`; present only while an offline swap can serve this address" },
                        paymentOptions: {
                          type: "array",
                          description:
                            "LUD-XX: advertised payment rails; present only when a non-lightning rail (e.g. arkade, or a registered method) is offered. " +
                            "Token options (ids ff-<code>) always state both minSendable and maxSendable. " +
                            "Each method the owner registered is one more option, id `registered:<type>`, after all the others, " +
                            "present only while the operator has not disabled the `registered` rail for the address. " +
                            "It states `verifiable: false` and no `caip19Id`, `asset`, `minSendable` or `maxSendable`.",
                          items: {
                            type: "object",
                            properties: {
                              id: { type: "string" },
                              type: { type: "string", description: "e.g. lightning, arkade, onchain; on a token option the asset's CAIP-2 namespace (eip155, solana, tron); on a registered option the owner's own method type" },
                              caip19Id: { type: "string", description: "Network-qualified asset identity, when defined for this option." },
                              assetId: { $ref: "#/components/schemas/ArkadeAssetId" },
                              assetCallback: { type: "string", format: "uri", description: "Same-origin POST endpoint for an arkade-asset payment." },
                              asset: { type: "string", description: "Token options only: the CAIP-19 asset id, e.g. eip155:42161/erc20:0xfd08…" },
                              unit: { type: "string", description: "Token options only: the `units[]` code the option is quoted in (USDT, USDC)" },
                              provider: {
                                type: "string",
                                description:
                                  "Token options only: the custodian the payer hands tokens to (FixedFloat, or Simulated off mainnet). " +
                                  "The payer's tokens sit with it until it pays the corridor invoice, and this server cannot refund them.",
                              },
                              available: {
                                type: "boolean",
                                description:
                                  "LUD-XX: emitted only as `false`, for a rail this address offers that the server " +
                                  "cannot serve right now — absent means available. A rail the address never set up, " +
                                  "or disabled outright, is omitted from the list instead: that is a different " +
                                  "statement, and one a payer should act on differently.",
                              },
                              verifiable: {
                                type: "boolean",
                                description:
                                  "Whether callback answers for this rail carry a LUD-21 `verify` URL, so a payer that must " +
                                  "detect settlement can skip a rail without requesting it. Always stated: lightning `true`; " +
                                  "arkade `true` only while per-payment covenant destinations serve it (the static address " +
                                  "fallback identifies no payment); onchain and registered `false`. On an arkade-asset option, " +
                                  "true means the asset callback can issue a per-payment receipt when requested.",
                              },
                              minSendable: {
                                type: "number",
                                description:
                                  "Millisats, present only when this rail's floor differs from the top-level pair — e.g. an Arkade rail bounded by the operator's dust. Absent means the top-level minSendable applies.",
                              },
                              maxSendable: {
                                type: "number",
                                description:
                                  "Millisats, present only when this rail's ceiling differs from the top-level pair. Absent means the top-level maxSendable applies.",
                              },
                            },
                          },
                        },
                        units: {
                          type: "array",
                          description: "LUD-XX: advertised denomination units; present when a quote provider is configured or a token option names one",
                          items: {
                            type: "object",
                            properties: {
                              code: { type: "string" },
                              decimals: { type: "number" },
                              name: { type: "string" },
                              symbol: { type: "string" },
                              assetId: { type: "string", description: "Asset identifier, when the unit is a non-BTC asset" },
                              minAmount: { type: "string", description: "Smallest quotable amount in the unit's smallest unit" },
                              maxAmount: { type: "string", description: "Largest quotable amount in the unit's smallest unit" },
                            },
                          },
                        },
                      },
                    },
                    {
                      type: "object",
                      properties: {
                        status: { type: "string", enum: ["ERROR"] },
                        reason: { type: "string" },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
    "/.well-known/lnurlp/{username}/callback/arkade-asset": {
      post: {
        ...assetPayment,
        parameters: [{ name: "username", in: "path", required: true, schema: { type: "string" } }],
      },
    },
    "/lnurl/{id}/callback/arkade-asset": {
      post: {
        ...assetPayment,
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      },
    },
    "/.well-known/lnurlp/{username}/callback": {
      get: {
        summary: "LN Address pay callback (LUD-16)",
        description:
          "Requests payment for the address. Default (lightning): returns a bolt11 from the " +
          "wallet's SSE session, or a server-created offline reverse swap, or an error when " +
          "offline. LUD-XX: pass `paymentOption` to select an advertised rail — `arkade` " +
          "returns an Arkade destination instead of a bolt11, `onchain` returns the " +
          "address's registered boarding address, and `registered:<type>` returns the " +
          "destination the owner registered under that type. LUD-XX: " +
          "`unit`/`receiveUnit` denominate the amount (requires a configured quote provider); " +
          "the response then includes `paymentQuote`.",
        tags: ["LN Address"],
        parameters: [
          { name: "username", in: "path", required: true, schema: { type: "string" }, description: "LN address local part" },
          { name: "amount", in: "query", required: true, schema: { type: "number" }, description: "Amount — millisatoshis, or the smallest unit of `unit` when set" },
          { name: "comment", in: "query", required: false, schema: { type: "string" }, description: "Optional payer comment" },
          { name: "payerdata", in: "query", required: false, schema: { type: "string" }, description: "Optional LUD-18 JSON containing only identifier. Send only when advertised and approved by the payer." },
          { name: "paymentOption", in: "query", required: false, schema: { type: "string" }, description: "LUD-XX: selected rail id (`arkade`, `onchain`, `registered:<type>` for a method the owner registered, or a token option such as `ff-usdtarbitrum`); defaults to lightning" },
          { name: "unit", in: "query", required: false, schema: { type: "string" }, description: "LUD-XX: denomination unit (e.g. `USD`); `amount` becomes that unit's smallest integer. Refused on token options, which quote their own payment, and on registered options, which are never priced here" },
          { name: "receiveUnit", in: "query", required: false, schema: { type: "string" }, description: "LUD-XX: desired receiver unit; the built-in price-feed provider accepts only `msat`" },
          { name: "receiveAmount", in: "query", required: false, schema: { type: "number" }, description: "LUD-XX: what the receiver nets, in millisats of whole sats; `amount` becomes the payer's ceiling. Offline swap only, where the payRequest has `receiveAmountAllowed`; refused with `unit` or a non-lightning `paymentOption`" },
        ],
        responses: {
          "200": {
            description: "BOLT11 invoice, a non-`pr` destination, or error",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      type: "object",
                      properties: {
                        pr: { type: "string", description: "BOLT11 invoice" },
                        routes: { type: "array", items: {} },
                        verify: { type: "string", description: "LUD-21 verify URL (present when the bolt11 could be decoded)" },
                        paymentQuote: { $ref: "#/components/schemas/PaymentQuote" },
                        paymentOption: { type: "string", description: "LUD-XX: echoed as `lightning` when the wallet explicitly selected that rail" },
                      },
                      required: ["pr", "routes"],
                    },
                    {
                      type: "object",
                      description:
                        "LUD-XX non-`pr` payment option (e.g. arkade, a token deposit, or a registered method). A registered " +
                        "method answers with `status`, `paymentOption` and `paymentDestination` only (no `paymentURI`, " +
                        "`expiresAt`, `verify` or `verifyBatch`). Nothing is recorded or watched, so the payment never " +
                        "appears in `GET /lnurl/address/{handle}/payments`. The amount must be a whole number of satoshis " +
                        "between the domain's `minSendable` and `maxSendable`, each falling back to the global setting where " +
                        "the domain sets none (a range at least as wide as the top-level pair that an option stating no " +
                        "bounds inherits); `unit` and `receiveUnit` are refused; and the request counts against the " +
                        "callback's per-IP rate limit (HTTP 429 past it), shared with the arkade, onchain and token options.",
                      properties: {
                        status: { type: "string", enum: ["OK"] },
                        paymentOption: { type: "string" },
                        paymentDestination: { type: "string", description: "Rail destination, e.g. an Arkade address, or the provider's deposit address on a token option; on a registered method, the destination the owner registered, verbatim" },
                        paymentQuote: {
                          $ref: "#/components/schemas/PaymentQuote",
                          description:
                            "Token options: payment is the deposit in the token's base units (e.g. USDT), requested and receive stay " +
                            "in msat, and expiresAt is the payer's deadline, the earlier of the provider's and the corridor invoice's.",
                        },
                        provider: { type: "string", description: "Token options: the custodian holding the payer's tokens until it pays (FixedFloat, or Simulated)" },
                        paymentDestinationTag: { type: "string", description: "A memo the deposit must carry. Not sent today: no advertised token chain uses one" },
                        expiresAt: {
                          type: "number",
                          description:
                            "Unix seconds after which this server stops attributing payments to this quote. A BOLT11 " +
                            "carries its own expiry and an address carries none, so without this the payer cannot know " +
                            "one exists. NOT a deadline on the money: past it a payment still reaches the destination " +
                            "— what lapses is the record, so verify answers Expired and the payment leaves no trace in " +
                            "the address's history. On the covenant rail the sweep outlives it too, but only for the " +
                            "bounded tail DESTINATION_LATE_SWEEP_MS adds; past that nothing here moves the funds and " +
                            "only the payee's own wallet can. Absent on rails " +
                            "nothing here watches, such as onchain boarding and registered methods, and on token options, whose deadline is " +
                            "paymentQuote.expiresAt.",
                        },
                        paymentURI: {
                          type: "string",
                          description:
                            "LUD-XX: wallet-executable payment URI carrying the requested amount. The Arkade destination is in " +
                            "`ark=` rather than the address slot, which the scheme reserves for an onchain address; " +
                            "`amount` is BTC per BIP21, though every other amount in this API is millisats.",
                        },
                        verify: {
                          type: "string",
                          description:
                            "LUD-21/LUD-XX verify URL. Present only when the destination identifies the payment — " +
                            "a per-payment covenant address does, a static Arkade address does not, since it is reused " +
                            "for every payment and settles by amount/window correlation. Absent means settlement is not " +
                            "individually attributable, not that it will not settle.",
                        },
                      },
                    },
                    {
                      type: "object",
                      properties: { status: { type: "string", enum: ["ERROR"] }, reason: { type: "string" } },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      ContactRequests: {
        type: "object",
        required: ["version", "network", "pubkey", "relays"],
        properties: {
          version: { type: "integer", enum: [1] },
          network: { type: "string" },
          pubkey: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Dedicated Nostr request inbox key" },
          relays: { type: "array", minItems: 1, maxItems: 5, uniqueItems: true, items: { type: "string", format: "uri" } },
        },
      },
      OwnedAddress: {
        type: "object",
        description: "A named or nameless address, as returned by register/upgrade/list",
        properties: {
          lightningAddress: { type: "string", nullable: true, description: "null for a nameless address" },
          lnurl: { type: "string", description: "Session LNURL for a flagged row (survives upgrade); otherwise the .well-known LNURL" },
          username: { type: "string", nullable: true, description: "null for a nameless address" },
          handle: { type: "string", description: "The username, or the session id while nameless; changes on upgrade" },
          domain: { type: "string" },
          status: { type: "string" },
          nameless: { type: "boolean" },
          sessionLnurl: { type: "string", nullable: true, description: "The session LNURL string when this row is also served at /lnurl/<sessionId>, else null" },
        },
        required: ["lightningAddress", "lnurl", "username", "handle", "domain", "status", "nameless", "sessionLnurl"],
      },
      PaymentMethod: {
        type: "object",
        description: "A payment method an owner registered on an address, offered to payers as the option `registered:<type>` only while the operator has not disabled the `registered` rail for the address. A method entry carrying any other key is refused.",
        properties: {
          type: {
            type: "string",
            pattern: "^[a-z][a-z0-9-]{0,31}$",
            description:
              "The method's name, which becomes the option id `registered:<type>`: 1 to 32 lowercase letters, digits or " +
              "hyphens, starting with a letter. Reserved types are `interactive-lightning`, `offline-swap`, `arkade`, " +
              "`covenant`, `onchain`, `fixedfloat`, `registered`, `lightning`, `eip155`, `solana` and `tron`.",
          },
          destination: {
            type: "string",
            minLength: 1,
            maxLength: 512,
            pattern: "^[\\x21-\\x7e]+$",
            description:
              "Handed to the payer verbatim as `paymentDestination`, in whatever form the method defines; the server " +
              "does not parse it. Printable ASCII without whitespace or control characters.",
          },
        },
        required: ["type", "destination"],
        additionalProperties: false,
      },
      ArkadeAssetId: {
        type: "string",
        minLength: 68,
        maxLength: 68,
        pattern: "^[0-9a-f]{68}$",
        description: "Canonical Arkade asset ID in lowercase hex.",
      },
      AmountObject: {
        type: "object",
        description: "An amount denominated in a unit; strings avoid JSON integer-precision loss",
        properties: { amount: { type: "string" }, unit: { type: "string", description: "e.g. msat, USD" } },
        required: ["amount", "unit"],
      },
      PaymentQuote: {
        type: "object",
        description: "LUD-XX quote: on a unit-denominated lightning request, or on every token-option answer",
        properties: {
          id: { type: "string", description: "On a token option, the provider's order id" },
          expiresAt: { type: "string", description: "ISO 8601" },
          requested: { $ref: "#/components/schemas/AmountObject" },
          payment: { $ref: "#/components/schemas/AmountObject" },
          receive: { $ref: "#/components/schemas/AmountObject" },
          fees: {
            type: "array",
            items: { type: "object", properties: { name: { type: "string", description: "e.g. provider, solver" }, amount: { $ref: "#/components/schemas/AmountObject" } } },
          },
        },
        required: ["requested", "payment"],
      },
      HealthComponent: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          detail: { type: "string", description: "Human-readable explanation of the component state" },
        },
        required: ["ok"],
      },
      HealthSnapshot: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["ready", "unready"] },
          components: {
            type: "object",
            description: "One entry per registered dependency check (e.g. persistence, solverDiscovery)",
            additionalProperties: { $ref: "#/components/schemas/HealthComponent" },
          },
          reason: { type: "string", description: "Present once shutdown has begun" },
        },
        required: ["status", "components"],
      },
    },
    securitySchemes: {
      bearerAuth: {
        type: "http" as const,
        scheme: "bearer",
        description: "Token from the session_created SSE event",
      },
    },
  },
};
