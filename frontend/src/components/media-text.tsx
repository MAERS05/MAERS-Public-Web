/** 分开展示来源简介和管理后台保存的自定义正文。 */

import { memo } from 'react'
import type { MediaTextFields } from '@/lib/audiovisual'
import { cn } from '@/lib/utils'
import { MarkdownContent } from './markdown-content'

export function SourceDescription({ text, className }: { text?: string; className?: string }) {
  if (!text?.trim()) return null
  return <section className={cn('flex min-w-0 flex-col gap-2', className)}>
    <h3 className="text-sm font-medium">来源简介</h3>
    <p className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground">{text}</p>
  </section>
}

export const MediaTextContent = memo(function MediaTextContent({ customMarkdown, description }: MediaTextFields) {
  const text = customMarkdown?.trim()
  if (!text && !description?.trim()) return null
  return <div className="flex min-w-0 flex-col gap-5">
    {text ? <MarkdownContent>{customMarkdown ?? ''}</MarkdownContent> : null}
    <SourceDescription text={description} />
  </div>
})
