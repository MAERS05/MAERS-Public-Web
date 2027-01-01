/** 读取发布用的 HTTPS 根地址，校验账号信息、查询参数和片段。 */

export function publicHttpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return undefined
  try {
    const url = new URL(value)
    if (!url.username && !url.password && !url.search && !url.hash) return url
  } catch { /* The caller decides how to handle a missing or invalid address. */ }
}
