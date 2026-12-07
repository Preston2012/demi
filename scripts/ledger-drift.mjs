/**
 * Ledger drift: how many commits landed since an enforced ledger was last touched.
 *
 * S436 rule change. Only NON-MERGE commits count (`rev-list --count --no-merges`).
 * The old count included merge commits, among them CI's synthetic
 * refs/pull/N/merge, so a multi-round PR merged without an entry on its last
 * round pushed every later PR over the limit through merge commits that carry no
 * change of their own. Counting only real commits makes the local number and
 * the number CI reads identical by construction, so no CI projection is needed.
 */
import { execFileSync } from 'node:child_process';

/** Run git in `cwd` and return trimmed stdout. */
export function gitIn(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * Non-merge commits between the last commit touching `ledger` and HEAD.
 * Returns null when the ledger has no history.
 */
export function ledgerDrift(cwd, ledger) {
  const last = gitIn(cwd, ['log', '-1', '--format=%H', 'HEAD', '--', ledger]);
  if (!last) return null;
  return Number(gitIn(cwd, ['rev-list', '--count', '--no-merges', `${last}..HEAD`]));
}
