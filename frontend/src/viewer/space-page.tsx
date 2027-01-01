/** 观看端网站列表及其类别、搜索和收藏状态。 */

import { useDeferredValue, useState } from 'react'
import { ArrowUpRightIcon, createLucideIcon } from 'lucide-react'
import { DotNavigation } from '@/components/dot-navigation'
import { WebsiteIcon } from '@/components/website-icon'
import { WebsiteWindowIcon } from '@/components/website-window-icon'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent } from '@/components/ui/tabs'
import { orderResources, sortResources, type ResourceSort } from '@/lib/resource-order'
import { searchLabels, websiteSearchText } from '@/lib/resource-search'
import { matchesSearch } from '@/lib/search'
import { isSpaceLibraryData, websiteUrl, type SpaceLibraryData, type Website } from '@/lib/space'
import { groupTags, matchesTagRules, orderResourceTags, ruleForTag, tagRuleLabels, toggleTagRule, type TagRuleMode, type TagRules } from '@/lib/tag-categories'
import { useLibrary, useLibraryFavorites } from '@/lib/use-library'
import { useAccessibleLibrary, useLibraryCategories } from '@/lib/use-library-categories'
import { LibraryBrowseToolbar, LibraryCategoryIndex, LibraryViewTabs } from './library-categories'
import { LibraryEmpty, LibraryFavoriteStatus, LibraryFooter, LibraryLoading, LibrarySearch, LibrarySort, PageSubtitle } from './library-ui'
import { TagFilters } from './tag-filters'
import { ViewerHeader } from './viewer-header'

const emptyRules = (): TagRules => ({ all: [], any: [], exclude: [] })
const emptyWebsites: Website[] = []
const BrowserIcon = createLucideIcon('Browser', [
  ['path', { key: 'planet', d: 'M20.4 12.8A8.5 8.5 0 1 1 19.3 7.8' }],
  ['path', { key: 'ring', d: 'M3.9 14.4C2 15.7 1 17 1.4 17.6c.8 1.4 6.1.1 12-2.7S23.4 8.8 22.6 7.4c-.4-.7-1.8-.6-3.7 0' }],
])

const websitesIn = (data: SpaceLibraryData) => data.websites

export function SpacePage() {
  const { data: publicData, error, retry } = useLibrary('library/space.json', isSpaceLibraryData)
  const { favorites, statusFavorites, error: favoriteError, retry: retryFavorites, loading: loadingFavorites } = useLibraryFavorites('space')
  const categoryState = useLibraryCategories<SpaceLibraryData>('space')
  const data = useAccessibleLibrary(publicData, categoryState.unlockedData, websitesIn)
  const { view, setView, showIndex, categoryLabel, category, categoryFilter, emptyCategory, isUncategorized, setCategory } = categoryState
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<ResourceSort>('default')
  const [mode, setMode] = useState<TagRuleMode>('all')
  const [rules, setRules] = useState<TagRules>(emptyRules)
  const query = useDeferredValue(showIndex ? '' : search.trim().toLowerCase())
  const websites = data?.items ?? emptyWebsites
  const scopedWebsites = categoryFilter ? websites.filter(({ id }) => categoryFilter(id)) : websites
  const tagGroups = groupTags(category?.tagCategories ?? data?.tagCategories ?? [],
    scopedWebsites.flatMap(({ tags }) => tags), Boolean(category?.tagCategories))
  const favoriteCount = websites.filter((website) => favorites.has(website.id)).length
  const matches = scopedWebsites.filter((website) => (view !== 'favorites' || favorites.has(website.id))
    && matchesTagRules(website.tags, rules)
    && (!query || matchesSearch(websiteSearchText(website), query)))
  const filtered = sortResources(orderResources(matches, category?.itemOrder), sort, (website) => website.name)

  function clearFilters() {
    setSearch('')
    setRules(emptyRules())
  }

  function changeView(next: string) {
    clearFilters()
    setView(next)
  }

  return <div className="gallery-shell">
    <DotNavigation />
    <ViewerHeader section="space" />
    <main className="gallery-main library-main">
      <section className="gallery-intro">
        <div><h1>我的网站</h1><PageSubtitle section="space" /></div>
        <div className="gallery-totals" aria-live="polite"><WebsiteWindowIcon aria-hidden="true" /><span>{data ? `${categoryLabel} · ${filtered.length} 个网站` : '正在读取网站收藏…'}</span></div>
      </section>
      <Tabs value={view} onValueChange={(value) => changeView(String(value))} className="gallery-workspace">
        <div className="gallery-toolbar">
          <LibraryViewTabs allLabel="全部网站" icon={WebsiteWindowIcon} categoryIcon={BrowserIcon} />
          <LibrarySearch value={search} onChange={setSearch} label={showIndex ? '搜索网站类别' : searchLabels.space} />
        </div>
        {!showIndex ? <LibraryBrowseToolbar section="space" state={categoryState}
          onBack={() => changeView('categories')} onCategoryChange={() => setRules(emptyRules())}>
          <TagFilters groups={tagGroups} rules={rules} mode={mode} onModeChange={setMode} onChange={setRules} disabled={!data} />
          <LibrarySort value={sort} onChange={setSort} label="网站排序" />
        </LibraryBrowseToolbar> : null}
        <TabsContent value={view} key={view}>
          {showIndex ? <LibraryCategoryIndex section="space" state={categoryState} allLabel="全部网站" query={search}
            resources={websites.map(({ id, icon }) => ({ id, cover: icon }))}
            onOpen={(next) => { clearFilters(); categoryState.openCategory(next) }} />
            : error ? <LibraryEmpty section="space" error={error} onReset={retry} />
            : view === 'favorites' && favoriteError ? <LibraryEmpty section="space" error={favoriteError} onReset={retryFavorites} />
            : !data || view === 'favorites' && loadingFavorites ? <LibraryLoading /> : !filtered.length
            ? <LibraryEmpty section="space" emptyCategory={emptyCategory}
              favorites={view === 'favorites' && !favoriteCount} onReset={() => {
                clearFilters()
                if (emptyCategory) setView('categories')
                else if (view === 'favorites') setView('all')
                else if (isUncategorized) setCategory(undefined)
              }} />
            : <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {filtered.map((website) => {
                const url = websiteUrl(website.url)
                if (!url) return null
                const tags = orderResourceTags(website.tags, tagGroups)
                return <article key={website.id} className="relative min-w-0 rounded-2xl border border-border bg-card transition-colors hover:bg-muted/60">
                  <a href={url.href} target="_blank" rel="noopener noreferrer" className="flex min-w-0 gap-3 rounded-2xl p-4 pr-24 text-start outline-offset-2 focus-visible:outline focus-visible:outline-ring">
                    <WebsiteIcon key={website.icon} icon={website.icon} />
                    <div className="min-w-0">
                      <h2 className="font-heading text-lg break-words">{website.name}</h2>
                      <p className="mt-1 truncate text-xs text-muted-foreground">{url.hostname}</p>
                      {website.content ? <p className="mt-2 line-clamp-3 text-sm leading-relaxed break-words text-muted-foreground">{website.content}</p> : null}
                    </div>
                    <span aria-hidden="true" className="absolute right-14 top-3 grid h-11 w-8 place-items-center text-muted-foreground">
                      <ArrowUpRightIcon className="size-3.5"><path d="M5.5 18.5 8.5 15.5" /></ArrowUpRightIcon>
                    </span>
                  </a>
                  <LibraryFavoriteStatus scope="space" id={website.id} saved={statusFavorites.has(website.id)} className="absolute right-3 top-3" />
                  {tags.length ? <div className="flex flex-wrap gap-2 px-4 pb-4" role="group" aria-label={`${website.name}的标签`}>
                    {tags.map((tag) => {
                      const selected = ruleForTag(rules, tag)
                      return <Badge key={tag} variant="filter" render={<button type="button" />}
                        className="data-[filter-active=true]:bg-primary data-[filter-active=true]:text-primary-foreground"
                        data-filter-active={Boolean(selected)} data-excluded={selected === 'exclude'}
                        aria-pressed={selected === mode} aria-label={`${tagRuleLabels[mode]}标签 ${tag}`}
                        onClick={() => setRules((current) => toggleTagRule(current, mode, tag))}>{tag}</Badge>
                    })}
                  </div> : null}
                </article>
              })}
            </div>}
        </TabsContent>
      </Tabs>
      <LibraryFooter label="网站收藏" />
    </main>
  </div>
}
