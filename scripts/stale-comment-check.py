#!/usr/bin/env python3
"""
stale-comment-check.py: flag an ADDED comment that names a code identifier which
does not exist in the file it was written into.

WHY THIS EXISTS. S106, the only defect in that session's delivery that no
mechanical gate caught. A docstring said a cancel is told from a deadline
because `timedOut` is set by this function's own timer. Version two of the patch
had deleted `timedOut` entirely and told the cases apart by which promise won a
race. The comment described a mechanism that no longer existed, every test
passed, typecheck passed, lint passed, and only reading the diff caught it.

A comment that describes absent code is worse than no comment: the next reader
trusts it, and it is the reader least able to check.

WHY FILE SCOPE AND NOT REPO SCOPE. `timedOut` exists in src/retrieval/reranker.ts
as a real local. A repo-wide existence test therefore passes on the exact defect
this tool was built for. The question is never "does this name exist somewhere",
it is "does it exist HERE, where the comment claims it operates".

WHY ADDED LINES ONLY. Same contract as citation-gate. A gate that reports every
pre-existing comment in a large tree produces a wall of findings, the wall is
the reason nobody turns the check on, and the gap then preserves itself (G-060).
Judging only what this change introduced keeps the surface small and every
finding actionable by the person who caused it.

WHY BACKTICKS. A backticked token in a comment is the author declaring "this is
a code thing", which is a far stronger signal than prose that happens to look
like an identifier. Bare words are deliberately NOT scanned: the false positives
would be constant and a check that cries wolf gets skimmed (G-069).

WHAT A PASS DOES NOT MEAN. It says no ADDED comment backticks a name absent from
its own file. It says nothing about comments that are merely wrong, about
pre-existing comments, about prose claims, or about identifiers that exist but
mean something different now.

Usage:
  stale-comment-check.py --repo DIR --base REF [--head REF] [--exclude PATH]...
  stale-comment-check.py --file PATH            fixture mode, scans whole file

Exit 0 clean, 1 violations, 2 could not run.
"""
import argparse
import os
import re
import subprocess
import sys

SOURCE_SUFFIX = ('.ts', '.tsx', '.js', '.mjs', '.cjs')

# A token the author marked as code with backticks. Trailing () and punctuation
# are stripped so `foo()` and `foo` are one name.
BACKTICKED = re.compile(r'`([^`\n]{1,80})`')
IDENT = re.compile(r'^[A-Za-z_$][A-Za-z0-9_$]*$')
# camelCase: starts lowercase, contains an uppercase later. See the note in
# backticked_names for why this narrowing exists and what it costs.
CAMEL = re.compile(r'^[a-z$_][A-Za-z0-9_$]*[A-Z][A-Za-z0-9_$]*$')


def split_code_and_comments(src):
    """Return (code_text, [(line_no, comment_text)]).

    Hand-rolled rather than regex because a regex for // breaks on the // inside
    any https:// string literal, and that misclassification would move real code
    into the comment stream and vice versa. Tracks strings, template literals,
    escapes, line comments and block comments.
    """
    code = []
    comments = []
    i, n = 0, len(src)
    line = 1
    state = 'code'
    quote = ''
    cur = []
    cur_line = 1
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ''
        if ch == '\n':
            line += 1
        if state == 'code':
            if ch == '/' and nxt == '/':
                state, cur, cur_line = 'line', [], line
                i += 2
                continue
            if ch == '/' and nxt == '*':
                state, cur, cur_line = 'block', [], line
                i += 2
                continue
            if ch in '"\'`':
                state, quote = 'string', ch
                i += 1
                continue
            code.append(ch)
            i += 1
            continue
        if state == 'string':
            if ch == '\\':
                i += 2
                continue
            if ch == quote:
                state = 'code'
                i += 1
                continue
            # S106: string CONTENTS join the code stream. Blanking them made
            # `rate_limit` and `provider_failover` read as absent when both are
            # real values in this file, three false positives from one cause.
            # A name used as a string literal is part of the file's vocabulary.
            code.append(ch)
            i += 1
            continue
        if state == 'line':
            if ch == '\n':
                comments.append((cur_line, ''.join(cur)))
                state = 'code'
                code.append('\n')
                i += 1
                continue
            cur.append(ch)
            i += 1
            continue
        if state == 'block':
            if ch == '*' and nxt == '/':
                comments.append((cur_line, ''.join(cur)))
                state = 'code'
                i += 2
                continue
            if ch == '\n':
                # One entry per physical line so a finding can name a real line.
                comments.append((cur_line, ''.join(cur)))
                cur, cur_line = [], line
                code.append('\n')
                i += 1
                continue
            cur.append(ch)
            i += 1
            continue
    if state in ('line', 'block') and cur:
        comments.append((cur_line, ''.join(cur)))
    return ''.join(code), comments


def code_identifiers(code_text):
    return set(re.findall(r'[A-Za-z_$][A-Za-z0-9_$]*', code_text))


def _normalisation_was_tried_and_rejected():
    """S106, recorded so it is not reinvented.

    A normalised second-chance test was added to clear one false positive: the
    quota comment backticks `insufficient_quota`, which the code handles as the
    regex insufficient[_ ]?quota, so the contiguous token exists nowhere.
    Lowercasing and stripping separators found it.

    It also cleared the TRUE positive. `timedOut` normalises to timedout, which
    is a substring of the errno constant ETIMEDOUT sitting a few lines above.
    Substring matching in a separator-stripped blob merges every adjacent token
    in the file, so collisions are not a corner case, they are the normal case.

    A heuristic that silences the defect the tool exists to find is not a
    tuning, it is a removal. Reverted. The residual false-positive class is
    comments naming external identifiers, and it does not arise in the mode the
    gate runs: that comment was pre-existing, and only ADDED lines are judged.
    """
    return None


def backticked_names(text):
    """Backticked tokens that are plausibly a single code identifier."""
    out = []
    for raw in BACKTICKED.findall(text):
        t = raw.strip()
        t = re.sub(r'\(\s*\)$', '', t)          # foo() -> foo
        t = t.split('.')[0]                      # obj.method -> obj
        t = t.rstrip('.,;:!?')
        if not IDENT.match(t):
            continue
        # S106 TUNING, measured over 20 real commits before it was applied.
        # Unfiltered, 3 of 20 commits produced a finding and one produced 19.
        # Every false positive was a VALUE or an EXTERNAL name: `additive` (a
        # config value), `logprobs` (a provider API field), `insufficient_quota`
        # (an OpenAI error code). None is a binding in the file that mentions it.
        # The true positive `timedOut` is camelCase, which in this codebase is
        # the convention for a local binding, function or field, so a comment
        # naming one is claiming it lives HERE.
        #
        # This narrowing was verified not to silence the defect the tool exists
        # for, which is the test a previous attempt failed: see
        # _normalisation_was_tried_and_rejected.
        #
        # COST, stated rather than hidden: a stale reference to a snake_case or
        # all-lowercase local is now missed. That is rare by convention in TS,
        # and a check that cries wolf gets skimmed, which costs more (G-069).
        if not CAMEL.match(t):
            continue
        out.append(t)
    return out


def git(repo, *args):
    r = subprocess.run(['git', '-C', repo] + list(args),
                       capture_output=True, text=True)
    return r.returncode, r.stdout, r.stderr


def added_comment_lines(repo, base, head, path):
    """Line numbers added to `path` by this change."""
    rng = f'{base}...{head}' if head else base
    rc, out, _ = git(repo, 'diff', '--unified=0', rng, '--', path)
    if rc != 0:
        return set()
    added, cur = set(), 0
    for ln in out.splitlines():
        m = re.match(r'^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@', ln)
        if m:
            cur = int(m.group(1))
            continue
        if ln.startswith('+') and not ln.startswith('+++'):
            added.add(cur)
            cur += 1
        elif ln.startswith('-') or ln.startswith('---'):
            continue
    return added


def scan(path_label, src, restrict_lines=None):
    code_text, comments = split_code_and_comments(src)
    present = code_identifiers(code_text)
    findings = []
    for line_no, text in comments:
        if restrict_lines is not None and line_no not in restrict_lines:
            continue
        for name in backticked_names(text):
            if name in present:
                continue
            findings.append((path_label, line_no, name, text.strip()[:90]))
    return findings


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--repo', default=os.getcwd())
    ap.add_argument('--base')
    ap.add_argument('--head', default='')
    ap.add_argument('--file', action='append', default=[])
    ap.add_argument('--exclude', action='append', default=[])
    a = ap.parse_args()

    findings, examined = [], 0

    if a.file:
        for p in a.file:
            with open(p, encoding='utf-8', errors='replace') as fh:
                findings += scan(p, fh.read())
            examined += 1
    else:
        if not a.base:
            print('stale-comment-check: --base or --file is required.')
            return 2
        rng = f'{a.base}...{a.head}' if a.head else a.base
        rc, out, err = git(a.repo, 'diff', '--name-only', rng)
        if rc != 0:
            print(f'stale-comment-check COULD NOT RUN: {err.strip()[:120]}')
            return 2
        for path in out.split():
            if not path.endswith(SOURCE_SUFFIX) or path in a.exclude:
                continue
            full = os.path.join(a.repo, path)
            if not os.path.exists(full):
                continue
            added = added_comment_lines(a.repo, a.base, a.head, path)
            if not added:
                continue
            with open(full, encoding='utf-8', errors='replace') as fh:
                findings += scan(path, fh.read(), restrict_lines=added)
            examined += 1

    # G-032: say what was examined, not only what was found. A run that read
    # nothing must not read as a pass.
    print(f'stale-comment-check: examined {examined} file(s), added comment lines only, backticked names only.')
    if examined == 0:
        print('  examined ZERO files. That is not a pass, it is a run that judged nothing.')
        return 2

    if not findings:
        print('  OK: no added comment backticks a name absent from its own file.')
        print('  what this does NOT mean: nothing here checks whether a comment that')
        print('  names real code describes it correctly.')
        return 0

    for path, line_no, name, text in findings:
        print(f'  {path}:{line_no}  `{name}` appears in no code in this file')
        print(f'      {text}')
    print(f'STALE COMMENT: {len(findings)} reference(s) to code that is not in the file.')
    return 1


if __name__ == '__main__':
    sys.exit(main())
