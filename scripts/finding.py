#!/usr/bin/env python3
"""finding.py: the contract every reportable number passes through.

WHY. Three of the most expensive wrong results this system produced were not
bugs. They were numbers that reached a ledger without provenance, without a
design fixed before the data existed, and without a control. A judge scored a
string the harness itself had written and the benchmark read 39.6 percent for
months. A stage credited with a 27x win had been warming the page cache the next
stage needed, and end to end was 5.6 percent. An A/B ran both arms against the
same treated store, so the baseline carried the tax being measured. Every one of
those passed every check in place at the time, because a typed number and a
measured number look identical once they are in a document.

WHAT THIS IS. Pre-registration plus a small set of refusals, each one derived
from a real escape rather than imagined. The design is written and hashed before
the run, so the analysis cannot quietly bend toward the answer afterwards.

WHY A HASH CHAIN, in a system with one operator. Clinical trials get their
timestamp from a third party. Here the same hand writes the pre-registration and
the analysis, so a plain file proves nothing: it can be rewritten after the
numbers come in and nothing would ever show it. Every row carries the hash of
the row before it, so editing an open row invalidates every row after it and
`verify` says so. That does not take the pen away. It makes the writing leave a
mark.

REFUSALS, and the escape each one closes:
  R1 two arms declaring the same store          the A/B that measured its own tax
  R2 judge input produced by the harness         the judge that scored our string
  R3 stage deltas that do not reconcile          the 27x that was cache warming
  R4 a command ending in a truncating pager      421 failing tests read as green
  R5 no null control and no waiver               G-050
  R6 temperature other than 0                    measurement harness discipline
  R7 fewer than two runs                         no single run is a finding
  R8 an R3 tolerance looser than the default     the bar moved and left no mark
Every refusal can be waived with a reason, never silently. The waiver is written
into the row, so a waived finding is auditable rather than invisible.

F-029: HOST-BOUND, MUTABLE, SELF-SOFTENING. What packet J changed and what it
did not, because an authority that hides its own limits is the thing it exists
to prevent.

FIXED, the mutable half. STAGE_TOLERANCE is the R3 bar. It was read from the
environment and recorded nowhere, so FINDING_STAGE_TOLERANCE=10 made R3
unfailable and produced a row byte-identical to one judged at 0.25. The value
now travels into the row with its source, and loosening it past the default is
R8: still possible, but only by name, with a reason, written down. Tightening
needs no waiver, because a stricter bar is not a softening.

PARTLY FIXED, the host-bound half. resolve_store() still picks the chain from
FINDINGS_FILE, the git root, or a hardcoded operator path, so which store
proved a number still depends on where it ran. That is not removable here: the
tool has to work on a machine that has no shared mount. What changed is that
the row now carries the host and which of the three rules chose the store, so
the binding is in the evidence instead of only in the console that printed it.

STILL OPEN, and this is the honest limit. One operator writes both the
pre-registration and the analysis, and the chain links rows only to each other.
Rewriting EVERY row reproduces a valid chain. The docstring above already
concedes this, and the concession is still accurate. Nothing inside this file
can close it. What would: an anchor outside the operator's reach, a third-party
timestamp, a signature, or the hash published somewhere append-only that the
same hand does not control. Until then `verify` proves internal consistency and
not authorship.

ALSO OPEN, one layer out. citation-gate.py calls its exclusion path a
fail-open and returns 3 for it, describing 3 as advisory rather than a pass.
Both callers, .github/workflows/ci.yml and .ik/project.json
mergeProjectionGates, turn exit 3 into exit 0. So the authority's own "this is
not a pass" is converted into a pass one layer up. Changing that is a CI policy
decision about what should block a merge, not a change this tool can make for
itself, and it is left to the operator deliberately rather than quietly.

Usage:
  finding.py open  --harness NAME --question "..." --arm name=baseline,store=SHA
                   --arm name=treated,store=SHA --runs N --temperature 0
                   --expect "the direction predicted before the data existed"
  finding.py close --id F-0001 --result "..." --log PATH --command "..."
                   [--null-control "..."] [--judge-input-source X]
                   [--harness-output-source Y] [--stage name=DELTA]
                   [--end-to-end DELTA] [--waive R5="reason"]
  finding.py verify
  finding.py show [--id F-0001]

Exit 0 accepted, 1 refused, 2 usage or a broken chain.
Store: findings.jsonl, override with FINDINGS_FILE.
R3 tolerance: 0.25, override with FINDING_STAGE_TOLERANCE, looser needs --waive R8.
"""
import argparse
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import datetime

def resolve_store():
    """Which store, and say so out loud.

    FINDINGS_FILE wins. Otherwise, if the working directory sits inside a
    repository carrying findings.jsonl at its root, that is the store, because
    the citation gate reads the copy in the checkout and a finding registered
    anywhere else is invisible to it. The old behaviour was a fixed path that
    did not exist, so a run without the variable opened a second empty store
    and said nothing about it, which is two stores with no sign of which one
    was used. Every command prints the resolved path for that reason.
    """
    env = os.environ.get("FINDINGS_FILE")
    if env:
        return env, "FINDINGS_FILE"
    try:
        r = subprocess.run(["git", "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True, timeout=5)
        if r.returncode == 0:
            cand = os.path.join(r.stdout.strip(), "findings.jsonl")
            if os.path.exists(cand):
                return cand, "repository root"
    except Exception:
        pass
    return "findings.jsonl", "fallback default, which may not exist"


STORE, STORE_SRC = resolve_store()
TRUNCATORS = ("head", "tail", "less", "more")

# F-029, packet J. This is the R3 bar: how far stage deltas may miss the
# end-to-end number before the authority objects. It was read straight from the
# environment and never written down, so FINDING_STAGE_TOLERANCE=10 made R3
# unfailable and the row it produced was byte-identical to one judged at 0.25.
# An authority that can lower its own bar without leaving a mark is not an
# authority.
#
# Two changes. The value now travels into the row, so a reader can see what
# judged it. And LOOSENING it past the default is itself a refusal (R8), which
# a waiver can still carry, because a waiver is named, reasoned and recorded
# while an environment variable is none of those. Tightening needs no waiver:
# a stricter bar is not a softening.
DEFAULT_STAGE_TOLERANCE = 0.25
STAGE_TOLERANCE = float(os.environ.get("FINDING_STAGE_TOLERANCE", DEFAULT_STAGE_TOLERANCE))
STAGE_TOLERANCE_SRC = (
    "FINDING_STAGE_TOLERANCE" if os.environ.get("FINDING_STAGE_TOLERANCE") else "default"
)


def provenance():
    """Which machine and which store stood behind a row.

    F-029: resolve_store() picks the chain from an env var, the git root, or a
    hardcoded operator path, so 'the' store depends on where you ran. verify
    already prints the hostname for that reason. Putting it in the row means
    the evidence carries it too, instead of only the console that produced it.
    """
    return {"host": platform.node(), "store_src": STORE_SRC}


def canonical(row):
    return json.dumps({k: v for k, v in row.items() if k != "hash"},
                      sort_keys=True, separators=(",", ":"))


def row_hash(row, prev):
    return hashlib.sha256((canonical(row) + prev).encode()).hexdigest()


def read_rows():
    if not os.path.exists(STORE):
        return []
    rows = []
    with open(STORE) as fh:
        for line in fh:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def verify_chain(rows):
    """Returns (ok, index_of_first_bad). The chain is the only thing standing
    between a pre-registration and a quiet rewrite, so nothing else in this file
    runs before it passes."""
    prev = "genesis"
    for i, r in enumerate(rows):
        if r.get("prev") != prev or row_hash(r, prev) != r.get("hash"):
            return False, i
        prev = r["hash"]
    return True, -1


def append(row):
    rows = read_rows()
    ok, bad = verify_chain(rows)
    if not ok:
        print("REFUSED: the chain is broken at row %d. Nothing is appended to a "
              "store that cannot prove its own history." % bad)
        sys.exit(2)
    prev = rows[-1]["hash"] if rows else "genesis"
    row["prev"] = prev
    row["hash"] = row_hash(row, prev)
    os.makedirs(os.path.dirname(STORE), exist_ok=True)
    with open(STORE, "a") as fh:
        fh.write(json.dumps(row, sort_keys=True) + "\n")
    return row


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def next_id(rows):
    n = sum(1 for r in rows if r.get("kind") == "open")
    return "F-%04d" % (n + 1)


def parse_kv(item):
    out = {}
    for part in item.split(","):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def waivers(args):
    out = {}
    for w in args.waive or []:
        if "=" not in w:
            print("REFUSED: a waiver without a reason is not a waiver: %s" % w)
            sys.exit(2)
        rule, reason = w.split("=", 1)
        if not reason.strip():
            print("REFUSED: waiver %s carries no reason." % rule)
            sys.exit(2)
        out[rule.strip().upper()] = reason.strip()
    return out


def refuse(rule, message, waived):
    """A refusal is never silent and a waiver is never invisible."""
    if rule in waived:
        print("  WAIVED %s: %s" % (rule, waived[rule]))
        return False
    print("REFUSED %s: %s" % (rule, message))
    return True


def cmd_open(args):
    rows = read_rows()
    ok, bad = verify_chain(rows)
    if not ok:
        print("REFUSED: chain broken at row %d. Run verify." % bad)
        return 2
    arms = [parse_kv(a) for a in args.arm]
    waived = waivers(args)
    bad_found = False

    stores = [a.get("store", "") for a in arms if a.get("store")]
    if len(stores) != len(set(stores)) and len(stores) > 1:
        bad_found |= refuse("R1", "two arms declare the same store. The baseline "
                            "would carry the effect being measured.", waived)
    if args.temperature != 0:
        bad_found |= refuse("R6", "temperature is %s. A measurement harness runs "
                            "at 0." % args.temperature, waived)
    if args.runs < 2:
        bad_found |= refuse("R7", "%d run. No single number is a finding."
                            % args.runs, waived)
    if bad_found:
        print("Nothing was registered. Fix the design, or waive with a reason.")
        return 1

    fid = next_id(rows)
    row = {"kind": "open", "id": fid, "ts": now(), "harness": args.harness,
           "question": args.question, "arms": arms, "runs": args.runs,
           "temperature": args.temperature, "expect": args.expect,
           "waivers": waived}
    row.update(provenance())
    append(row)
    print("REGISTERED %s at %s" % (fid, now()))
    print("  The design is now hashed. Run the measurement, then close it.")
    return 0


def cmd_close(args):
    rows = read_rows()
    ok, bad = verify_chain(rows)
    if not ok:
        print("REFUSED: chain broken at row %d. Run verify." % bad)
        return 2
    opens = [r for r in rows if r.get("kind") == "open" and r["id"] == args.id]
    if not opens:
        print("REFUSED: %s was never registered. A number whose design was "
              "written after the data is not a finding." % args.id)
        return 1
    if any(r.get("kind") == "close" and r["id"] == args.id for r in rows):
        print("REFUSED: %s is already closed. Register a new finding rather than "
              "reopening one." % args.id)
        return 1

    waived = waivers(args)
    bad_found = False

    if args.judge_input_source and args.harness_output_source and \
            args.judge_input_source == args.harness_output_source:
        bad_found |= refuse("R2", "the judge read what the harness wrote (%s). "
                            "That measures the harness." % args.judge_input_source,
                            waived)

    stages = [parse_kv(s) for s in (args.stage or [])]
    if stages and args.end_to_end is not None:
        total = 0.0
        for s in stages:
            for v in s.values():
                total += float(v)
        gap = abs(total - args.end_to_end)
        limit = max(abs(args.end_to_end) * STAGE_TOLERANCE, 0.01)
        if gap > limit:
            bad_found |= refuse("R3", "stage deltas sum to %.4g, end to end is "
                                "%.4g. A stage win that does not reach the whole "
                                "is a stage borrowing from another."
                                % (total, args.end_to_end), waived)

    if args.command:
        last = args.command.split("|")[-1].strip()
        head = last.split()[0] if last.split() else ""
        if head in TRUNCATORS:
            bad_found |= refuse("R4", "the command ends in %s, so the result is "
                                "whatever fitted. 421 failing tests once read as "
                                "success this way." % head, waived)

    if not args.null_control:
        bad_found |= refuse("R5", "no null control. Run the same harness with two "
                            "identical arms first, or waive with a reason.", waived)

    # F-029: a loosened bar is a decision, so it gets made out loud.
    if STAGE_TOLERANCE > DEFAULT_STAGE_TOLERANCE:
        bad_found |= refuse("R8", "the R3 stage tolerance is set to %s, looser than "
                            "the %s this authority holds. Raising the bar you are "
                            "judged against is a waivable decision, not an "
                            "environment variable."
                            % (STAGE_TOLERANCE, DEFAULT_STAGE_TOLERANCE), waived)

    if bad_found:
        print("NOT CLOSED. %s stays open, which is the honest state." % args.id)
        return 1

    row = {"kind": "close", "id": args.id, "ts": now(), "result": args.result,
           "log": args.log, "command": args.command,
           "null_control": args.null_control,
           "judge_input_source": args.judge_input_source,
           "harness_output_source": args.harness_output_source,
           "stages": stages, "end_to_end": args.end_to_end,
           "stage_tolerance": STAGE_TOLERANCE,
           "stage_tolerance_src": STAGE_TOLERANCE_SRC,
           "waivers": waived}
    row.update(provenance())
    append(row)
    print("CLOSED %s. Cite it wherever the number is stated." % args.id)
    return 0


def cmd_verify(args):
    print("store: %s (%s)" % (STORE, STORE_SRC))
    rows = read_rows()
    if not rows:
        print("findings: store is empty. That is not a pass, it is an empty store.")
        return 2
    ok, bad = verify_chain(rows)
    if ok:
        opens = sum(1 for r in rows if r.get("kind") == "open")
        closes = sum(1 for r in rows if r.get("kind") == "close")
        print("chain intact over %d rows. %d registered, %d closed, %d open."
              % (len(rows), opens, closes, opens - closes))
        return 0
    print("CHAIN BROKEN at row %d. Every row from there on is unproven, and a "
          "pre-registration that can be rewritten is not one." % bad)
    return 1


def cmd_show(args):
    rows = read_rows()
    for r in rows:
        if args.id and r.get("id") != args.id:
            continue
        print("%-6s %-5s %s %s" % (r.get("id"), r.get("kind"), r.get("ts"),
                                   r.get("question") or r.get("result") or ""))
    return 0


def main():
    p = argparse.ArgumentParser(prog="finding.py")
    sub = p.add_subparsers(dest="cmd")

    o = sub.add_parser("open")
    o.add_argument("--harness", required=True)
    o.add_argument("--question", required=True)
    o.add_argument("--arm", action="append", default=[])
    o.add_argument("--runs", type=int, required=True)
    o.add_argument("--temperature", type=float, required=True)
    o.add_argument("--expect", required=True)
    o.add_argument("--waive", action="append", default=[])

    c = sub.add_parser("close")
    c.add_argument("--id", required=True)
    c.add_argument("--result", required=True)
    c.add_argument("--log", required=True)
    c.add_argument("--command", default="")
    c.add_argument("--null-control", default="")
    c.add_argument("--judge-input-source", default="")
    c.add_argument("--harness-output-source", default="")
    c.add_argument("--stage", action="append", default=[])
    c.add_argument("--end-to-end", type=float, default=None)
    c.add_argument("--waive", action="append", default=[])

    sub.add_parser("verify")
    s = sub.add_parser("show")
    s.add_argument("--id", default="")

    args = p.parse_args()
    if args.cmd == "open":
        return cmd_open(args)
    if args.cmd == "close":
        return cmd_close(args)
    if args.cmd == "verify":
        return cmd_verify(args)
    if args.cmd == "show":
        return cmd_show(args)
    p.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
