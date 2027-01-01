/** 来源搜索、操作按钮、状态提示和图片占位等管理页共用组合。 */

import { useState } from 'react'
import { CheckCircle2Icon, CircleAlertIcon, ImageOffIcon, LoaderCircleIcon, SearchIcon, type LucideIcon } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { proxiedImageSources } from '@/lib/image-proxy'
import { cn } from '@/lib/utils'
import { useCollectionBackend } from './collection-backend'

export function AdminIconButton({ label, children, className, ...props }: React.ComponentProps<typeof Button> & { label: string }) {
  return <Button type="button" size="touch" aria-label={label} title={label} {...props} className={cn('admin-icon-action', className)}>
    {children}<span className="admin-desktop-detail">{label}</span>
  </Button>
}

export function AdminActionLabel({ short, children }: { short: string; children: React.ReactNode }) {
  return <><span className="admin-desktop-detail">{children}</span><span className="admin-mobile-detail">{short}</span></>
}

export function SourceLookupForm({ id, label, query, onQuery, onSearch, loading, disabled, className }: {
  id: string; label: string; query: string; onQuery: (value: string) => void; onSearch: () => void
  loading: boolean; disabled: boolean; className?: string
}) {
  return <form className={className} onSubmit={(event) => { event.preventDefault(); onSearch() }}>
    <FieldGroup className="admin-search-fields max-w-2xl">
      <Field>
        <FieldLabel htmlFor={id} className="block">{label}</FieldLabel>
        <InputGroup className="h-11"><InputGroupInput id={id} value={query} onChange={(event) => onQuery(event.target.value)}
          enterKeyHint="search" maxLength={500} disabled={disabled} required /><InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon></InputGroup>
      </Field>
      <AdminIconButton type="submit" label="查询" disabled={disabled || !query.trim()}>
        {loading ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SearchIcon data-icon="inline-start" />}
      </AdminIconButton>
    </FieldGroup>
  </form>
}

export function AdminNotice({ title, children, error = false }: { title: string; children?: React.ReactNode; error?: boolean }) {
  return <Alert variant={error ? 'destructive' : 'default'} role={error ? 'alert' : 'status'} className="admin-notice">
    {error ? <CircleAlertIcon /> : <CheckCircle2Icon />}
    <AlertTitle>{title}</AlertTitle>{children ? <AlertDescription>{children}</AlertDescription> : null}
  </Alert>
}

export function AdminImage({ src, alt, width, height, fallback, fallbackIcon: Icon = ImageOffIcon, asset }: {
  src: string | null; alt: string; width?: number; height?: number; fallback?: React.ReactNode; fallbackIcon?: LucideIcon; asset?: (source: string) => string
}) {
  const { image } = useCollectionBackend()
  const [failed, setFailed] = useState<string[]>([])
  const current = src ? proxiedImageSources((asset ?? image)(src)).find((url) => !failed.includes(url)) : undefined
  if (!current) return fallback ?? <span className="admin-image-missing" role="img" aria-label={alt ? `${alt}，暂无图片` : '暂无图片'}><Icon aria-hidden="true" /><span>暂无图片</span></span>
  return <img src={current} alt={alt} width={width} height={height} loading="lazy" decoding="async" onError={() => setFailed((urls) => [...urls, current])} referrerPolicy="no-referrer" />
}
