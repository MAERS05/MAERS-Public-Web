/** 观看端解锁与后台入口共用的密码输入和错误反馈。 */

import { useId, useState, type FormEvent } from 'react'
import { LoaderCircleIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'

export function PasswordPrompt({ title = '输入密码', description, label = '密码', submitLabel = '解锁', dismissOnOutsidePress = true, onCancel, onUnlock, onRecover }: {
  title?: string; description?: string; label?: string; submitLabel?: string; dismissOnOutsidePress?: boolean; onRecover?: () => void
  onCancel: () => void; onUnlock: (password: string) => Promise<void>
}) {
  const id = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const password = String(new FormData(event.currentTarget).get('password') ?? '')
    if (!password) return
    setBusy(true)
    setError('')
    try { await onUnlock(password) }
    catch (reason) { setError(reason instanceof Error ? reason.message : '验证未完成，请重试') }
    finally { setBusy(false) }
  }
  return <Dialog open disablePointerDismissal={!dismissOnOutsidePress} onOpenChange={(open) => { if (!open && !busy) onCancel() }}>
    <DialogContent showCloseButton={!busy} className="viewer-compact-dialog">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription className="viewer-password-description max-h-24 overflow-y-auto wrap-anywhere">{description}</DialogDescription> : null}
      </DialogHeader>
      <form onSubmit={(event) => void submit(event)}>
        <FieldGroup className="pb-4">
          <Field data-invalid={Boolean(error)}>
            <FieldLabel htmlFor={id}>{label}</FieldLabel>
            <Input id={id} className="h-11" type="password" name="password" autoComplete="current-password"
              required autoFocus readOnly={busy} aria-invalid={Boolean(error)} onChange={() => setError('')} />
          </Field>
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          {onRecover ? <Button type="button" variant="ghost" size="sm" className="self-start" disabled={busy} onClick={onRecover}>重置主密码</Button> : null}
        </FieldGroup>
        <DialogFooter>
          <Button type="button" variant="outline" size="touch" disabled={busy} onClick={onCancel}>取消</Button>
          <Button type="submit" size="touch" disabled={busy}>
            {busy ? <LoaderCircleIcon className="animate-spin" data-icon="inline-start" /> : null}{submitLabel}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
