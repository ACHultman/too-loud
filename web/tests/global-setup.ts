import { execFileSync } from 'node:child_process';
import path from 'node:path';

/** Build the page and generate the fixtures, in plain Node, before any browser starts. */
export default function globalSetup(): void {
  const root = path.join(import.meta.dirname, '..', '..');
  const run = (script: string, ...args: string[]): void => {
    execFileSync(process.execPath, [path.join(root, script), ...args], {
      cwd: root,
      stdio: 'inherit',
    });
  };
  if (!process.env.TOO_LOUD_SITE_URL) run('scripts/build-web.mjs');
  run('web/tests/make-fixtures.ts', path.join(import.meta.dirname, '.fixtures'));
}
