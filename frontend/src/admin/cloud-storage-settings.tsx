/** 本机云同步的写入位置、存储桶、发布地址和 Worker 配置表单。 */

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { CheckIcon, ChevronDownIcon, CopyIcon, DatabaseIcon, LoaderCircleIcon } from 'lucide-react'
import { SortableList } from '@/components/sortable-list'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AdminNotice } from './admin-ui'
import { AdminError, adminRequest, errorMessage } from './api'

const defaultId = 'default'
const newBucket = '@new'
const privateMediaField = 'MEDIA_PRIVATE_BASE'
const storageTabs = [
  ['destinations', '写入位置'],
  ['buckets', '存储桶'],
  ['addresses', '访问地址'],
  ['worker', 'Worker 配置'],
] as const
const writeFields = [
  ['public_photo', '公开图片'], ['private_photo', '加密图片'],
  ['public_audio', '公开音频'], ['private_audio', '加密音频'],
  ['public_video', '公开视频'], ['private_video', '加密视频'],
] as const
const publicationFields = [
  ['MEDIA_PUBLIC_BASE', '公开图片发布代理地址（可选）'],
  ['MEDIA_AUDIO_PUBLIC_BASE', '公开音频发布代理地址（可选）'],
  ['MEDIA_VIDEO_PUBLIC_BASE', '公开视频发布代理地址（可选）'],
  [privateMediaField, '加密资源访问地址'],
] as const
const addressChecks = [
  { field: 'MEDIA_PUBLIC_BASE', request: 'checkPublicPhoto', result: 'publicPhotoCheck', label: '公开图片' },
  { field: 'MEDIA_AUDIO_PUBLIC_BASE', request: 'checkPublicAudio', result: 'publicAudioCheck', label: '公开音频' },
  { field: 'MEDIA_VIDEO_PUBLIC_BASE', request: 'checkPublicVideo', result: 'publicVideoCheck', label: '公开视频' },
  { field: privateMediaField, request: 'checkPrivate', result: 'privateAddressCheck', label: '加密资源' },
] as const
const providers = [{ value: 'b2', label: 'Backblaze B2' }, { value: 'r2', label: 'Cloudflare R2' }]
const credentialFields = [['access_key_id', 'Access Key ID'], ['secret_access_key', 'Secret Access Key']] as const
const targetFields = [['bucket_name', '桶名'], ['endpoint_url', 'S3 端点'], ...credentialFields] as const
type Target = { provider: string; bucket_name: string; endpoint_url: string; savedCredentials: boolean }
type Group = { id: string; name: string; bucket?: Target }
type Site = Partial<Record<typeof publicationFields[number][0], string>>
type WriteBuckets = Record<typeof writeFields[number][0], string>
type ConnectionChecks = { bucketVerified?: boolean } & Partial<Record<typeof addressChecks[number]['result'], 'readable' | 'unreadable' | 'no-sample' | 'reachable'>>
type StorageConfig = {
  mode: 'cloud' | 'local'
  groups: Group[]
  site: Site
  writeBuckets: WriteBuckets
  savedBucketId?: string
} & ConnectionChecks
type Option = { value: string; label: string }
const emptySite: Site = { MEDIA_PUBLIC_BASE: '' }
function bucketLabel(group: Group, groups: Group[]) {
  const bucket = group.bucket
  if (!bucket) return group.name
  const duplicate = groups.some((other) => other.id !== group.id && other.bucket?.bucket_name === bucket.bucket_name)
  return duplicate ? `${bucket.bucket_name} · ${new URL(bucket.endpoint_url).hostname}` : bucket.bucket_name
}

function StorageSelect({ id, items, value, onChange, disabled }: {
  id: string; items: Option[]; value: string; onChange: (value: string) => void; disabled: boolean
}) {
  return <Select items={items} value={value} onValueChange={(next) => { if (next !== null) onChange(next) }} disabled={disabled}>
    <SelectTrigger id={id} size="comfortable" className="w-full"><SelectValue /></SelectTrigger>
    <SelectContent alignItemWithTrigger={false}><SelectGroup>
      {items.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
    </SelectGroup></SelectContent>
  </Select>
}

function BucketSelect({ items, value, onChange, disabled, onReorder }: {
  items: Option[]; value: string; onChange: (value: string) => void; disabled: boolean
  onReorder: (previous: string[], order: string[]) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [optimistic, setOptimistic] = useState<Option[] | null>(null)
  const shown = optimistic ?? items
  const options = [...items, { value: newBucket, label: '新增存储桶' }]

  async function saveOrder(next: Option[]) {
    if (saving) return
    const previous = shown.map((item) => item.value)
    const order = next.map((item) => item.value)
    if (order.every((id, index) => id === previous[index])) return
    setError('')
    setSaving(true)
    setOptimistic(next)
    try {
      await onReorder(previous, order)
      setOptimistic(null)
    }
    catch (reason) {
      setError(errorMessage(reason))
      setOptimistic(null)
    }
    finally { setSaving(false) }
  }

  return <Popover open={open} onOpenChange={(next) => {
    if (saving) return
    setOpen(next)
    if (!next) setError('')
  }}>
    <PopoverTrigger render={<Button id="storage-group" type="button" variant="outline" size="touch" disabled={disabled}
      className="w-full justify-between px-4 font-normal" />}>
      <span className="min-w-0 truncate">{options.find((item) => item.value === value)?.label}</span><ChevronDownIcon data-icon="inline-end" />
    </PopoverTrigger>
    <PopoverContent className="w-(--anchor-width) max-h-(--available-height) overflow-y-auto rounded-lg p-1 shadow-md" sideOffset={4}>
      <SortableList items={shown} itemId={(item) => item.value} itemLabel={(item) => item.label}
        label="存储桶排序" disabled={saving} onReorder={(next) => void saveOrder(next)}
        renderItem={(item, handle) => <div className="flex min-h-8 items-center gap-1">
          <Button type="button" variant={value === item.value ? 'secondary' : 'ghost'} size="default"
            className="min-w-0 flex-1 justify-between px-2 font-normal" onClick={() => { onChange(item.value); setOpen(false) }}>
            <span className="min-w-0 truncate">{item.label}</span>
          </Button>{handle}
        </div>} />
      {error ? <p role="alert" className="px-2 py-1 text-sm text-destructive">{error}</p> : null}
      <Button type="button" variant={value === newBucket ? 'secondary' : 'ghost'} size="default"
        className="w-full justify-between px-2 font-normal" onClick={() => { onChange(newBucket); setOpen(false) }}>
        新增存储桶{value === newBucket ? <CheckIcon aria-hidden="true" /> : null}
      </Button>
    </PopoverContent>
  </Popover>
}

function connectionMessage(result: ConnectionChecks) {
  const statuses = addressChecks.map(({ result: key, label }) => {
    const status = result[key]
    if (status === 'readable') return `${label}地址可读取。`
    if (status === 'reachable') return `${label}地址可连接。`
    if (status === 'unreadable') return `${label}地址暂时无法读取，请检查回源规则。`
    if (status === 'no-sample') return `暂无${label}可供检查。`
    return ''
  })
  return (result.bucketVerified ? '存储桶验证通过。' : '') + statuses.join('')
}

function BucketFields({ target, disabled }: { target?: Target; disabled: boolean }) {
  const [provider, setProvider] = useState(target?.provider ?? 'b2')
  return <FieldGroup className="gap-4">
    <Field>
      <FieldLabel htmlFor="storage-provider">服务商</FieldLabel>
      <StorageSelect id="storage-provider" items={providers} value={provider} onChange={setProvider} disabled={disabled || Boolean(target)} />
      <input type="hidden" name="provider" value={provider} />
    </Field>
    {targetFields.map(([name, label]) => {
      if (target && name === 'bucket_name') return <input key={name} type="hidden" name={name} value={target.bucket_name} />
      const isCredential = name === 'access_key_id' || name === 'secret_access_key'
      if (target && !isCredential) return <Field key={name}>
        <FieldTitle>{label}</FieldTitle>
        <FieldDescription className="break-all">{target[name]}</FieldDescription>
        <input type="hidden" name={name} value={target[name]} />
      </Field>
      const saved = target?.savedCredentials
      return <Field key={name}>
        <FieldLabel htmlFor={`storage-${name}`}>{label}</FieldLabel>
        <Input id={`storage-${name}`} name={name}
          type={name === 'secret_access_key' ? 'password' : name === 'endpoint_url' ? 'url' : 'text'}
          autoComplete={name === 'secret_access_key' ? 'new-password' : 'off'} spellCheck={false}
          disabled={disabled} required={!saved}
          placeholder={saved ? '留空沿用已保存的凭据' : name === 'endpoint_url' ? 'https://' : undefined} />
      </Field>
    })}
  </FieldGroup>
}

export function CloudStorageSettings({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false)
  const [config, setConfig] = useState<StorageConfig | null>(null)
  const [activeTab, setActiveTab] = useState('destinations')
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState(defaultId)
  const [writeTo, setWriteTo] = useState<Partial<WriteBuckets>>({})
  const [site, setSite] = useState(emptySite)
  const [exportItem, setExportItem] = useState('WORKER_SCRIPT')
  const [pending, setPending] = useState<'save' | 'copy' | 'sort' | 'test' | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const load = useCallback((signal?: AbortSignal) => adminRequest<StorageConfig>('/storage/config', undefined, signal)
    .then((value) => {
      if (signal?.aborted) return
      setConfig(value)
      setActiveTab(value.mode === 'local' ? 'buckets' : 'destinations')
      setSite(value.site)
      setSelected(value.groups[0]?.id ?? defaultId)
    })
    .catch((reason: unknown) => { if (!signal?.aborted) setError(errorMessage(reason)) }), [])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [open, load])

  function changeOpen(next: boolean) {
    if (pending) return
    if (next) {
      setConfig(null); setSelected(defaultId); setWriteTo({}); setExportItem('WORKER_SCRIPT'); setError(''); setMessage('')
    }
    setOpen(next)
  }

  const busy = pending !== null
  const groups = config?.groups ?? []
  const group = groups.find((item) => item.id === selected)
  const configuredBuckets = groups.map((item) => ({ value: item.id, label: bucketLabel(item, groups) }))
  const addOption = { value: newBucket, label: '新增存储桶' }
  function writeOptions() {
    const options = groups.map((item) => ({ value: item.id, label: item.bucket ? bucketLabel(item, groups) : '正在配置的桶' }))
    return selected === newBucket ? [...options, addOption] : options
  }
  const exports = [{ value: 'WORKER_SCRIPT', label: '同步 Worker 完整代码' }]
  if (config?.mode === 'cloud') {
    for (const name of ['MEDIA_S3', 'MEDIA_BUCKET_GROUPS']) exports.push({ value: name, label: `${name}（Secret）` })
    for (const name of ['MEDIA_PHOTO_BUCKETS', 'PUBLIC_MEDIA_READS']) exports.push({ value: name, label: `${name}（文本变量）` })
  }

  function bucketRequest(formElement: HTMLFormElement) {
    const form = new FormData(formElement)
    const create = selected === newBucket
    const target = { bucket: Object.fromEntries(['provider', ...targetFields.map(([field]) => field)]
      .map((field) => [field, String(form.get(field) ?? '').trim()])) }
    return { create, ...(create ? {} : { id: selected }), ...target }
  }

  async function testConnection(form: HTMLFormElement) {
    if (busy || !config) return
    setMessage(''); setError('')
    const invalid = form.querySelector<HTMLInputElement>(`[data-storage-tab="${activeTab}"] input:invalid`)
    if (invalid) { invalid.reportValidity(); return }
    const body = activeTab === 'addresses' ? { site: Object.fromEntries(publicationFields.map(([field]) => [field, site[field]?.trim() ?? ''])) }
      : bucketRequest(form)
    setPending('test')
    try {
      const result = await adminRequest<ConnectionChecks>('/storage/test', body, undefined, 180_000)
      setMessage(connectionMessage(result) || '暂无访问地址可供测试。')
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(null) }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !config) return
    setMessage(''); setError('')
    const invalid = event.currentTarget.querySelector<HTMLInputElement>('input:invalid')
    if (invalid) {
      const invalidTab = invalid.closest<HTMLElement>('[data-storage-tab]')?.dataset.storageTab
      if (invalidTab && invalidTab !== activeTab) flushSync(() => setActiveTab(invalidTab))
      invalid.reportValidity()
      return
    }
    const target = bucketRequest(event.currentTarget)
    const addresses = Object.fromEntries(publicationFields.flatMap(([name]) => {
      const value = site[name]?.trim() ?? ''
      if (name === privateMediaField && activeTab === 'addresses' && value) return [[name, value]]
      return value === (config.site[name] ?? '') ? [] : [[name, value]]
    }))
    const publication = Object.keys(addresses).length ? { site: addresses } : {}
    const checks = Object.fromEntries(addressChecks
      .filter(({ field }) => site[field]?.trim() && (activeTab === 'addresses' || Object.hasOwn(addresses, field)))
      .map(({ request }) => [request, true]))
    setPending('save')
    try {
      const next = await adminRequest<StorageConfig>('/storage/config', {
        ...target, writeBuckets: writeTo, ...publication,
        ...(activeTab === 'buckets' ? { checkBucket: true } : {}),
        ...checks,
      }, undefined, 180_000)
      setConfig(next); setSite(next.site); setSelected(next.savedBucketId ?? selected); setWriteTo({}); setRevision((current) => current + 1)
      setMessage('存储配置已保存。' + connectionMessage(next))
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(null) }
  }

  async function reorderBuckets(previous: string[], order: string[]) {
    setPending('sort')
    try {
      const next = await adminRequest<StorageConfig>('/storage/group/order', { previous, order })
      setConfig(next)
      setMessage('')
      setError('')
    } catch (reason) {
      if (reason instanceof AdminError && reason.status === 409) {
        const next = await adminRequest<StorageConfig>('/storage/config')
        setConfig(next)
        setSelected((current) => current === newBucket || next.groups.some(({ id }) => id === current)
          ? current : next.groups[0]?.id ?? defaultId)
      }
      throw reason
    } finally { setPending(null) }
  }

  async function copySetting() {
    if (busy) return
    setPending('copy'); setMessage(''); setError('')
    try {
      const { value } = await adminRequest<{ value: string }>('/storage/worker-setting', { name: exportItem })
      await navigator.clipboard.writeText(value)
      setMessage(exportItem === 'WORKER_SCRIPT' ? '已复制 Worker 代码' : `已复制 ${exportItem}`)
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPending(null) }
  }

  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogTrigger render={<Button type="button" variant="outline" size="touch" className="justify-self-start" disabled={disabled} />}>
      <DatabaseIcon data-icon="inline-start" />存储配置
    </DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" showCloseButton={!busy}>
      <DialogHeader>
        <DialogTitle>存储配置</DialogTitle>
        <DialogDescription className="sr-only">管理资源的写入位置、存储桶、访问地址和 Worker 配置。</DialogDescription>
      </DialogHeader>
      {!config && !error ? <p className="admin-help" role="status">正在读取存储配置…</p> : null}
      {config ? <form noValidate onSubmit={(event) => void save(event)} className="min-w-0">
        <Tabs value={activeTab} onValueChange={(value) => {
          setActiveTab(String(value))
          setMessage(''); setError('')
        }} className="gap-4">
          <TabsList variant="line" size="comfortable" aria-label="存储配置分类" className="w-full sm:w-fit">
            {storageTabs.map(([value, label]) => <TabsTrigger key={value} value={value} disabled={busy}
              className="min-w-0 flex-auto px-1 text-xs after:hidden sm:px-5 sm:text-sm">{label}</TabsTrigger>)}
          </TabsList>
          <TabsContent value="destinations" keepMounted>
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              {writeFields.map(([field, label]) => <Field key={field}>
                <FieldLabel htmlFor={`storage-write-${field}`}>{label}</FieldLabel>
                <StorageSelect id={`storage-write-${field}`} items={writeOptions()}
                  value={writeTo[field] ?? config.writeBuckets[field] ?? defaultId} disabled={busy}
                  onChange={(value) => setWriteTo((current) => ({ ...current, [field]: value }))} />
              </Field>)}
            </FieldGroup>
            <p className="mt-3 text-sm text-muted-foreground">同一个桶可用于多个写入位置。</p>
          </TabsContent>
          <TabsContent value="buckets" data-storage-tab="buckets" keepMounted>
            <FieldGroup className="gap-4">
              {config.mode === 'cloud' ? <Field>
                <FieldLabel htmlFor="storage-group">管理存储桶</FieldLabel>
                <BucketSelect items={configuredBuckets} value={selected} onReorder={reorderBuckets}
                  onChange={(next) => {
                    setSelected(next)
                    setWriteTo((current) => Object.fromEntries(Object.entries(current).filter(([, value]) => value !== newBucket)))
                  }} disabled={busy} />
              </Field> : null}
              <BucketFields key={`${selected}:${revision}`} target={group?.bucket} disabled={busy} />
            </FieldGroup>
          </TabsContent>
          <TabsContent value="addresses" data-storage-tab="addresses" keepMounted>
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              {publicationFields.map(([name, label]) => <Field key={name}
                className={name === 'MEDIA_PUBLIC_BASE' || name === privateMediaField ? 'sm:col-span-2' : undefined}>
                <FieldLabel htmlFor={`storage-${name}`}>{label}</FieldLabel>
                <Input id={`storage-${name}`} type="url" value={site[name] ?? ''}
                  placeholder={name === privateMediaField ? '填写同步 Worker 地址' : '留空使用默认地址'} disabled={busy}
                  onChange={(event) => setSite((current) => ({ ...current, [name]: event.target.value }))} />
              </Field>)}
            </FieldGroup>
          </TabsContent>
          <TabsContent value="worker">
            <FieldGroup className="gap-3">
              <Field>
                <FieldLabel htmlFor="storage-worker-setting">配置项</FieldLabel>
                <StorageSelect id="storage-worker-setting" items={exports} value={exportItem} onChange={setExportItem} disabled={busy} />
              </Field>
              <Button type="button" size="touch" variant="outline" className="self-start" disabled={busy} onClick={() => void copySetting()}>
                <CopyIcon data-icon="inline-start" />复制
              </Button>
            </FieldGroup>
          </TabsContent>
          {activeTab !== 'worker' ? <div className="admin-form-actions">
            {activeTab === 'buckets' || activeTab === 'addresses' ? <Button type="button" size="touch" variant="outline" disabled={busy}
              onClick={(event) => { if (event.currentTarget.form) void testConnection(event.currentTarget.form) }}>
              {pending === 'test' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}测试连接
            </Button> : null}
            <Button type="submit" size="touch" disabled={busy}>
              {pending === 'save' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}保存配置
            </Button>
          </div> : null}
        </Tabs>
      </form> : null}
      {error ? <AdminNotice title="存储配置未完成" error>{error}</AdminNotice> : null}
      {!config && error ? <Button type="button" size="touch" variant="outline" className="justify-self-start" onClick={() => {
        setError(''); void load()
      }}>重新读取</Button> : null}
      {message ? <AdminNotice title={message} /> : null}
    </DialogContent>
  </Dialog>
}
