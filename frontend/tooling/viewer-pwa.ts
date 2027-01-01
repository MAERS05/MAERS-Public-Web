/** 为应用安装清单和后台启动页提供站点名称。 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { defaultSiteName, isSiteSettings } from '../src/lib/site-settings.ts'

const manifestFile = 'manifest.webmanifest'
const background = '#f8f5ef'

export function viewerPwa(root: string): Plugin {
  const settingsFile = join(root, 'data', 'site-settings.json')

  function siteName() {
    try {
      const settings: unknown = JSON.parse(readFileSync(settingsFile, 'utf8'))
      if (isSiteSettings(settings)) return settings.name
    } catch { /* 站点设置尚未生成时使用默认名称。 */ }
    return defaultSiteName
  }

  function manifest() {
    const name = siteName()
    return JSON.stringify({
      id: './',
      name,
      short_name: name,
      lang: 'zh-CN',
      start_url: './#album',
      scope: './',
      display: 'standalone',
      theme_color: background,
      background_color: background,
      icons: [
        { src: 'pwa/icon-192.png?v=2', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: 'pwa/icon-launch-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: 'pwa/icon-maskable-512.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    })
  }

  return {
    name: 'maers-viewer-pwa',
    transformIndexHtml(html) {
      if (!html.includes('__SITE_NAME__')) return
      const name = siteName().replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      return html.replaceAll('__SITE_NAME__', () => name)
    },
    configureServer(server) {
      const manifestPath = server.config.base + manifestFile
      server.middlewares.use((request, response, next) => {
        if ((request.method !== 'GET' && request.method !== 'HEAD')
          || request.url?.split('?', 1)[0] !== manifestPath) return next()
        response.setHeader('Content-Type', 'application/manifest+json; charset=utf-8')
        response.setHeader('Cache-Control', 'no-cache')
        response.end(request.method === 'HEAD' ? undefined : manifest())
      })
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: manifestFile, source: manifest() })
    },
  }
}
