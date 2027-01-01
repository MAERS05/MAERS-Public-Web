/** 在资料收录前显示来源可提供的标签建议。 */

import { Badge } from '@/components/ui/badge'

export function SourceTagPreview({ tags, autoTags = true }: { tags: string[]; autoTags?: boolean }) {
  return <section className="admin-source-overview" aria-label="来源标签预览">
    <h4>{autoTags ? '将自动添加的标签' : '来源标签预览'}</h4>
    {tags.length ? <div className="mt-3 flex flex-wrap gap-1.5">
      {tags.map((tag) => <Badge key={tag} variant="secondary" className="h-auto max-w-full wrap-anywhere whitespace-normal">{tag}</Badge>)}
    </div> : <p>来源资料没有可自动添加的标签。</p>}
    {!autoTags ? <p>自动打标签已关闭，保存时不会自动添加这些标签。</p> : null}
  </section>
}
