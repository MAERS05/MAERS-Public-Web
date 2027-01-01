/** 把站名和模块文案传给各观看端页面，避免每页各自请求。 */

import { createContext, useContext } from 'react'
import { defaultSiteName, type SiteSettings, type SiteTextSlot } from './site-settings'
import type { ViewerPage } from './viewer-pages'

export const SiteSettingsContext = createContext<SiteSettings>({ name: defaultSiteName })
export const useSiteName = () => useContext(SiteSettingsContext).name
export const useSiteViewText = (section: ViewerPage, view: SiteTextSlot) => useContext(SiteSettingsContext).viewText?.[section]?.[view]?.trim() || undefined
