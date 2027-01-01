/** 把主密码设置流程封装成可供入口和设置页共用的操作。 */

import { newMaster, validatePassword } from '@/lib/keyring-crypto'
import type { EncryptionAction } from './encryption-dialog'
import { loadKeyring, saveKeyring } from './unlock'

export function setupMasterPasswordAction(onSaved?: (keys: Record<string, string>) => Promise<void>): EncryptionAction {
  return {
    title: '设置主密码',
    description: '主密码用于进入后台。设置时会生成恢复码。',
    fields: ['password', 'confirmation'],
    submitLabel: '生成恢复码',
    run: async ({ password, confirmation }) => {
      validatePassword(password, confirmation)
      const snapshot = await loadKeyring()
      if (snapshot.keyring) throw new Error('主密码已设置，请重新打开后台入口。')
      const next = await newMaster(password)
      return { code: next.code, save: async () => {
        await saveKeyring(snapshot, next.ring)
        await onSaved?.({ default: next.raw })
      } }
    },
  }
}
