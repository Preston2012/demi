#!/bin/bash
# DEMIURGE PRE-BENCH GATE
# Runs BEFORE every benchmark. Refuses exit 0 unless every check passes.
# --info-only mode: print all info but always exit 0 (for session-start sanity).
#
# Args:
#   --info-only       Skip enforcement, just print
#   --launcher PATH   Path to launcher script (will be grepped for env vars)
#   --bench NAME      Bench name (locomo, beam, lme, clonemem, dialsim, mab,
#                     frame-inject, frame-sybil, vault, frame-audit,
#                     stale-memory, attribution, paraphrase, difficulty,
#                     ece-brier, recall, custom)
set -uo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")"/.. && pwd)"

INFO_ONLY=0
LAUNCHER=""
BENCH=""
while [ $# -gt 0 ]; do
  case "$1" in
    --info-only) INFO_ONLY=1; shift ;;
    --launcher)  LAUNCHER="$2"; shift 2 ;;
    --bench)     BENCH="$2"; shift 2 ;;
    *) shift ;;
  esac
done

FAIL=0
warn() { echo "FAIL: $1"; FAIL=1; }
ok()   { echo "  OK: $1"; }
info() { echo "  ..: $1"; }

echo
echo '=== DEMIURGE PRE-BENCH GATE ==='
echo "Date:   $(date -u +%FT%TZ)"
echo "Host:   $(cat /etc/host-identity 2>/dev/null || echo UNKNOWN)"
echo "PWD:    $(pwd)"
echo "Branch: $(git branch --show-current)"
echo "Commit: $(git log -1 --oneline)"
echo "Origin: $(git remote get-url origin 2>/dev/null)"
echo "Bench:  ${BENCH:-unspecified}"
echo "Launcher: ${LAUNCHER:-none}"
echo

# 1. Working tree clean check
if [ -n "$(git status --porcelain)" ]; then
  warn "Working tree dirty (uncommitted changes). git status:"
  git status --short | head -10
else
  ok "Working tree clean"
fi

# 2. Branch up-to-date with origin
git fetch origin >/dev/null 2>&1
LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse @{u} 2>/dev/null || echo none)
if [ "$REMOTE" = "none" ]; then
  info "No upstream tracking branch"
elif [ "$LOCAL" = "$REMOTE" ]; then
  ok "Branch in sync with origin"
else
  warn "Branch out of sync with origin (local $LOCAL, remote $REMOTE)"
fi

# 3. Verify-golden-config
if [ -x scripts/verify-golden-config.sh ]; then
  if bash scripts/verify-golden-config.sh >/tmp/_vgc.log 2>&1; then
    ok "Golden config verified"
  else
    warn "verify-golden-config.sh FAILED:"
    tail -10 /tmp/_vgc.log
  fi
else
  warn "verify-golden-config.sh missing"
fi

# 3.5. Bench honesty doctrine (S64), CHEAT_LOG.md must exist and be referenced
# before any runner change. Surface its mtime so it's hard to ignore.
if [ -f CHEAT_LOG.md ]; then
  CHEAT_LOG_DATE=$(stat -c %y CHEAT_LOG.md 2>/dev/null | cut -d' ' -f1 || echo unknown)
  ok "CHEAT_LOG.md present (last touched $CHEAT_LOG_DATE), read before changing any runner"
else
  warn "CHEAT_LOG.md MISSING, bench honesty doctrine has been deleted. Restore from git history before running any bench."
fi

# 3.55. Supersession end to end (S108). The S80 defect, retrieval surfacing a
# superseded row, was recorded OPEN on 2026-06-09 and is 6 of 6 today. It closed
# between those dates and nothing recorded it, because this eval was bound to
# nothing. Run before a paid bench, where a broken supersession path is most
# expensive. Skipped in --info-only, since it takes about a minute.
if [ $INFO_ONLY -eq 0 ]; then
  if [ -f scripts/eval-supersession.ts ]; then
    # The default ./models path is empty on a fresh parity clone, so resolve a
    # real model rather than let the eval fail for a reason unrelated to
    # supersession. An unresolved model is a REFUSAL, not a skip.
    SUP_MODEL="${MODEL_PATH:-}"
    # An explicitly set MODEL_PATH that does not exist is its own failure and
    # must be named as one. The first version let it fall through to the eval,
    # which died on the model and got reported as "the retrieval filter has
    # regressed": a true failure with a false cause, which sends the reader
    # hunting a bug that does not exist.
    if [ -n "$SUP_MODEL" ] && [ ! -f "$SUP_MODEL" ]; then
      warn "supersession eval NOT RUN: MODEL_PATH points at a file that does not exist ($SUP_MODEL). This is a model problem, NOT a supersession regression."
      SUP_MODEL="SKIP"
    fi
    if [ -z "$SUP_MODEL" ]; then
      for c in ./models/bge-small-en-v1.5.onnx \
               /root/demiurge-dogfood/models/bge-small-en-v1.5.onnx \
               /root/demiurge/models/bge-small-en-v1.5.onnx; do
        [ -f "$c" ] && { SUP_MODEL="$c"; break; }
      done
    fi
    if [ "$SUP_MODEL" = "SKIP" ]; then
      :
    elif [ -z "$SUP_MODEL" ]; then
      warn "supersession eval NOT RUN: no embedding model found. Set MODEL_PATH. Absent is a refusal, not a skip."
    elif MODEL_PATH="$SUP_MODEL" timeout 300 npx tsx scripts/eval-supersession.ts > /tmp/_evalsup.$$.log 2>&1; then
      ok "supersession end to end: $(grep -oE '[0-9]+ pass / [0-9]+ fail' /tmp/_evalsup.$$.log | tail -1)"
    elif ! grep -qaE '^(PASS|FAIL)' /tmp/_evalsup.$$.log; then
      # The eval never reached its first check, so it proves nothing either way.
      # Reporting this as a regression would be a false cause.
      warn "supersession eval DID NOT START, so supersession is unverified. This is not a regression, it is a missing run:"
      tail -4 /tmp/_evalsup.$$.log
    else
      warn "supersession eval RAN AND FAILED. Write-side demotion or the retrieval filter has regressed:"
      grep -aE '^(PASS|FAIL)' /tmp/_evalsup.$$.log | tail -8
    fi
    rm -f /tmp/_evalsup.$$.log
  else
    warn "scripts/eval-supersession.ts MISSING. Supersession is unverified before a paid run."
  fi
fi

# 3.6. Bench launcher imports must resolve (S65 lesson)
# Multi-file patches can leave call sites with no matching import.
# Catches the S65 callJudgeCached mistake (call sites landed in 3 files, import in 1).
if [ -x scripts/bench-import-check.sh ]; then
  if bash scripts/bench-import-check.sh > /tmp/bench-import-check.$$.log 2>&1; then
    ok "bench launcher imports resolve"
  else
    warn "bench launcher import check FAILED:"
    cat /tmp/bench-import-check.$$.log | head -10
  fi
  rm -f /tmp/bench-import-check.$$.log
fi

# 4. NODE_ENV trap (CAX21)
if [ "${NODE_ENV:-}" = "production" ]; then
  warn "NODE_ENV=production set in shell. TEST_MODE bench writes will be REJECTED. Add 'unset NODE_ENV; export NODE_ENV=development' to launcher."
else
  ok "NODE_ENV not production (${NODE_ENV:-unset})"
fi

# 5. Bench in flight on this host
#
# A CHECK MUST NOT MATCH ITS OWN RUN. This counted every process whose command
# line looks like a bench and excluded only `pre-bench-gate`, so launching
# through `scripts/bench.sh` refused itself: the gate runs inside the launcher
# and the launcher's own process tree matched. The S87 handoff already warned
# that `pgrep -f` self-matches when polling long jobs, and nothing connected
# that warning to the gate that does it.
#
# Own PID and every ancestor are excluded, which is the process tree this run
# is part of. Anything left is genuinely another bench. The refusal names what
# it found, because a count alone sends the reader to hunt for a process the
# gate already had in hand.
SELF_TREE=" $$ "
__pid=$$
while [ "$__pid" -gt 1 ]; do
  __pid=$(ps -o ppid= -p "$__pid" 2>/dev/null | tr -d ' ')
  [ -n "$__pid" ] || break
  SELF_TREE="$SELF_TREE$__pid "
done
INFLIGHT_LINES=""
while read -r __line; do
  [ -n "$__line" ] || continue
  __lpid=${__line%% *}
  case "$SELF_TREE" in
    *" $__lpid "*) continue ;;
  esac
  INFLIGHT_LINES="$INFLIGHT_LINES$__line
"
done <<EOF_INFLIGHT
$(pgrep -af 'tsx.*benchmark|tsx.*runner' 2>/dev/null | grep -v defunct | grep -v pre-bench-gate)
EOF_INFLIGHT
INFLIGHT=$(printf '%s' "$INFLIGHT_LINES" | grep -c . || true)
if [ "${INFLIGHT:-0}" -gt 0 ]; then
  warn "Other bench process running on this host. Per S47 W-72: never parallel-run benches on CAX11."
  printf '%s' "$INFLIGHT_LINES" | head -5 | sed 's/^/    /'
else
  ok "No other bench in flight on this host (own process tree excluded)"
fi

# BENCH TO PROFILE, declared once. Two blocks below need this mapping, and a
# second copy of it is the drift shape this gate exists to catch.
case "$BENCH" in
  locomo*) PROFILE=locomo ;;
  beam*) PROFILE=beam ;;
  lme*|longmemeval*) PROFILE=lme ;;
  clonemem*) PROFILE=clonemem ;;
  mab*) PROFILE=mab ;;
  dialsim*) PROFILE=dialsim ;;
  frame-*) PROFILE=frame ;;
  vault*) PROFILE=vault ;;
  paraphrase*) PROFILE=paraphrase ;;
  ece-brier*|ece_brier*) PROFILE=ece_brier ;;
  *) PROFILE=product ;;
esac

# 6. Required env per bench (the bench will silently misbehave without these)
# Per S59A #2030: TEST_MODE=true was missing from LOCOMO launcher → consensus
# fired 1285 times during seed+QA → 6x wall-time inflation → bench killed at 75min.
# When you find a slow path that needs a bypass, add it here; the gate enforces
# what human memory does not.
if [ -n "$BENCH" ]; then
  REQUIRED_ENV=()
  # A2 (S71): BENCH_MODE canonical, TEST_MODE alias accepted. Required entry uses
  # alternation form 'BENCH_MODE=true|TEST_MODE=true', gate passes if either is set.
  case "$BENCH" in
    locomo*|beam*|lme*|clonemem*|mab*|dialsim*)
      REQUIRED_ENV+=("BENCH_MODE=true|TEST_MODE=true")
      ;;
    frame-*|vault*|stale-memory*|attribution*|paraphrase*|difficulty*|ece-brier*|recall*)
      REQUIRED_ENV+=("BENCH_MODE=true|TEST_MODE=true")
      ;;
  esac
  # A2 (S71): REQ may contain alternation 'KEY1=VAL|KEY2=VAL'. Gate
  # passes if ANY alternative is satisfied. Single 'KEY=VAL' form still works.
  for REQ in "${REQUIRED_ENV[@]}"; do
    ALTERNATIVES_SAT=0
    IFS='|' read -ra ALTS <<< "$REQ"
    for ALT in "${ALTS[@]}"; do
      KEY="${ALT%%=*}"
      VAL="${ALT#*=}"
      LAUNCHER_HAS=0
      SHELL_HAS=0
      if [ -n "$LAUNCHER" ] && [ -f "$LAUNCHER" ]; then
        if grep -qE "(^|[ ;])${KEY}=${VAL}([ ;\"']|$)" "$LAUNCHER"; then
          LAUNCHER_HAS=1
        fi
      fi
      SHELL_VAL="${!KEY:-}"
      if [ "$SHELL_VAL" = "$VAL" ]; then
        SHELL_HAS=1
      fi
      # A PIN IS A SATISFIER. The grep above looks for a literal assignment in
      # the launcher text, and beam sets TEST_MODE through ensureBenchEnv, whose
      # profile pins it. Matching text against a mechanism that runs in process
      # refused a launch over a variable that was guaranteed at runtime. The pin
      # only counts when the launcher actually applies the profile, which is the
      # second half of the bench-env audit below.
      PROFILE_HAS=0
      if [ -x ./node_modules/.bin/tsx ] && [ -f scripts/bench-profile-value.ts ]; then
        PINNED=$(./node_modules/.bin/tsx scripts/bench-profile-value.ts "$PROFILE" "$KEY" 2>/dev/null)
        if [ "$PINNED" = "$VAL" ] && [ -n "$LAUNCHER" ] && [ -f "$LAUNCHER" ] \
           && grep -q "ensureBenchEnv" "$LAUNCHER"; then
          PROFILE_HAS=1
        fi
      fi
      if [ $LAUNCHER_HAS -eq 1 ] || [ $SHELL_HAS -eq 1 ] || [ $PROFILE_HAS -eq 1 ]; then
        ALTERNATIVES_SAT=1
        ok "Required env $ALT present (launcher=$LAUNCHER_HAS shell=$SHELL_HAS profile=$PROFILE_HAS)"
        break
      fi
    done
    if [ $ALTERNATIVES_SAT -eq 0 ]; then
      warn "Required env $REQ MISSING for bench=$BENCH. Without it, slow paths fire and inflate wall time. Set ANY of: $REQ in launcher"
    fi
  done
fi

# 6b. Bench-env profile audit (S59A Phase 3): the strongest gate.
# Calls auditBenchEnv() via the audit script, which checks every var in
# the bench profile against current process.env. Catches launchers that
# forgot ensureBenchEnv(), runners invoked outside launchers, and any
# .env leaks the user-eyeball-grep above missed.
if [ -n "$BENCH" ] && [ -f scripts/audit-bench-env.ts ]; then
  if [ -x ./node_modules/.bin/tsx ]; then
    # The launcher is passed so the audit can check the call site as well as
    # the profile. Without it the audit can only prove the profile satisfies
    # itself, which is half the question.
    AUDIT_OUT=$(./node_modules/.bin/tsx scripts/audit-bench-env.ts "$PROFILE" "${LAUNCHER:-}" 2>&1)
    AUDIT_RC=$?
    # Prerequisites that a file check passes and first use fails. Two bench runs
    # were lost to exactly that, with no error in either log: a native module
    # built for the wrong Node ABI, and an ONNX model linked without its
    # tokenizer. Both degraded silently and produced plausible wrong numbers.
    # This exercises rather than inspects. Exit 2 means a check could not run,
    # which is neither a pass nor a failure and gets its own finding.
    if [ -f scripts/pre-spend-probe.ts ]; then
      PROBE_OUT=$(./node_modules/.bin/tsx scripts/pre-spend-probe.ts "$BENCH" 2>&1)
      PROBE_RC=$?
      echo "$PROBE_OUT" | sed 's/^/    /'
      if [ $PROBE_RC -eq 0 ]; then
        ok "Pre-spend prerequisites exercised and passing"
      elif [ $PROBE_RC -eq 2 ]; then
        warn "Pre-spend probe could not run every check. Resolve before spending."
      else
        warn "Pre-spend prerequisites FAILED. Do not launch; the run would produce plausible wrong numbers."
      fi
    else
      warn "scripts/pre-spend-probe.ts missing, no prerequisite exercise performed"
    fi

    if [ $AUDIT_RC -eq 0 ]; then
      ok "Bench-env profile '$PROFILE' clean"
    else
      warn "Bench-env audit FAILED for profile '$PROFILE'. Launcher may not be calling ensureBenchEnv(). Detail:"
      echo "$AUDIT_OUT" | sed 's/^/    /'
    fi
  else
    warn "tsx not found in node_modules/.bin, skipping bench-env audit (run npm install --include=dev)"
  fi
fi

# 6c. M10 (S65 Sprint 1): cost warning on --full runs.
# Full runs are 5-10x mini cost. Warn loudly so launcher accidents (forgetting
# to switch back to --mini after a full sweep) don't burn dollars silently.
if [ -n "$LAUNCHER" ] && [ -f "$LAUNCHER" ]; then
  IS_FULL=0
  if grep -qE '(^|[ \t])(--mode[= ]full|--full|MODE=full|SIZE=full)' "$LAUNCHER"; then
    IS_FULL=1
  fi
  # LOCOMO/LME explicit launchers without an explicit mini flag default to full.
  if grep -qE '(^|[ \t])--limit-qa[= ][0-9]+' "$LAUNCHER" && ! grep -qE '(^|[ \t])--mini' "$LAUNCHER"; then
    LIMIT=$(grep -oE -- '--limit-qa[= ][0-9]+' "$LAUNCHER" | head -1 | grep -oE '[0-9]+')
    if [ -n "$LIMIT" ] && [ "$LIMIT" -gt 100 ]; then
      IS_FULL=1
    fi
  fi
  if [ $IS_FULL -eq 1 ]; then
    echo
    echo '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!'
    echo '!!  COST WARNING: FULL BENCH RUN DETECTED                       !!'
    echo '!!  Full LOCOMO/LME/BEAM runs are 5-10x mini cost.              !!'
    echo '!!  Confirm intent before continuing. To bypass: BENCH_FULL_OK=1 !!'
    echo '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!'
    if [ "${BENCH_FULL_OK:-}" != "1" ] && [ $INFO_ONLY -eq 0 ]; then
      warn "Full bench run requires BENCH_FULL_OK=1 set in env. Refusing to gate-pass without explicit confirmation."
    else
      ok "Full run confirmed via BENCH_FULL_OK=1 (or info-only)"
    fi
  fi
fi

# 7. Wall-time budget reference from prior same-bench runs
if [ -n "$BENCH" ] && [ -d benchmark-results ] && [ -f scripts/budget-probe.py ]; then
  echo
  echo '--- WALL-TIME BUDGET REFERENCE ---'
  python3 scripts/budget-probe.py "$BENCH" 2>/dev/null
fi

# 8. Launcher env-var consumer check
if [ -n "$LAUNCHER" ] && [ -f "$LAUNCHER" ]; then
  echo
  echo '--- LAUNCHER ENV VAR CONSUMER CHECK ---'
  # Extract VAR=value tokens from export lines, take the VAR name
  VARS=$(grep -oE '(^|[ \t])[A-Z][A-Z0-9_]+=' "$LAUNCHER" | tr -d ' \t' | sed 's/=$//' | sort -u)
  for V in $VARS; do
    case "$V" in
      LOG|ARGS|PATH|HOME|NODE_ENV|DEMIURGE_API_KEY|DB_PATH|LOG_LEVEL|EXIT|LIMIT_QA|RERANK|GATING|REQUIRED_ENV|REQ|KEY|VAL|LAUNCHER_HAS|SHELL_HAS|SHELL_VAL|RECENT|BUDGET_INFO) continue ;;
    esac
    # Killed flags set defensively to false. verify-golden-config.sh checks them, no src/ consumer needed.
    case "$V" in
      BRUTE_FORCE_ENABLED|RAR_ENABLED) info "$V kill-sentinel (verify-golden checks)"; continue ;;
    esac
    HITS=$(grep -rl "process\.env\.$V" src/ scripts/ 2>/dev/null | head -1)
    if [ -z "$HITS" ]; then
      warn "Env var $V set in launcher but NO consumer in src/ or scripts/ (dead flag, branch mismatch?)"
    else
      info "$V consumed by: $HITS"
    fi
  done
fi

# 9. Last 3 completed runs of this bench (timing reference)
if [ -n "$BENCH" ] && [ -d benchmark-results ]; then
  echo
  echo '--- LAST 3 COMPLETED RUNS OF '$BENCH' ---'
  ls -t benchmark-results/${BENCH}*.json 2>/dev/null | head -3 | while read f; do
    python3 -c "
import json, os
try:
    d = json.load(open('$f'))
    s = d.get('summary') or {}
    c = d.get('config') or {}
    score = s.get('overallJScore') or s.get('overall') or s.get('jScore')
    score_str = f'{round(score*100,1)}pct' if isinstance(score, (int,float)) else 'unknown'
    print(f'  {os.path.basename(\"$f\")} ts={d.get(\"timestamp\",\"?\")[:19]} score={score_str} totalQ={s.get(\"totalQuestions\",\"?\")}')
except Exception as e:
    print(f'  {os.path.basename(\"$f\")} parse_error={e}')
"
  done
fi

# 9.5 Cache-warm probe (S68, brain #2184). Always info-only at the gate;
# the launcher itself enforces COLD abort (or BENCH_COLD_OK=1 bypass).
if [ -n "$BENCH" ] && [ -f scripts/cache-warm-probe.ts ] && [ -x ./node_modules/.bin/tsx ]; then
  echo
  case "$BENCH" in
    locomo*) PROBE_BENCH=locomo ;;
    beam*) PROBE_BENCH=beam ;;
    lme*|longmemeval*) PROBE_BENCH=lme ;;
    *) PROBE_BENCH="$BENCH" ;;
  esac
  ./node_modules/.bin/tsx scripts/cache-warm-probe.ts "$PROBE_BENCH" --info-only 2>&1 || \
    info "cache-warm probe failed (likely unknown bench mapping); continuing"
fi

# 10. Index file presence
if [ -f benchmark-results/index.json ]; then
  ok "Bench history index present"
else
  info "Bench history index missing (run scripts/update-bench-index.sh after a successful run)"
fi

echo
if [ $INFO_ONLY -eq 1 ]; then
  if [ $FAIL -eq 0 ]; then
    echo '=== INFO ONLY. ALL CHECKS PASSED. ==='
  else
    echo '=== INFO ONLY. WARNINGS PRESENT (would block real run). ==='
  fi
  exit 0
fi
# 7. The seeded store, verified before the eval spends money.
# store-verify.py was written for exactly this moment and, on the first
# trigger-coverage sweep, was found to be invoked by nothing. It ran when
# somebody remembered, which for a control in front of a paid run is the same as
# not having one. Its own header records why it is v3: v1 counted predicate tags
# the result text never carries, so the check could not fail, and v2 reported 14
# rate-limited reads as data contamination. A store that is wrong here produces
# plausible numbers that the scorecard, VARIANCE and the anti-regression gate all
# read as real.
# Skipped rather than failed when the tool is absent, because this repo can be
# checked out on a host that has no operator tooling, and a gate that refuses for a
# missing sibling is a gate people disable.
# VENDORED, not reached across to another repo. #260 pointed this at
# the operator's store-verify.py and closed the trigger-coverage item. At S114
# that path held no such file on CAX11, the directory did not exist at all on
# CAX21, and the ops host had the tool but none of the fixture, token or proxy it
# needs. The gate printed "not on this host, skipped" on every host that can run
# a bench, so the control had never run anywhere, and the two copies that did
# exist had already drifted from each other. A sibling repo needs a deploy step,
# a drift check and a mapping; the tool living here needs none of them.
SV="$(cd "$(dirname "$0")" && pwd)/store-verify.py"

# ABSENT IS A REFUSAL, NOT A SKIP. FAIL was left untouched on the missing branch,
# so a paid run went ahead unverified behind one line of output nobody reads. A
# store that is wrong here writes plausible numbers that the scorecard, VARIANCE
# and the anti-regression gate all treat as real, which is the entire reason
# this control exists. Its absence is exactly when that matters most.
# WHICH BENCHES HAVE A STORE TO VERIFY. store-verify reads a store that was
# seeded BEFORE the run, through a local proxy, using the
# subset fixture. Only the stale-memory family works that
# way. Every other bench seeds its own :memory: store inside the run, so there
# is no external store in existence at gate time and nothing for this check to
# read. On 2026-09-12 the gate refused a BEAM launch on CAX21 for a missing
# token belonging to a proxy that host does not run, which is a refusal that
# cannot be satisfied and teaches people to pass --info-only.
#
# INAPPLICABLE IS NOT A SKIP. The bench is named, the reason is printed, and a
# store-backed bench with a broken verifier still refuses exactly as before.
STORE_BACKED=""
case "$BENCH" in
  amb|stale-memory|stale_memory|amb-*) STORE_BACKED=1 ;;
esac

echo "--- 7. seeded store verification ---"
if [ -z "$STORE_BACKED" ]; then
  echo "    NO EXTERNAL STORE: ${BENCH:-this bench} seeds its own store inside the run,"
  echo "    so there is nothing seeded ahead of it to verify. The check is for the"
  echo "    stale-memory family, which reads a store seeded before the run."
elif [ ! -f "$SV" ]; then
  echo "    STORE VERIFICATION UNAVAILABLE: no $SV."
  echo "    Nothing was verified, and verifying nothing is not a pass (G-082)."
  FAIL=1
elif python3 "$SV" 2>&1 | tail -5; then
  echo "    store verified"
else
  echo "    STORE VERIFICATION FAILED. A paid run over a wrong store writes"
  echo "    plausible numbers into the archive that three other gates trust."
  FAIL=1
fi

if [ $FAIL -eq 0 ]; then
  echo '=== GATE PASSED. Safe to launch bench. ==='
  exit 0
else
  echo '=== GATE FAILED. Fix before launching. ==='
  exit 1
fi
