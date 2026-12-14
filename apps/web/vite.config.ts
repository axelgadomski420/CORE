import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/**
 * PWA (ADR-7, DESIGN_SYSTEM §7): Workbox precaches the app shell; a few
 * read-only list endpoints get a runtime cache so the last fetched lists
 * remain visible offline — the UI additionally keeps timestamped copies
 * (cachedApi) and labels them with the fetch time, never as live data.
 * Mutations are never cached. Updates use registerType 'prompt': a new
 * version waits until the user clicks "Refresh" in the banner (no
 * automatic reload during work).
 */
export default defineConfig({
  define: {
    __RADAR_VERSION__: JSON.stringify(pkg.version),
    __RADAR_BUILD_DATE__: JSON.stringify(new Date().toISOString()),
    __RADAR_COMMIT__: JSON.stringify(process.env.VITE_GIT_COMMIT ?? process.env.GITHUB_SHA ?? 'dev'),
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'],
      manifest: {
        name: 'RADAR — SEE EVERYTHING THAT MATTERS',
        short_name: 'RADAR',
        description: 'RADAR — multi-source intelligence platform',
        lang: 'pl',
        theme_color: '#0a0a0e',
        background_color: '#0a0a0e',
        display: 'standalone',
        start_url: '/',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        ],
        // Shortcuts are a Chromium/Android feature; iOS Safari does not
        // support manifest shortcuts and ignores them — the UI never
        // promises them on iOS (DESIGN_SYSTEM §7).
        shortcuts: [
          { name: 'Nowe zadanie', short_name: 'Nowe zadanie', url: '/#/new' },
          { name: 'Wyszukiwanie', short_name: 'Szukaj', url: '/#/search' },
        ],
      },
      workbox: {
        // Custom push/notificationclick handlers (public/push-sw.js) —
        // generateSW has no push handling of its own.
        importScripts: ['push-sw.js'],
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        navigateFallback: '/index.html',
        runtimeCaching: [
          {
            urlPattern: ({ url, request }) =>
              request.method === 'GET' &&
              (url.pathname === '/v1/missions' ||
                url.pathname === '/v1/searches' ||
                url.pathname === '/v1/providers' ||
                url.pathname === '/v1/alerts' ||
                url.pathname === '/v1/usage'),
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'radar-api-lists', expiration: { maxEntries: 32, maxAgeSeconds: 24 * 3600 } },
          },
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/v1/'),
            handler: 'NetworkOnly',
          },
        ],
      },
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        // Stable vendor chunk; route-level splitting comes from
        // React.lazy() in App (each page is its own chunk).
        manualChunks: (id: string) =>
          id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/scheduler/')
            ? 'vendor'
            : undefined,
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/v1': 'http://localhost:4000',
    },
  },
});
