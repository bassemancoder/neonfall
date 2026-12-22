import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@/app/App';
import { AccountLifetime } from '@/app/account/AccountControls';
import { loadLanguage } from '@/app/persistence';
import { setLanguage } from '@/i18n';
import '@/styles/global.css';

setLanguage(loadLanguage());

if (import.meta.env.NEONFALL_E2E_CONTROL && new URLSearchParams(window.location.search).get('testClock') === 'manual') {
  const { E2EDriver } = await import('@/app/testing/e2eDriver');
  window.__neonfallE2E = new E2EDriver();
}

const container = document.getElementById('root');
if (!container) throw new Error('Root container missing');

createRoot(container).render(
  <StrictMode>
    <App />
    <AccountLifetime />
  </StrictMode>,
);
