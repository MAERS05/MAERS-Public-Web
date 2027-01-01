/** 组合清理与备份页面。 */

import { BackupPanel } from './backup-panel'
import { ImageCleanup } from './image-cleanup'

export function CleanupAndBackup({ emptyingTrash, onEmptyTrash }: { emptyingTrash: boolean; onEmptyTrash: () => void }) {
  return <div className="grid gap-8">
    <section aria-labelledby="admin-image-cleanup-heading">
      <div className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="admin-image-cleanup-heading" className="text-base font-medium">图片清理</h2>
        <p className="text-xs text-muted-foreground">回收区位于 <code>_studio/.local/trash/</code></p>
      </div>
      <ImageCleanup emptyingTrash={emptyingTrash} onEmptyTrash={onEmptyTrash} />
    </section>
    <BackupPanel />
  </div>
}
