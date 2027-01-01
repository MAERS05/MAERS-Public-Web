/** 线上站点 Worker 的请求分发，组合账号、歌词、电台、同步和静态资源服务。 */

import { handleMusicAuth, musicAuthPath } from './music-auth-worker.mjs'
import { handleMusicLyrics, musicLyricsPath } from './music-lyrics-worker.mjs'
import { handleAdminEntry } from './admin-entry-worker.mjs'
import { publishedAdminSessionPath } from '../src/lib/category-protection-format.ts'
import { handleImageProxy } from './image-proxy-worker.mjs'
import { handleRadioPlayback, radioPlaybackPath } from './radio-playback-worker.mjs'
import draftRelay from '../../_studio/worker/cloudflare-worker-sync.js'

const relayRoutes = new Set(['/api/ping', '/api/pull', '/api/ack'])
const relayPrefixes = ['/api/drafts/', '/private/', '/av/']

export default {
  fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === publishedAdminSessionPath) return handleAdminEntry(request, env, url)
    if (url.pathname.startsWith(musicAuthPath)) return handleMusicAuth(request, env, url)
    if (url.pathname === musicLyricsPath) return handleMusicLyrics(request, url, env)
    if (url.pathname === radioPlaybackPath) return handleRadioPlayback(request, url, env)
    if (relayRoutes.has(url.pathname) || relayPrefixes.some((prefix) => url.pathname.startsWith(prefix))
      || (env.PUBLIC_MEDIA_READS === 'true' && url.pathname.startsWith('/photos/'))) {
      return draftRelay.fetch(request, env)
    }
    return handleImageProxy(request, env)
  },
}
