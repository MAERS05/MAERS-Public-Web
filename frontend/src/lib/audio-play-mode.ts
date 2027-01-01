/** 共用音频播放模式的顺序、名称与切换逻辑。 */

export const audioPlayModeOrder = ['sequential', 'repeat-one', 'shuffle'] as const
export type AudioPlayMode = typeof audioPlayModeOrder[number]
export const audioPlayModeLabels: Record<AudioPlayMode, string> = {
  sequential: '顺序播放', 'repeat-one': '单曲循环', shuffle: '随机播放',
}
export function nextAudioPlayMode(mode: AudioPlayMode): AudioPlayMode {
  return audioPlayModeOrder[(audioPlayModeOrder.indexOf(mode) + 1) % audioPlayModeOrder.length]
}
