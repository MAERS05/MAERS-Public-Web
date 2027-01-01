/** 构建观看端与后台，并在本机和线上提供同一套发布索引入口。 */

import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { parseEnv } from 'node:util'
import json5 from 'json5'
import { rolldown } from 'rolldown'
import type { Plugin as PostCssPlugin } from 'postcss'
import { defineConfig, type Plugin } from 'vite'
import { bundleSyncWorker } from './tooling/bundle-sync-worker.mjs'
import { gallerySource } from './tooling/gallery-source.ts'
import { handleImageProxy } from './tooling/image-proxy-worker.mjs'
import { librarySource } from './tooling/library-source.ts'
import { handleMusicAuth, musicAuthPath } from './tooling/music-auth-worker.mjs'
import { studioLifecycle } from './tooling/studio-lifecycle.ts'
import { viewerPwa } from './tooling/viewer-pwa.ts'

const frontendDirectory = fileURLToPath(new URL('.', import.meta.url))
const projectDirectory = fileURLToPath(new URL('..', import.meta.url))
const dataRoot = process.env.MAERS_DATA_ROOT || projectDirectory
const backendTarget = process.env.MAERS_BACKEND_URL || 'http://127.0.0.1:8001'
const protectedMediaCache = fileURLToPath(new URL('../_studio/.local/protected-media-cache', import.meta.url))
const backendProxy = { '/api': { target: backendTarget, changeOrigin: true }, '/upload': { target: backendTarget, changeOrigin: true } }

// 保留完整字库的 WOFF2 子集，移除同一字形的 WOFF 回退文件。
const modernFonts: PostCssPlugin = {
  postcssPlugin: 'maers-woff2-fonts',
  AtRule: {
    'font-face': (rule) => {
      rule.walkDecls('src', (declaration) => {
        if (declaration.value.includes('.woff2')) {
          declaration.value = declaration.value.replace(/,\s*url\([^)]*\.woff['"]?\)\s*format\(['"]?woff['"]?\)/gi, '')
        }
      })
    },
  },
}

const viewerWorker: Plugin = {
  name: 'maers-viewer-worker',
  configureServer(server) {
    // 本机指南与线上下载使用相同的完整同步 Worker。
    server.middlewares.use('/cloudflare-worker-sync.js', async (_request, response, next) => {
      try {
        response.setHeader('Content-Type', 'text/javascript; charset=utf-8')
        response.setHeader('Content-Disposition', 'attachment; filename="cloudflare-worker-sync.js"')
        response.end(await bundleSyncWorker())
      } catch (error) {
        next(error)
      }
    })
    const env: { MUSIC_AUTH_SECRET?: string } = {}
    try {
      env.MUSIC_AUTH_SECRET = parseEnv(readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8')).MUSIC_AUTH_SECRET
    } catch { /* The auth handler reports a missing local secret. */ }

    // 开发环境以同一路径转接 Worker 处理器，复用图片代理与账号会话行为。
    server.middlewares.use(async (incoming, outgoing, next) => {
      const pathname = new URL(incoming.url ?? '/', 'http://localhost').pathname
      const imageRoute = pathname === '/img'
      if (!imageRoute && !incoming.url?.startsWith(musicAuthPath)) return next()

      const host = incoming.headers.host ?? ''
      if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) {
        outgoing.writeHead(403).end()
        return
      }

      try {
        const headers = new Headers()
        for (const name of imageRoute ? ['accept', 'sec-fetch-site'] : ['origin', 'cookie', 'x-music-login-flow']) {
          const value = incoming.headers[name]
          if (typeof value === 'string') headers.set(name, value)
        }
        const request = new Request(new URL(incoming.url ?? '/', `http://${host}`), { method: incoming.method, headers })
        const response = imageRoute ? await handleImageProxy(request, {}) : await handleMusicAuth(request, env)
        const body = Buffer.from(await response.arrayBuffer())
        outgoing.statusCode = response.status
        response.headers.forEach((value, name) => {
          if (name !== 'set-cookie') outgoing.setHeader(name, value)
        })
        const cookies = response.headers.getSetCookie()
        if (cookies.length) outgoing.setHeader('Set-Cookie', cookies)
        outgoing.end(body)
      } catch (error) {
        next(error)
      }
    })
  },
  async generateBundle() {
    // Pages 路由从 Workers 配置衍生，两个发布入口使用同一份路径列表。
    const { assets } = json5.parse<{ assets: { run_worker_first: boolean | string[] } }>(
      readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'))
    const patterns = Array.isArray(assets.run_worker_first) ? assets.run_worker_first : ['/*']
    const routes = {
      version: 1,
      include: patterns.filter(pattern => !pattern.startsWith('!')),
      exclude: patterns.filter(pattern => pattern.startsWith('!')).map(pattern => pattern.slice(1)),
    }
    const bundle = await rolldown({
      input: fileURLToPath(new URL('./tooling/viewer-worker.mjs', import.meta.url)),
      platform: 'node',
    })
    const worker = await bundle.generate({ format: 'es', codeSplitting: false, minify: true })
      .finally(() => bundle.close())
    const files = {
      '_worker.js': worker.output[0].code,
      'cloudflare-worker-sync.js': await bundleSyncWorker(),
      '_routes.json': JSON.stringify(routes),
      '.assetsignore': '_worker.js\n_routes.json\n',
    }
    for (const [fileName, source] of Object.entries(files)) this.emitFile({ type: 'asset', fileName, source })
  },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), gallerySource(dataRoot, backendTarget, protectedMediaCache),
    librarySource(dataRoot, backendTarget, protectedMediaCache), viewerPwa(dataRoot), viewerWorker,
    process.env.MAERS_CLOSE_WITH_PAGES === '1' && studioLifecycle(projectDirectory, backendTarget)],
  css: { postcss: { plugins: [modernFonts] } },
  build: {
    rolldownOptions: {
      input: {
        viewer: fileURLToPath(new URL('./index.html', import.meta.url)),
        admin: fileURLToPath(new URL('./admin.html', import.meta.url)),
      },
      output: {
        // 拼音字典单独缓存，观看端和管理后台复用同一个搜索依赖。
        codeSplitting: { groups: [{ name: 'search-pinyin', test: /[\\/]node_modules[\\/]pinyin-pro[\\/]/ }] },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    fs: {
      deny: ['.env', '.env.*', '.dev.vars', '.dev.vars.*', '*.{crt,pem}', '**/.git/**', '**/.local/**',
        ...['data', 'photos', 'markdown', 'audio', 'audios', 'video', 'videos'].map((folder) =>
          dataRoot.replaceAll('\\', '/').replace(/\/$/, '') + '/' + folder + '/**'),
        frontendDirectory.replaceAll('\\', '/').replace(/\/$/, '') + '/dist/**'],
    },
    headers: {
      'X-MAERS-Frontend': encodeURIComponent(frontendDirectory),
    },
    proxy: backendProxy,
  },
  preview: { host: '127.0.0.1', proxy: backendProxy },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
})
