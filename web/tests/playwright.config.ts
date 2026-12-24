import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * The browser tests. By default they build the page, serve it on localhost and
 * test that. Set TOO_LOUD_SITE_URL to test a deployed copy instead:
 *
 *   TOO_LOUD_SITE_URL=https://achultman.github.io/too-loud/ npm run test:web
 */
const remote = process.env.TOO_LOUD_SITE_URL;
const port = Number(process.env.PORT ?? 4319);
export const SITE = remote ?? `http://127.0.0.1:${port}/too-loud/`;
const root = path.join(import.meta.dirname, '..', '..');

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };

export default defineConfig({
  testDir: import.meta.dirname,
  outputDir: path.join(root, 'test-results'),
  globalSetup: path.join(import.meta.dirname, 'global-setup.ts'),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 90_000,
  reporter: process.env.CI ? [['list'], ['github']] : [['list']],
  use: { baseURL: SITE, trace: 'retain-on-failure' },
  webServer: remote
    ? undefined
    : {
        // Playwright starts this before its global setup, so the build has to happen here.
        command: 'node scripts/build-web.mjs && node scripts/serve-web.mjs',
        cwd: root,
        env: { PORT: String(port) },
        url: SITE,
        reuseExistingServer: false,
      },
  projects: [
    { name: 'chromium-desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox-desktop', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit-desktop', use: { ...devices['Desktop Safari'] } },
    { name: 'chromium-phone', use: { ...devices['Pixel 7'] } },
    // Firefox has no mobile emulation in Playwright; this is desktop Firefox in a phone-sized window.
    { name: 'firefox-phone', use: { ...devices['Desktop Firefox'], ...phone } },
    { name: 'webkit-phone', use: { ...devices['iPhone 14'] } },
  ],
});
