/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const apiTarget = process.env.FLOWFORGE_API_URL ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    proxy: {
      // SSE responses must not be buffered by the dev proxy.
      '/api': { target: apiTarget, changeOrigin: false, ws: false },
    },
  },
  preview: { port: 4173 },
  build: {
    target: 'es2022',
    sourcemap: true,
    chunkSizeWarningLimit: 500,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Framework code changes rarely; keep it in its own long-cached chunk.
          groups: [
            {
              name: 'framework',
              test: /node_modules[\\/]\.pnpm[\\/](react|react-dom|react-router|scheduler)@/,
            },
            { name: 'data', test: /node_modules[\\/]\.pnpm[\\/]@tanstack\+/ },
          ],
        },
      },
      treeshake: {
        // The shared packages have no runtime side effects in the browser (the contracts package's
        // Zod `.meta()` registrations only feed the server-side OpenAPI generator). Declaring that
        // lets the bundler keep just the permission matrix and helpers the UI imports instead of
        // every schema and the precompiled JSON-Schema validators.
        moduleSideEffects: [
          { test: /packages[\\/](contracts|workflow-schema)[\\/]/, sideEffects: false },
          { test: /\.css$/, sideEffects: true },
        ],
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/test/**', 'src/main.tsx'],
    },
  },
});
