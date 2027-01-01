/** 观看端音乐账号的二维码登录、轮询和退出操作。 */

import { useEffect, useRef, useState } from 'react'
import { QrCodeIcon } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

const providers = { netease: '网易云音乐', qq: 'QQ 音乐' } as const
type Provider = keyof typeof providers
type Channel = 'qq' | 'wechat'
type Account = { id: string; name: string }
type Qr = { flow: string; image?: string; value?: string }
type Check = { state: 'waiting' | 'scanned' | 'expired' } | { state: 'signed-in'; account: Account }
type LoginState =
  | { kind: 'loading' | 'idle' | 'starting' | 'expired' }
  | { kind: 'qr'; qr: Qr; scanner: string; scanned: boolean }
  | { kind: 'signed-in'; account: Account; signingOut?: boolean; error?: string }
  | { kind: 'error'; message: string; canRetry: boolean }

async function musicAuth<T>(provider: Provider, action: 'session' | 'qr' | 'check' | 'logout', signal: AbortSignal,
  options?: { channel?: Channel; flow?: string }): Promise<T> {
  const path = `/api/music-auth/${provider}/${action}${options?.channel ? `?channel=${options.channel}` : ''}`
  const response = await fetch(path, {
    method: action === 'session' ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', signal,
    headers: options?.flow ? { 'X-Music-Login-Flow': options.flow } : undefined,
  }).catch(() => { throw new Error('无法连接登录服务，请检查网络后重试。') })
  if (response.status === 404 || !response.headers.get('Content-Type')?.includes('application/json')) {
    throw new Error('当前站点尚未启用音乐账号登录。')
  }
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '暂时无法完成登录，请重试。')
  return result
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '暂时无法完成登录，请重试。'
}

function ProviderLogin({ provider }: { provider: Provider }) {
  const [state, setState] = useState<LoginState>({ kind: 'loading' })
  const lifetime = useRef<AbortController | null>(null)
  const qr = state.kind === 'qr' ? state.qr : null

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (state.kind !== 'loading') return
    const controller = new AbortController()
    void musicAuth<{ account: Account | null }>(provider, 'session', controller.signal)
      .then(({ account }) => {
        if (!controller.signal.aborted) setState(account ? { kind: 'signed-in', account } : { kind: 'idle' })
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ kind: 'error', message: errorMessage(error), canRetry: true })
      })
    return () => controller.abort()
  }, [state.kind, provider])

  useEffect(() => {
    if (!qr) return
    const controller = new AbortController()
    let timer = window.setTimeout(poll, 2_000)

    async function poll() {
      if (!qr) return
      try {
        const result = await musicAuth<Check>(provider, 'check', controller.signal, { flow: qr.flow })
        if (controller.signal.aborted) return
        if (result.state === 'signed-in') setState({ kind: 'signed-in', account: result.account })
        else if (result.state === 'expired') setState({ kind: 'expired' })
        else {
          if (result.state === 'scanned') setState((current) => current.kind === 'qr' ? { ...current, scanned: true } : current)
          timer = window.setTimeout(poll, 2_000)
        }
      } catch (error) {
        if (!controller.signal.aborted) setState({ kind: 'error', message: errorMessage(error), canRetry: false })
      }
    }

    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [provider, qr])

  async function start(channel?: Channel) {
    const signal = lifetime.current?.signal
    if (!signal) return
    setState({ kind: 'starting' })
    try {
      const next = await musicAuth<Qr>(provider, 'qr', signal, { channel })
      const scanner = provider === 'netease' ? '网易云音乐 App' : channel === 'wechat' ? '微信' : '手机 QQ'
      if (!signal.aborted) setState({ kind: 'qr', qr: next, scanner, scanned: false })
    } catch (error) {
      if (!signal.aborted) setState({ kind: 'error', message: errorMessage(error), canRetry: false })
    }
  }

  async function logout(account: Account) {
    const signal = lifetime.current?.signal
    if (!signal) return
    setState({ kind: 'signed-in', account, signingOut: true })
    try {
      await musicAuth(provider, 'logout', signal)
      if (!signal.aborted) setState({ kind: 'idle' })
    } catch (error) {
      if (!signal.aborted) setState({ kind: 'signed-in', account, error: errorMessage(error) })
    }
  }

  if (state.kind === 'loading') return <p className="text-muted-foreground" role="status">正在读取登录状态…</p>
  if (state.kind === 'signed-in') return <div className="flex flex-col items-start gap-3">
    <p className="min-w-0 wrap-anywhere" role="status">已登录{state.account.name ? ` · ${state.account.name}` : ''}</p>
    {state.error ? <Alert variant="destructive"><AlertDescription>{state.error}</AlertDescription></Alert> : null}
    <Button variant="outline" size="touch" disabled={state.signingOut} onClick={() => void logout(state.account)}>
      {state.signingOut ? '正在退出…' : '退出登录'}
    </Button>
  </div>
  if (state.kind === 'qr') return <div className="flex flex-col items-center gap-3 text-center">
    {state.qr.image ? <img src={state.qr.image} alt={`${providers[provider]}登录二维码`} width={208} height={208}
      className="music-account-qr aspect-square max-w-full rounded-lg bg-white object-contain p-2" />
      : state.qr.value ? <QRCodeSVG value={state.qr.value} size={208} marginSize={4} title={`${providers[provider]}登录二维码`}
        className="music-account-qr aspect-square max-w-full rounded-lg" /> : null}
    <p className="text-muted-foreground" role="status">
      {state.scanned ? '已扫码，请在手机上确认登录。' : `请打开${state.scanner}，扫描二维码。`}
    </p>
  </div>

  return <div className="flex flex-col gap-3">
    {state.kind === 'error' ? <Alert variant="destructive"><AlertDescription>{state.message}</AlertDescription></Alert> : null}
    {state.kind === 'expired' ? <p className="text-muted-foreground" role="status">二维码已失效，请重新获取。</p> : null}
    {state.kind === 'starting' ? <p className="text-muted-foreground" role="status">正在生成二维码…</p> : null}
    <div className="flex flex-wrap gap-2">
      {state.kind === 'error' && state.canRetry ? <Button size="touch" onClick={() => setState({ kind: 'loading' })}>重试</Button>
        : provider === 'netease' ? <Button size="touch" disabled={state.kind === 'starting'} onClick={() => void start()}>网易云扫码</Button>
          : <>
            <Button size="touch" disabled={state.kind === 'starting'} onClick={() => void start('qq')}>QQ扫码</Button>
            <Button variant="outline" size="touch" disabled={state.kind === 'starting'} onClick={() => void start('wechat')}>微信扫码</Button>
          </>}
    </div>
  </div>
}

export function MusicAccountDialog() {
  const [open, setOpen] = useState(false)

  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger render={<Button variant="outline" size="touch" className="music-account-trigger rounded-full" aria-label="音乐账号" />}>
      <QrCodeIcon data-icon="inline-start" aria-hidden="true" /><span className="music-account-label">音乐账号</span>
    </DialogTrigger>
    <DialogContent className="viewer-compact-dialog viewer-music-account-dialog overflow-y-auto">
      <DialogHeader>
        <DialogTitle>音乐账号</DialogTitle>
        <DialogDescription>用手机扫码，在观看端连接你的账号。</DialogDescription>
      </DialogHeader>
      {open ? <Tabs defaultValue="netease" className="gap-4">
        <TabsList size="comfortable" className="w-full" aria-label="音乐平台">
          <TabsTrigger value="netease" className="rounded-full">{providers.netease}</TabsTrigger>
          <TabsTrigger value="qq" className="rounded-full">{providers.qq}</TabsTrigger>
        </TabsList>
        <TabsContent value="netease"><ProviderLogin provider="netease" /></TabsContent>
        <TabsContent value="qq"><ProviderLogin provider="qq" /></TabsContent>
      </Tabs> : null}
    </DialogContent>
  </Dialog>
}
