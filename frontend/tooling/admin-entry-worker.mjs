/** 签发和校验线上后台的会话 Cookie，使用当前发布的入口校验资料。 */

import { readCookie, seal, sealingKey, unseal } from './music-auth-worker.mjs'
import { viewerProtectionFile } from '../src/lib/category-protection-format.ts'
import { sha256Hex } from '../src/lib/keyring-crypto.ts'

const sessionName = '__Host-maers-admin-entry'
const lifetime = 86_400
const digest = /^[0-9a-f]{64}$/

function reply(authorized, status = 200, value) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store' })
  if (value !== undefined) {
    headers.set('Set-Cookie', `${sessionName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${value ? lifetime : 0}`)
  }
  return Response.json({ authorized }, { status, headers })
}

export async function handleAdminEntry(request, env, url) {
  const method = request.method
  if (url.protocol !== 'https:' || (method !== 'GET' && request.headers.get('Origin') !== url.origin)) return reply(false, 403)
  if (method === 'DELETE') return reply(false, 200, '')
  if (method !== 'GET' && method !== 'POST') return reply(false, 405)

  const cookie = readCookie(request, sessionName)
  const proof = request.headers.get('X-MAERS-Admin-Proof')
  if (method === 'GET' && !cookie) return reply(false)
  if (method === 'POST' && !digest.test(proof ?? '')) return reply(false, 401)
  const secret = env.MUSIC_AUTH_SECRET
  if (typeof secret !== 'string' || secret.length < 32 || !env.ASSETS) return reply(false, 503)

  const index = await env.ASSETS.fetch(new URL('/' + viewerProtectionFile, url))
  const proofHash = index.ok ? (await index.json().catch(() => null))?.master?.proofHash : undefined
  if (typeof proofHash !== 'string' || !digest.test(proofHash)) return reply(false, 503)
  const key = await sealingKey('maers-admin-entry-v1|' + secret)
  const purpose = 'maers-admin-entry-v1|' + url.origin
  if (method === 'GET') return reply((await unseal(key, purpose, cookie))?.proofHash === proofHash)
  if (await sha256Hex(proof) !== proofHash) return reply(false, 401)
  const value = await seal(key, purpose, { proofHash, expiresAt: Date.now() + lifetime * 1000 })
  return reply(true, 200, value)
}
