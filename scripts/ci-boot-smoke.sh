#!/usr/bin/env bash
# ci-boot-smoke.sh IMAGE: the deploy artifact must boot, and must refuse loudly.
#
# WHY. The CI step before this proves the image builds. It never proved the
# image runs, and for fifteen days it did not. B2 (#281, 2026-09-06) made
# src/repository/sqlite/tenant-qualified.ts load tenant-scope-debt.json at run
# time through createRequire. The compiler cannot see a load like that, the
# build included only *.ts, so tsc never emitted the file and every build of
# main died at import on a missing module. Tests run from source, where the file
# sits beside the code, so every pipeline stayed green. It surfaced in S293 when
# a deploy to the dogfood brain restart-looped and was rolled back. The build
# ships the file now because tsconfig.json lists it. This script is what
# catches the next load the compiler cannot see, whatever form it takes.
#
# Two arms, one image.
#   refuse : no provider key. Boot must exit non-zero and SAY why. The entry
#            point used to swallow pre-flight refusals, so the process exited 1
#            printing only "Demiurge boot starting".
#   boot   : throwaway keys on an empty store. The artifact must answer the
#            same probe the image HEALTHCHECK uses, from inside the container.
#
# WHAT A PASS DOES NOT MEAN. That the engine is correct. It boots on an empty
# store without the embedding model, which boot treats as non-fatal, and no
# provider is ever called: the key is a random string that only has to exist.
#
# Exit 0 both arms hold, 1 either does not.
set -uo pipefail
IMAGE="${1:?usage: ci-boot-smoke.sh IMAGE}"
N_REFUSE="boot-smoke-refuse-$$"
N_BOOT="boot-smoke-boot-$$"
cleanup() { docker rm -f "$N_REFUSE" "$N_BOOT" >/dev/null 2>&1 || true; }
trap cleanup EXIT
rand() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
REFUSE_WAIT=30
BOOT_BUDGET=90
PROBE="fetch('http://127.0.0.1:3100/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# ARM REFUSE. A boot that stops must say what stopped it.
docker run -d --name "$N_REFUSE" -e NODE_ENV=production -e DEMIURGE_DB_KEY="$(rand 32)" -e DEMIURGE_API_KEY="$(rand 24)" "$IMAGE" >/dev/null || { echo "BOOT SMOKE: the refuse-arm container did not start"; exit 1; }
for _ in $(seq 1 "$REFUSE_WAIT"); do
  [ "$(docker inspect -f '{{.State.Running}}' "$N_REFUSE" 2>/dev/null)" = "true" ] || break
  sleep 1
done
RUNNING=$(docker inspect -f '{{.State.Running}}' "$N_REFUSE" 2>/dev/null)
CODE=$(docker inspect -f '{{.State.ExitCode}}' "$N_REFUSE" 2>/dev/null)
LOGS=$(docker logs "$N_REFUSE" 2>&1)
if [ "$RUNNING" != "false" ] || [ "$CODE" = "0" ]; then
  echo "BOOT SMOKE REFUSED: with no provider key the artifact did not refuse to boot (running=$RUNNING exit=$CODE)"
  exit 1
fi
case "$LOGS" in
  *"No LLM provider API keys configured"*) ;;
  *) echo "BOOT SMOKE REFUSED: boot stopped with exit $CODE and never said why"; printf '%s\n' "$LOGS" | tail -20; exit 1 ;;
esac
echo "refuse arm: exit $CODE, and the refusal named the missing provider key"

# ARM BOOT. The artifact starts on an empty store and answers its own probe.
docker run -d --name "$N_BOOT" -e NODE_ENV=production -e DEMIURGE_DB_KEY="$(rand 32)" -e DEMIURGE_API_KEY="$(rand 24)" -e ANTHROPIC_API_KEY="smoke-$(rand 16)" "$IMAGE" >/dev/null || { echo "BOOT SMOKE: the boot-arm container did not start"; exit 1; }
for i in $(seq 1 "$BOOT_BUDGET"); do
  if docker exec "$N_BOOT" node -e "$PROBE" >/dev/null 2>&1; then
    echo "boot arm: $IMAGE answered its health probe after ${i}s"
    exit 0
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$N_BOOT" 2>/dev/null)" != "true" ]; then
    echo "BOOT SMOKE REFUSED: the artifact exited before answering health"
    docker logs --tail 40 "$N_BOOT" 2>&1
    exit 1
  fi
  sleep 1
done
echo "BOOT SMOKE REFUSED: no health answer inside the $BOOT_BUDGET second budget"
docker logs --tail 40 "$N_BOOT" 2>&1
exit 1
