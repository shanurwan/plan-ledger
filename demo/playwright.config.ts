import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  use: { baseURL: 'http://localhost:5173', trace: 'retain-on-failure', video: 'on', viewport: { width: 1280, height: 800 } },
  webServer: [
    { command: 'node server.ts', url: 'http://localhost:8787/dev/ledger', reuseExistingServer: false },
    { command: 'npm run dev', url: 'http://localhost:5173', reuseExistingServer: false },
  ],
})
