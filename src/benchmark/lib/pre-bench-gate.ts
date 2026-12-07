/**
 * Pre-bench gate, called by the runner rather than by the launcher.
 *
 * WHY HERE AND NOT IN THE LAUNCHERS. scripts/pre-bench-gate.sh says in its own
 * header that it runs before every benchmark. Measured 2026-08-29: it was in
 * the chain for one of nine entry points. Five npm scripts invoked
 * scripts/benchmark.ts directly, `npm run self-play` reached a runner without
 * being named bench at all, and two run-*.sh launchers went straight to a
 * runner. Wiring each launcher means wiring the next one somebody adds, and
 * mapping npm profile names onto bench.sh profile names is a question about
 * what the numbers MEAN, which is not a question to answer by assumption.
 *
 * The runner is the one place every path arrives at. Binding here covers the
 * entry points that exist, the ones added later, and a runner invoked by hand.
 *
 * COST, measured rather than estimated. F-0003: n=5, mean 2826ms, median 2821ms,
 * sd 46ms (F-0003), and zero ssh, curl or wget calls in the script. Against a
 * run measured in minutes to hours that is free, which is why there is no fast
 * path and no skip flag. A bench that skipped its gate to save under three
 * seconds would be spending money to produce a number nobody can trust.
 *
 * The citation gate refused this file for stating the cost with no finding
 * behind it, and the finding gate then refused the first attempt at one because
 * a single run is not a measurement. Both were right.
 *
 * NO BYPASS, NOT EVEN AN ENV MARKER. The first version skipped when a launcher
 * set PRE_BENCH_GATE_PASSED. That is a bypass anybody can set on a command
 * line, owned by nobody. It was written because scripts/bench.sh appears to run
 * the gate already, and then measurement showed bench.sh runs it with
 * --info-only, which prints and always exits 0. So the launcher preview stays a
 * preview and this is the only place that enforces. Three duplicated seconds is
 * the whole cost of having exactly one enforcing call and no way around it.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Walk up from this file to the repo root, the directory holding scripts/. */
function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, 'scripts', 'pre-bench-gate.sh'))) return dir;
    dir = resolve(dir, '..');
  }
  throw new Error('pre-bench gate: could not find scripts/pre-bench-gate.sh above this file');
}

/**
 * Refuse to start a paid run that has not passed the gate.
 *
 * Exits the process with the gate's own status rather than throwing, because a
 * throw here would be caught by the runner's main().catch and reported as a
 * benchmark failure, which reads like a bad result instead of a refused launch.
 */
export function assertPreBenchGate(bench: string): void {
  const root = repoRoot();
  console.log(`  pre-bench gate: running for bench=${bench} (2.8s measured, F-0003, no network)`);
  const res = spawnSync('bash', [join(root, 'scripts', 'pre-bench-gate.sh'), '--bench', bench], {
    cwd: root,
    stdio: 'inherit',
  });

  if (res.error) {
    console.error(`  PRE-BENCH GATE COULD NOT RUN: ${res.error.message}`);
    console.error('  A gate that did not run is not a gate that passed.');
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error('');
    console.error('  PRE-BENCH GATE REFUSED. Nothing was spent.');
    console.error('  This run would have written a result into the archive that the');
    console.error('  scorecard, VARIANCE.md and the CI anti-regression gate all read.');
    console.error('  Launch through scripts/bench.sh, which sets the launcher env.');
    process.exit(res.status === null ? 1 : res.status);
  }
}
