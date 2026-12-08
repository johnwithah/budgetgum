import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';

// Demo build (REACT_APP_DEMO=1): a fake backend in the browser and sample data,
// for showing the app to people without a login or a real bank. Loaded as a
// separate chunk, so the normal build never downloads it.
const DEMO = process.env.REACT_APP_DEMO === '1';

function render(Banner) {
  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>{Banner && <Banner />}<App /></React.StrictMode>
  );
}

if (DEMO) {
  import('./demo').then(({ installDemo, DemoBanner }) => { installDemo(); render(DemoBanner); });
} else {
  render(null);
}

// The service worker (public/sw.js) receives push notifications and caches the
// app shell. Production only — in `npm start` it would cache the dev server.
// Not in the demo: there are no pushes to receive.
if (!DEMO && 'serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
