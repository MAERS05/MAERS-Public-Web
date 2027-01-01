/** 发布构建、观看端和 Worker 共用的加密类别索引及媒体格式。 */

import type { ResourceCategoryScope } from './resource-categories.ts'

export type KeySlot = { salt: string; iter: number; wrap: string }
export type PasswordKey = { v: 1; dek_id: string; pw: KeySlot }
export const viewerProtectionFile = 'gallery/protected.json'
export const publishedAdminSessionPath = '/api/admin-entry'
export const privateGalleryPhotoSource = 'private-photo:'

type ViewerGroupAccess = { key: PasswordKey; wraps: Record<string, string> }

export type ViewerProtectionIndex = {
  groups: Record<string, PasswordKey & { name?: string }>
  master?: ViewerGroupAccess & { proofHash?: string }
  secondary?: ViewerGroupAccess
  categories: { scope: ResourceCategoryScope; id: string; group: string }[]
  mediaBase?: string
}

export const protectedChunkSize = 2 * 1024 * 1024

export type ProtectedAsset = {
  path: string
  key: string
  size: number
  mime: string
  url?: string
  token?: string
}

export type WrappedAvAsset = Omit<ProtectedAsset, 'key' | 'url' | 'token'> & { url: string; wrappedKey: string }

export type ProtectedCategoryData<T, C> = {
  category: C
  data: T
  assets: Record<string, ProtectedAsset>
  cloudAssets?: Record<string, WrappedAvAsset>
}

export type CategoryEnvelope = {
  group: PasswordKey
  privateKey: string
  contentKey: string
  ciphertext: string
  secondary?: { key: PasswordKey; wrap: string; groupId: string }
}
