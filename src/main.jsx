// 红果短剧：界面入口；版本见 package.json，发行记录见 docs/。
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import './index.css';
import { initializePosterSize } from './theme';

import { initializeLanguage } from './i18n';

initializePosterSize();


let mounted = false;
function mountApp() {
  if (mounted) return;
  mounted = true;
  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

initializeLanguage().catch(() => {}).finally(mountApp);

