import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const packageRoot = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: packageRoot,
  test: {
    environment: 'node',
    pool: 'forks',
    testTimeout: 30000,
    include: ['src/**/*.test.ts'],
  },
});
