/**
 * Unified standard V4 cloud backup export. Read-only, independent of local
 * RecordDB and Sync baseline; exported .gz is accepted by local V4 import.
 */
import { getSyncV2Meta, getSyncV2Snapshot, getSyncV2SnapshotBinary } from './api'
import { loadAuth } from './auth'
import { samePinnedRemote, verifyPinnedCloudArchive } from './v2-recovery-archive'
import { verifyDownloadedWorkspaceV4 } from './v2-verify-remote'
import { workspaceRegistryPort } from './workspace-vault'
import type { GuardedWorkspaceBoot } from './workspace-bootstrap'

function elt<K extends keyof HTMLElementTagNameMap>(tag: K, value = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.textContent = value
  return node
}
export async function renderCloudV4BackupUI(
  root: HTMLElement | null,
  boot: GuardedWorkspaceBoot,
): Promise<void> {
  if (!root || boot.mode !== 'isolated' || boot.registry.pending ||
      boot.registry.active.kind !== 'account') {
    throw new Error('云端 V4 备份需要当前 S1 已登录账户')
  }
  const id = boot.registry.active.accountId
  const auth = loadAuth({ preserveExpired: true })
  if (!auth || auth.user.userId !== id || auth.expiresAt * 1000 <= Date.now()) {
    throw new Error('云端备份下载需要当前账号的有效登录会话；本地导入不需要旧账号密码')
  }
  const checkOwner = async () => {
    const current = await workspaceRegistryPort.read()
    const signed = loadAuth({ preserveExpired: true })
    if (current.pending || current.generation !== boot.registry.generation ||
        current.active.kind !== 'account' || current.active.accountId !== id ||
        signed?.user.userId !== id || signed.token !== auth.token ||
        signed.expiresAt * 1000 <= Date.now()) {
      throw new Error('下载期间登录会话或当前工作区已变更')
    }
  }
  const panel = elt('section')
  panel.className = 'guarded-data-page'
  panel.style.cssText = 'max-width:690px;margin:6vh auto;padding:24px;font:15px/1.7 system-ui;color:var(--focus-text,#334155)'
  const title = elt('h1', '导出云端完整 Backup V4')
  title.style.cssText = 'font-size:24px;font-weight:600'
  const info = elt('p', '下载的是当前登录账号的云端学习数据，不修改本机记录，也不会上传或覆盖云端。与「设置 → 本地备份 → 导入 V4」使用完全一致的文件格式。')
  const status = elt('p', '正在只读检查云端版本…')
  status.setAttribute('role', 'status')
  status.style.cssText = 'white-space:pre-wrap'
  const save = elt('button', '下载标准 V4 文件（.gz）')
  save.type = 'button'
  save.disabled = true
  save.style.cssText = 'display:block;margin:18px 0;padding:10px;border:1px solid #64748b'
  const cancel = elt('button', '返回学习')
  cancel.type = 'button'
  cancel.addEventListener('click', () => window.location.replace('/'))
  panel.append(title, info, status, save, cancel)
  root.replaceChildren(panel)
  await checkOwner()
  const { supportsSqlSyncV1 } = await import('./sql-sync-capability')
  if (await supportsSqlSyncV1()) {
    const [{ getSqlSyncMeta, pullAllSqlSyncDelta }, { assembleWorkspaceFromSqlPull }, { compressCloudV4 }] = await Promise.all([
      import('./sql-sync-api'),
      import('./sql-sync-codec'),
      import('./v4-gzip'),
    ])
    const pinnedSql = await getSqlSyncMeta(auth.token)
    if (!pinnedSql.hasData || !pinnedSql.logicalFingerprint) {
      status.textContent = '该账号云端 SQL 暂无可以下载的备份。'
      return
    }
    status.textContent = `云端 SQL 第 ${pinnedSql.revision} 版（共 ${pinnedSql.wordRecordCount} 条作答），标准 Backup V4。将校验完整性后下载。`
    save.disabled = false
    let busySql = false
    save.addEventListener('click', () => {
      if (busySql) return
      busySql = true
      save.disabled = true
      void (async () => {
        status.textContent = '正在从云端 SQL 拉取全部分片、复习状态并校验逻辑指纹…'
        await checkOwner()
        const pulled = await pullAllSqlSyncDelta(auth.token, 0)
        if (
          !pulled.hasData ||
          !pulled.logicalFingerprint ||
          pulled.revision !== pinnedSql.revision ||
          pulled.logicalFingerprint !== pinnedSql.logicalFingerprint ||
          !pulled.navigation ||
          !pulled.settings ||
          !pulled.learnRuntime ||
          !pulled.databaseMeta
        ) {
          throw new Error('云端 SQL 版本在导出期间发生变化，请刷新后重试')
        }
        const snapshot = await assembleWorkspaceFromSqlPull({
          accountId: id,
          logicalFingerprint: pulled.logicalFingerprint,
          navigation: pulled.navigation,
          settings: pulled.settings,
          learnRuntime: pulled.learnRuntime,
          databaseMeta: pulled.databaseMeta,
          chunks: pulled.chunks,
          reviewStates: pulled.reviewStates,
          baseSnapshot: null,
        })
        await checkOwner()
        const latestSql = await getSqlSyncMeta(auth.token)
        if (!latestSql.hasData || latestSql.revision !== pinnedSql.revision || latestSql.logicalFingerprint !== pinnedSql.logicalFingerprint) {
          throw new Error('云端 SQL 版本在导出期间发生变化，请重新读取云端状态')
        }
        status.textContent = '校验通过，正在打包标准 V4 压缩文件…'
        const raw = new TextEncoder().encode(JSON.stringify(snapshot))
        const bytes = await compressCloudV4(raw)
        const { saveAs } = await import('file-saver')
        saveAs(
          new Blob([bytes], { type: 'application/gzip' }),
          'Qwerty-Plus-CLOUD-Backup-V4-r' + pinnedSql.revision + '.gz',
        )
        status.textContent = '已触发标准 V4 文件下载；云端与本地数据均未修改。'
      })().catch((error) => {
        status.textContent = '云端备份失败（没有执行云端写入）：' + (error instanceof Error ? error.message : String(error))
        busySql = false
        save.disabled = false
      })
    })
    return
  }
  const pinned = await getSyncV2Meta(auth.token)
  if (!pinned.hasData) {
    status.textContent = '该账号云端没有可以下载的备份。'
    return
  }
  if (pinned.clientFormatVersion !== 'qwerty-backup-v4') {
    status.textContent = '云端不是 V4 格式，旧备份已停止支持；不会下载、修改或覆盖任何数据。'
    return
  }
  status.textContent = '云端 Revision ' + pinned.revision + '，标准 Backup V4。将校验完整性后下载。'
  save.disabled = false
  let busy = false
  save.addEventListener('click', () => {
    if (busy) return
    busy = true
    save.disabled = true
    void (async () => {
      status.textContent = '正在校验云端原始压缩文件、Revision 与 SHA-256…'
      await checkOwner()
      const remote = pinned.storageEncoding === 'binary'
        ? await getSyncV2SnapshotBinary(auth.token)
        : await getSyncV2Snapshot(auth.token)
      const bytes = await verifyPinnedCloudArchive(pinned, remote)
      await verifyDownloadedWorkspaceV4(id, pinned, remote)
      await checkOwner()
      const latest = await getSyncV2Meta(auth.token)
      if (!samePinnedRemote(pinned, latest)) {
        throw new Error('云端 Revision 在导出期间发生变化，请重新读取云端状态')
      }
      const { saveAs } = await import('file-saver')
      saveAs(new Blob([bytes], { type: 'application/gzip' }),
        'Qwerty-Plus-CLOUD-Backup-V4-r' + pinned.revision + '.gz')
      status.textContent = '已触发标准 V4 文件下载；云端与本地数据均未修改。'
    })().catch(error => {
      status.textContent = '云端备份失败（没有执行云端写入）：' +
        (error instanceof Error ? error.message : String(error))
      busy = false
      save.disabled = false
    })
  })
}
