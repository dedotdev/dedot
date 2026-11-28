/// <reference types="vitest" />
import tsconfigPaths from 'vite-tsconfig-paths';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // @ts-ignore
  plugins: [tsconfigPaths()],
  test: {
    // A real Node environment: the provider uses Node's own WebSocket, like an app would
    environment: 'node',
    setupFiles: './src/setup.ts',
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
