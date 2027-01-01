/** 按收藏模块组织资料来源配置，并测试服务在当前配置下能否访问。 */

import { useEffect, useState } from 'react'
import { ArrowUpRightIcon, LoaderCircleIcon, PlugZapIcon, SaveIcon, Settings2Icon, Trash2Icon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Badge } from '@/components/ui/badge'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { sourceEndpoint, sourceNames, type TokenProvider } from '@/lib/catalog-source'
import { viewerPages } from '@/lib/viewer-pages'
import { collectionRoutes, type CollectionPage } from './admin-pages'
import { adminRequest, errorMessage } from './api'
import type { ProbeResult, TokenConnection, TokenStatus } from './types'
import { AdminNotice } from './admin-ui'

const settings = {
  amap: {
    description: '开启自动打标签后，提供更精细的地点识别。', tokenLabel: 'Web 服务 Key',
    link: 'https://console.amap.com/dev/key/app',
    guide: '在高德开放平台创建应用，添加 Key 时选择「Web 服务」。实测会用固定坐标验证坐标转换和地点查询。',
    connected: '已查到测试地点',
  },
  netease: {
    description: '使用网易云音乐网页登录会话查询歌曲，并在观看端播放账号可听的音源。', tokenLabel: 'Cookie',
    link: 'https://music.163.com/',
    guide: '登录网易云音乐网页版，在开发者工具的「网络」中打开一条 music.163.com 请求，复制请求标头中的 Cookie 值。',
    connected: '网易云音乐登录已验证',
  },
  qq: {
    description: '使用 QQ 音乐网页登录会话，在观看端播放账号可听的音源。', tokenLabel: 'Cookie',
    link: 'https://y.qq.com/',
    guide: '登录 QQ 音乐网页版并打开个人主页。在开发者工具的「网络」中打开一条 y.qq.com 或 u.y.qq.com 请求，复制请求标头中的 Cookie 值。',
    connected: 'QQ 音乐登录已验证',
  },
  spotify: {
    description: '通过 Spotify 官方 Web API 搜索和收录单曲资料。', tokenLabel: 'Client Secret',
    link: 'https://developer.spotify.com/dashboard',
    guide: '在 Spotify Developer Dashboard 创建启用 Web API 的应用，在应用设置中复制 Client ID 和 Client Secret。开发模式要求应用所有者拥有有效的 Spotify Premium。',
    connected: 'Spotify 单曲查询成功',
  },
  tmdb: {
    description: '在后台搜索影视资料与封面。', tokenLabel: 'API Read Access Token',
    link: 'https://www.themoviedb.org/settings/api',
    guide: '登录 TMDB，打开账号的 API 设置，复制 API Read Access Token。',
    connected: '认证及图片配置读取完成',
  },
  igdb: {
    description: '查询 IGDB 游戏资料与封面。填写 API Key 可使用 Pipeworx 账号额度。', tokenLabel: 'API Key',
    link: 'https://pipeworx.io/account/',
    guide: '登录 Pipeworx，在账号页面的 API Key 一栏复制密钥。',
    connected: 'IGDB 游戏查询成功',
  },
  weread: {
    description: '按中文书名查询书籍与封面。', tokenLabel: 'API Key',
    link: 'https://weread.qq.com/r/weread-skills',
    guide: '登录微信读书，复制账号的 API Key。',
    connected: '书籍查询成功',
  },
} as const

const providersByPage: Partial<Record<CollectionPage, readonly TokenProvider[]>> = {
  albums: ['amap'],
  music: ['netease', 'qq', 'spotify'],
  games: ['igdb'],
  literature: ['weread'],
  films: ['tmdb'],
}
const categories = viewerPages.flatMap(({ id, label, Icon }) => {
  const page = collectionRoutes[id]
  const providers = providersByPage[page]
  return providers ? [{ page, label, Icon, providers }] : []
})
type ConnectionCategory = (typeof categories)[number]

export function ConnectionSettings({ initialProvider, connections, onSaved }: {
  initialProvider: TokenProvider | null
  connections: Partial<Record<TokenProvider, TokenConnection>>
  onSaved: (provider: TokenProvider, value: TokenStatus) => void
}) {
  const initialCategory = categories.find(({ providers }) => providers.some((provider) => provider === initialProvider))
  useEffect(() => {
    if (initialProvider) document.getElementById(`${initialProvider}-settings-heading`)?.scrollIntoView({ block: 'start' })
  }, [initialProvider])

  return <Tabs defaultValue={initialCategory?.page ?? categories[0]?.page}>
    <TabsList size="comfortable" aria-label="连接类别" className="mb-4 w-full sm:w-fit">
      {categories.map(({ page, label, Icon }) => <TabsTrigger key={page} value={page} className="min-w-0 px-2 sm:px-5">
        <Icon aria-hidden="true" className="hidden sm:block" />{label}
      </TabsTrigger>)}
    </TabsList>
    {categories.map((category) => <TabsContent key={category.page} value={category.page} keepMounted>
      <div className="flex flex-col gap-10">
        {category.providers.map((provider) => <ConnectionPanel key={provider} provider={provider} category={category}
          status={connections[provider]?.status ?? null} statusError={connections[provider]?.error ?? ''}
          onSaved={(value) => onSaved(provider, value)} />)}
      </div>
    </TabsContent>)}
  </Tabs>
}

function ConnectionPanel({ provider, category, status, statusError, onSaved }: {
  provider: TokenProvider; category: ConnectionCategory; status: TokenStatus | null; statusError: string; onSaved: (value: TokenStatus) => void
}) {
  const isSpotify = provider === 'spotify'
  const isAmap = provider === 'amap'
  const isPipeworx = provider === 'igdb'
  const name = isPipeworx ? 'Pipeworx' : sourceNames[provider]
  const endpoint = sourceEndpoint(provider)
  const { label, page } = category
  const { description, tokenLabel, link, guide, connected } = settings[provider]
  const isCookie = provider === 'netease' || provider === 'qq'
  const credentialName = isSpotify ? '凭据' : isCookie ? 'Cookie' : isAmap ? '密钥' : '令牌'
  const credentialLabel = isSpotify ? 'Client ID 和 Client Secret' : tokenLabel
  const headingId = `${provider}-settings-heading`
  const [clientId, setClientId] = useState('')
  const [token, setToken] = useState('')
  const [pending, setPending] = useState<'save' | 'test' | 'remove' | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [probe, setProbe] = useState<ProbeResult | null>(null)
  const [testWasInput, setTestWasInput] = useState(false)
  const tokenValue = token.trim()
  const clientIdValue = clientId.trim()
  const credentials = isSpotify ? { clientId: clientIdValue, clientSecret: tokenValue } : { token: tokenValue }
  const hasInput = Boolean(tokenValue || clientIdValue)
  const canSave = Boolean(tokenValue && (!isSpotify || clientIdValue))
  const canTest = hasInput ? canSave : Boolean(status?.configured)
  const saveHint = isCookie ? '保存 Cookie 后即可用于观看端播放。'
    : isAmap ? '保存密钥后即可查询拍摄地点。' : `保存${credentialName}后即可用于${label}查询。`
  const sourceHint = status?.source === 'local' ? `当前使用本机保存的${credentialName}`
    : status?.source === 'environment' ? '当前使用后端环境变量'
    : isAmap ? '高德密钥可选' : status && !isPipeworx ? `请先填写 ${credentialLabel}` : ''

  function clearResult() {
    setProbe(null); setError(''); setMessage('')
  }

  async function save() {
    if (!canSave || pending) return
    setPending('save'); setError(''); setMessage(''); setProbe(null)
    try {
      const value = await adminRequest<TokenStatus>(`${endpoint}/config`, credentials)
      onSaved(value); setToken(''); setClientId(''); setMessage(`${credentialName}已保存到本机，现在可以实测连接。`)
    } catch (reason) { setError(errorMessage(reason)) } finally { setPending(null) }
  }

  async function test() {
    setPending('test'); setError(''); setMessage(''); setProbe(null)
    try {
      const usingInput = hasInput
      const value = await adminRequest<ProbeResult>(`${endpoint}/test`, usingInput ? credentials : {})
      setTestWasInput(usingInput); setProbe(value)
    } catch (reason) { setError(errorMessage(reason)) } finally { setPending(null) }
  }

  async function remove() {
    setPending('remove'); setError(''); setMessage(''); setProbe(null)
    try {
      const value = await adminRequest<TokenStatus>(`${endpoint}/config`, { remove: true })
      onSaved(value); setToken(''); setClientId(''); setMessage(value.source === 'environment' ? '已移除本机配置，当前改用后端环境变量。' : `已移除本机 ${name} 配置。`)
    } catch (reason) { setError(errorMessage(reason)) } finally { setPending(null) }
  }

  return <div className="admin-settings-layout">
    <section className="admin-settings-form" aria-labelledby={headingId}>
      <header className="admin-settings-header">
        <div className="admin-section-title"><Settings2Icon aria-hidden="true" /><div><h2 id={headingId} className="scroll-mt-8">{name} 连接</h2><p>{description}</p></div></div>
      </header>
      <div className="admin-config-state">
        <Badge variant={status?.configured ? 'secondary' : 'outline'}>{status?.configured ? '已配置' : status ? (isPipeworx ? '匿名使用' : '尚未配置') : statusError ? '配置读取失败' : '正在读取配置'}</Badge>
        <span>{sourceHint}</span>
      </div>
      <form onSubmit={(event) => { event.preventDefault(); void save() }}>
        <FieldGroup>
          {isSpotify ? <Field>
            <FieldLabel htmlFor="spotify-client-id">Client ID</FieldLabel>
            <Input id="spotify-client-id" className="h-11" value={clientId} onChange={(event) => { setClientId(event.target.value); clearResult() }}
              placeholder="粘贴 Client ID" autoComplete="off" spellCheck={false} maxLength={128} disabled={Boolean(pending)} />
          </Field> : null}
          <Field>
            <FieldLabel htmlFor={`${provider}-token`}>{tokenLabel}</FieldLabel>
            <Input id={`${provider}-token`} type="password" className="h-11" value={token} onChange={(event) => { setToken(event.target.value); clearResult() }}
              placeholder={status?.configured ? `填写新${credentialName}以替换当前配置` : `粘贴 ${tokenLabel}`} autoComplete="off"
              spellCheck={false} maxLength={isSpotify ? 128 : isCookie ? 16384 : 4096} disabled={Boolean(pending)} />
          </Field>
          <div className="admin-form-actions">
            <Button size="touch" type="submit" className="me-1" disabled={!canSave || Boolean(pending)}>
              {pending === 'save' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <SaveIcon data-icon="inline-start" />}{isCookie ? '保存 Cookie' : `保存${credentialName}`}
            </Button>
            <Button variant="outline" size="touch" type="button" onClick={() => void test()} disabled={!canTest || Boolean(pending)}>
              {pending === 'test' ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : <PlugZapIcon data-icon="inline-start" />}{hasInput ? `实测输入的${credentialName}` : '实测当前连接'}
            </Button>
            <Button variant="ghost" size="touch" type="button" disabled={!status?.localConfigured || Boolean(pending)} onClick={() => void remove()}>
              <Trash2Icon data-icon="inline-start" />移除配置
            </Button>
          </div>
        </FieldGroup>
      </form>
      {pending === 'test' ? <p className="admin-help" role="status">正在连接 {name}…</p> : null}
      {error || (statusError && !status) ? <AdminNotice title="操作未完成" error>{error || statusError}</AdminNotice> : null}
      {message ? <AdminNotice title="配置已更新">{message}</AdminNotice> : null}
      {probe ? <AdminNotice title={isCookie ? '连接成功' : '真实 API 连接成功'}>{connected}{isAmap ? `「${probe.message}」` : ''}，用时 {probe.elapsedMs} ms。{testWasInput ? saveHint : null}<span className="admin-probe-time">{new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(probe.checkedAt))}</span></AdminNotice> : null}
    </section>
    <aside className="admin-settings-guide" data-provider={provider}>
      <h2>{isSpotify ? '获取 Spotify 应用凭据' : isAmap ? '获取高德地图 Key' : isCookie ? '从哪里获取 Cookie' : '从哪里获取令牌'}</h2><p>{guide}</p>
      <a href={link} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'outline', size: 'touch' })}>{isSpotify ? '打开 Spotify 开发者后台' : isCookie ? `打开${name}` : `打开 ${name} API 设置`}<ArrowUpRightIcon data-icon="inline-end" /></a>
      {status?.configured ? <>
        <Separator className="my-4" />
        <a href={`#${page}`} className={buttonVariants({ variant: 'secondary', size: 'touch' })}>去管理{label}<ArrowUpRightIcon data-icon="inline-end" /></a>
      </> : null}
    </aside>
  </div>
}
