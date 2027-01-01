/** 为管理页提供相同的读写接口，由后台入口选择本机 API 或云端草稿。 */

import { createContext, useContext } from 'react'
import { adminImageUrl, adminLibraryAsset, adminRequest, categoryCoverUrl, uploadLocalMedia, uploadPhoto } from './api'

export type CollectionBackend = {
  online: boolean
  passwordGroups?: ReadonlyMap<string, string>
  request: typeof adminRequest
  asset: typeof adminLibraryAsset
  image: typeof adminImageUrl
  cover: typeof categoryCoverUrl
  readIndex: (path: string, signal?: AbortSignal) => Promise<unknown>
  isPrivateResource?: (scope: 'photos' | 'space', id: string) => boolean
  uploadPhoto: typeof uploadPhoto
  uploadLocalMedia: typeof uploadLocalMedia
}

export const localCollectionBackend: CollectionBackend = {
  online: false,
  request: adminRequest,
  asset: adminLibraryAsset,
  image: adminImageUrl,
  cover: categoryCoverUrl,
  uploadPhoto,
  uploadLocalMedia,
  async readIndex(path, signal) {
    const response = await fetch(adminLibraryAsset(path), { signal, cache: 'no-store' })
    if (!response.ok) throw new Error('暂时无法读取资料，请重新加载。')
    return response.json()
  },
}

export const CollectionBackendContext = createContext(localCollectionBackend)

export function useCollectionBackend() {
  return useContext(CollectionBackendContext)
}
