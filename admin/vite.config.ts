import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { localBackend } from './dev/local-backend.ts';

// Built to dist/ with relative paths so it works under
// https://<user>.github.io/<repo>/admin/.
export default defineConfig({
  base: './',
  plugins: [react(), localBackend()],
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 800 },
});
