/** 资源编辑弹窗统一标签页结构和类别归属草稿。 */

import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldTitle } from '@/components/ui/field'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AdminNotice } from './admin-ui'
import type { ResourceCategoryBrowser } from './use-resource-categories'

export function ResourceEditTabs({ name, tags, categories, text }: { name?: ReactNode; tags: ReactNode; categories: ReactNode; text: ReactNode }) {
  return <Tabs defaultValue="tags" className="mt-5">
    <TabsList variant="line" aria-label="资料设置">
      {name ? <TabsTrigger value="name" className="px-3">名称</TabsTrigger> : null}
      <TabsTrigger value="tags" className="px-3">标签</TabsTrigger>
      <TabsTrigger value="categories" className="px-3">类别</TabsTrigger>
      <TabsTrigger value="text" className="px-3">文本</TabsTrigger>
    </TabsList>
    {name ? <TabsContent value="name" keepMounted className="pt-3">{name}</TabsContent> : null}
    <TabsContent value="tags" keepMounted className="pt-3">{tags}</TabsContent>
    <TabsContent value="categories" keepMounted className="pt-3">{categories}</TabsContent>
    <TabsContent value="text" keepMounted className="pt-3">{text}</TabsContent>
  </Tabs>
}

export function CategoryMembershipField({ browser, targetId, selected, onToggle, disabled = false }: {
  browser: ResourceCategoryBrowser; targetId: string | null; selected: ReadonlySet<string>
  onToggle: (categoryId: string, include: boolean) => void; disabled?: boolean
}) {
  return <FieldGroup>
    <Field>
      <FieldTitle>加入类别</FieldTitle>
      {targetId ? <>
        <FieldDescription>勾选后会在保存资料时加入类别；取消勾选会在保存资料时从该类别移出。</FieldDescription>
        {browser.error ? <AdminNotice title="无法读取类别" error>
          <p>{browser.error}</p>
          <Button type="button" variant="outline" size="sm" className="mt-3" onClick={browser.retry}>重试</Button>
        </AdminNotice> : !browser.categories ? <Skeleton className="h-24 rounded-lg" aria-label="正在读取类别" aria-busy="true" />
          : !browser.categories.length ? <p className="admin-help">还没有类别，请先在左侧创建类别。</p>
          : <div className="admin-dialog-scroll max-h-80 rounded-lg border border-border [overflow-anchor:none]" role="group" aria-label="加入类别">
            {browser.categories.map((category) => <label key={category.id} className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted">
              <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={selected.has(category.id)} disabled={disabled}
                onChange={(event) => onToggle(category.id, event.target.checked)} />
              <span className="min-w-0 wrap-anywhere">{category.title}</span>
            </label>)}
          </div>}
      </> : <FieldDescription>保存资料后可加入类别。</FieldDescription>}
    </Field>
  </FieldGroup>
}
