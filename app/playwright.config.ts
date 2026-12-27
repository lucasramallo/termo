import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  // Needs a package, so it only runs when told where one is.
  testIgnore: process.env['TERMO_PACKAGED'] ? [] : ['packaged.spec.ts'],
  // Each test starts its own app and engine.
  fullyParallel: true,
  workers: 3,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env['CI'],
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : [['list']]
})
