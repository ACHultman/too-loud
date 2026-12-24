/**
 * Runs the EBU Tech 3341 / 3342 minimum-requirements cases and prints the
 * results as a Markdown table. `npm run conformance`.
 */
import { type CaseResult, NOT_RUN, passes, runAll } from '../test/conformance-cases.ts';

const fmt = (n: number): string => (Object.is(n, -0) ? 0 : n).toFixed(2);

function measured(result: CaseResult): string {
  const [low, high] = [Math.min(...result.measured), Math.max(...result.measured)];
  return low === high ? fmt(low) : `${fmt(low)} to ${fmt(high)}`;
}

function tolerance(result: CaseResult): string {
  const [below, above] = result.tolerance;
  return below === above ? `±${below}` : `+${above} / -${below}`;
}

const results = runAll();
console.log('| Doc | Case | Signal | Quantity | Expected | Measured | Tolerance | |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (const r of results) {
  console.log(
    `| ${r.doc} | ${r.id} | ${r.signal} | ${r.quantity} | ${r.expected.toFixed(1)} ${r.unit} | ` +
      `${measured(r)} | ${tolerance(r)} | ${passes(r) ? 'pass' : 'FAIL'} |`,
  );
}
for (const skipped of NOT_RUN) {
  console.log(`| ${skipped.doc} | ${skipped.id} | ${skipped.why} | | | not run | | |`);
}

const failed = results.filter((r) => !passes(r));
console.error(`\n${results.length - failed.length} of ${results.length} checks pass.`);
if (failed.length > 0) process.exitCode = 1;
