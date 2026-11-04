# Phase 4 实施记录：最终验收和收尾

日期：2026-11-01  
分支：`develop`  
实施角色：GPT-6.1-Sol xhigh

## 阶段边界

Phase 2 和 Phase 3 已由 Astra 核验 Ready。本阶段只做最终验证、临时副本 smoke、
Git 差异整理和交付文档，没有新增功能，没有修改数据库 schema，没有执行迁移脚本
或 `--apply`，没有修改真实数据库、书库、封面、配置或 Git 历史。

真实数据库只使用 SQLite `OPEN_READONLY` 检查。所有会写数据库的应用 smoke 都使用
从真实数据库复制出来的临时 SQLite 副本，临时目录在 smoke 结束后删除。

## 测试和构建证据

阶段 0/1/2/3 汇总定向命令：

```text
node --test test/source-key.test.js test/migrate-metadata-two-tables.test.js test/database.test.js test/metadata-ownership-contract.test.js test/book_detail.test.js test/library-application.test.js test/audit-metadata-source.test.js test/audit.test.js test/ehviewer-repair.test.js test/dedupe-review.test.js test/dedupe-title.test.js test/ai-dedupe-integration.test.js test/ai-review-service.test.js test/import-sqlite.test.js test/collection-lan-compat.test.js
```

结果：`tests 216 / pass 216 / fail 0`。

全量命令：

```text
npm run test:audit
```

结果：`tests 540 / pass 540 / fail 0`。

语法、构建和差异检查实际执行并通过：

```text
node --check index.js
node --check server/index.js
node --check server/runtime.js
node --check server/lanraragi.js
node --check modules/database.js
node --check modules/book_detail.js
node --check modules/library_application.js
node --check modules/metadata_application.js
npm run build
git diff --check
```

所有语法检查和构建 exit `0`；`git diff --check` 无错误，仅有已有的 LF/CRLF
转换警告。构建只生成被 `.gitignore` 忽略的 `dist` 工件。

`npm run test:browser -- --list` exit `0`，列出 8 个现有 smoke 脚本：
`ai-analysis`、`ai-inspector`、`audit-metadata-source`、`book-list-view`、
`dedupe-review`、`page-recovery-offset`、`page-recovery-write-selection`、
`startup-loading`。

内置 Chromium 仍有 `spawn UNKNOWN`，没有为它增加兼容层；Phase 3 已使用系统
Chrome 对同一构建产物完成集合歧义 smoke，结果为
`browserSmoke=collection-ambiguous-hash, ok=true, visibleIds=[one,two,c]`。

## 临时 Web runtime 和普通读写 smoke

临时 smoke 复制两个真实 SQLite 文件到临时目录，启动 `createServer`/`createWebRuntime`
并使用临时 library 根目录，`canMutateLibrary=true`，`enableLanraragiCompat=true`。
实际结果如下：

```json
{
  "smoke": "phase4-temp-web-runtime",
  "ok": true,
  "startup": { "health": "ok", "initialized": true, "mangas": 7747 },
  "ordinaryRead": { "searchFoundTarget": true, "detailIds": ["d0ulQ5eWJPenPXrOqnTPx", "iVgcYAkmcn8IebxpCygcW"] },
  "sameHash": "4b0f15dc8afdcfd9311e3220e49c1faecd134a6e",
  "lan": { "ambiguousStatus": 409, "selectedStatus": 200 },
  "sourceRefresh": { "sourceKey": "exhentai:3900000:phase4smoke", "metadataTitle": "Phase 4 source title" },
  "patchRating": { "zero": true, "nullFallsBackToMetadata": true, "explicitOverride": 2.5 },
  "resetMetadata": { "metadataKey": null, "url": null, "metadataRetained": true },
  "partialFailure": { "error": "PHASE4_FORCED_MANGA_FAILURE", "metadataRetained": true },
  "api": { "runtime": "web", "audit": 200, "ai": 200 }
}
```

这覆盖了新 schema 启动、列表、搜索、详情、同 hash 多实例、LAN 歧义选择、来源
刷新、标题/标签 patch、`rating:0`、`rating:null`、本地评分覆盖、resetMetadata
和双库第二步失败后保留 Metadata。标题、标签、日文标题、文件数、发布时间、文件
大小和分类等旧 Manga 来源快照列在 smoke 中保持不变；Manga.url 仍只表示当前
本地实例访问地址。

临时 server、Sequelize 连接和临时目录均已关闭/删除。Phase 4 没有停止或启动
项目 WebUI、Electron 或 Vite。当前 4173/8080 没有监听端口；存在的 Node 进程是
Codex 或其他环境进程，没有执行杀进程。

## 真实数据库只读验收

路径：

- `C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite`
- `\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite`

结果：`Mangas=7747`，主键 `id`；`Metadata=7658`，主键 `sourceKey`；
`Mangas.metadataKey` 空值为 `0`、缺失引用为 `0`；`Metadata.sourceKey` 空值为
`0`、distinct 为 `7658`、重复为 `0`；`Metadata_hash_idx` 存在且 `unique=0`；
两库 `PRAGMA quick_check` 均为 `ok`。

仍有 1 条未被 Manga 引用的合法 Metadata：
`exhentai:3878754:12d4210421`。仅报告，不自动删除。

数据库当前大小和 mtime 与迁移完成时保持一致：

- database.sqlite：14745600 bytes，`2026-11-01T06:31:42.5204789Z`；
- metadata.sqlite：12439552 bytes，`2026-11-01T06:31:41.3243276Z`。

## 静态边界检查

生产目录 `index.js`、`modules`、`server`、`src` 没有残留 `Metadata.hash` 来源
关联、`Metadata.findByPk(hash)`、`metadataByHash` 或 `hashPeers`。保留的 hash
使用属于内容级证据、集合历史引用、LAN 外部路由和同 hash 多实例选择；来源元数据
使用 `metadataKey/sourceKey`，本地实例操作使用 `Manga.id`。

## Git 整理和提交边界

当前分支为 `develop`，相对 `origin/develop` ahead 16。当前有 31 个已跟踪修改
文件和未跟踪阶段产物、测试和迁移脚本。Phase 4 没有 stage、commit、push、merge
或删除 worktree。

建议人工分组提交：

1. Phase 0/1 schema、sourceKey 测试、迁移工具及 Phase 1 文档；
2. Phase 2 `modules/database.js`、`book_detail.js`、`library_application.js`、
   Pinia、书籍组件、对应测试和 Phase 2 文档；
3. Phase 3 审计/查重/AI 来源传播、对应测试和 Batch 1–3 文档；
4. Phase 3 桌面导入、集合、LAN、`index.js`、`server/lanraragi.js`、`src/App.vue`、
   对应测试和 Batch 4/5 文档；
5. Phase 3/4 计划、实施、核验和最终报告文档。

不建议纳入本次提交：`.vite-dev.err`、`dist`、需要另行确认用途的旧
`docs/superpowers/plans/*`，以及内部 `.superpowers/sdd/phase-3-plan/progress.md`。
提交前由维护者人工复核 `git diff --name-status` 后再按边界 `git add`；本阶段不
自动执行提交命令。

## 回滚和剩余风险

Phase 4 没有修改真实数据库，因此本阶段没有数据库回滚动作。若交付后发现运行时
问题，停止新运行时，保留工作树和同时间戳双库备份，按 Phase 1 人工恢复文档恢复：

`D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup`

不增加跨库 2PC、自动补偿或恢复层。

历史 apply 报告中的 `legacyHashCompat.unique=true` 与实际 SQLite
`Metadata_hash_idx unique=0` 语义相反；后续迁移脚本已修复未来报告计算，但历史
报告保持原样，本阶段没有再次迁移。

剩余非阻塞事项：内置 Chromium 的 `spawn UNKNOWN`、1 条合法孤立 Metadata、工作
树未提交以及 `.vite-dev.err` 等无关未跟踪文件。Phase 4 已由 Astra 只读核验为 `Ready for delivery`，不进入新功能阶段。


