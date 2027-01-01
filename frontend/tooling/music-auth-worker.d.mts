/** 声明账号和音乐播放 Worker 入口所需的绑定类型。 */

export const musicAuthPath: string

export function handleMusicAuth(
  request: Request,
  env: { MUSIC_AUTH_SECRET?: string },
  url?: URL,
): Promise<Response>
