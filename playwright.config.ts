import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/browser',
  use: {
    baseURL: 'http://127.0.0.1:1420',
  },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' }, testIgnore: '**/*.webkit.spec.ts' },
    // The engine of the desktop app on macOS. For what the two engines do differently.
    { name: 'webkit', use: { browserName: 'webkit' }, testMatch: '**/*.webkit.spec.ts' },
  ],
  webServer: {
    command: 'pnpm dev --host 127.0.0.1',
    url: 'http://127.0.0.1:1420',
    reuseExistingServer: true,
  },
})
