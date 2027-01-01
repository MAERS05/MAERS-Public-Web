/** 限于已收录曲目解析线上歌词，并统一返回歌词行时间。 */

export const musicLyricsPath = '/api/library/musicdl/lyrics'

const lyricId = /^(?:netease:[1-9][0-9]{0,19}|qq:[A-Za-z0-9]{1,30})$/
const lrcTime = /\[([0-9]{1,3}):([0-5][0-9])(?:[.:]([0-9]{1,3}))?\]/g
const lrcMetadata = /^(?:\[[A-Za-z]+:[^\]]*\]\s*)+$/
const namedEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })

function lyricLines(value) {
  if (typeof value !== 'string' || !value) return []
  const lrc = value.replace(/^\uFEFF/, '').replace(/&(#x[\da-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
    if (!entity.startsWith('#')) return namedEntities[entity.toLowerCase()]
    const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1))
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : match
  })
  const offset = Number(/^[ \t]*\[offset:[ \t]*([+-]?[0-9]{1,9})[ \t]*\][ \t]*\r?$/im.exec(lrc)?.[1] ?? 0)
  const timed = [], plain = []
  for (const line of lrc.split(/\r\n?|\n/)) {
    const text = line.trim()
    if (!text || lrcMetadata.test(text)) continue
    const stamps = [...text.matchAll(lrcTime)]
    if (!stamps.length) {
      plain.push({ time: null, text })
      continue
    }
    const words = text.replace(lrcTime, '').trim()
    for (const [, minutes, seconds, fraction = ''] of stamps) {
      const ms = (Number(minutes) * 60 + Number(seconds)) * 1000 + Number(fraction.padEnd(3, '0'))
      timed.push({ time: Math.max(0, ms - offset) / 1000, text: words })
    }
  }
  return timed.some(line => line.text) ? timed.sort((left, right) => left.time - right.time) : plain
}

async function readLyricJson(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Lyrics source unavailable')
  }
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let size = 0, text = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 512 * 1024) throw new Error('Lyrics response too large')
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function sourceLyrics(source, id) {
  const netease = source === 'netease'
  const referer = netease ? 'https://music.163.com/' : 'https://y.qq.com/portal/player.html'
  const url = new URL(netease ? 'https://music.163.com/api/song/lyric' : 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg')
  url.search = new URLSearchParams(netease ? { id, lv: '1' } : {
    songmid: id, g_tk: '5381', loginUin: '0', hostUin: '0', format: 'json', inCharset: 'utf8', outCharset: 'utf-8', platform: 'yqq',
  }).toString()
  const result = await readLyricJson(await fetch(url, {
    headers: { Referer: referer, 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(8000), redirect: 'manual',
  }))
  if (netease) {
    if (result?.code !== undefined && result.code !== 200) throw new Error('Lyrics source rejected the request')
    return result?.lrc?.lyric
  }
  if (result?.code !== undefined && result.code !== 0) throw new Error('Lyrics source rejected the request')
  return typeof result?.lyric === 'string' ? new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(result.lyric), byte => byte.charCodeAt(0))) : ''
}

export async function handleMusicLyrics(request, url, env) {
  if (request.method !== 'GET') return json({ error: '请使用 GET 请求歌词' }, 405)
  const id = url.searchParams.get('id') ?? ''
  if (url.searchParams.getAll('id').length !== 1 || !lyricId.test(id)) return json({ error: '单曲编号不正确' }, 400)
  try {
    const index = await env.ASSETS.fetch(new URL('/library/musicdl-tracks.json', url))
    if (!index.ok) throw new Error('Published track index unavailable')
    const data = await index.json()
    if (!Array.isArray(data.tracks)) throw new Error('Published track index unavailable')
    if (!data.tracks.some(track => track?.id === id)) return json({ error: '单曲未收录' }, 404)
    return json({ lines: lyricLines(await sourceLyrics(...id.split(':'))) })
  } catch {
    return json({ error: '暂时无法读取歌词' }, 502)
  }
}
