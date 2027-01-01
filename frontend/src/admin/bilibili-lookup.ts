/** 通过浏览器查询 B 站公开资料，并统一链接输入和结果格式。 */

import { bilibiliCoverUrl, bilibiliVideoId } from '@/lib/audiovisual'

type BilibiliDetails = {
  title: string
  cover: string
  duration: number | null
  description?: string
  author?: string
}

const metadataEndpoint = 'https://api.bilibili.com/x/web-interface/view'
const lookupError = '哔哩哔哩暂时未返回资料。'

export function lookupBilibiliInBrowser(bvid: string): Promise<BilibiliDetails> {
  if (bilibiliVideoId(bvid) !== bvid) return Promise.reject(new Error('请填写有效的哔哩哔哩 BV 号。'))

  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.setAttribute('credentialless', '')
    frame.referrerPolicy = 'no-referrer'

    const nonce = crypto.randomUUID().replaceAll('-', '')
    const query = new URL(metadataEndpoint)
    query.search = new URLSearchParams({ bvid, jsonp: 'jsonp', callback: 'maersBilibiliMetadata' }).toString()
    // The public script runs in an opaque origin, away from the admin session and sync key.
    frame.srcdoc = `<!doctype html>
      <meta charset="utf-8">
      <meta name="referrer" content="no-referrer">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${metadataEndpoint}; base-uri 'none'; form-action 'none'">
      <script nonce="${nonce}">
        const send = (value) => parent.postMessage(value, ${JSON.stringify(location.origin)});
        const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
        window.maersBilibiliMetadata = (response) => {
          const row = response?.data;
          if (response?.code !== 0 || row?.bvid !== ${JSON.stringify(bvid)}) {
            send(null);
            return;
          }
          send({
            bvid: row.bvid, title: text(row.title, 500), cover: text(row.pic, 2048),
            duration: typeof row.duration === 'number' ? row.duration : null,
            description: text(row.desc, 20000),
            author: text(row.owner?.name, 64),
          });
        };
        const script = document.createElement('script');
        script.src = ${JSON.stringify(query.href)};
        script.referrerPolicy = 'no-referrer';
        script.onerror = () => send(null);
        document.head.append(script);
      </script>`

    function cleanup() {
      window.clearTimeout(timeout)
      window.removeEventListener('message', receive)
      frame.remove()
    }

    function receive(event: MessageEvent) {
      if (event.source !== frame.contentWindow || event.origin !== 'null') return
      cleanup()
      const row = event.data as { bvid?: unknown; title?: unknown; cover?: unknown; duration?: unknown; description?: unknown; author?: unknown } | null
      const title = typeof row?.title === 'string' ? row.title.trim().slice(0, 500) : ''
      if (row?.bvid !== bvid || !title) {
        reject(new Error(lookupError))
        return
      }
      const duration = typeof row.duration === 'number' && Number.isInteger(row.duration) && row.duration > 0 ? row.duration : null
      const description = typeof row.description === 'string' ? row.description.trim().slice(0, 20000) : ''
      const author = typeof row.author === 'string' ? row.author.trim().slice(0, 64) : ''
      resolve({ title, cover: bilibiliCoverUrl(row.cover) ?? '', duration, ...(description && { description }), ...(author && { author }) })
    }

    const timeout = window.setTimeout(() => {
      cleanup()
      reject(new Error(lookupError))
    }, 8000)
    window.addEventListener('message', receive)
    document.body.append(frame)
  })
}
