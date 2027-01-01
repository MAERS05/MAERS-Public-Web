/** 展示存储同步进度，并请求在任务边界暂停同步。 */

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { errorMessage, pauseStorageSync, type StorageProgress } from './api'

export function StoragePauseButton({ progress }: { progress: StorageProgress | null }) {
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  if (!progress?.canPause) return null
  const pausing = sending || progress.pauseRequested

  async function pause() {
    setSending(true)
    setError('')
    try { await pauseStorageSync() }
    catch (reason) { setError(errorMessage(reason)) }
    finally { setSending(false) }
  }

  return <div className="grid justify-items-start gap-2">
    <Button type="button" variant="outline" size="touch" disabled={pausing} onClick={() => void pause()}>
      {pausing ? '正在暂停…' : '暂停同步'}
    </Button>
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
  </div>
}
