/** 八个收藏模块与设置页面的标题、顺序和路由定义。 */

import { CloudIcon, createLucideIcon, KeyRoundIcon, NetworkIcon, RefreshCwIcon, Settings2Icon } from 'lucide-react'
import type { ViewerSection } from '@/lib/viewer-pages'

export const CollectionManagerIcon = createLucideIcon('CollectionManager', [
  ['path', { key: 'back', d: 'm8.8 6 .7-2.4a2 2 0 0 1 2.4-1.4l8.2 2.4a2 2 0 0 1 1.5 2.4l-2.4 9.7a2 2 0 0 1-2.3 1.5l-1.4-.3' }],
  ['path', { key: 'front', d: 'M4.5 6h5.1l5.9 5v8.5a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z' }],
  ['path', { key: 'fold', d: 'M9.6 6v3a2 2 0 0 0 2 2h3.9' }],
])

export const collectionModules = {
  albums: {
    title: '照片管理', work: null,
    description: '管理相册类别、上传照片，编辑图片名称、标签与相册封面。照片按拍摄时间命名（无法识别时用上传时间）',
  },
  music: {
    title: '音乐管理', work: null,
    description: '查找歌曲或上传本地音频，再保存到你的音乐收藏。',
  },
  video: {
    title: '视频管理', work: null,
    description: '粘贴视频链接或上传本地文件，再保存到你的视频收藏。',
  },
  radio: {
    title: '电台管理', work: null,
    description: '查找电台节目或上传本地音频，再保存到你的节目收藏。',
  },
  games: {
    title: '游戏管理', work: 'games',
    description: '查找游戏资料、挑选封面，再保存到你的游戏收藏。',
  },
  literature: {
    title: '书单管理', work: 'literature',
    description: '查找书籍资料、挑选封面，再保存到你的书单。',
  },
  films: {
    title: '影视管理', work: 'videos',
    description: '查找作品资料、挑选封面，再保存到你的影视片单。',
  },
  space: {
    title: '网站管理', work: null,
    description: '输入网址、获取网站信息，再保存到你的网站收藏。',
  },
} as const
export const utilityPages = {
  cloud: { title: '云端同步', Icon: CloudIcon, description: '在本机与云端之间同步收藏资料。' },
  encryption: { title: '加密设置', Icon: KeyRoundIcon, description: null },
  site: { title: '站点设置', Icon: NetworkIcon, description: null },
  settings: { title: '连接配置', Icon: Settings2Icon, description: null },
  cleanup: { title: '清理与备份', Icon: RefreshCwIcon, description: '回收区里的文件会保留到手动清空。' },
}
export const adminPages = { ...collectionModules, ...utilityPages }
export const defaultCollection = 'albums'
export type CollectionPage = keyof typeof collectionModules
export type AdminPage = keyof typeof adminPages
export const collectionRoutes = {
  album: 'albums', music: 'music', video: 'video', radio: 'radio', games: 'games', literature: 'literature', videos: 'films', space: 'space',
} as const satisfies Record<ViewerSection, CollectionPage>
