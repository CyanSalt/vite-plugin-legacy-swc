import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
    ],
    testTimeout: 20000,
    server: {
      deps: {
        // Run Vite's imports through Vitest so the Terser spy can intercept them.
        // The rollup-vite alias also resolves to a vite package under pnpm.
        inline: [/\/node_modules\/vite\/dist\/node\//],
      },
    },
  },
  esbuild: {
    target: 'node20',
  },
})
