/** 构建时读取发布地址、索引标签和媒体文件信息的共享工具。 */

import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { imageSize } from 'image-size'
import type { ViteDevServer } from 'vite'
import { publicHttpsUrl } from '../src/lib/public-url.ts'

export const imageMimeTypes: Readonly<Record<string, string>> = {
  '.webp': 'image/webp', '.avif': 'image/avif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.gif': 'image/gif',
}

export const publicationConfigFile = (root: string) => path.join(root, '_studio', 'tools', 'publish_config.json')

function publicationBase(address: unknown, label: string) {
  if (address === undefined || (typeof address === 'string' && !address.trim())) return undefined
  const base = publicHttpsUrl(typeof address === 'string' ? address.trim() : address)
  if (!base) throw new Error(`${label}须为 HTTPS 地址，且不带账号、查询参数或片段`)
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  return base
}

function publicationSettings(file: string) {
  const config: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('发布地址配置格式无效')
  return config as Record<string, unknown>
}

export function readMediaPublicBase(file: string) {
  const settings = publicationSettings(file)
  const configured = publicationBase(process.env.MAERS_MEDIA_PUBLIC_BASE?.trim() || settings.MEDIA_PUBLIC_BASE, '公开图片地址')
  return configured ?? publicationBase(settings.MEDIA_PUBLIC_PHOTO_DEFAULT_BASE, '图片默认发布地址')
}

export function readPrivateMediaBase(file: string) {
  const base = publicationBase(publicationSettings(file).MEDIA_PRIVATE_BASE, '加密资源访问地址')
  if (base && base.pathname !== '/') throw new Error('加密资源访问地址须为 Worker 的 HTTPS 根地址')
  return base
}

export function readAvPublicBases(file: string) {
  const settings = publicationSettings(file)
  return {
    audio: publicationBase(settings.MEDIA_AUDIO_PUBLIC_BASE, '公开音频发布地址'),
    video: publicationBase(settings.MEDIA_VIDEO_PUBLIC_BASE, '公开视频发布地址'),
  }
}

export function publicationObjectKey(value: unknown, privateKeys: ReadonlySet<string>) {
  if (typeof value !== 'string') return undefined
  const key = value.replaceAll('\\', '/')
  if (privateKeys.has(key.toLowerCase()) || key.split('/').some((part) => !part || part.startsWith('.') || part.includes(':') || part.includes('\0'))) {
    return undefined
  }
  return key
}

export function publicationPhotoKey(value: unknown, privateKeys: ReadonlySet<string>) {
  const key = publicationObjectKey(value, privateKeys)
  if (!key) return undefined
  const parts = key.split('/')
  if (parts.length === 4 && parts[0] === 'photos' && ['images', 'previews', 'thumbnails'].includes(parts[1])
    && imageMimeTypes[path.extname(parts[3]).toLowerCase()]) return key
}

export function localPublicationFile(root: string, key?: string) {
  if (!key) return undefined
  const file = path.join(root, key)
  if (existsSync(file) && realpathSync(file).toLowerCase() === file.toLowerCase() && statSync(file).isFile()) return file
}

export function publicObjectUrl(base?: URL, key?: string) {
  return base && key ? new URL(key.split('/').map(encodeURIComponent).join('/'), base).href : undefined
}

export function imageDimension(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function readImageSize(file: string) {
  const header = Buffer.allocUnsafe(4096)
  const descriptor = openSync(file, 'r')
  let length: number
  try {
    length = readSync(descriptor, header, 0, header.length, 0)
  } finally {
    closeSync(descriptor)
  }
  try {
    return imageSize(header.subarray(0, length))
  } catch {
    return imageSize(readFileSync(file))
  }
}

const pendingRefreshes = new WeakMap<ViteDevServer, Set<string>>()

export function notifyPublicDataChanged(server: ViteDevServer, event = 'maers:public-data-changed') {
  const pending = pendingRefreshes.get(server) ?? new Set<string>()
  if (pending.has(event)) return
  pending.add(event)
  pendingRefreshes.set(server, pending)
  queueMicrotask(() => {
    pending.delete(event)
    if (!pending.size) pendingRefreshes.delete(server)
    server.ws.send({ type: 'custom', event, data: {} })
  })
}
