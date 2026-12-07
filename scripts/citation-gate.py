#!/usr/bin/env python3
"""citation-gate.py: a stated number carries a finding id, or it does not ship.

WHY. finding.py fixed how a measurement is MADE. It did nothing about how a
number gets into a document, and every escape this system has recorded arrived
that way: typed into a ledger, a summary or a table, where a measured number and
a remembered one are the same characters. E1 through E4 each passed a green
check in exactly that shape.

WHAT THIS IS. The enforcement half of B2. It reads the lines a change ADDS,
finds the ones written in measurement framing, and requires each to carry either
an F-NNNN citation that resolves to a CLOSED finding, or an explicit
[unmeasured: reason] marker. Added lines only, diffed from the merge base, so
nothing already written falls retroactively into scope and no grandfather date
is needed.

A citation is checked AGAINST THE STORE, never against a pattern. F-9999 is not
a citation, it is a magic word, and a gate that accepts one is theatre. An id
that is registered but not closed is refused too, because an open finding is a
design with no result yet. If the hash chain is broken, every citation in the
repo is unprovable, so the gate refuses rather than passing.

A marker without a reason is not a marker. finding.py already holds that line
for waivers and this holds it for markers, for the same reason.

WRAPPED MARKERS. The marker must OPEN on the line making the claim, and it may
close on either of the next two added lines. The good control caught the first
version of this gate refusing a correctly marked line because the reason had
wrapped at the column every document in this repo wraps at. Binding the opening
bracket to the claim line keeps the marker attached to the number, which a
nearby-marker rule would not.

EXCLUSIONS ARE A FAIL-OPEN PATH, so they are counted and printed on every run,
and a run whose exclusions swallow every added line exits 2 rather than 0. The
directory that needs excluding first is this gate's own fixture directory, which
contains its defects on purpose.

TRIGGERS, and nothing else: a value in percent, an Nx ratio, a latency in ms or
seconds, and the words faster or slower on a line that carries a digit.

SCOPE. Repo mode reads COMMITTED history only, base...HEAD. A number sitting in
the working tree is not yet an added line and this gate will not see it. That is
the pre-push contract, stated here so nobody reads a clean run as more coverage
than it is.

Usage:
  citation-gate.py [--repo PATH] [--base REF] [--fetch] [--exclude GLOB]
  citation-gate.py --file PATH [--file PATH ...]    every line treated as added

Exit 0 clean, 1 violations, 2 examined nothing or a broken chain or usage,
3 the diff computed and added no lines at all, which is advisory.
Store: ./findings.jsonl, override with FINDINGS_FILE.
"""
import argparse
import fnmatch
import os
import platform
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    import finding as FIND
except Exception as exc:  # the gate is meaningless without the store contract
    print("REFUSED: cannot load finding.py from %s: %s" % (HERE, exc))
    sys.exit(2)

TRIGGERS = [
    ("percent", re.compile(r"\d+(?:\.\d+)?\s*(?:%|percent\b|pct\b)", re.I)),
    ("ratio", re.compile(r"(?<![\w.])\d+(?:\.\d+)?x(?![\w])")),
    ("latency", re.compile(
        r"(?<![\w.])\d+(?:\.\d+)?\s*(?:msec|ms|secs|seconds|second|sec|s)(?![\w])",
        re.I)),
    ("comparative", re.compile(r"\b(?:faster|slower)\b", re.I)),
]
DIGIT = re.compile(r"\d")
CITATION = re.compile(r"\bF-\d{4}\b")
MARKER_OK = re.compile(r"\[unmeasured:\s*[^\]]+\]", re.I)
MARKER_OPEN = re.compile(r"\[unmeasured:\s*[^\]]*$", re.I)
MARKER_BARE = re.compile(r"\[unmeasured\s*\]", re.I)
WRAP_LOOKAHEAD = 2

SKIP_SUFFIX = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".pdf",
               ".zip", ".tar", ".gz", ".ico", ".woff", ".woff2", ".ttf",
               ".lock", ".jsonl")


def store_state():
    """Returns (closed_ids, open_ids, chain_ok, nrows). The chain is checked
    first because a citation into a rewritable store proves nothing."""
    rows = FIND.read_rows()
    ok, _bad = FIND.verify_chain(rows)
    closed = set(r["id"] for r in rows if r.get("kind") == "close")
    opened = set(r["id"] for r in rows if r.get("kind") == "open")
    return closed, opened, ok, len(rows)


# A finding id is an identifier, not a measurement. F-004S read as "004 s" under
# the latency trigger and refused a clean ledger entry naming its own row, which
# is a false red: it costs what a false green costs, because the next true
# refusal reads as noise. Blank the ids before the triggers see the line rather
# than loosening any trigger.
IDENT = re.compile(r"\bF-\d{3,4}[A-Za-z]?\b", re.I)


def triggers_on(line):
    line = IDENT.sub("", line)
    hits = []
    for name, rx in TRIGGERS:
        if name == "comparative":
            if rx.search(line) and DIGIT.search(line):
                hits.append(name)
        elif rx.search(line):
            hits.append(name)
    return hits


def judge(line, closed, opened, cont=""):
    """Returns (verdict, detail) or None when the line is acceptable. cont is
    the next few added lines, used ONLY to close a marker this line opened."""
    cites = CITATION.findall(line)
    if cites:
        unknown = [c for c in cites if c not in opened]
        if unknown:
            return ("UNKNOWN FINDING",
                    "%s is not in the store. A citation is checked against the "
                    "store, not against a pattern."
                    % ", ".join(sorted(set(unknown))))
        still_open = [c for c in cites if c not in closed]
        if still_open:
            return ("OPEN FINDING",
                    "%s is registered but not closed. An open finding is a "
                    "design with no result." % ", ".join(sorted(set(still_open))))
        return None
    if MARKER_OK.search(line):
        return None
    if MARKER_OPEN.search(line) and MARKER_OK.search(line + " " + cont):
        return None
    if MARKER_BARE.search(line):
        return ("MARKER WITHOUT REASON",
                "write [unmeasured: why]. A marker without a reason is not a "
                "marker.")
    if MARKER_OPEN.search(line):
        return ("MARKER NEVER CLOSED",
                "the marker opens here and no ] arrives within %d line(s)."
                % WRAP_LOOKAHEAD)
    return ("UNCITED",
            "cite a closed finding as F-NNNN, or mark it [unmeasured: why].")


def added_from_files(paths):
    """Fixture mode. Every line of the file is treated as an added line, which
    is what a fixture needs and is stated rather than implied."""
    out = []
    for p in paths:
        if not os.path.exists(p):
            print("REFUSED: no such file: %s" % p)
            sys.exit(2)
        with open(p, errors="replace") as fh:
            for n, line in enumerate(fh, 1):
                out.append((p, n, line.rstrip("\n")))
    return out


def added_from_repo(repo, base, do_fetch):
    def git(*args):
        return subprocess.run(["git", "-C", repo] + list(args),
                              capture_output=True, text=True)

    if git("rev-parse", "--is-inside-work-tree").returncode != 0:
        print("REFUSED: not a git repository: %s" % repo)
        sys.exit(2)
    if do_fetch:
        git("fetch", "-q", "origin")
    r = git("rev-parse", "--verify", base + "^{commit}")
    if r.returncode != 0:
        print("REFUSED: base ref does not resolve: %s" % base)
        sys.exit(2)
    base_sha = r.stdout.strip()
    head_sha = git("rev-parse", "--verify", "HEAD").stdout.strip()
    # COPY AND RENAME DETECTION IS LOAD BEARING, not a tidiness flag. Without
    # it a file split re-adds every line it moved, so a claim already written
    # and already in the base is judged as a claim this change makes. That is
    # the exact retroactive scope the docstring above says this gate does not
    # have, and it fired on two S94 latency figures that moved verbatim between
    # two files in one commit. This only ever drops lines git can show are a
    # copy of content already in the base, so a genuinely new number is still an
    # added line: proven by committing one and watching this refuse it on all
    # three triggers.
    d = git("diff", "--unified=0", "--no-color", "--no-ext-diff",
            "-M", "-C", "--find-copies-harder",
            "%s...HEAD" % base)
    if d.returncode != 0:
        print("REFUSED: could not diff %s...HEAD" % base)
        sys.exit(2)

    out, path, newline = [], None, 0
    for raw in d.stdout.splitlines():
        if raw.startswith("+++ "):
            t = raw[4:].strip()
            path = None if t == "/dev/null" else re.sub(r"^b/", "", t)
            continue
        if raw.startswith("@@"):
            m = re.search(r"\+(\d+)", raw)
            newline = int(m.group(1)) if m else 0
            continue
        if raw.startswith("+") and path:
            if not path.lower().endswith(SKIP_SUFFIX):
                out.append((path, newline, raw[1:]))
            newline += 1
    return out, base_sha, head_sha


def continuation(added, i):
    """The next WRAP_LOOKAHEAD added lines, only while they stay in the same
    file on consecutive line numbers. A marker cannot close across a gap in the
    diff, because the lines between it were never added."""
    path, num, _ = added[i]
    parts, want = [], num + 1
    for j in range(i + 1, min(i + 1 + WRAP_LOOKAHEAD, len(added))):
        p, n, text = added[j]
        if p != path or n != want:
            break
        parts.append(text)
        want += 1
    return " ".join(parts)


def main():
    ap = argparse.ArgumentParser(prog="citation-gate.py")
    ap.add_argument("--repo", default=os.getcwd())
    ap.add_argument("--base", default="origin/main")
    ap.add_argument("--fetch", action="store_true")
    ap.add_argument("--file", action="append", default=[])
    ap.add_argument("--exclude", action="append", default=[],
                    help="glob on path, repeatable. Excluded counts print.")
    args = ap.parse_args()

    closed, opened, chain_ok, nrows = store_state()
    if not chain_ok:
        print("CHAIN BROKEN in %s. Every citation in this repo is unprovable "
              "until finding.py verify passes." % FIND.STORE)
        return 2

    if args.file:
        added = added_from_files(args.file)
        origin = "files: %s" % ", ".join(args.file)
    else:
        added, base_sha, head_sha = added_from_repo(args.repo, args.base,
                                                    args.fetch)
        origin = "%s @ %s vs %s=%s" % (args.repo, head_sha[:7], args.base,
                                       base_sha[:7])

    excluded = []
    if args.exclude:
        kept = []
        for rec in added:
            hit = any(fnmatch.fnmatch(rec[0], g) for g in args.exclude)
            (excluded if hit else kept).append(rec)
        added = kept

    files = sorted(set(p for p, _n, _l in added))
    measured, cited, marked, violations = 0, 0, 0, []

    for i, (path, num, line) in enumerate(added):
        hits = triggers_on(line)
        if not hits:
            continue
        measured += 1
        verdict = judge(line, closed, opened, continuation(added, i))
        if verdict is None:
            if CITATION.search(line):
                cited += 1
            else:
                marked += 1
            continue
        violations.append((path, num, hits, verdict, line))

    print("citation-gate on %s" % origin)
    print("  host %s   python %s   store %s (%d rows, %d closed, %d open)"
          % (platform.node(), platform.python_version(), FIND.STORE, nrows,
             len(closed), len(opened - closed)))
    print("  examined %d added line(s) across %d file(s): %d in measurement "
          "framing, %d cited, %d marked unmeasured"
          % (len(added), len(files), measured, cited, marked))
    if args.exclude:
        print("  EXCLUDED %d added line(s) by %s. An excluded line is dropped, "
              "not cleared." % (len(excluded), ", ".join(args.exclude)))

    if not added:
        if excluded:
            # The refusal below exists to stop an exclusion HIDING a stated
            # number. If none of the excluded lines states one, the exclusion
            # hid nothing this gate would have judged, and refusing anyway
            # means a change touching only excluded files can never pass. A
            # gate that refuses correct work is one somebody routes around, so
            # the question asked is what was dropped, not how much.
            hidden = [rec for rec in excluded if triggers_on(rec[2])]
            if hidden:
                print("EXAMINED NOTHING: every added line was excluded by %s, "
                      "and %d of them state a measurement. That is not a pass. "
                      "An exclusion that swallows a stated number is the "
                      "fail-open path this gate exists to refuse."
                      % (", ".join(args.exclude), len(hidden)))
                for hpath, hnum, hline in hidden[:5]:
                    print("      %s:%d  %s" % (hpath, hnum, hline.strip()[:90]))
                return 2
            print("NOTHING TO EXAMINE: every added line was excluded by %s, and "
                  "not one of them states a measurement, so the exclusion hid "
                  "nothing this gate would have judged. Advisory, not a pass."
                  % ", ".join(args.exclude))
            return 3
        print("NOTHING TO EXAMINE: the diff computed cleanly and added zero "
              "lines. Advisory, not a pass. A change that only deletes carries "
              "no measurement claim to check, and blocking it would be a false "
              "refusal, which is how a gate gets switched off.")
        return 3

    if violations:
        print("")
        for path, num, hits, (verdict, detail), line in violations:
            print("  %s:%d  [%s]  %s" % (path, num, ",".join(hits), verdict))
            print("      %s" % line.strip()[:110])
            print("      %s" % detail)
        print("")
        print("CITATION VIOLATION: %d line(s) state a measurement with no "
              "closed finding behind it." % len(violations))
        return 1

    print("CITATION GATE CLEAN")
    return 0


if __name__ == "__main__":
    sys.exit(main())
