/**
 * E2E: the onchain rail through executor boarding. The payer pays a plain Bitcoin
 * address; the executor boards it into that payment's covenant, LUD-21 verify
 * settles on the boarded VTXO, and the sweeper forwards it to the receiver.
 * Run: `pnpm test:e2e`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { hex } from "@scure/base";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  MnemonicIdentity, Wallet, RestArkProvider, RestIndexerProvider, RestExecutorProvider, ArkAddress,
  ContractManager, contractHandlers, networkFromArkadeInfo, type IContractManager,
} from "@arkade-os/sdk";
import { createServer } from "../../src/http/server.js";
import { openDb, type Db } from "../../src/db/connection.js";
import { runMigrations } from "../../src/db/migrations.js";
import { bootstrap } from "../../src/bootstrap.js";
import { createRepositories } from "../../src/db/repositories/index.js";
import { AddressService } from "../../src/services/addresses.js";
import { DbSettlementStore } from "../../src/settlement-store.js";
import { staticSettings } from "../../src/services/settings.js";
import { createCovenantDestinationProvider } from "../../src/covenant/destination.js";
import { covenantDestinationHandler } from "../../src/covenant/contract.js";
import { BOARD_TO_TEMPLATE_ID, createOnchainDeposits, type OnchainDeposits } from "../../src/covenant/onchain-deposit.js";
import { sqliteContractStores } from "../../src/contract-store.js";
import { loadConfig } from "../../src/config.js";
import { createCovenantSweeper, startCovenantSweeper, type CovenantSweeperHandle } from "../../src/workers/covenant-sweeper.js";
import { startCovenantWatcher } from "../../src/workers/covenant-watcher.js";
import {
  ensureStack, pollUntil, faucet, nodeSqliteStorage, ARKD_URL, EMULATOR_URL, EXECUTOR_URL, EXECUTOR_ADMIN_URL,
} from "./support/regtest.js";

const SETUP_TIMEOUT_MS = 30 * 60_000;
const RAIL_TIMEOUT_MS = 8 * 60_000;

function call(url: string, body?: unknown, token?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { "Content-Type": "application/json", Host: "localhost" };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const r = http.request(url, { method: body === undefined ? "GET" : "POST", headers }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: d ? JSON.parse(d) : {} }));
    });
    r.on("error", reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe("e2e: onchain rail, boarded by the executor into a covenant destination", () => {
  const config = loadConfig({
    NODE_ENV: "test",
    DB_PATH: "unused-e2e.sqlite",
    ALLOW_INSECURE_TOKEN_STORAGE: "1",
    ARK_SERVER_URL: ARKD_URL,
    OFFLINE_COVENANT_DESTINATIONS: "true",
    OFFLINE_EMULATOR_URL: EMULATOR_URL,
    ONCHAIN_EXECUTOR_URL: EXECUTOR_URL,
  });
  const executor = new RestExecutorProvider(EXECUTOR_URL);
  const indexer = new RestIndexerProvider(ARKD_URL);
  const token = randomBytes(32).toString("hex");
  // The route falls back to the static boarding address on any issue() failure; keep the cause.
  const covenantByDeposit = new Map<string, string>();
  let issueError: unknown;
  let db: Db;
  let contracts: IContractManager;
  let server: http.Server;
  let baseUrl: string;
  let stopWatcher: () => void;
  let sweeper: CovenantSweeperHandle;
  let receiver: { arkadeAddress: string; claimPublicKey: string; boardingAddress: string };

  beforeAll(async () => {
    await ensureStack();
    await pollUntil("executor up", () => executor.getInfo().then(() => true, () => false), 120_000);
    const board_to = readFileSync(new URL("./support/board_to.json", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    expect((await new RestExecutorProvider(EXECUTOR_ADMIN_URL).registerTemplate(board_to)).id).toBe(BOARD_TO_TEMPLATE_ID);

    const identity = MnemonicIdentity.fromMnemonic(generateMnemonic(wordlist), { isMainnet: false });
    const wallet = await Wallet.create({
      identity,
      arkProvider: new RestArkProvider(ARKD_URL),
      storage: await nodeSqliteStorage(":memory:"),
      settlementConfig: false,
    });
    receiver = {
      arkadeAddress: await wallet.getAddress(),
      claimPublicKey: hex.encode(await identity.compressedPublicKey()),
      boardingAddress: await wallet.getBoardingAddress(),
    };
    await wallet.dispose();

    db = openDb(":memory:");
    runMigrations(db);
    bootstrap(db, { bootstrapDomain: "localhost" });
    const repos = createRepositories(db);
    const settlements = new DbSettlementStore(db, 3_600_000);
    const arkInfo = await new RestArkProvider(ARKD_URL).getInfo();
    contractHandlers.register(covenantDestinationHandler);
    contracts = await ContractManager.create({ indexerProvider: indexer, ...(await sqliteContractStores(db)) });
    const covenantDestinations = createCovenantDestinationProvider({
      arkServerUrl: ARKD_URL,
      emulatorUrl: EMULATOR_URL,
      recoveryDelaySeconds: config.offlineReceive.covenantRecoveryDelaySeconds,
      unilateralExitDelay: Number(arkInfo.unilateralExitDelay),
      contracts,
    });
    const deposits = createOnchainDeposits({
      executor,
      network: networkFromArkadeInfo(arkInfo),
      keys: covenantDestinations.keys,
      boardingExitDelay: arkInfo.boardingExitDelay,
      maxFeeSats: config.onchainBoardingMaxFeeSats,
    });
    const onchainDeposits: OnchainDeposits = {
      issue: async (p) => {
        try {
          const deposit = await deposits.issue(p);
          covenantByDeposit.set(deposit.address, p.covenantScript);
          return deposit;
        } catch (err) {
          issueError = err;
          throw err;
        }
      },
    };
    const defaults = { baseUrl: "", minSendable: 1000, maxSendable: 100_000_000_000, invoiceTimeoutMs: 30_000, registrationRateLimitPerMin: 1000 };
    const app = createServer(
      { port: 0, baseUrl: "", minSendable: 1000, maxSendable: 100_000_000_000, invoiceTimeoutMs: 30_000, trustProxy: false },
      {
        repos,
        addressService: new AddressService(repos, randomBytes(32)),
        settings: staticSettings(defaults),
        settlements,
        covenantDestinations,
        onchainDeposits,
        onchainMinSat: config.onchainMinSendableSats,
      },
    );
    await new Promise<void>((resolve) => {
      server = http.createServer(app).listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    defaults.baseUrl = baseUrl;
    sweeper = startCovenantSweeper(createCovenantSweeper({ contracts, arkServerUrl: ARKD_URL, emulatorUrl: EMULATOR_URL }), 3000);
    stopWatcher = startCovenantWatcher(settlements, contracts, 3000, sweeper.trigger);

    expect((await call(`${baseUrl}/lnurl/address`, { token, username: "alice" })).status).toBe(201);
    expect((await call(`${baseUrl}/lnurl/address/alice/arkade`, receiver, token)).status).toBe(200);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    stopWatcher?.();
    sweeper?.stop();
    (contracts as unknown as { dispose?: () => void })?.dispose?.();
    await new Promise<void>((r) => server?.close(() => r()));
    db?.close();
  });

  it(
    "settles verify on the boarded VTXO, leaves the other deposit open, and sweeps to the receiver",
    async () => {
      // The floor the ONCHAIN_BOARDING_MAX_FEE_SATS check promises still boards above dust.
      const amountSats = config.onchainMinSendableSats;
      const quote = async () => {
        const cb = await call(`${baseUrl}/.well-known/lnurlp/alice/callback?amount=${amountSats * 1000}&paymentOption=onchain`);
        expect(issueError).toBeUndefined();
        expect(cb.body).toMatchObject({ status: "OK", paymentOption: "onchain" });
        return { destination: String(cb.body.paymentDestination), verifyUrl: String(cb.body.verify) };
      };
      const first = await quote();
      const second = await quote();
      expect(second.destination).toMatch(/^bcrt1p/);
      expect(second.destination).not.toBe(first.destination);
      expect(second.destination).not.toBe(receiver.boardingAddress);
      expect((await executor.getDelegation(second.destination)).delegation.templateId).toBe(BOARD_TO_TEMPLATE_ID);

      await faucet(second.destination, (amountSats / 1e8).toFixed(8));

      await pollUntil(
        "executor sees the deposit",
        async () => (await executor.getDelegation(second.destination)).coins.length > 0,
        RAIL_TIMEOUT_MS,
        3000,
      );
      const covenantScript = covenantByDeposit.get(second.destination)!;
      let boarded = 0;
      await pollUntil(
        "boarded VTXO at the covenant script",
        async () => {
          const { vtxos } = await indexer.getVtxos({ scripts: [covenantScript] });
          boarded = vtxos[0]?.value ?? 0;
          return boarded > 0;
        },
        RAIL_TIMEOUT_MS,
        3000,
      );
      expect(boarded).toBeGreaterThanOrEqual(amountSats - config.onchainBoardingMaxFeeSats);

      await pollUntil("verify settled", async () => (await call(second.verifyUrl)).body.settled === true, RAIL_TIMEOUT_MS, 3000);
      expect((await call(first.verifyUrl)).body.settled).toBe(false);

      const staticScript = hex.encode(ArkAddress.decode(receiver.arkadeAddress).pkScript);
      await pollUntil(
        "sweep to the receiver's address",
        async () => {
          const { vtxos } = await indexer.getVtxos({ scripts: [staticScript], spendableOnly: true });
          return vtxos.some((v) => v.value === boarded);
        },
        RAIL_TIMEOUT_MS,
        3000,
      );
    },
    RAIL_TIMEOUT_MS * 4,
  );
});
