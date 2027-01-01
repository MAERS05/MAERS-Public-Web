/** 观看端的浏览器入口，挂载页面并登记应用 Service Worker。 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { restoreSpotifyPlaybackLogin } from './lib/spotify-playback-auth'
import { registerViewerServiceWorker } from './lib/viewer-service-worker'

restoreSpotifyPlaybackLogin()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

if (window.isSecureContext && 'serviceWorker' in navigator) {
  void registerViewerServiceWorker().catch(() => { /* The viewer can still start on the network. */ })
}
