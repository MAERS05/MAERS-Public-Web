/** 生成原始 HTTPS 图片和同站代理的候选地址，由组件按需切换。 */

const remoteImage = /^https:\/\//i

function isRemote(source: string) {
  if (!remoteImage.test(source)) return false
  try {
    if (typeof location !== 'undefined' && new URL(source).origin === location.origin) return false
  } catch {
    return false
  }
  return true
}

export function imageProxyUrl(source: string) {
  return isRemote(source) ? `${import.meta.env.BASE_URL}img?url=${encodeURIComponent(source)}` : source
}

/** Try the original URL first; only use the same-origin proxy if it fails to load. */
export function proxiedImageSources(...sources: (string | null | undefined)[]) {
  return sources.flatMap((source) => {
    if (!source) return []
    const proxied = imageProxyUrl(source)
    return proxied === source ? [source] : [source, proxied]
  })
}
