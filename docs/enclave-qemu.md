# Enclave image and QEMU deployment

The server builds as an AWS Nitro Enclave image (EIF) and runs under QEMU's `nitro-enclave` machine, using the enclave repository's runtime, emulator and operator tool (`nix/qemu/README.md` there). This page covers what that deployment is, how to build it, deploy it, upgrade it and recover it.

## What this is and is not

It is a test deployment of the enclave mechanics: a measured image, a PCR lineage, attested TLS, and blue-to-green upgrades on one host.

**The application database is on RAM and is lost on every restart and every upgrade.** `DB_PATH` points at `/var` inside the enclave, which is RAM. Every address, settlement and payment record is gone when a slot restarts or a successor takes over. What carries over is the runtime's own state: its derived secrets (including `TOKEN_ENCRYPTION_KEY`), its TLS key and the PCR lineage. Durable application state is the follow-up to PR #49; until it lands, treat everything the server stores here as disposable.

**The emulated AWS means no confidentiality claim.** KMS, SSM and S3 are emulated, and QEMU's NSM has no AWS certificate chain, so every attestation check runs with `--insecure-skip-cose-verify`. A check proves the PCR0 binding and that the enclave is alive. It does not prove that the host operator cannot read the enclave's memory or secrets: the operator runs the emulator that holds them.

It is not the Docker deployment in [`operations.md`](operations.md), and it does not replace it. It runs as a separate application on separate hostnames. Never point the existing mutinynet application at `deploy/enclave/compose.yaml`.

## Host requirements

Check every item before the first deploy. `scripts/enclave-rehearsal.sh` refuses a host that fails one of the first four, naming it, and prints the fifth with its verdict.

- x86_64.
- `/dev/kvm` present and writable by Docker.
- `vsock_loopback` loaded now (`modprobe vsock_loopback`) and at boot (`vsock_loopback` in `/etc/modules-load.d/vsock.conf`), and `/dev/vsock` present.
- AF_VSOCK usable from a container, which needs `seccomp=unconfined` on the services that use it.
- A TSC-based clocksource (`cat /sys/devices/system/clocksource/clocksource0/current_clocksource`). `tsc` is known good, `hyperv_clocksource_tsc_page` is expected to work, `kvm-clock` is known bad: the enclave then fails its boot with `open /dev/ptp0`.
- A native Docker engine. **Docker Desktop does not work**: it refuses AF_VSOCK even in a privileged container.
- Memory for two enclaves of 2048 MiB each, the emulator and Docker.
- One stack per host. CIDs and vsock ports are kernel-global, so a second stack on the same kernel collides with the first.
- On Dokploy, deploy it as a Compose application, not a Swarm stack, which ignores `devices` and `security_opt`. Turn autodeploy off for it.

## What is baked and what is not

Everything in `nix/` is measured into PCR0. Everything in `deploy/enclave/` is not.

| Source | Holds |
|---|---|
| `nix/enclave-profile.json` | The application's environment: hostname, `DB_PATH`, `ARK_SERVER_URL`, `OFFLINE_EMULATOR_URL`, `TRUST_PROXY`, rate and session limits, `SHUTDOWN_TIMEOUT_MS`, `NODE_EXTRA_CA_CERTS`, and the runtime's `ENCLAVE_*` settings. |
| `enclave.lib.qemuEifEnv` | Dev mode, the skipped COSE verification, a 60 s migration cooldown, the region and every `AWS_ENDPOINT_URL_*` pointing at the emulator at `10.123.0.10`. |
| `deploy/enclave/lineage` | `ENCLAVE_PREVIOUS_PCR0`: `genesis`, or the PCR0 of the image this one replaces. |
| `deploy/enclave/params/env/<NAME>` | SSM overrides, one file per parameter, written by the `provision` service. Empty by default. Never put a secret here. |

`nix/enclave-profile.nix` merges the first three and allows only `BASE_URL` and `BOOTSTRAP_DOMAIN` to be overridden from SSM, plus the runtime's own `ENCLAVE_FQDN`. A hostname is a routing fact, so renaming it should not change PCR0 or restart the lineage: add `params/env/BASE_URL` and `params/env/BOOTSTRAP_DOMAIN` instead of rebuilding. `ARK_SERVER_URL` and `OFFLINE_EMULATOR_URL` are deliberately not overridable. They name the Arkade server and the co-signing emulator, which is exactly what a measured image exists to pin.

`TOKEN_ENCRYPTION_KEY` is the one secret, derived by the runtime and stable across generations. `NOSTR_SECRET_KEY` is unset, so the server takes a fresh Nostr identity on each boot.

`pnpm test` loads the profile through the server's own `loadConfig` (`test/enclave-profile.test.ts`), so a setting `src/` starts to require fails there first.

**The `pnpmDeps` hash.** `nix/package.nix` fetches the pnpm store as a fixed-output derivation. Any change to `pnpm-lock.yaml` makes `nix build` fail with a hash mismatch. Replace `hash` under `pnpmDeps` with the `got:` value Nix prints and build again.

## Build and publish

| Output | What it is |
|---|---|
| `.#eif` | The deployable EIF, at the committed lineage. |
| `.#slot-image` | That EIF in a slot image, `lnurl-server-enclave-slot:<pcr0>`. |
| `.#eif-ci`, `.#slot-image-ci` | The same without `ARK_SERVER_URL` and `OFFLINE_EMULATOR_URL`, so CI boots with nothing outside the stack. Never deploy them. |
| `.#host-image` | The enclave repository's host image: emulator, provisioning, vsock listeners, router and `enclave-qemu`. |

```bash
nix build .#eif
node scripts/enclave-deploy.mjs pcr0 result
```

`pcr0` prints the image's lower-case PCR0. A local build is for seeing that it builds. The images a deployment runs come from the `enclave-qemu` workflow's manual dispatch with `push_images` set: it builds `.#eif`, `.#slot-image` and `.#host-image` from the ref it runs on and pushes `ghcr.io/arklabshq/lnurl-server-enclave-slot:<pcr0>` and `ghcr.io/arklabshq/lnurl-server-enclave-host:<enclave rev>`, listed in the run's summary. Stage the PCR0 that run reports. Whether a local build reproduces it bit for bit has not been measured.

The lineage is an input to the build, so commit any `lineage` change before you dispatch.

## Deploy

The enclave application tracks a long-lived deploy branch, `deploy/enclave-mutinynet`, which carries the `slots.env` and `lineage` commits on top of `main`. Those commits never go to `main`: every push there redeploys the ordinary mutinynet server and runs the funded release gate. To take a new server version, merge `main` into the deploy branch, then build and stage from it as below. `scripts/enclave-deploy.mjs` does not care which branch it runs on.

`deploy/enclave/slots.env` is the whole declaration: the host image, each slot's image and PCR0, the genesis PCR0, `ACTIVE_SLOT`, `COMPOSE_PROFILES`, and the namespace and app name that `provision` and `enclave-qemu` address. Set `HOST_IMAGE` by hand; edit the rest with the script and run `check` before every commit:

```bash
node scripts/enclave-deploy.mjs stage a ghcr.io/arklabshq/lnurl-server-enclave-slot:<pcr0> <pcr0>
node scripts/enclave-deploy.mjs activate a
node scripts/enclave-deploy.mjs check
```

The stack is `deploy/enclave/compose.yaml`, a verbatim copy of the enclave repository's reference file, plus `deploy/enclave/compose.dokploy.yaml`. The commands below assume:

```bash
dc() { docker compose --env-file deploy/enclave/slots.env -f deploy/enclave/compose.yaml -f deploy/enclave/compose.dokploy.yaml "$@"; }
dc up -d
```

Its services are `emulator` (the emulated AWS, state on the `emulator-state` volume), `provision` (a one-shot that creates the buckets and writes `params/` to SSM), `vsock-host`, `slot-a` and `slot-b` (one enclave each, at CID 1024 and 1025, enabled through `COMPOSE_PROFILES`) and `router`, which forwards to `ACTIVE_SLOT`. A slot's `dc logs slot-a` is the enclave console, application lines included.

The Dokploy override adds two routes. `PUBLIC_HOST` and `ATTEST_HOST` are required: set them in the panel's environment or add them to `slots.env`. Set only in the panel, they are missing from a shell on the host, so export them there before using `dc`.

- **`PUBLIC_HOST`** is what `BASE_URL` names and what ordinary wallets use. Traefik terminates TLS with a Let's Encrypt certificate, redirects plain HTTP to HTTPS, and sends plain HTTP to the `edge` service, a `socat` that connects to `ACTIVE_SLOT` over TLS without verifying the enclave's certificate. A wallet on this route trusts the host, not the enclave.
- **`ATTEST_HOST`** is a TCP route with TLS passthrough to `router`, so the enclave's own certificate reaches the client. Attesting clients use this one:

```bash
enclave curl /readyz --base-url https://<ATTEST_HOST> --expected-pcr0 <pcr0> --insecure-skip-cose-verify
```

The override also removes `router`'s host port, so the stack is reachable only through Traefik.

`TRUST_PROXY` is `1` for both routes. The runtime sets `X-Forwarded-Proto` itself, so callbacks come out `https://` on either route. The client address the server sees is always the runtime's NAT address, so every per-IP limit acts as a global limit; the profile sets the per-IP limits equal to the global ones for that reason.

Check a deploy:

```bash
dc exec router enclave-qemu status
curl https://<PUBLIC_HOST>/readyz
```

`status` should show the active slot, marked `*`, `ready`. The runtime reports `ready` before the application is up, so `/readyz` is the real gate.

## Upgrade, abort, retire

An upgrade hands the runtime's state from the running image (the predecessor) to a new one (the candidate) in the free slot. The candidate reports `candidate`; the predecessor's migration goes `cooling_down`, `eligible`, then `finalised`; the candidate then reports `ready` with the predecessor's PCR0 as `previous_pcr0`. The predecessor keeps serving until you flip `ACTIVE_SLOT`, so there is no outage between the handoff and the flip.

1. Read the active slot's PCR0 from `dc exec router enclave-qemu status`, run `node scripts/enclave-deploy.mjs lineage <that pcr0>`, and commit.
2. Dispatch the workflow on that commit and note the new PCR0.
3. `node scripts/enclave-deploy.mjs stage b <image> <pcr0>`, `check`, commit. Do not touch `ACTIVE_SLOT`.
4. `dc up -d`. Only `slot-b` is created.
5. `dc exec router enclave-qemu watch` until it reports the handoff, then `dc exec router enclave-qemu verify b <pcr0>`. Then `slot-b`'s own `/readyz` must answer 200 (`dc exec router curl -sk https://slot-b:8443/readyz`): a candidate serves neither the application nor attestation until it has adopted the state, so `verify` alone is not enough.
6. `node scripts/enclave-deploy.mjs activate b`, commit, `dc up -d`. Only `router` and `edge` are recreated.
7. After a soak, run `dc rm -sf slot-a`, then `node scripts/enclave-deploy.mjs retire a` and commit. In that order: once `slot-a` has no image, Compose refuses to address it.

`verify` should end with `verified 2 records across 2 generations: 1 handed off`.

**Abort**, between steps 4 and 5: run `dc exec router enclave-qemu abort <candidate pcr0>`, then `dc rm -sf slot-b`, then `node scripts/enclave-deploy.mjs retire b`. The abort and the removal are both needed: a candidate left running keeps answering the predecessor's challenge. Put `lineage` back to the predecessor's PCR0 and commit.

**What a deploy recreates.** Compose recreates only the services whose resolved configuration changed: each slot reads only its own image variable, and `ACTIVE_SLOT` touches only `router` and `edge`. Restarting a predecessor while it is cooling down is safe: it resumes. Removing it before its handoff is finalised is not: the candidate then waits forever. Deploy a `HOST_IMAGE` change on its own, never during a cooldown: it recreates the emulator and the vsock listeners under the cooling-down predecessor.

## Rehearsal

`scripts/enclave-rehearsal.sh` runs the whole sequence on a Linux host with a native Docker engine, in a scratch copy of `deploy/enclave/`, so it never edits the committed files: the host preflight, a genesis boot, `/readyz` through the enclave, an attested fetch with the right PCR0 and a refused one with a wrong PCR0, then the upgrade above with `slot-a`'s container ID checked after a no-op deploy, after staging `slot-b`, during the cooldown and after the flip. It needs `docker`, `curl`, `jq`, `node` and `enclave` on `PATH`, as the dev shell provides:

```bash
HOST_IMAGE=... GENESIS_IMAGE=... GENESIS_PCR0=... SUCCESSOR_IMAGE=... SUCCESSOR_PCR0=... \
  nix develop -c scripts/enclave-rehearsal.sh
```

The successor must be built against the genesis PCR0. `.github/workflows/enclave-qemu.yml` builds that pair from `.#slot-image-ci` and runs this script on every pull request that touches the packaging.

## Emulator state and reset

The `emulator-state` volume holds the deployment's identity: buckets, Object Lock retention, SSM parameters and KMS keys. Stop the emulator only with `dc stop` or `dc restart`, never `docker kill`; MiniStack saves its state only on a graceful shutdown. A graceful restart resumes. An ungraceful stop after a genesis or a handoff that no graceful stop has saved leaves a deployment that cannot boot, and the slot's console says so.

To recover:

1. `dc down -v`, which removes the `emulator-state` volume.
2. `node scripts/enclave-deploy.mjs lineage genesis`, commit, and dispatch a fresh genesis from the deploy branch.
3. Stage it into a slot, activate it, commit, `dc up -d`.

Booting the original genesis image instead works only while no successor has shipped, because every later image was built against an intermediate PCR0. The new genesis has a new derived secret and TLS key at an unchanged PCR0, which no PCR0-pinning client can detect. The application database was never durable, so a reset loses nothing more.

## Troubleshooting

In the order things fail:

- **A service exits at start, naming a requirement.** `/dev/kvm`, `/dev/vsock` or AF_VSOCK is missing: go back to the host requirements. `vsock-host` with `Address already in use` means another stack serves this kernel.
- **`open /dev/ptp0` in the slot's console.** The host's clocksource gave the enclave no PTP device. Check the clocksource.
- **`/enclave/v1/info` reports `failed`.** Its `error` says why.
- **`the application exited; stopping the slot so it restarts`.** The runtime reported `upstream_exited` and the slot exits so Docker restarts it. The application's last lines are just above in the console. A failed boot probe of `ARK_SERVER_URL` or `OFFLINE_EMULATOR_URL` is the usual cause, since both are hard boot dependencies, and it turns into a restart loop until mutinynet answers.
- **`/readyz` answers 503.** Its body names the failing component.
- **A request fails with no HTTP status.** `vhost-device-vsock` occasionally drops a forwarded connection; retry it.
- **Many payers are throttled at once.** Per-IP limits are global here, because every request arrives from the runtime's NAT address.

## Differences from the Docker deployment

| | Docker | Enclave under QEMU |
|---|---|---|
| Application data | Durable, on the `/data` volume | On RAM, lost on every restart and upgrade |
| Admin port | 3001 behind an authenticating proxy | Not reachable: the runtime proxies one port. Configure through the profile, SSM overrides and the owner REST routes. |
| Node | 22.23.4, pinned in the Dockerfile | nixpkgs' 22.23.1. Bump the flake's nixpkgs input on a Node security release, as you would the `FROM` line; `nix/package.nix` refuses anything outside 22.x. |
| Configuration | Environment at start | Baked into PCR0, except the SSM overrides above |
| Client addresses | Real, behind `TRUST_PROXY` | The runtime's NAT address for every payer |
