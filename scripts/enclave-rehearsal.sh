#!/usr/bin/env bash
# Boots deploy/enclave/compose.yaml from a scratch copy and rehearses genesis plus one upgrade.
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
usage: scripts/enclave-rehearsal.sh   (Linux, native Docker engine; needs docker, curl, jq, node, enclave)

HOST_IMAGE                      the enclave-qemu host image
GENESIS_IMAGE, GENESIS_PCR0     a slot image built at lineage genesis, and its PCR0
SUCCESSOR_IMAGE, SUCCESSOR_PCR0 a slot image built against GENESIS_PCR0, and its PCR0
ENCLAVE_REHEARSAL_OUT           where logs and status go (default: a temporary directory)
ENCLAVE_REHEARSAL_TIMEOUT       seconds per wait (default 600)
EOF
  exit 2
}
[ "${1:-}" = "" ] || usage
for v in HOST_IMAGE GENESIS_IMAGE GENESIS_PCR0 SUCCESSOR_IMAGE SUCCESSOR_PCR0; do
  [ -n "${!v:-}" ] || { echo "enclave-rehearsal: $v is not set" >&2; usage; }
done

repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
out=${ENCLAVE_REHEARSAL_OUT:-$work/out}
timeout=${ENCLAVE_REHEARSAL_TIMEOUT:-600}
project=lnurl-enclave-rehearsal
mkdir -p "$out" "$work/deploy" "$work/nix"
cp -r "$repo/deploy/enclave" "$work/deploy/"
cp "$repo/nix/enclave-profile.json" "$work/nix/"
clock=$(cat /sys/devices/system/clocksource/clocksource0/current_clocksource 2>/dev/null || echo unknown)

step() { echo "== $*"; }
fail() {
  echo "enclave-rehearsal: FAILED: $*" >&2
  exit 1
}
deploy() { (cd "$work" && node "$repo/scripts/enclave-deploy.mjs" "$@"); }
dc=(docker compose -p "$project" --env-file "$work/deploy/enclave/slots.env" -f "$work/deploy/enclave/compose.yaml")
compose() { "${dc[@]}" "$@"; }
# Every request into the stack goes through the router container, which shares the slots' network.
in_stack() { compose exec -T router curl -sk --http1.1 --max-time 5 -w '\n%{http_code}' "$@" || true; }
container() { compose ps -aq "$1"; }

teardown() {
  set +e
  compose exec -T router enclave-qemu status >"$out/status.txt" 2>&1
  for s in $(compose ps -a --services 2>/dev/null); do compose logs --no-color "$s" >"$out/$s.log" 2>&1; done
  compose down -v --timeout 150 >/dev/null 2>&1
  docker rm -f "$project-vsock-probe" >/dev/null 2>&1
  rm -rf "$work/deploy" "$work/nix"
  echo "logs and status in $out"
}

# Ordered, so a wait names its cause instead of timing out: (1) no PTP device, (2) exited,
# (3) the runtime failed, (4) the application died, (5) readiness refused, (6) timeout.
classify() {
  local service=$1 host=$2 id state console info health
  id=$(container "$service")
  [ -n "$id" ] || fail "$service has no container"
  state=$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$id")
  console=$(compose logs --no-color "$service" 2>&1)
  if grep -q 'open /dev/ptp0' <<<"$console"; then
    fail "the runner's clocksource gave the enclave no PTP device — clocksource is $clock"
  fi
  [ "$state" = "running 0" ] || fail "$service exited or restarted ($state); console tail:
$(tail -n 40 <<<"$console")"
  info=$(in_stack "https://$host:8443/enclave/v1/info" | head -n 1)
  if [ "$(jq -r '.status // empty' <<<"$info" 2>/dev/null)" = failed ]; then
    fail "$service reports failed: $(jq -c '.error // .' <<<"$info")"
  fi
  health=$(in_stack "https://$host:8443/health" | head -n 1)
  if [[ $health == *upstream_exited* ]]; then
    fail "the application in $service exited; console tail:
$(grep -v '^\s*$' <<<"$console" | tail -n 40)"
  fi
}

# wait_for <service> <host> <info status> [readyz]: polls until /enclave/v1/info reports the status,
# and with readyz, until the app's /readyz answers 200 through that slot.
wait_for() {
  local service=$1 host=$2 want=$3 readyz=${4:-} deadline=$((SECONDS + timeout)) status body=''
  while :; do
    classify "$service" "$host"
    status=$(in_stack "https://$host:8443/enclave/v1/info" | head -n 1 | jq -r '.status // empty' 2>/dev/null || true)
    if [ "$status" = "$want" ]; then
      [ -z "$readyz" ] && return 0
      body=$(in_stack "https://$host:8443/readyz")
      [ "$(tail -n 1 <<<"$body")" = 200 ] && return 0
    fi
    if [ $SECONDS -ge $deadline ]; then
      [ -n "$body" ] && fail "$service: /readyz never answered 200; last answer: $body"
      fail "$service: timed out after ${timeout}s waiting for status $want (last: ${status:-unreachable})"
    fi
    sleep 5
  done
}

same_container() {
  [ "$(container slot-a)" = "$slot_a" ] || fail "slot-a was recreated $1 (was $slot_a, now $(container slot-a))"
  echo "slot-a unchanged $1"
}

attested() { enclave curl /readyz --base-url https://127.0.0.1:8443 --expected-pcr0 "$1" --insecure-skip-cose-verify; }

step "preflight"
[ "$(uname -m)" = x86_64 ] || fail "architecture is $(uname -m); QEMU's nitro-enclave machine needs x86_64"
[ -w /dev/kvm ] || fail "/dev/kvm is missing or not writable"
[ -d /sys/module/vsock_loopback ] || fail "vsock_loopback is not loaded (modprobe vsock_loopback)"
[ -e /dev/vsock ] || fail "/dev/vsock is missing"
docker run -d --name "$project-vsock-probe" --device /dev/vsock --security-opt seccomp=unconfined \
  "$HOST_IMAGE" socat VSOCK-LISTEN:9911,fork EXEC:cat >/dev/null
sleep 2
reply=$(echo vsock-ok | docker run --rm -i --device /dev/vsock --security-opt seccomp=unconfined \
  "$HOST_IMAGE" socat -t 2 - VSOCK-CONNECT:1:9911 2>&1 || true)
docker rm -f "$project-vsock-probe" >/dev/null
[ "$reply" = vsock-ok ] || fail "AF_VSOCK does not work inside a container (seccomp=unconfined): $reply"
case $clock in
  tsc) echo "clocksource tsc: known good" ;;
  hyperv_clocksource_tsc_page) echo "clocksource $clock: expected to work" ;;
  kvm-clock) echo "clocksource kvm-clock: known bad, expect 'open /dev/ptp0'" ;;
  *) echo "clocksource $clock: untested" ;;
esac

trap teardown EXIT
sed -i -e "s|^HOST_IMAGE=.*|HOST_IMAGE=$HOST_IMAGE|" \
  -e 's/^\(SLOT_[AB]_IMAGE\|SLOT_[AB]_PCR0\|GENESIS_PCR0\|ACTIVE_SLOT\|COMPOSE_PROFILES\)=.*/\1=/' \
  "$work/deploy/enclave/slots.env"

step "genesis"
deploy lineage genesis
deploy stage a "$GENESIS_IMAGE" "$GENESIS_PCR0"
deploy activate a
deploy check
compose up -d
wait_for slot-a slot-a ready readyz
attested "$GENESIS_PCR0" >/dev/null || fail "attested fetch with the genesis PCR0 was refused"
echo "attested fetch with the genesis PCR0: accepted"
! attested "$SUCCESSOR_PCR0" >/dev/null 2>&1 || fail "attested fetch with a wrong PCR0 was accepted"
echo "attested fetch with a wrong PCR0: refused"

step "upgrade"
slot_a=$(container slot-a)
compose up -d
same_container "by a no-op deploy"
deploy lineage "$GENESIS_PCR0"
deploy stage b "$SUCCESSOR_IMAGE" "$SUCCESSOR_PCR0"
deploy check
compose up -d
same_container "by staging slot-b"
wait_for slot-b slot-b candidate
deadline=$((SECONDS + timeout))
until in_stack https://slot-a:8443/enclave/v1/info | head -n 1 | jq -e '.migration.state == "cooling_down"' >/dev/null 2>&1; do
  classify slot-a slot-a
  [ $SECONDS -lt $deadline ] || fail "slot-a never started cooling down"
  sleep 5
done
compose up -d
same_container "by a deploy during cooling_down"
timeout "$timeout" "${dc[@]}" exec -T router enclave-qemu watch || fail "the handoff did not complete"
compose exec -T router enclave-qemu verify b "$SUCCESSOR_PCR0" || fail "enclave-qemu verify b failed"
wait_for slot-b slot-b ready readyz
deploy activate b
deploy check
compose up -d
same_container "by the router flip"
deadline=$((SECONDS + timeout))
until [ "$(curl -sk --http1.1 --max-time 5 -o /dev/null -w '%{http_code}' https://127.0.0.1:8443/readyz)" = 200 ]; do
  [ $SECONDS -lt $deadline ] || fail "/readyz through the router never answered 200 after the flip"
  sleep 2
done
attested "$SUCCESSOR_PCR0" >/dev/null || fail "attested fetch through the router with the successor PCR0 was refused"
echo "attested fetch through the router with the successor PCR0: accepted"
step "passed"
