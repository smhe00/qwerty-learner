# QWERTY Plus · 当前云同步架构

> 核对日期：2026-12-26；已部署代码基线 `fa02ee1`（`product/main`、`edgeone-test`、`master` 一致）。本文是现行实现导读，不替代协议测试或实时部署核验。
> 原 V1/V3 架构正文已原样保存到 [历史副本](./history/CLOUD_SYNC_ARCHITECTURE_PRE_V4.md)，不可继续作为现行实现说明。

## 1. 版本与协议命名

| 名称 | 含义 |
| --- | --- |
| `1.0.0` | 产品 package 版本；精确运行版本以源代码 SHA（`/source-commit.txt`）为准。 |
| `qwerty-backup-v4` | 标准完整备份格式（gzip，支持 >32 MiB 多段封装 `v4-gzip.ts`）。 |
| `sql-sync-v1` | 当前主云同步协议，基于 EdgeOne Makers PostgreSQL（PostgREST HTTPS Data API）。 |
| S1 / S2 / `/api/sync/v2` / `.v1` key | 工作区隔离层、历史兼容路由与持久化 key 名称；SQL 模式启用后不走 Blob 主链路。 |

## 2. 部署、存储后端与身份

- `product/main` 是开发集成线；GitHub Pages 禁用云能力。
- `master`（`https://q.smhe.cn`，`branch=master`）与 `edgeone-test`（`https://t.smhe.cn`，`branch=etest`）均绑定共享的 **EdgeOne Makers PostgreSQL（`t_pg`，环境变量前缀 `MY_PG`）**，同一账号在两站共享学习记忆。
- 服务端通过 [edgeone-pg-client.js](../cloud-functions/_shared/storage/edgeone-pg-client.js) 检测到授权分支与 `MY_PG_URL`/`MY_PG_SECRET_KEY` 后，通过 `withPostgresStore` 将全量 `getStore()` 透明路由至 `public.qwerty_kv`，对外广播 `storageBackend: "postgres"` 与能力 `sql-sync-v1`、`sql-keepalive-v1`，**主业务 0 EdgeOne Blob 流量**。
- 保留**单账号单有效会话**。匿名与账号工作区隔离；已有账号登录不自动吸收匿名数据。认证、工作区归属和单标签页独占写者锁（Web Locks）是三种独立约束。

## 3. PostgreSQL 数据模型（`sql-sync-v1` + v2 压缩升级）

建表与升级脚本见 [edgeone-pg-v1.sql](./sql/edgeone-pg-v1.sql) 与 [edgeone-pg-v1-upgrade-v2.sql](./sql/edgeone-pg-v1-upgrade-v2.sql)（重建库或迁移至 Supabase 等 PostgREST 兼容数据库时按顺序执行）：

- **7 张核心表（均开启 RLS，仅服务端 `service_role` 可访问）**：
  - `qwerty_kv`：替代旧 Blob 承载账号身份、认证/会话版本、限流与元数据；[edgeone-pg-kv.js](../cloud-functions/_shared/storage/edgeone-pg-kv.js) 对 `{ onlyIfNew: true }` 使用数据库原生 `INSERT` 主键防重（重复返回 `409`）。
  - `qwerty_sync_accounts`：账号同步头（`revision`、`next_seq`、`logical_fingerprint`、`navigation`、`settings`、`learn_runtime`、`database_meta`、`word_record_count`）。
  - `qwerty_sync_chunks`：`wordRecords`、`chapterRecords`、`reviewRecords`、`achievementEvents`、`achievementStates` 的 gzip 分片，v2 升级后以二进制 `payload_bin`（`bytea`）+ 400 行自适应分片存储。
  - `qwerty_review_word_states`：按 `(owner_id, dict, word)` 独立存储 FSRS 复习调度状态，增量更新仅写变动词条。
  - `qwerty_sync_stage_chunks` / `qwerty_sync_stage_reviews`：大批量首次导入（42,000+ 记录）的分批暂存表，由提交 RPC 原子转正并清理。
  - `qwerty_sync_receipts`：基于 `request_id` 的提交幂等回执（每账号滚动保留最近 64 条）。
- **核心 RPC**：
  - `qwerty_sql_commit`：行级锁 `FOR UPDATE` + `base_revision` CAS + `request_id` 幂等重放，单事务完成暂存/内联分片转正、`replaceAll` 替换与版本推进。
  - `qwerty_sql_pull`（v2）：单次 RPC 分页拉取账号头 + 增量分片（`bytea` 转 compact Base64）+ 复习状态；客户端每页 `chunkLimit = 50`、`reviewLimit = 400`。
  - `qwerty_sql_delete_account`：账号注销时原子清除该账号全部 SQL 记录。

## 4. 同步时机、秒开快路径与自动合并

SQL 同步执行器位于 [sql-sync-executor.ts](../src/sync/sql-sync-executor.ts)，仅在预挂载 S1 独占写者锁下运行，不与已挂载 React 并发写 IndexedDB：

- **启动秒开快路径（`startup: true`）**：打开或刷新页面时先并发读取本地轻量基线和 `/api/sync/sql/meta`。若云端 `revision` 与 `logicalFingerprint` 均与本地基线一致且云端分片数未超过合并阈值，直接返回 `upload-deferred` 挂载页面，跳过全库 2 万条 IndexedDB 导出与 SHA-256 计算。
- **按阶段同步（无每词后台写入）**：SQL 模式下已停用每词后台推送与旧 M3 事件链。桌面 Learn 的**每阶段（Block）结束后自动同步默认开启**（[learn-block-sync.ts](../src/sync/learn-block-sync.ts)，可在设置中按账号关闭），每日完成仍自动同步；Typing 打字与手机端结算页实时写入本地 IndexedDB，待显式同步、Block 结算或下次云端变更时统一同步。
- **自动分片合并**：`/api/sync/sql/meta` 通过 `GET + Prefer: count=exact`（带返回行数兜底）返回实时 `chunkCount`。当 `chunkCount > Math.max(120, Math.ceil(wordRecordCount / 400) + 60)` 时，在 NOOP 或增量提交时机自动以 `replaceAll: true` + `base_revision` CAS 原子重打包成 400 行 `bytea` 大块；若遇并发冲突或网络异常则安全降级不阻塞进入页面。
- **无损冲突合并**：双端分叉时拉取云端完整数据，经 [automatic-v4-browser.ts](../src/sync/automatic-v4-browser.ts) 在隔离临时库执行六表无损合并（含 FSRS 重算、三路导航合并与同计划每日会话合并），校验通过后写回云端并通过拉取日志 + 原子回滚事务更新本地。
- **只读云端 V4 下载**：[cloud-v4-backup-ui.ts](../src/sync/cloud-v4-backup-ui.ts) 在 SQL 模式下直接从 `t_pg` 拉取全部分片、校验 SHA-256 逻辑指纹后经 `compressCloudV4` 打包标准 `.gz` 文件下载，与本地 V4 导入格式完全一致。

## 5. 保活、维护与运维边界

- **定时保活与孤儿暂存清理**：[edgeone.json](../edgeone.json) 配置了 `pg-daily-keepalive`（每日 `04:00 Asia/Shanghai` 请求 `GET /api/cron/keepalive`），执行轻量 `SELECT key FROM qwerty_kv LIMIT 1` 防止免费版连续 7 天无请求暂停，并顺带清理 `qwerty_sync_stage_*` 中超过 24 小时的孤儿暂存行；`GET /api/health?db=1` 保持纯只读数据库探活。
- **设置页收敛**：[CloudSyncSetting.tsx](../src/sync/CloudSyncSetting.tsx) 提供「立即同步」「每阶段结束后同步」「查看云端状态」「下载云端备份」；旧版仅面向 Blob V2 的「恢复同步」按钮已移除。
- **安全与隐私边界**：云备份不提供客户端 E2EE；所有密钥仅存于服务端环境变量，日志与测试产物不得包含密码、令牌或用户备份。手动 V4 导入始终是明确替换当前工作区，不是自动合并。
- **实验范围**：圈子 API 仍为独立实验能力，见 [圈子 API 边界](./CIRCLE_PUBLIC_API_LAUNCH_20261017.md)。
