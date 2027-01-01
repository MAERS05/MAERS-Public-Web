/** Markdown 编辑、预览和媒体简介的共用编辑组件。 */

import { useDeferredValue, useId, useRef, type ChangeEvent, type ComponentProps, type KeyboardEvent } from 'react'
import { BoldIcon, EraserIcon, ImageIcon, ItalicIcon, LinkIcon, ListIcon, ListOrderedIcon, QuoteIcon } from 'lucide-react'
import { MarkdownContent } from '@/components/markdown-content'
import { SourceDescription } from '@/components/media-text'
import { Button } from '@/components/ui/button'
import { Field, FieldTitle } from '@/components/ui/field'
import { Popover, PopoverClose, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

type MarkdownEditorProps = Pick<ComponentProps<typeof Textarea>, 'aria-labelledby' | 'disabled' | 'maxLength' | 'onChange' | 'onKeyDown' | 'placeholder'> & {
  id: string
  value: string
  className?: string
}

const tools = [
  { label: '粗体', title: '粗体（Ctrl+B）', Icon: BoldIcon, command: 'bold' },
  { label: '斜体', title: '斜体（Ctrl+I）', Icon: ItalicIcon, command: 'italic' },
  { label: '引用', title: '引用', Icon: QuoteIcon, command: 'quote' },
  { label: '无序列表', title: '无序列表', Icon: ListIcon, command: 'bullet-list' },
  { label: '有序列表', title: '有序列表', Icon: ListOrderedIcon, command: 'ordered-list' },
  { label: '链接', title: '链接（Ctrl+K）', Icon: LinkIcon, command: 'link' },
  { label: '图片', title: '图片', Icon: ImageIcon, command: 'image' },
] as const

const clearTools = [
  { label: '清除标题', command: 'clear-heading' },
  { label: '清除列表', command: 'clear-list' },
  { label: '清除全部格式', command: 'clear-all' },
] as const

type FormatCommand = (typeof tools)[number]['command'] | (typeof clearTools)[number]['command']

function HeadingGlyph() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true">
    <path d="M5 4v16M19 4v16M5 12h14" />
  </svg>
}

export function MarkdownEditor({ value, className, ...inputProps }: MarkdownEditorProps) {
  const preview = useDeferredValue(value)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const selectionRef = useRef<{ start: number; end: number } | null>(null)
  const { disabled, onKeyDown, ...textareaProps } = inputProps

  function rememberSelection() {
    const input = inputRef.current
    if (input && document.activeElement === input) {
      selectionRef.current = { start: input.selectionStart, end: input.selectionEnd }
    }
  }

  function currentSelection() {
    const input = inputRef.current
    if (input && document.activeElement === input) return { start: input.selectionStart, end: input.selectionEnd }
    const remembered = selectionRef.current
    if (remembered) return {
      start: Math.min(remembered.start, value.length),
      end: Math.min(remembered.end, value.length),
    }
    return { start: value.length, end: value.length }
  }

  function updateText(next: string, start: number, end = start) {
    if (!textareaProps.onChange) return
    selectionRef.current = { start, end }
    textareaProps.onChange({ target: { value: next } } as unknown as ChangeEvent<HTMLTextAreaElement>)
    requestAnimationFrame(() => {
      const input = inputRef.current
      if (!input) return
      input.focus()
      input.setSelectionRange(start, end)
    })
  }

  function selectedLines() {
    const { start, end } = currentSelection()
    const lineStart = value.lastIndexOf('\n', start - 1) + 1
    const breakIndex = value.indexOf('\n', end)
    const lineEnd = breakIndex === -1 ? value.length : breakIndex
    return { start, end, lineStart, lineEnd, lines: value.slice(lineStart, lineEnd).split('\n') }
  }

  function updateSelectedLines(lineStart: number, lineEnd: number, next: string[], collapsed: boolean) {
    const block = next.join('\n')
    updateText(value.slice(0, lineStart) + block + value.slice(lineEnd),
      collapsed ? lineStart + block.length : lineStart, lineStart + block.length)
  }

  function wrapSelection(marker: string) {
    const { start, end } = currentSelection()
    const selected = value.slice(start, end)
    const before = value.slice(0, start)
    const after = value.slice(end)
    let beforeRun = 0
    let afterRun = 0
    if (marker.length === 1) {
      while (before[before.length - 1 - beforeRun] === marker) beforeRun += 1
      while (after[afterRun] === marker) afterRun += 1
    }
    const wrapped = marker.length === 1
      ? beforeRun % 2 === 1 && afterRun % 2 === 1
      : before.endsWith(marker) && after.startsWith(marker)
    if (wrapped) {
      updateText(before.slice(0, -marker.length) + selected + after.slice(marker.length),
        start - marker.length, end - marker.length)
      return
    }
    if (selected) {
      updateText(before + marker + selected + marker + after, start + marker.length, end + marker.length)
      return
    }
    updateText(before + marker + marker + after, start + marker.length, start + marker.length)
  }

  function toggleLinePrefix(prefix: string) {
    const { start, end, lineStart, lineEnd, lines } = selectedLines()
    const nonEmpty = lines.filter((line) => line.trim())
    const allPrefixed = nonEmpty.length > 0 && nonEmpty.every((line) => line.startsWith(prefix))
    const next = lines.map((line) => {
      if (allPrefixed) return line.startsWith(prefix) ? line.slice(prefix.length) : line
      if (!line.trim() && nonEmpty.length) return line
      return prefix + line
    })
    updateSelectedLines(lineStart, lineEnd, next, start === end)
  }

  function setHeading(level: number) {
    const { start, end, lineStart, lineEnd, lines } = selectedLines()
    const nonEmpty = lines.filter((line) => line.trim())
    const heading = /^#{1,6}\s+/
    const next = lines.map((line) => {
      if (!line.trim() && nonEmpty.length) return line
      const body = line.replace(heading, '')
      return level ? `${'#'.repeat(level)} ${body}` : body
    })
    updateSelectedLines(lineStart, lineEnd, next, start === end)
  }

  function clearLines(transform: (line: string) => string) {
    const { start, end, lineStart, lineEnd, lines } = selectedLines()
    updateSelectedLines(lineStart, lineEnd, lines.map(transform), start === end)
  }

  function clearHeading() {
    clearLines((line) => line.replace(/^#{1,6}\s+/, ''))
  }

  function clearList() {
    clearLines((line) => line.replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s*)?/, ''))
  }

  function clearAllFormat() {
    clearLines((line) => {
      let body = line.replace(/^\s*(?:>\s*)+/, '')
      body = body.replace(/^#{1,6}\s+/, '')
      body = body.replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s*)?/, '')
      return body.replace(/\*/g, '').replace(/~~/g, '').replace(/`/g, '')
    })
  }

  function previousOrderedNumber(lineStart: number) {
    let end = lineStart - 1
    while (end >= 0) {
      const start = end === 0 ? 0 : value.lastIndexOf('\n', end - 1) + 1
      const line = value.slice(start, end)
      if (line.trim()) return Number(/^\s*(\d+)\.\s/.exec(line)?.[1]) || null
      end = start - 1
    }
    return null
  }

  function toggleOrderedList() {
    const { start, end, lineStart, lineEnd, lines } = selectedLines()
    const nonEmpty = lines.filter((line) => line.trim())
    const numbered = /^\s*(\d+)\.\s/
    const allNumbered = nonEmpty.length > 0 && nonEmpty.every((line) => numbered.test(line))
    const existing = nonEmpty.map((line) => numbered.exec(line)).find(Boolean)
    const previous = previousOrderedNumber(lineStart)
    let number = existing ? Number(existing[1]) : (previous ? previous + 1 : 1)
    const next = lines.map((line) => {
      if (allNumbered) return line.replace(numbered, '')
      if (!line.trim() && nonEmpty.length) return line
      const item = line.replace(numbered, '')
      const numberedLine = `${number}. ${item}`
      number += 1
      return numberedLine
    })
    updateSelectedLines(lineStart, lineEnd, next, start === end)
  }

  function insertLink() {
    const { start, end } = currentSelection()
    const label = value.slice(start, end)
    const url = 'https://'
    const before = value.slice(0, start)
    const after = value.slice(end)
    const urlStart = start + label.length + 3
    updateText(`${before}[${label}](${url})${after}`, urlStart, urlStart + url.length)
  }

  function insertImage() {
    const { start, end } = currentSelection()
    const alt = value.slice(start, end)
    const url = 'https://'
    const before = value.slice(0, start)
    const after = value.slice(end)
    const urlStart = start + alt.length + 4
    updateText(`${before}![${alt}](${url})${after}`, urlStart, urlStart + url.length)
  }

  function continueFrom(lineStart: number, cursor: number, marker: string, nextMarker: string) {
    const content = value.slice(lineStart + marker.length, cursor)
    if (!content.trim()) {
      updateText(value.slice(0, lineStart) + value.slice(cursor), lineStart)
      return
    }
    updateText(value.slice(0, cursor) + '\n' + nextMarker + value.slice(cursor), cursor + 1 + nextMarker.length)
  }

  function continueList() {
    const { start, end } = currentSelection()
    if (start !== end) return false
    const lineStart = value.lastIndexOf('\n', start - 1) + 1
    const breakIndex = value.indexOf('\n', start)
    const lineEnd = breakIndex === -1 ? value.length : breakIndex
    if (start !== lineEnd) return false
    const line = value.slice(lineStart, lineEnd)
    const ordered = /^(\s*)(\d+)\.\s+/.exec(line)
    if (ordered) {
      continueFrom(lineStart, start, ordered[0], `${ordered[1]}${Number(ordered[2]) + 1}. `)
      return true
    }
    const bullet = /^(\s*)[-*+]\s+/.exec(line)
    if (bullet) {
      continueFrom(lineStart, start, bullet[0], `${bullet[1]}- `)
      return true
    }
    return false
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    onKeyDown?.(event)
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    const shortcut = event.ctrlKey || event.metaKey
    if (shortcut && !event.altKey) {
      const key = event.key.toLowerCase()
      if (key === 'b') { event.preventDefault(); wrapSelection('**'); return }
      if (key === 'i') { event.preventDefault(); wrapSelection('*'); return }
      if (key === 'k') { event.preventDefault(); insertLink(); return }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !shortcut && continueList()) {
      event.preventDefault()
    }
  }

  function runFormat(command: FormatCommand) {
    // 编辑动作在点击事件中读取选区，渲染工具栏只需要静态描述和图标。
    const actions: Record<FormatCommand, () => void> = {
      bold: () => wrapSelection('**'), italic: () => wrapSelection('*'),
      quote: () => toggleLinePrefix('> '), 'bullet-list': () => toggleLinePrefix('- '),
      'ordered-list': toggleOrderedList, link: insertLink, image: insertImage,
      'clear-heading': clearHeading, 'clear-list': clearList, 'clear-all': clearAllFormat,
    }
    actions[command]()
  }

  return <div className={cn('admin-markdown-panels', className)}>
    <div className="admin-markdown-editor">
      <div className="admin-markdown-toolbar" role="toolbar" aria-label="Markdown 格式">
        <Popover>
          <PopoverTrigger disabled={disabled} aria-label="标题" title="标题"
            render={<Button type="button" variant="ghost" size="icon-sm" />}>
            <HeadingGlyph />
          </PopoverTrigger>
          <PopoverContent align="start" className="w-max min-w-24 gap-0.5 p-1" finalFocus={() => false}>
            <PopoverTitle className="sr-only">标题级别</PopoverTitle>
            {[1, 2, 3, 4, 5, 6].map((level) => <PopoverClose key={level} disabled={disabled}
              onClick={() => setHeading(level)} render={<Button type="button" variant="ghost" className="justify-start" />}>
              H{level}
            </PopoverClose>)}
          </PopoverContent>
        </Popover>
        {tools.map(({ label, title, Icon, command }) => <Button key={label} type="button" variant="ghost" size="icon-sm"
          aria-label={label} title={title} disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={() => runFormat(command)}>
          <Icon aria-hidden="true" />
        </Button>)}
        <Popover>
          <PopoverTrigger disabled={disabled} aria-label="清除格式" title="清除格式"
            render={<Button type="button" variant="ghost" size="icon-sm" />}>
            <EraserIcon aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent align="start" className="w-max min-w-32 gap-0.5 p-1" finalFocus={() => false}>
            <PopoverTitle className="sr-only">清除格式</PopoverTitle>
            {clearTools.map(({ label, command }) => <PopoverClose key={label} disabled={disabled}
              onClick={() => runFormat(command)} render={<Button type="button" variant="ghost" className="justify-start" />}>{label}</PopoverClose>)}
          </PopoverContent>
        </Popover>
      </div>
      <Textarea {...textareaProps} ref={inputRef} className="admin-markdown-input" value={value} disabled={disabled}
        onKeyDown={handleKeyDown} onFocus={rememberSelection} onSelect={rememberSelection} onKeyUp={rememberSelection} onMouseUp={rememberSelection} />
    </div>
    <div className="admin-markdown-preview" role="region" aria-label="Markdown 预览" tabIndex={0}>
      {preview.trim() ? <MarkdownContent>{preview}</MarkdownContent> : <p className="admin-help">Markdown 预览会显示在这里。</p>}
    </div>
  </div>
}

export function MediaTextEditor({ value, description, label = '自定义文本', disabled, onChange, onSave }: {
  value: string; description?: string; label?: string; disabled: boolean; onChange: (value: string) => void; onSave: () => void
}) {
  const id = useId()
  const titleId = `${id}-title`
  return <Field>
    <SourceDescription text={description} className="max-h-40 overflow-y-auto" />
    <FieldTitle id={titleId} className="leading-snug select-none">{label}</FieldTitle>
    <MarkdownEditor id={id} aria-labelledby={titleId} className="admin-category-markdown" value={value} disabled={disabled}
      placeholder="写下介绍、感受或笔记。" onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); onSave() }
      }} />
  </Field>
}
