/**
 * Build identity shown in Settings (Stage 7): version from package.json,
 * build date and commit injected at build time by vite.config.ts. A local
 * build without CI env reports commit `dev` — never an invented hash.
 */
export const buildInfo = {
  version: __RADAR_VERSION__,
  buildDate: __RADAR_BUILD_DATE__,
  commit: __RADAR_COMMIT__,
};
