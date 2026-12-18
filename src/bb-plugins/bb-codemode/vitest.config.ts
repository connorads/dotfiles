import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    globalSetup: ['@get-bb/plugin-sdk/testing/vitest-global-setup'],
  },
});
