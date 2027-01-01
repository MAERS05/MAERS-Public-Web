/** 设置、重置密码及展示新恢复码所用的对话框。 */

import { useId, useState, type FormEvent } from 'react'
import { CopyIcon, LoaderCircleIcon, SaveIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { AdminNotice } from './admin-ui'
import { adminRequest, errorMessage } from './api'
import { checkNewMaster, managementKeys, openRecovery, passwordSlot, validatePassword } from '@/lib/keyring-crypto'
import { loadKeyring, saveKeyring, startAdminSession } from './unlock'
import { setupMasterPasswordAction } from './encryption-actions'

const fields = {
  current: { label: '当前主密码', type: 'password', autoComplete: 'current-password' },
  password: { label: '新密码', type: 'password', autoComplete: 'new-password', minLength: 8 },
  confirmation: { label: '再次输入新密码', type: 'password', autoComplete: 'new-password', minLength: 8 },
  code: { label: '恢复码', type: 'password', autoComplete: 'off' },
  name: { label: '密码组名称', type: 'text', autoComplete: 'off', maxLength: 64 },
}

export type RecoveryDraft = { code: string; save: () => Promise<void> }
export type EncryptionAction = {
  title: string
  description?: string
  submitLabel?: string
  fields?: readonly (keyof typeof fields)[]
  name?: string
  destructive?: boolean
  run: (values: Record<string, string>) => Promise<RecoveryDraft | void>
}

export function EncryptionDialog({ action, onClose, onComplete = onClose }: {
  action: EncryptionAction; onClose: () => void; onComplete?: () => void
}) {
  const id = useId()
  const [recovery, setRecovery] = useState<RecoveryDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const values = Object.fromEntries(Array.from(new FormData(event.currentTarget), ([key, value]) => [key, String(value)]))
    setSaving(true)
    setError('')
    try {
      if (recovery) {
        await recovery.save()
      } else {
        const draft = await action.run(values)
        if (draft) {
          setRecovery(draft)
          return
        }
      }
      onComplete()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setSaving(false)
    }
  }

  async function copyCode() {
    if (!recovery) return
    try {
      await navigator.clipboard.writeText(recovery.code)
      setCopied(true)
      setError('')
    } catch {
      setError('复制未完成，可以选中恢复码后手动复制')
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose() }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg" showCloseButton={!saving}>
      <DialogHeader>
        <DialogTitle>{recovery ? '保存恢复码' : action.title}</DialogTitle>
        {recovery || action.description ? <DialogDescription>
          {recovery ? '请先保存这次生成的恢复码，再确认写入。恢复码可用来重置主密码。' : action.description}
        </DialogDescription> : null}
      </DialogHeader>
      <form onSubmit={(event) => void submit(event)}>
        {recovery ? <div className="mb-4 flex flex-col items-start gap-3">
          <code className="w-full select-all wrap-anywhere rounded-lg bg-muted p-3 text-base tracking-wide" tabIndex={0}>{recovery.code}</code>
          <Button type="button" variant="outline" onClick={() => void copyCode()} disabled={saving}>
            <CopyIcon data-icon="inline-start" />{copied ? '已复制' : '复制恢复码'}
          </Button>
        </div> : action.fields?.length ? <FieldGroup className="mb-4 gap-4">
          {action.fields.map((name) => {
            const { label, ...input } = fields[name]
            return <Field key={name}>
              <FieldLabel htmlFor={id + name}>{label}</FieldLabel>
              <Input id={id + name} name={name} className="h-11" defaultValue={name === 'name' ? action.name : undefined}
                {...input} required readOnly={saving} spellCheck={false} />
            </Field>
          })}
        </FieldGroup> : null}
        {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
        <DialogFooter>
          <Button type="button" variant="outline" size="touch" disabled={saving} onClick={onClose}>取消</Button>
          <Button type="submit" size="touch" variant={action.destructive ? 'destructive' : 'default'} disabled={saving}>
            {saving ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : action.destructive ? null : <SaveIcon data-icon="inline-start" />}
            {recovery ? '已保存恢复码，确认写入' : action.submitLabel ?? '保存'}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

export function SetupMasterPasswordDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  return <EncryptionDialog action={setupMasterPasswordAction()} onClose={onClose} onComplete={onCreated} />
}

export function ResetMasterPasswordDialog({ onClose, onRecovered, locked = false }: {
  onClose: () => void
  onRecovered: () => void
  locked?: boolean
}) {
  return <EncryptionDialog onClose={onClose} action={{
    title: '重置主密码',
    description: '输入本机密钥环对应的恢复码，然后设置新主密码。',
    submitLabel: '重置主密码',
    fields: ['code', 'password', 'confirmation'],
    run: async ({ code, password, confirmation }) => {
      validatePassword(password, confirmation)
      const snapshot = await loadKeyring()
      const ring = snapshot.keyring
      if (!ring) throw new Error('缺少密钥环，请先恢复完整的密钥环备份')
      const raw = await openRecovery(ring, code)
      if (!raw) throw new Error('恢复码不正确')
      await checkNewMaster(ring, password)
      const keys = await managementKeys(ring, raw)
      const next = { ...ring, pw: await passwordSlot(raw, password) }
      const { lease } = await startAdminSession(keys)
      try {
        await saveKeyring(snapshot, next)
      } catch (reason) {
        if (locked) await adminRequest('/crypto/admin-session/close', { lease }).catch(() => {})
        throw reason
      }
      onRecovered()
    },
  }} />
}
