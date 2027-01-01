/** 维护本次观看会话已解锁的密码组、类别及相册，合并其授权资料。 */

import { createContext, useContext } from 'react'
import { type GalleryAlbum, type GalleryData } from './gallery-types'
import { openLinkedGroup, openPassword, sha256Hex } from './keyring-crypto'
import { privateGalleryPhotoSource, viewerProtectionFile, type ViewerProtectionIndex } from './category-protection-format'
import { unlockCategory } from './protected-category'
import type { ResourceCategory } from './resource-categories'

type ViewerResourceCategory = { category: ResourceCategory; data: unknown }
export type ViewerGroupGrant = { dekId: string; raw: string }
export type ViewerAccess = {
  categories: ReadonlyMap<string, ViewerResourceCategory>
  albums: GalleryData[]
  passwordGroups: ReadonlyMap<string, string>
}
export const emptyViewerAccess: ViewerAccess = { categories: new Map(), albums: [], passwordGroups: new Map() }
export const ViewerAccessContext = createContext<{ access: ViewerAccess; unlock: (password: string) => Promise<void> }>({
  access: emptyViewerAccess,
  unlock: async () => { throw new Error('暂时无法打开加密内容') },
})
export const useViewerAccess = () => useContext(ViewerAccessContext)

export function formatUnlockedGroups(groups: ReadonlyMap<string, string>) {
  return [...groups.values()].sort((a, b) => a.localeCompare(b, 'zh-CN-u-co-pinyin')).join('、')
}

async function privatePhotoUrl(group: string, raw: string, base: string) {
  const token = await sha256Hex('maers-private-access-v1|' + raw)
  const query = new URLSearchParams({ t: token, g: group })
  return (key: unknown) => {
    if (typeof key !== 'string') return undefined
    const parts = key.split('/')
    if (parts.length !== 4 || parts[0] !== 'photos' || !['images', 'thumbnails', 'previews'].includes(parts[1])
        || parts.some((part) => !part || part === '.' || part === '..' || /[\\:]/.test(part))) return undefined
    return base + '/private/' + parts.map(encodeURIComponent).join('/') + '?' + query
  }
}

async function readProtectedGallery(data: GalleryData, group: string, raw: string, base?: string): Promise<GalleryData> {
  if (!data.photos.some(({ src, thumb, original }) =>
    [src, thumb, original].some((source) => source?.startsWith(privateGalleryPhotoSource)))) return data
  if (!base) throw new Error('暂时无法读取私有相册，请检查读图地址')
  const privateUrl = await privatePhotoUrl(group, raw, base)
  const resolve = (source: string) => {
    if (!source.startsWith(privateGalleryPhotoSource)) return source
    const url = privateUrl(source.slice(privateGalleryPhotoSource.length))
    if (!url) throw new Error('私有相册图片地址不正确')
    return url
  }
  const photos = data.photos.map((photo) => ({
    ...photo, src: resolve(photo.src), thumb: resolve(photo.thumb),
    original: photo.original === null ? null : resolve(photo.original),
  }))
  return { ...data, photos }
}

export async function openViewerAccess(password: string, signal: AbortSignal): Promise<ViewerAccess> {
  if (!globalThis.isSecureContext || !crypto.subtle) throw new Error('请通过 HTTPS 或本机地址打开加密内容')
  const response = await fetch(import.meta.env.BASE_URL + viewerProtectionFile, { signal, cache: 'no-store', redirect: 'error' })
  if (!response.ok) throw new Error('暂时无法读取加密内容，请重试')
  const index: ViewerProtectionIndex = await response.json()
  if (!index.groups || !Array.isArray(index.categories)) {
    throw new Error('加密内容索引格式不正确')
  }
  const groups = Object.entries(index.groups)
  if (!groups.length) throw new Error('暂无可查看的加密内容')
  let shared: { raw: string; wraps: Record<string, string> } | undefined
  for (const access of [index.master, index.secondary]) {
    if (!access) continue
    signal.throwIfAborted()
    const raw = await openPassword(access.key, password)
    if (raw) {
      shared = { raw, wraps: access.wraps }
      break
    }
  }
  const byGroup = new Map<string, ViewerGroupGrant>()
  for (const [group, slot] of groups) {
    signal.throwIfAborted()
    const wrap = shared?.wraps[group]
    const raw = shared && wrap ? await openLinkedGroup(group, slot, wrap, shared.raw) : await openPassword(slot, password)
    if (!raw) continue
    byGroup.set(group, { dekId: slot.dek_id, raw })
  }
  if (!byGroup.size) throw new Error('密码错误')
  return readViewerAccess(index, byGroup, signal)
}

export async function readViewerAccess(index: ViewerProtectionIndex, byGroup: ReadonlyMap<string, ViewerGroupGrant>,
  signal: AbortSignal): Promise<ViewerAccess> {
  const passwordGroups = new Map([...byGroup.keys()].map((group) =>
    [group, index.groups[group].name || '密码组']))
  const base = index.mediaBase
  const albums: GalleryData[] = []
  const opened = await Promise.all(
    (index.categories ?? []).flatMap(({ scope, id, group }) => {
      const grant = byGroup.get(group)
      if (!grant) return []
      return [scope === 'photos'
        ? unlockCategory<GalleryData, GalleryAlbum>(scope, id, grant, signal)
          .then(async ({ payload, activate }) => ({ album: await readProtectedGallery(payload.data, group, grant.raw, base), activate }))
        : unlockCategory<unknown, ResourceCategory>(scope, id, grant, signal)
          .then(({ payload: { category, data }, activate }) => ({ key: `${scope}/${id}`, resource: { category, data }, activate }))]
    }))
  signal.throwIfAborted()
  const categories = new Map<string, ViewerResourceCategory>()
  for (const entry of opened) {
    entry.activate()
    if ('album' in entry) albums.push(entry.album)
    else categories.set(entry.key, entry.resource)
  }
  return { albums, categories, passwordGroups }
}
