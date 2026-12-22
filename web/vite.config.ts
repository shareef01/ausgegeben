import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';

export default defineConfig(({ mode, command }) => {
  if (command === 'build' && mode === 'production' && process.env.NODE_ENV !== 'production') {
    throw new Error('Production builds require NODE_ENV=production.');
  }
  const env = loadEnv(mode, process.cwd(), '');
  if (
    mode === 'production' &&
    env.VITE_FIREBASE_API_KEY?.trim() &&
    !env.VITE_FIREBASE_APP_CHECK_KEY?.trim()
  ) {
    throw new Error(
      'VITE_FIREBASE_APP_CHECK_KEY is required for production builds when Firebase is configured.',
    );
  }

  return {
    resolve: {
      alias: { '@': path.resolve(import.meta.dirname, 'src') },
    },
    plugins: [
      react(),
      VitePWA({
        registerType: 'prompt',
        manifest: {
          id: '/',
          name: 'Ausgegeben',
          short_name: 'Ausgegeben',
          description: 'Track spending — expenses, income, and insights',
          theme_color: '#F7F8FA',
          background_color: '#F7F8FA',
          display: 'standalone',
          scope: '/',
          start_url: '/',
          categories: ['finance'],
          shortcuts: [
            {
              name: 'Add transaction',
              short_name: 'Add',
              url: '/?action=add',
              icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
            },
          ],
          icons: [
            { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
            { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
            {
              src: '/icons/icon-maskable-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
            { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
          ],
        },
        workbox: {
          // Only build-time shell assets. No runtime cache routes or account data.
          globPatterns: [
            'index.html',
            'favicon.ico',
            'favicon-32.png',
            'icons/{apple-touch-icon,icon-192,icon-512,icon-maskable-512}.png',
            'icons/icon.svg',
            'assets/*.{js,css,woff2}',
          ],
          cleanupOutdatedCaches: true,
        },
      }),
    ],
    optimizeDeps: { include: ['firebase/firestore/lite'] },
    server: { port: 5173, host: 'localhost' },
    preview: { port: 4173, host: 'localhost' },
    build: {
      sourcemap: false,
      // The firebase-firestore chunk is ~506 kB minified (~147 kB gzip). It is needed at
      // startup for the signed-in app and is already split from firebase-core and React,
      // so the default 500 kB warning only flags something we accept. Raise the limit a
      // little rather than a lot, so a genuinely bigger chunk still warns.
      chunkSizeWarningLimit: 560,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('/firestore/dist/lite/') || id.includes('/firestore/lite/')) {
              return 'firebase-firestore-lite';
            }
            if (
              id.includes('@firebase/firestore') ||
              id.includes('firebase/firestore')
            ) {
              return 'firebase-firestore';
            }
            if (
              id.includes('node_modules/firebase') ||
              id.includes('node_modules/@firebase')
            ) {
              return 'firebase-core';
            }
            if (
              id.includes('node_modules/react-dom') ||
              id.includes('node_modules/react/')
            ) {
              return 'react-vendor';
            }
          },
        },
      },
    },
  };
});
