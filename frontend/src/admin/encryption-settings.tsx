/** 管理密码组、主密码、恢复码和桌面免密选项。 */

import { useDeferredValue, useEffect, useState } from 'react'
import { KeyRoundIcon, LoaderCircleIcon, PlusIcon, SearchIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { AdminNotice } from './admin-ui'
import { adminRequest, errorMessage } from './api'
import { EncryptionDialog, ResetMasterPasswordDialog, type EncryptionAction } from './encryption-dialog'
import { setupMasterPasswordAction } from './encryption-actions'
import {
  checkNewMaster, managementKeys, newGroupKey, newRecovery, passwordSlot,
  refreshContentAccess, rotateMaster, validatePassword, verifyMaster, type Keyring, type PasswordGroup,
} from '@/lib/keyring-crypto'
import { matchesAnySearch } from '@/lib/search'
import { loadKeyring, saveKeyring, startAdminSession, type KeyringSnapshot } from './unlock'

type LocalAccess = { enabled: boolean }
type GroupContent = { scope: string; title: string; items: number }
const newPasswordFields = ['password', 'confirmation'] as const
const scopeNames: Record<string, string> = {
  photos: '图片', music: '音乐', radio: '电台', video: '视频', videos: '影视', literature: '书单', games: '游戏', space: '网站',
}

export function EncryptionSettings({ onKeyringConfigured }: { onKeyringConfigured: (unlocked: boolean) => void }) {
  const [snapshot, setSnapshot] = useState<KeyringSnapshot | null>(null)
  const [local, setLocal] = useState<LocalAccess>({ enabled: false })
  const [revision, setRevision] = useState(0)
  const [action, setAction] = useState<EncryptionAction | null>(null)
  const [resetting, setResetting] = useState(false)
  const [updatingLocal, setUpdatingLocal] = useState(false)
  const [viewingGroup, setViewingGroup] = useState('')
  const [groupView, setGroupView] = useState<{ name: string; entries: GroupContent[] } | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [groupSearch, setGroupSearch] = useState('')
  const groupQuery = useDeferredValue(groupSearch.trim().toLowerCase())

  useEffect(() => {
    const controller = new AbortController()
    void Promise.all([loadKeyring(controller.signal), adminRequest<LocalAccess>('/crypto/local-access', undefined, controller.signal)])
      .then(([keyring, access]) => {
        if (controller.signal.aborted) return
        setSnapshot(keyring)
        setLocal(access)
      })
      .catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason)) })
    return () => controller.abort()
  }, [revision])

  function reload() {
    setError('')
    setSnapshot(null)
    setRevision((value) => value + 1)
  }

  function saved(message: string) {
    setNotice(message)
    reload()
  }

  async function refreshSession(keys: Record<string, string>, remember = false) {
    try {
      await startAdminSession(keys, remember)
      onKeyringConfigured(true)
    } catch {
      onKeyringConfigured(false)
    }
  }

  async function toggleLocalAccess() {
    setUpdatingLocal(true)
    setError('')
    setNotice('')
    try {
      const access = await adminRequest<LocalAccess>('/crypto/local-access', { enabled: !local.enabled })
      setLocal(access)
      setNotice(access.enabled ? '本机免密管理已启用' : '本机免密管理已关闭')
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setUpdatingLocal(false)
    }
  }

  if (!snapshot) return error ? <div className="max-w-xl">
    <AdminNotice title="加密设置读取失败" error>{error}</AdminNotice>
    <Button type="button" variant="outline" onClick={reload}>重新读取</Button>
  </div> : <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
    <LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />正在读取加密设置
  </p>

  const currentSnapshot = snapshot
  const ring = currentSnapshot.keyring
  const groups = Object.entries(ring?.groups ?? {}).sort(([, a], [, b]) => a.name.localeCompare(b.name, 'zh-CN-u-co-pinyin'))
  const visibleGroups = groups.filter(([, group]) => !groupQuery || matchesAnySearch([group.name], groupQuery))

  async function updateGroups(next: Keyring, master: string, message: string) {
    const updated = await refreshContentAccess(next, master)
    const keys = await managementKeys(updated, master)
    await saveKeyring(currentSnapshot, updated)
    await refreshSession(keys)
    saved(message)
  }

  function setup() {
    if (!snapshot || ring) return
    setAction(setupMasterPasswordAction(async (keys) => {
      await refreshSession(keys)
      saved('主密码已设置')
    }))
  }

  function manageMaster(mode: 'password' | 'recovery' | 'rotation') {
    if (!snapshot || !ring) return
    const recovery = mode === 'recovery'
    const rotation = mode === 'rotation'
    const title = recovery ? '更换恢复码' : rotation ? '更换主密钥' : '修改主密码'
    setAction({
      title,
      description: recovery ? '确认写入后，本机密钥环将使用新的恢复码。'
        : rotation ? '更换前会创建本机备份。更换时会用新的主密钥重新包裹各密码组的数据密钥。' : undefined,
      fields: recovery ? ['current'] : ['current', ...newPasswordFields],
      submitLabel: recovery || rotation ? '生成恢复码' : '保存主密码',
      run: async ({ current, password, confirmation }) => {
        if (!recovery) validatePassword(password, confirmation)
        const raw = await verifyMaster(ring, current)
        if (recovery) {
          const { code, rc } = await newRecovery(raw)
          return { code, save: async () => {
            await saveKeyring(snapshot, { ...ring, rc })
            saved('恢复码已更换')
          } }
        }
        await checkNewMaster(ring, password)
        if (rotation) {
          const next = await rotateMaster(ring, raw, password)
          const keys = await managementKeys(next.ring, next.raw)
          return { code: next.code, save: async () => {
            await adminRequest('/crypto/rotation', {
              expected_dek_id: ring.dek_id, expected_keyring_revision: snapshot.revision,
              keyring: { ...next.ring, updated: new Date().toISOString() },
            }, undefined, 300_000)
            await refreshSession(keys, local.enabled)
            saved('主密钥已更换，旧密钥环已备份')
          } }
        }
        await saveKeyring(snapshot, { ...ring, pw: await passwordSlot(raw, password) })
        saved('主密码已修改')
      },
    })
  }

  function manageSecondary() {
    if (!snapshot || !ring) return
    setAction({
      title: ring.content ? '修改副密码' : '设置副密码',
      fields: ['current', ...newPasswordFields],
      run: async ({ current, password, confirmation }) => {
        validatePassword(password, confirmation)
        if (current === password) throw new Error('副密码不能与主密码相同')
        const raw = await verifyMaster(ring, current)
        const content = { ...await newGroupKey('content', password, raw), wraps: {} }
        await saveKeyring(snapshot, await refreshContentAccess({ ...ring, content }, raw))
        saved('副密码已保存')
      },
    })
  }

  function createGroup() {
    if (!ring) return
    setAction({
      title: '新建密码组',
      description: '组密码仅解锁本组，主密码也可管理本组。',
      fields: ['name', 'current', ...newPasswordFields],
      submitLabel: '创建',
      run: async ({ name, current, password, confirmation }) => {
        const groupName = name.trim()
        if (!groupName) throw new Error('请输入密码组名称')
        validatePassword(password, confirmation)
        const raw = await verifyMaster(ring, current)
        const id = 'g_' + crypto.randomUUID().replaceAll('-', '')
        const group = { ...await newGroupKey(id, password, raw), name: groupName }
        await updateGroups({ ...ring, groups: { ...ring.groups, [id]: group } }, raw, '密码组已创建')
      },
    })
  }

  async function viewGroup(id: string, group: PasswordGroup) {
    if (viewingGroup) return
    setViewingGroup(id)
    setError('')
    try {
      const value = await adminRequest<{ groups: Record<string, GroupContent[]> }>('/crypto/group-content')
      setGroupView({ name: group.name, entries: (value.groups[id] ?? []).slice()
        .sort((a, b) => (scopeNames[a.scope] ?? a.scope).localeCompare(scopeNames[b.scope] ?? b.scope, 'zh-CN-u-co-pinyin') || a.title.localeCompare(b.title, 'zh-CN-u-co-pinyin')) })
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setViewingGroup('')
    }
  }

  function manageGroup(id: string, group: PasswordGroup, mode: 'rename' | 'password' | 'delete') {
    if (!snapshot || !ring) return
    const title = { rename: '重命名密码组', password: '重设组密码', delete: '删除空密码组' }[mode]
    setAction({
      title,
      description: mode === 'delete' ? '确认删除「' + group.name + '」？' : group.name,
      fields: mode === 'rename' ? ['name'] : mode === 'password' ? ['current', ...newPasswordFields]
        : ['current'],
      name: group.name,
      destructive: mode === 'delete',
      submitLabel: mode === 'delete' ? '删除密码组' : undefined,
      run: async ({ name, current, password, confirmation }) => {
        const nextGroups = { ...ring.groups }
        if (mode === 'rename') {
          const groupName = name.trim()
          if (!groupName) throw new Error('请输入密码组名称')
          await saveKeyring(snapshot, { ...ring, groups: { ...nextGroups, [id]: { ...group, name: groupName } } })
          saved('组名已保存')
          return
        }
        const raw = await verifyMaster(ring, current)
        if (mode === 'password') {
          validatePassword(password, confirmation)
          const groupKey = (await managementKeys(ring, raw))[id]
          await saveKeyring(snapshot, { ...ring, groups: { ...nextGroups, [id]: { ...group, pw: await passwordSlot(groupKey, password) } } })
          saved('组密码已重设')
          return
        }
        delete nextGroups[id]
        await updateGroups({ ...ring, groups: nextGroups }, raw, '密码组已删除')
      },
    })
  }

  function removeGroup(id: string, group: PasswordGroup) {
    if (snapshot?.usage[id]) {
      setError('存在关联加密内容，请清空后删除。')
      return
    }
    manageGroup(id, group, 'delete')
  }

  return <div className="max-w-3xl divide-y divide-border">
    <section className="flex flex-col gap-3 pb-5" aria-labelledby="encryption-master">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-base font-medium" id="encryption-master">主密码</h2>
        <Badge variant={ring ? 'secondary' : 'outline'}>{ring ? '已设置' : '未设置'}</Badge>
      </div>
      {ring ? <div className="admin-form-actions">
        <Button type="button" size="touch" onClick={() => manageMaster('password')}>修改主密码</Button>
        <Button type="button" variant="outline" size="touch" onClick={() => manageMaster('rotation')}>更换主密钥</Button>
      </div> : Object.keys(snapshot.usage).length ? <AdminNotice title="需要恢复密钥环" error>
        已有加密内容。请先恢复与内容匹配的完整密钥环备份。
      </AdminNotice> : <div><Button type="button" size="touch" onClick={setup}><KeyRoundIcon data-icon="inline-start" />设置主密码</Button></div>}
    </section>
    {ring ? <>
      <section className="flex flex-col gap-3 py-5" aria-labelledby="encryption-recovery">
        <h2 className="text-base font-medium" id="encryption-recovery">恢复码</h2>
        <div className="admin-form-actions">
          <Button type="button" variant="outline" size="touch" onClick={() => manageMaster('recovery')}>更换恢复码</Button>
          <Button type="button" variant="outline" size="touch" onClick={() => setResetting(true)}>重置主密码</Button>
        </div>
      </section>
      <section className="flex flex-col gap-3 py-5" aria-labelledby="encryption-local">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-medium" id="encryption-local">本机免密管理</h2>
          <Badge variant={local.enabled ? 'secondary' : 'outline'}>{local.enabled ? '已启用' : '未启用'}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">启用后，从本机 Maersy.exe 打开后台时可用当前 Windows 用户身份验证。</p>
        <div><Button type="button" variant="outline" size="touch" disabled={updatingLocal} onClick={() => void toggleLocalAccess()}>
          {updatingLocal ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}
          {local.enabled ? '关闭免密管理' : '启用免密管理'}
        </Button></div>
      </section>
      <section className="flex flex-col gap-3 py-5" aria-labelledby="encryption-secondary">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-medium" id="encryption-secondary">副密码</h2>
          <Badge variant={ring.content ? 'secondary' : 'outline'}>{ring.content ? '已设置' : '未设置'}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">用于解锁内容密码组。</p>
        <div><Button type="button" variant="outline" size="touch" onClick={manageSecondary}>{ring.content ? '修改副密码' : '设置副密码'}</Button></div>
      </section>
      <section className="flex flex-col gap-3 pt-5" aria-labelledby="encryption-groups">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-medium" id="encryption-groups">密码组</h2>
          <div className="flex flex-wrap items-center gap-2">
            <InputGroup className="h-11 w-44 sm:w-56">
              <InputGroupInput aria-label="搜索密码组" placeholder="搜索密码组" title="支持中文、拼音全拼和拼音首字母" value={groupSearch}
                onChange={(event) => setGroupSearch(event.target.value)} />
              <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
            </InputGroup>
            <Button type="button" variant="outline" size="touch" onClick={createGroup}><PlusIcon data-icon="inline-start" />新建密码组</Button>
          </div>
        </div>
        {groups.length === 0 ? <p className="text-sm text-muted-foreground">暂无密码组</p> : null}
        {groups.length ? visibleGroups.length ? <ul className="admin-scroll-list divide-y divide-border">
          {visibleGroups.map(([id, group]) => <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="min-w-0">
              <p className="wrap-anywhere text-sm font-medium">{group.name}</p>
              <p className="text-xs text-muted-foreground">{snapshot.usage[id] ?? 0} 项关联内容</p>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {snapshot.usage[id] ? <Button type="button" variant="ghost" size="touch" disabled={Boolean(viewingGroup)} onClick={() => void viewGroup(id, group)}>
                {viewingGroup === id ? <LoaderCircleIcon data-icon="inline-start" className="animate-spin" /> : null}查看
              </Button> : null}
              <Button type="button" variant="ghost" size="touch" onClick={() => manageGroup(id, group, 'rename')}>重命名</Button>
              <Button type="button" variant="ghost" size="touch" onClick={() => manageGroup(id, group, 'password')}>重设组密码</Button>
              <Button type="button" variant="ghost" size="touch" onClick={() => removeGroup(id, group)}>删除</Button>
            </div>
          </li>)}
        </ul> : <p className="text-sm text-muted-foreground">没有找到匹配的密码组。</p> : null}
      </section>
    </> : null}
    {notice ? <AdminNotice title={notice} /> : null}
    {error ? <AdminNotice title="操作未完成" error>{error}</AdminNotice> : null}
    {action ? <EncryptionDialog action={action} onClose={() => setAction(null)} /> : null}
    {resetting ? <ResetMasterPasswordDialog onClose={() => setResetting(false)} onRecovered={() => saved('主密码已重置')} /> : null}
    {groupView ? <Dialog open onOpenChange={(open) => { if (!open) setGroupView(null) }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>「{groupView.name}」关联的内容</DialogTitle>
          <DialogDescription>这些类别受该密码组保护，解锁后才能看到其中的具体内容。</DialogDescription>
        </DialogHeader>
        {groupView.entries.length ? <ul className="divide-y divide-border">
          {groupView.entries.map((entry) => <li key={`${entry.scope}:${entry.title}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <p className="wrap-anywhere min-w-0 text-sm font-medium">{entry.title}</p>
            <p className="text-xs text-muted-foreground">{scopeNames[entry.scope] ?? entry.scope} · {entry.items} 项内容</p>
          </li>)}
        </ul> : <p className="text-sm text-muted-foreground">当前没有查询到该组的类别。</p>}
      </DialogContent>
    </Dialog> : null}
  </div>
}
