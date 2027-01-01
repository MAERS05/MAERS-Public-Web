/** 统一 Markdown 正文的表格、链接与外链图片渲染。 */

import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ProxyImage } from '@/components/proxy-image'

const plugins = [remarkGfm]

export function MarkdownRenderer({ children }: { children: string }) {
  return <Markdown remarkPlugins={plugins} skipHtml components={{
    a: ({ children: label, href }) => <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">{label}</a>,
    img: ({ src, alt, title }) => <ProxyImage src={src} alt={alt || ''} title={title} loading="lazy" decoding="async" />,
    table: ({ children: rows }) => <div className="markdown-table-scroll"><table>{rows}</table></div>,
  }}>{children}</Markdown>
}
