import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['**/*test.{js,ts}'],
    exclude: ['**/node_modules/**', '**/fixtures/**'],
    // the first run of each test builds a TypeScript language service
    testTimeout: 30000,
  },
})
