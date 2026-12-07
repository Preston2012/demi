#!/usr/bin/env node
/**
 * S96: wire git hooks to the COMMITTED .husky directory.
 *
 * This replaces husky's own installer because of how husky wires things. It
 * points `core.hooksPath` at `.husky/_`, a directory husky GENERATES and does
 * not track. `core.hooksPath` is relative, so git resolves it against the top of
 * whatever working tree is being pushed from. A git worktree created later has
 * `.husky/pre-push` (committed) but no `.husky/_` at all, so git looks for a
 * hooks directory that does not exist and pushes with every gate absent. No
 * warning, no non-zero exit, nothing in the push output. A hook that is absent
 * is indistinguishable from a hook that passed, which is the exact property
 * G-047 forbids.
 *
 * Pointing at `.husky` instead fixes it for every worktree at once, because
 * `.husky` is tracked and therefore present in all of them, and because
 * worktrees share the config the path is read from. It also removes the
 * `HUSKY=0 git push` bypass, which lived in the generated `.husky/_/h` shim
 * that is no longer in the path.
 *
 * Runs from `npm prepare`, so `npm ci` and `npm install` wire it. Idempotent.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Names git will execute. Anything else in .husky is a helper, not a hook. */
const HOOK_NAMES = new Set([
  'applypatch-msg',
  'commit-msg',
  'post-checkout',
  'post-commit',
  'post-merge',
  'pre-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'pre-push',
  'pre-rebase',
  'prepare-commit-msg',
]);

function git(args) {
  return execFileSync('git', args, { encoding: 'utf-8' }).trim();
}

let top;
try {
  top = git(['rev-parse', '--show-toplevel']);
} catch {
  // Installed from a tarball or unpacked outside a checkout. Say so and stop:
  // silence here would look identical to a successful wiring.
  console.log('install-hooks: not a git work tree, hooks were NOT wired.');
  process.exit(0);
}

const dir = join(top, '.husky');
if (!existsSync(dir)) {
  console.log('install-hooks: no .husky directory, hooks were NOT wired.');
  process.exit(0);
}

git(['config', 'core.hooksPath', '.husky']);

const hooks = readdirSync(dir).filter((f) => HOOK_NAMES.has(f) && statSync(join(dir, f)).isFile());
const noShebang = [];
for (const h of hooks) {
  const p = join(dir, h);
  chmodSync(p, 0o755);
  const firstLine = readFileSync(p, 'utf-8').split('\n', 1)[0] ?? '';
  if (!firstLine.startsWith('#!')) noShebang.push(h);
}

console.log(`install-hooks: core.hooksPath=.husky, wired ${hooks.length} hook(s): ${hooks.join(', ')}`);

if (noShebang.length > 0) {
  // git execs a hook directly under core.hooksPath. One without a shebang may
  // not run at all, and git reports nothing either way, so this fails the
  // install rather than leaving a hook that looks installed.
  console.error(
    `install-hooks FAILED: ${noShebang.join(', ')} has no shebang line. ` +
      'Add "#!/usr/bin/env bash" as the first line, or git may skip it in silence.',
  );
  process.exit(1);
}
