/** 编辑站名、栏目副标题和各种浏览视图的文案。 */

import { useState, type FormEvent } from 'react'
import { LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { siteNameLimit, siteViewTextLimit, type SiteSettings, type SiteTextSlot, type SiteViewText } from '@/lib/site-settings'
import { viewerPages, type ViewerPage } from '@/lib/viewer-pages'
import { isWorkCollection, workCollections } from '@/lib/work-collections'
import { AdminNotice } from './admin-ui'
import { adminRequest, errorMessage } from './api'

const modules: { value: ViewerPage; label: string }[] = [
  ...viewerPages.map(({ id, label }) => ({ value: id, label })),
  { value: 'about', label: '关于我' },
]

export function SiteSettingsForm({ settings, loadError, onSaved }: {
  settings: SiteSettings | null
  loadError: string
  onSaved: (settings: SiteSettings) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [draftText, setDraftText] = useState<SiteViewText | null>(null)
  const [section, setSection] = useState<ViewerPage>('album')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const value = draft ?? settings?.name ?? ''
  const name = value.trim()
  const viewText = draftText ?? settings?.viewText ?? {}
  const canSave = Boolean(settings && name && !saving && (name !== settings.name || draftText))
  const disabled = !settings || saving
  const moduleLabel = modules.find(({ value }) => value === section)?.label ?? ''
  const allLabel = isWorkCollection(section) ? workCollections[section].allLabel : `全部${moduleLabel}`
  const fields: { id: SiteTextSlot; label: string }[] = [{ id: 'subtitle', label: '页面副标题' }]
  if (section !== 'about') {
    fields.push({ id: 'categories', label: '所有类别' }, { id: 'all', label: allLabel }, { id: 'favorites', label: '我的收藏' })
  }

  function updateText(view: SiteTextSlot, text: string) {
    setDraftText((previous) => {
      const current = previous ?? settings?.viewText ?? {}
      return { ...current, [section]: { ...current[section], [view]: text } }
    })
    setError('')
    setSaved(false)
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSave) return
    setSaving(true)
    setError('')
    setSaved(false)
    try {
      const next = await adminRequest<SiteSettings>('/admin/site-settings', { name, viewText })
      onSaved(next)
      setDraft(null)
      setDraftText(null)
      setSaved(true)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally { setSaving(false) }
  }

  return <form className="max-w-lg" onSubmit={(event) => void save(event)} aria-busy={!settings && !loadError || saving}>
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="site-name">站点名称</FieldLabel>
        <Input id="site-name" className="h-11" value={value} maxLength={siteNameLimit} required disabled={disabled}
          placeholder={!settings && !loadError ? '正在读取站点名称…' : undefined} onChange={(event) => {
            setDraft(event.target.value)
            setError('')
            setSaved(false)
          }} />
      </Field>
      <section className="flex flex-col gap-4 border-t border-border pt-5" aria-labelledby="site-view-text-heading">
        <h2 id="site-view-text-heading" className="text-base font-medium">浏览页文案</h2>
        <Field>
          <FieldLabel htmlFor="site-text-section">模块</FieldLabel>
          <Select items={modules} value={section} onValueChange={(value) => { if (value) setSection(value) }} disabled={disabled}>
            <SelectTrigger id="site-text-section" size="comfortable" className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent alignItemWithTrigger={false}><SelectGroup>{modules.map((item) => <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>)}</SelectGroup></SelectContent>
          </Select>
          <FieldDescription>每段最多 {siteViewTextLimit} 字。留空时不显示这段文案。</FieldDescription>
        </Field>
        {fields.map(({ id, label }) => <Field key={id}>
          <FieldLabel htmlFor={`site-text-${id}`}>{label}</FieldLabel>
          <Textarea id={`site-text-${id}`} rows={2} maxLength={siteViewTextLimit} value={viewText[section]?.[id] ?? ''}
            onChange={(event) => updateText(id, event.target.value)} disabled={disabled} />
        </Field>)}
      </section>
      <div className="admin-form-actions">
        <Button type="submit" size="touch" disabled={!canSave}>
          {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}
          保存站点设置
        </Button>
      </div>
      {loadError || error ? <AdminNotice error title={loadError ? '站点设置读取失败' : '站点设置保存失败'}>{loadError || error}</AdminNotice> : null}
      {saved ? <AdminNotice title="站点设置已保存" /> : null}
    </FieldGroup>
  </form>
}
