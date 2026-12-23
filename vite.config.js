import { defineConfig } from 'vite';

// Relative base: the same build works at a domain root or in any subdirectory.
export default defineConfig({
  base: './',
  server: { host: '127.0.0.1', port: 5212, strictPort: true },
  preview: { host: '127.0.0.1', port: 5212, strictPort: true },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // three.js alone is over the default 500 kB notice.
    chunkSizeWarningLimit: 1200,
  },
});
