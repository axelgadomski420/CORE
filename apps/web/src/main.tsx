import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import '@radar/ui/tokens.css';
import { App } from './App.js';
import { swStore } from './pwa.js';

// Service worker updates are user-confirmed (registerType 'prompt'):
// onNeedRefresh only raises the banner state in App; the reload happens
// exclusively from the banner's Refresh button via swStore.applyUpdate().
swStore.updater = registerSW({
  immediate: true,
  onNeedRefresh() {
    swStore.emit({ type: 'need-refresh' });
  },
  onOfflineReady() {
    swStore.emit({ type: 'offline-ready' });
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
