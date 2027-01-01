/** 声明线上歌词处理器及其已发布静态资源绑定。 */

export const musicLyricsPath: string

export function handleMusicLyrics(
  request: Request,
  url: URL,
  env: { ASSETS: { fetch(url: URL): Promise<Response> } },
): Promise<Response>
