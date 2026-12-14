import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Web unit/a11y tests (Stage 7). The PWA virtual modules are aliased to a
 * stub: main.tsx is not imported by tests, but pwa.ts's store is pure.
 * Build-info constants are defined so components importing buildInfo work.
 */
export default defineConfig({
  plugins: [react()],
  define: {
    __RADAR_VERSION__: JSON.stringify('0.1.0-test'),
    __RADAR_BUILD_DATE__: JSON.stringify('2026-01-01T00:00:00.000Z'),
    __RADAR_COMMIT__: JSON.stringify('test'),
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
