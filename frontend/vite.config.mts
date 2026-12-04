// Builds the React pages (stage 5: #/shipments and #/command) into public/app/, served by Express as static files.
// The entry (veyra-react.js) is a tiny loader with a stable name, so public/index.html can load it with a plain
// <script type="module" src="app/veyra-react.js">. React itself and each page are separate chunks, downloaded only
// when one of those pages is opened. No inline script and no eval: the CSP stays script-src 'self'.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: here('.'),
  base: '/app/',
  plugins: [react()],
  build: {
    outDir: here('../public/app'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    // The polyfill would be injected as an inline script; every supported browser has modulepreload.
    modulePreload: { polyfill: false },
    reportCompressedSize: true,
    rollupOptions: {
      input: here('src/main.ts'),
      preserveEntrySignatures: 'strict',
      output: {
        entryFileNames: 'veyra-react.js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
        manualChunks(id: string): string | undefined {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react-vendor';
          return undefined;
        }
      }
    }
  }
});
