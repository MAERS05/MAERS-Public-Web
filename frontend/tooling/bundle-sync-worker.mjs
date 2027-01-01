/** 将模块化同步 Worker 打包成 Cloudflare 在线编辑器可直接粘贴的单文件。 */

import { fileURLToPath, pathToFileURL } from 'node:url'
import { rolldown } from 'rolldown'

const input = fileURLToPath(new URL('../../_studio/worker/cloudflare-worker-sync.js', import.meta.url))

export async function bundleSyncWorker() {
  const cwd = fileURLToPath(new URL('../..', import.meta.url))
  const bundle = await rolldown({ input, cwd, platform: 'neutral' })
  try {
    const { output } = await bundle.generate({ format: 'es', codeSplitting: false })
    if (output.length !== 1 || output[0].type !== 'chunk') throw new Error('Worker must be a single module')
    return output[0].code
  } finally {
    await bundle.close()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(await bundleSyncWorker())
}
