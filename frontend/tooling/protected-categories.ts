/** 生成加密类别和媒体的发布产物，供观看端解锁后读取。 */

import { constants, createCipheriv, createHash, createPublicKey, publicEncrypt, randomBytes, type Hash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { protectedChunkSize, type CategoryEnvelope, type PasswordKey, type ProtectedAsset, type ViewerProtectionIndex, type WrappedAvAsset } from '../src/lib/category-protection-format.ts'
import { resourceCategoryScopes, type ResourceCategory, type ResourceCategoryIndex, type ResourceCategoryScope } from '../src/lib/resource-categories.ts'
import { cachedMedia, linkCachedChunk, pruneEncryptedDirectories } from './protected-media-cache.ts'

export type PublicationFile = { source: string; size: number; mime: string; seekable?: boolean }
const assetFields = new Set(['thumb', 'src', 'original', 'cover', 'coverImage', 'coverPreview', 'media', 'audioUrl'])

function parse<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function categoryMetadataFiles(root: string) {
  return ['resource-categories.json', 'resource-category-keys.json', 'crypto-keyring.json', 'admin-entry-proof.json']
    .map((name) => path.join(root, 'data', name))
}

export function categoryMetadataVersion(files: string[]) {
  return files.map((file) => existsSync(file) ? String(statSync(file).mtimeMs) + ':' + statSync(file).size : '').join('|')
}

export function protectedMembers(categories: readonly ResourceCategory[]) {
  return new Set(categories.flatMap((category) => category.group ? category.items : []))
}

export function viewerProtectionIndex(
  keyringFile: string, categories: ResourceCategoryIndex, privateMediaBase?: string,
): ViewerProtectionIndex {
  if (!existsSync(keyringFile)) return { groups: {}, categories: [] }
  const keyring = parse<PasswordKey & {
    master_only: true
    groups: Record<string, PasswordKey & { name: string; master_wrap: string }>
    content?: PasswordKey & { wraps: Record<string, string> }
  }>(keyringFile)
  const proofFile = path.join(path.dirname(keyringFile), 'admin-entry-proof.json')
  const proof = existsSync(proofFile) ? parse<{ slot: string; proofHash: string }>(proofFile) : null
  const proofHash = proof && keyring.pw && /^[a-f0-9]{64}$/.test(proof.proofHash)
    && createHash('sha256').update(keyring.pw.wrap).digest('hex') === proof.slot ? proof.proofHash : undefined
  if (keyring.master_only !== true || !keyring.groups || !keyring.pw) throw new Error('密钥环格式无效')
  const address = privateMediaBase
  const media = typeof address === 'string' && URL.canParse(address) ? new URL(address) : null
  const mediaBase = media?.protocol === 'https:' && !media.username && !media.password && !media.search && !media.hash
    ? media.href.replace(/\/$/, '') : undefined
  const protectedCategories = resourceCategoryScopes.flatMap((scope) => (categories[scope] ?? []).flatMap(({ id, group }) =>
    group ? [{ scope, id, group }] : []))
  const wanted = new Set(protectedCategories.map(({ group }) => group))
  const publicSlot = ({ dek_id, pw }: PasswordKey): PasswordKey => ({
    v: 1, dek_id, pw: { salt: pw.salt, iter: pw.iter, wrap: pw.wrap },
  })
  const groups: ViewerProtectionIndex['groups'] = {}
  const masterWraps: Record<string, string> = {}
  const secondaryWraps: Record<string, string> = {}
  for (const id of wanted) {
    const group = keyring.groups[id]
    if (!/^g_[a-f0-9]{32}$/.test(id) || !group?.pw || !group.master_wrap) throw new Error('加密类别所属密码组无效')
    groups[id] = { ...publicSlot(group), name: group.name }
    masterWraps[id] = group.master_wrap
    const wrap = keyring.content?.wraps[id]
    if (typeof wrap === 'string') secondaryWraps[id] = wrap
  }
  return { groups,
    categories: protectedCategories,
    ...(mediaBase ? { mediaBase } : {}),
    ...(keyring.pw ? { master: { key: publicSlot(keyring), wraps: masterWraps, ...(proofHash && { proofHash }) } } : {}),
    ...(keyring.content?.pw && Object.keys(secondaryWraps).length
      ? { secondary: { key: publicSlot(keyring.content), wraps: secondaryWraps } } : {}),
  }
}

export function referencedMedia(values: unknown, files: { has(name: string): boolean }) {
  const names = new Set<string>()
  function visit(value: unknown) {
    if (Array.isArray(value)) {
      value.forEach(visit)
    } else if (value && typeof value === 'object') {
      for (const [field, child] of Object.entries(value)) {
        if (typeof child === 'string' && assetFields.has(field)) {
          const name = [child, 'library/' + child, 'library/media/' + child].find((candidate) => files.has(candidate))
          if (name) names.add(name)
        } else if (child && typeof child === 'object') {
          visit(child)
        }
      }
    }
  }
  visit(values)
  return names
}

type FileEnvelope = { file: PublicationFile; asset: ProtectedAsset; key: Buffer; cache?: string; digest?: string }
type GroupKeys = { dekId: string; publicKey: string; privateKey: string }

function encryptedBytes(content: Buffer, key: Buffer, aad?: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  if (aad) cipher.setAAD(Buffer.from(aad))
  const body = Buffer.concat([cipher.update(content), cipher.final(), cipher.getAuthTag()])
  return { iv, body }
}

function sourceChunk(file: PublicationFile, index: number, descriptor: number) {
  const start = index * protectedChunkSize
  const data = Buffer.allocUnsafe(Math.min(protectedChunkSize, file.size - start))
  if (readSync(descriptor, data, 0, data.length, start) !== data.length) throw new Error('类别内的媒体文件已变化，请重新构建')
  return data
}

function sourceDigest(file: PublicationFile) {
  const descriptor = openSync(file.source, 'r')
  const hash = createHash('sha256')
  try {
    if (fstatSync(descriptor).size !== file.size) throw new Error('类别内的媒体文件已变化，请重新构建')
    for (let offset = 0, index = 0; offset < file.size; offset += protectedChunkSize, index++) {
      hash.update(sourceChunk(file, index, descriptor))
    }
  } finally { closeSync(descriptor) }
  return hash.digest('hex')
}

function sealedChunk(entry: FileEnvelope, index: number, descriptor: number, hash?: Hash) {
  const { asset, key } = entry
  const data = sourceChunk(entry.file, index, descriptor)
  hash?.update(data)
  const { iv, body } = encryptedBytes(data, key, asset.path + ':' + index)
  return Buffer.concat([iv, body])
}

function writeChunks(entry: FileEnvelope, target: string) {
  const descriptor = openSync(entry.file.source, 'r')
  const hash = entry.digest ? createHash('sha256') : undefined
  try {
    if (fstatSync(descriptor).size !== entry.file.size) throw new Error('类别内的媒体文件已变化，请重新构建')
    for (let index = 0; index * protectedChunkSize < entry.file.size; index++) {
      const file = path.join(target, index + '.bin')
      const chunk = sealedChunk(entry, index, descriptor, hash)
      if (existsSync(file)) unlinkSync(file)
      writeFileSync(file, chunk)
    }
  } finally { closeSync(descriptor) }
  if (hash && hash.digest('hex') !== entry.digest) throw new Error('类别内的媒体文件已变化，请重新构建')
}

export function createProtectedExport(
  root: string, namespace: 'photos' | 'library', files: ReadonlyMap<string, PublicationFile>, cacheDirectory?: string,
) {
  const [, vaultPath, keyringPath] = categoryMetadataFiles(root)
  const assetRoot = `category-protected/${namespace}-assets`
  const cache = cacheDirectory ? path.join(cacheDirectory, namespace) : undefined
  const envelopes = new Map<string, CategoryEnvelope>()
  const paths = new Map<string, FileEnvelope>()
  const recipients = new Map<string, Set<string>>()
  const categories = new Map<string, { id: string; group: PasswordKey; wrapped: GroupKeys; category: unknown; data: unknown;
    names: Set<string>; cloudAssets: Record<string, WrappedAvAsset> }>()
  let credentials: { groups?: Record<string, PasswordKey>; content?: PasswordKey & { wraps: Record<string, string> } } | undefined
  let vault: Record<string, GroupKeys> | undefined

  function seal(scope: ResourceCategoryScope, identity: string, groupId: string, category: unknown, data: unknown,
    remote?: (group: PasswordKey) => Record<string, WrappedAvAsset>) {
    if (!/^[a-f0-9]{32}$/.test(identity)) throw new Error('加密类别编号不正确')
    credentials ??= parse<NonNullable<typeof credentials>>(keyringPath)
    vault ??= parse<NonNullable<typeof vault>>(vaultPath)
    const wrapped = vault[groupId]
    const group = credentials.groups?.[groupId]
    if (!wrapped || !group || group.dek_id !== wrapped.dekId || !group.pw) {
      throw new Error('类别密码组材料缺失，请在本机后台重新保存加密设置')
    }
    const names = referencedMedia([category, data], files)
    const cloudAssets = remote?.(group) ?? {}
    for (const name of Object.keys(cloudAssets)) names.delete(name)
    const recipient = JSON.stringify([groupId, group.dek_id, group.pw.wrap, wrapped.publicKey])
    for (const name of names) {
      const groups = recipients.get(name) ?? new Set<string>()
      groups.add(recipient)
      recipients.set(name, groups)
    }
    categories.set(`category-protected/${scope}/${identity}.json`, { id: groupId, group, wrapped, category, data, names, cloudAssets })
  }

  function finish() {
    const media = new Map<string, FileEnvelope>()
    for (const [name, groups] of recipients) {
      const file = files.get(name)!
      const entryFor = (id: string, key: string, directory?: string, digest?: string): FileEnvelope => ({
        file, key: Buffer.from(key, 'base64'), asset: { path: `${assetRoot}/${id}`, key, size: file.size, mime: file.mime },
        cache: directory, digest,
      })
      let entry: FileEnvelope
      if (cache) {
        const digest = sourceDigest(file)
        const fingerprint = createHash('sha256').update(JSON.stringify([1, protectedChunkSize, digest, [...groups].sort()])).digest('hex')
        const result = cachedMedia(cache, fingerprint, file.size, (stage) => {
          const id = randomBytes(16).toString('hex')
          const key = randomBytes(32).toString('base64')
          writeChunks(entryFor(id, key, undefined, digest), stage)
          return { id, key }
        })
        entry = entryFor(result.id, result.key, result.directory, digest)
      } else {
        entry = entryFor(randomBytes(16).toString('hex'), randomBytes(32).toString('base64'))
      }
      media.set(name, entry)
      paths.set(entry.asset.path, entry)
    }
    for (const [reference, { id, group, wrapped, category, data, names, cloudAssets }] of categories) {
      const assets = Object.fromEntries([...names].map((name) => [name, media.get(name)!.asset]))
      const key = randomBytes(32)
      const contentKey = publicEncrypt({
        key: createPublicKey({ key: Buffer.from(wrapped.publicKey, 'base64'), format: 'der', type: 'spki' }),
        padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256',
      }, key).toString('base64')
      const { iv, body } = encryptedBytes(Buffer.from(JSON.stringify({
        category, data, assets, ...(Object.keys(cloudAssets).length ? { cloudAssets } : {}),
      })), key)
      const content = credentials?.content
      const secondary = content?.wraps[id] ? {
        key: { v: 1 as const, dek_id: content.dek_id, pw: content.pw }, wrap: content.wraps[id], groupId: id,
      } : undefined
      envelopes.set(reference, {
        group: { v: 1, dek_id: group.dek_id, pw: group.pw },
        privateKey: wrapped.privateKey, contentKey, ciphertext: 'enc:' + iv.toString('base64') + '.' + body.toString('base64'),
        ...(secondary ? { secondary } : {}),
      })
    }
    categories.clear()
    recipients.clear()
  }

  function serve(request: IncomingMessage, response: ServerResponse, next: () => void) {
    const resource = 'category-protected/' + new URL(request.url || '/', 'http://localhost').pathname.slice(1)
    const envelope = envelopes.get(resource)
    const chunk = /^(.+)\/(0|[1-9][0-9]{0,9})\.bin$/.exec(resource)
    const entry = chunk ? paths.get(chunk[1]) : undefined
    if (!envelope && !entry) { next(); return }
    if (!['GET', 'HEAD'].includes(request.method || '')) { response.statusCode = 405; response.end(); return }
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    if (envelope) {
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(envelope))
      return
    }
    const index = Number(chunk?.[2])
    if (!entry || index * protectedChunkSize >= entry.file.size) { response.statusCode = 404; response.end(); return }
    response.setHeader('Content-Type', 'application/octet-stream')
    if (request.method === 'HEAD') { response.end(); return }
    const descriptor = openSync(entry.file.source, 'r')
    try { response.end(sealedChunk(entry, index, descriptor)) }
    finally { closeSync(descriptor) }
  }

  function write(output: string) {
    const outputRoot = realpathSync(output)
    const directory = path.join(outputRoot, assetRoot)
    if (existsSync(directory) && path.relative(directory, realpathSync(directory))) {
      throw new Error('加密媒体输出目录指向了其他位置')
    }
    for (const entry of paths.values()) {
      const target = path.join(outputRoot, entry.asset.path)
      mkdirSync(target, { recursive: true })
      if (path.relative(target, realpathSync(target))) throw new Error('加密媒体输出目录指向了其他位置')
      if (entry.cache) {
        try {
          for (let index = 0; index * protectedChunkSize < entry.file.size; index++) {
            linkCachedChunk(path.join(entry.cache, index + '.bin'), path.join(target, index + '.bin'))
          }
          continue
        } catch (error) {
          // Another output may have retired a cache entry after this build prepared its index.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      writeChunks(entry, target)
    }
    pruneEncryptedDirectories(directory, new Set([...paths.keys()].map((name) => path.basename(name))), /^[a-f0-9]{32}$/)
    if (cache && existsSync(cache)) {
      const retained = new Set([...paths.values()].flatMap((entry) => entry.cache ? [path.basename(entry.cache)] : []))
      pruneEncryptedDirectories(realpathSync(cache), retained, /^[a-f0-9]{64}$/)
    }
  }

  return { seal, finish, envelopes, serve, write }
}

export function adminCategoryPreview(backend: string, request: IncomingMessage) {
  if (!request.headers.cookie) return Promise.resolve(false)
  return fetch(new URL('/api/private/media/_category-preview', backend), {
    headers: { Cookie: request.headers.cookie }, redirect: 'error', signal: AbortSignal.timeout(4000),
  }).then((response) => response.ok, () => false)
}
