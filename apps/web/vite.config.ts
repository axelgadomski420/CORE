import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * PWA (ADR-7, DESIGN_SYSTEM §7): Workbox precaches the app shell only.
 * API responses are network-only — RADAR never pretends network features
 * work offline. Offline = shell + locally queued queries (localStorage),
 * clearly labelled in the UI.
 */
export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'RADAR — SEE EVERYTHING THAT MATTERS',
        short_name: 'RADAR',
        description: 'RADAR — multi-source intelligence platform (Phase 2 Foundation)',
        lang: 'pl',
        theme_color: '#0a0a0e',
        background_color: '#0a0a0e',
        display: 'standalone',
        start_url: '/',
        icons: [
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        navigateFallback: '/index.html',
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/v1/'),
            handler: 'NetworkOnly',
          },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      '/v1': 'http://localhost:4000',
    },
  },
});
