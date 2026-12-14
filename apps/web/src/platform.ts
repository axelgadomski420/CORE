/**
 * Platform detection for honest PWA behaviour (DESIGN_SYSTEM §7).
 * Pure functions over an injectable environment so they are unit-testable
 * and never promise capabilities a platform does not have:
 *  - iOS Safari has no `beforeinstallprompt`; installation is manual
 *    (Share -> Add to Home Screen) and Web Push works only for the
 *    Home Screen web app (iOS 16.4+), after a user gesture.
 *  - Manifest shortcuts are not supported by iOS Safari.
 */
export interface PlatformEnv {
  userAgent: string;
  standalone: boolean; // matchMedia('(display-mode: standalone)') or navigator.standalone
  maxTouchPoints?: number;
}

export function browserEnv(): PlatformEnv {
  const nav = navigator as Navigator & { standalone?: boolean };
  return {
    userAgent: nav.userAgent,
    standalone: window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true,
    maxTouchPoints: nav.maxTouchPoints,
  };
}

export function isIOS(env: PlatformEnv): boolean {
  if (/iPad|iPhone|iPod/.test(env.userAgent)) return true;
  // iPadOS 13+ reports a macOS user agent; touch points give it away.
  return env.userAgent.includes('Macintosh') && (env.maxTouchPoints ?? 0) > 1;
}

export function isStandalone(env: PlatformEnv): boolean {
  return env.standalone;
}

/** iOS without standalone: show the manual Home Screen instruction. */
export function needsHomeScreenInstall(env: PlatformEnv): boolean {
  return isIOS(env) && !env.standalone;
}

/** Web Push can be offered at all (still needs permission + VAPID config). */
export function pushSupported(win: Window = window): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in win && 'Notification' in win;
}

/**
 * On iOS, push additionally requires the Home Screen web app: in a Safari
 * tab the Push API is unavailable, which `pushSupported` already reflects
 * on current iOS — but the settings UI explains the requirement explicitly
 * when the app is not installed yet.
 */
export function pushBlockedByIosInstall(env: PlatformEnv): boolean {
  return isIOS(env) && !env.standalone;
}
