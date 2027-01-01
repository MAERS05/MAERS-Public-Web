/** 复用受保护媒体的构建缓存，按本次发布结果清理过期产物。 */

import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { protectedChunkSize } from '../src/lib/category-protection-format.ts'

type MediaKey = { id: string; key: string }
export type CachedMedia = MediaKey & { directory: string }

function read(directory: string, size: number): CachedMedia | undefined {
  try {
    const value: MediaKey = JSON.parse(readFileSync(path.join(directory, 'asset.json'), 'utf8'))
    if (typeof value?.id !== 'string' || !/^[a-f0-9]{32}$/.test(value.id)
        || typeof value.key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value.key)) return
    for (let offset = 0, index = 0; offset < size; offset += protectedChunkSize, index++) {
      const chunk = statSync(path.join(directory, index + '.bin'))
      if (!chunk.isFile() || chunk.size !== Math.min(protectedChunkSize, size - offset) + 28) return
    }
    return { id: value.id, key: value.key, directory }
  } catch {
    return undefined
  }
}

function removeDirectory(directory: string) {
  try {
    const resolved = realpathSync(directory)
    if (path.relative(directory, resolved)) throw new Error('加密媒体目录指向了其他位置')
    const chunks = readdirSync(resolved, { withFileTypes: true })
    if (chunks.some((entry) => !entry.isFile() || (entry.name !== 'asset.json' && !/^[0-9]+\.bin$/.test(entry.name)))) {
      throw new Error('加密媒体目录包含其他文件')
    }
    for (const chunk of chunks) unlinkSync(path.join(resolved, chunk.name))
    rmdirSync(resolved)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function cachedMedia(
  root: string, fingerprint: string, size: number, create: (stage: string) => MediaKey,
): CachedMedia {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const directory = path.join(realpathSync(root), fingerprint)
  const cached = read(directory, size)
  if (cached) return cached
  if (existsSync(directory)) removeDirectory(directory)

  const stage = mkdtempSync(path.join(realpathSync(root), '.tmp-'))
  try {
    const value = create(stage)
    writeFileSync(path.join(stage, 'asset.json'), JSON.stringify(value), { mode: 0o600 })
    try {
      renameSync(stage, directory)
    } catch (error) {
      const winner = read(directory, size)
      if (winner) return winner
      throw error
    }
    return { ...value, directory }
  } finally {
    if (existsSync(stage)) removeDirectory(stage)
  }
}

export function linkCachedChunk(source: string, target: string) {
  if (existsSync(target)) {
    const from = statSync(source, { bigint: true })
    const to = statSync(target, { bigint: true })
    if (from.ino !== 0n && from.dev === to.dev && from.ino === to.ino) return
    if (from.size === to.size && readFileSync(source).equals(readFileSync(target))) return
    // A published chunk may be a hard link to the previous cache entry.
    unlinkSync(target)
  }
  try {
    linkSync(source, target)
  } catch (error) {
    if (!['EXDEV', 'ENOTSUP', 'EPERM', 'EMLINK'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    copyFileSync(source, target)
  }
}

export function pruneEncryptedDirectories(root: string, retained: ReadonlySet<string>, names: RegExp) {
  if (!existsSync(root)) return
  if (path.relative(root, realpathSync(root))) throw new Error('加密媒体输出目录指向了其他位置')
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && names.test(entry.name) && !retained.has(entry.name)) {
      removeDirectory(path.join(root, entry.name))
    }
  }
}
