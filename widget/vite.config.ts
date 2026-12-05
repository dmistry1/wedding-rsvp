import { defineConfig, type Plugin } from 'vite';
import { localApi } from './dev/local-api.ts';

// Build: a single self-contained IIFE, dist/rsvp.js (CSS inlined into it).
// Config comes from VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY at build time.
// Escape every non-ASCII character (’, …, é) as \uXXXX so the bundle renders
// correctly even if a host serves it without a UTF-8 charset.
const asciiOnly = (): Plugin => ({
  name: 'nd-ascii-only',
  apply: 'build',
  // generateBundle runs after minification (which would undo the escapes).
  generateBundle(_, bundle) {
    for (const file of Object.values(bundle)) {
      if (file.type === 'chunk') {
        file.code = file.code.replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
      }
    }
  },
});

export default defineConfig({
  plugins: [localApi(), asciiOnly()],
  build: {
    lib: {
      entry: 'src/main.ts',
      formats: ['iife'],
      name: 'NDRSVPBundle',
      fileName: () => 'rsvp.js',
    },
    outDir: 'dist',
    target: 'es2019',
    emptyOutDir: true,
  },
});
