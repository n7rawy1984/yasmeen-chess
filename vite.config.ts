import { defineConfig } from 'vite';

// Keep the first load lean on Mohamed's phone: modern target, no sourcemaps
// in production, and heavy rarely-used code (gifenc) stays in a lazy chunk
// via dynamic import in main.ts. The Stockfish engine files are copied into
// dist/engine by the build script and cached immutably (versioned filename).
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 200,
  },
});
