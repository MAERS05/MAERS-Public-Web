/** 仅在显示 Markdown 正文时加载解析器。 */

import { lazy, Suspense } from 'react'

const MarkdownRenderer = lazy(() => import('./markdown-renderer').then(({ MarkdownRenderer }) => ({ default: MarkdownRenderer })))

export function MarkdownContent({ children }: { children: string }) {
  return <div className="markdown-content">
    <Suspense fallback={<span role="status" className="sr-only">正在读取正文…</span>}>
      <MarkdownRenderer>{children}</MarkdownRenderer>
    </Suspense>
  </div>
}
