/** 按观看端可按范围读取的格式打包大体积加密音视频。 */

import { constants, createCipheriv, createHash, createPublicKey, publicEncrypt, randomBytes } from 'node:crypto'
import { open, stat } from 'node:fs/promises'

// 与观看端的加密媒体格式一致。每段为 12 字节 IV、密文和 16 字节认证标签。
const chunkSize = 2 * 1024 * 1024
let input = ''
for await (const part of process.stdin) input += part
const { source, target, identity, recipients } = JSON.parse(input)
const key = randomBytes(32)
const token = randomBytes(32)
const grant = Buffer.concat([key, token])
const wrapped = Object.fromEntries(Object.entries(recipients).map(([group, { dekId, publicKey }]) => {
  const publicKeyDer = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
  const wrappedKey = publicEncrypt({ key: publicKeyDer, padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256' }, grant).toString('base64')
  return [group, { dekId, wrappedKey }]
}))

const { size } = await stat(source)
const assetPath = 'category-protected/library-assets/' + identity
const from = await open(source, 'r')
try {
  const to = await open(target, 'wx')
  try {
    const buffer = Buffer.allocUnsafe(chunkSize)
    for (let offset = 0, index = 0; offset < size; offset += chunkSize, index++) {
      const length = Math.min(chunkSize, size - offset)
      const { bytesRead } = await from.read(buffer, 0, length, offset)
      if (bytesRead !== length) throw new Error('媒体文件在同步时发生变化')
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(assetPath + ':' + index))
      const encrypted = Buffer.concat([iv, cipher.update(buffer.subarray(0, length)), cipher.final(), cipher.getAuthTag()])
      await to.writeFile(encrypted)
    }
  } finally { await to.close() }
} finally { await from.close() }
const tokenHash = createHash('sha256').update(token.toString('hex')).digest('hex')
process.stdout.write(JSON.stringify({ wrapped, tokenHash }))
