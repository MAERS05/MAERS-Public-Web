/** 观看端导航顺序、模块标题和图标的共用配置。 */

import { BookOpenIcon, ClapperboardIcon, Gamepad2Icon, ImageIcon, Music2Icon, VideoIcon } from 'lucide-react'
import { RadioIcon } from '@/components/radio-icon'
import { WebsiteWindowIcon } from '@/components/website-window-icon'
import { workCollections } from './work-collections'

export const workIcons = { videos: ClapperboardIcon, literature: BookOpenIcon, games: Gamepad2Icon }

export const viewerPages = [
  { id: 'album', label: '照片', Icon: ImageIcon },
  { id: 'music', label: '音乐', Icon: Music2Icon },
  { id: 'video', label: '视频', Icon: VideoIcon },
  { id: 'radio', label: '电台', Icon: RadioIcon },
  { id: 'games', label: workCollections.games.label, Icon: workIcons.games },
  { id: 'literature', label: workCollections.literature.label, Icon: workIcons.literature },
  { id: 'videos', label: workCollections.videos.label, Icon: workIcons.videos },
  { id: 'space', label: '网站', Icon: WebsiteWindowIcon },
] as const

export type ViewerSection = (typeof viewerPages)[number]['id']
export type ViewerPage = ViewerSection | 'about'
