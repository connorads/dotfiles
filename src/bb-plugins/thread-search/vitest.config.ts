import { defineConfig } from 'vitest/config';

// Vitest 4 removed environmentMatchGlobs; *.test.tsx files declare `// @vitest-environment jsdom`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', '*.test.ts', '*.test.tsx'],
    globalSetup: ['@get-bb/plugin-sdk/testing/vitest-global-setup'],
  },
});
