import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

// Bundle @apitest/core straight from its TypeScript source, so `npm run dev`
// picks up core changes without rebuilding packages/core first.
const coreAlias = { '@apitest/core': resolve(import.meta.dirname, '../../packages/core/src/index.ts') };

export default defineConfig({
  main: {
    resolve: { alias: coreAlias },
    build: {
      externalizeDeps: { exclude: ['@apitest/core'] },
    },
  },
  preload: {
    build: {
      // CommonJS so the preload can run with the renderer sandbox switched on.
      rolldownOptions: { output: { format: 'cjs' } },
    },
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve(import.meta.dirname, 'src/renderer/src'),
        '@shared': resolve(import.meta.dirname, 'src/shared'),
        // The renderer may only use core's types and plain constants, never its Node code.
        '@apitest/core': resolve(import.meta.dirname, '../../packages/core/src/types.ts'),
      },
    },
    plugins: [react()],
  },
});
