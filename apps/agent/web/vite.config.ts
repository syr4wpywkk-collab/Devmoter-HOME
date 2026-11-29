import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  base: './',
  plugins: [react()],
  build: { outDir: fileURLToPath(new URL('../dist', import.meta.url)), emptyOutDir: true, sourcemap: false },
  server: {
    port: 5180,
    proxy: { '/api': { target: 'http://127.0.0.1:8650', headers: { host: '127.0.0.1:8650', origin: 'http://127.0.0.1:8650' } } },
  },
});
