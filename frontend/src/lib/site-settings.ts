/** 定义站名、模块文案及发布索引的读取约定。 */

const viewSections = ['album', 'music', 'radio', 'video', 'videos', 'games', 'literature', 'space', 'about'] as const
const browseViews = ['categories', 'all', 'favorites'] as const
const sectionKeys: ReadonlySet<string> = new Set(viewSections)
const viewKeys: ReadonlySet<string> = new Set([...browseViews, 'subtitle'])

export type BrowseView = typeof browseViews[number]
export type SiteTextSlot = BrowseView | 'subtitle'
export type SiteViewText = Partial<Record<typeof viewSections[number], Partial<Record<SiteTextSlot, string>>>>
export type SiteSettings = { name: string; viewText?: SiteViewText; autoTags?: boolean }

export const defaultSiteName = 'maers'
export const siteNameLimit = 80
export const siteViewTextLimit = 300
export const siteSettingsAsset = 'library/site-settings.json'

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function isSiteSettings(value: unknown): value is SiteSettings {
  if (!record(value) || typeof value.name !== 'string') return false
  const { name, viewText, autoTags } = value
  if (!name || name.trim() !== name || name.length > siteNameLimit || /[\r\n\u2028\u2029]/.test(name)) return false
  if (autoTags !== undefined && typeof autoTags !== 'boolean') return false
  return viewText === undefined || record(viewText) && Object.entries(viewText).every(([section, views]) =>
    sectionKeys.has(section) && record(views) && Object.entries(views).every(([view, text]) => viewKeys.has(view)
      && typeof text === 'string' && text.length <= siteViewTextLimit))
}
