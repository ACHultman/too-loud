import { execFileSync } from 'node:child_process';
import path from 'node:path';

/** Generate the fixtures, in plain Node, before any browser starts. The web server builds the page. */
export default function globalSetup(): void {
  const root = path.join(import.meta.dirname, '..', '..');
  const run = (script: string, ...args: string[]): void => {
    execFileSync(process.execPath, [path.join(root, script), ...args], {
      cwd: root,
      stdio: 'inherit',
    });
  };
  run('web/tests/make-fixtures.ts', path.join(import.meta.dirname, '.fixtures'));
}
