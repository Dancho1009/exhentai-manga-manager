# 两表 Metadata 重构最终交付报告

日期：2026-11-01  
仓库：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
分支：`develop`  
状态：Phase 4 Sol 验收完成，Astra 最终只读核验 Ready for delivery

## 交付结论

Phase 0、Phase 1、Phase 2、Phase 3 的实现和分阶段核验已完成。Phase 4 的最终测试、构建、静态边界检查、临时 Web runtime smoke 和真实数据库只读检查均通过。本报告不代表已经提交、推送、合并或启动生产运行时；这些动作仍由维护者人工决定。

本次没有再次执行迁移 `--apply`，没有修改数据库 schema、真实数据库、书库、封面、配置或 Git 历史。

## 实施和核验阶段

### Phase 0：来源键和模型边界

- 固化站点化 `sourceKey`：ExHentai、E-Hentai、nHentai 分离；只从 URL 解析，不从 hash、文件名、目录名或标题推断。
- `Metadata.sourceKey` 为来源唯一键；`Mangas.metadataKey` 为来源关联；`Mangas.hash` 保留内容级语义。

### Phase 1：SQLite 迁移和真实 apply

- 使用原始 SQLite 连接、只读 dry-run 和显式 apply 路径；dry-run 不加载新 Sequelize 模型、不执行 sync、不写入。
- 真实维护窗口已完成一次性 apply：Metadata.sourceKey 为主键，Metadata.hash 为非唯一兼容列，Mangas.metadataKey 已回填。
- 双库备份和 apply 报告位于：

  `D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup`

- 相关记录：`phase-1-implementation.md`、`phase-1-verification.md`、`phase-1-apply-readiness.md`、`phase-1-apply-readiness-verification.md`、`phase-1-post-apply-verification.md`、`phase-1-legacy-hash-report-fix-verification.md`。

### Phase 2：新 schema 普通读写

- `book_detail.js` 按 `metadataKey/sourceKey` 读取有效来源，不建立 hashPeers，不使用 URL/文件名启发式覆盖。
- 普通保存只处理明确出现的 patch；来源字段写 Metadata，本地字段写 Manga，不把完整有效对象整体回写。
- `Manga.rating` 非 NULL 时优先；NULL 时使用 Metadata.rating；`0` 合法；`rating:null` 清除本地覆盖；省略 rating 不更新。
- 来源刷新先写 Metadata，再更新当前 Manga.metadataKey/url；第二步失败时保留 Metadata 并返回错误，不增加 2PC 或自动补偿。
- 扫描只写 Manga；resetMetadata 只解除当前 metadataKey/url，保留路径、阅读状态和手动评分。
- [Phase 2 实施记录](D:/APP/exhentai-manga-manager-source/exhentai-manga-manager/docs/superpowers/metadata-refactor/phase-2-implementation.md)；[Phase 2 核验记录](D:/APP/exhentai-manga-manager-source/exhentai-manga-manager/docs/superpowers/metadata-refactor/phase-2-verification.md)。

### Phase 3：审计、查重、导入、集合和 LAN 入口迁移

- 审计快照、异常修复、查重验证和执行、AI 快照、桌面加载/保存、SQLite 导入、集合解析和 LAN 路由均改用正确的身份边界：来源元数据使用 `metadataKey/sourceKey`，本地实例使用 `Manga.id`，内容/外部兼容使用 `hash`。
- 同 hash 多实例时，集合和 LAN 必须使用已有 Manga.id，不静默取第一条。
- 没有新增第二种 hash、映射表、覆盖表、provenance 字段、同步表、2PC 或恢复层。
- [Phase 3 计划](D:/APP/exhentai-manga-manager-source/exhentai-manga-manager/docs/superpowers/metadata-refactor/phase-3-plan.md)；[Phase 3 实施记录](D:/APP/exhentai-manga-manager-source/exhentai-manga-manager/docs/superpowers/metadata-refactor/phase-3-implementation.md)；[Phase 3 Astra 核验](D:/APP/exhentai-manga-manager-source/exhentai-manga-manager/docs/superpowers/metadata-refactor/phase-3-verification.md)。

### Phase 4：最终验收和收尾

- 只做验证、临时副本 smoke、Git 差异整理和报告，没有新增功能。
- [Phase 4 实施记录](D:/APP/exhentai-manga-manager-source/exhentai-manga-manager/docs/superpowers/metadata-refactor/phase-4-implementation.md)。
- [Phase 4 Astra 最终核验](D:/APP/exhentai-manga-manager-source/exhentai-manga-manager/docs/superpowers/metadata-refactor/phase-4-verification.md)：`Ready for delivery`。

## 真实数据库迁移结果

路径：

- `C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite`
- `\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite`

只读结果：`Mangas=7747`，主键 `id`；`Metadata=7658`，主键 `sourceKey`；Metadata.sourceKey distinct 7658、重复 0、空值 0；Mangas.metadataKey 空值 0、缺失引用 0、唯一引用来源键 7657；Metadata_hash_idx 存在且 `unique=0`；两库 `PRAGMA quick_check` 均为 `ok`。

仍有 1 条未被 Manga 引用的合法 Metadata：`exhentai:3878754:12d4210421`，仅报告，不自动删除。

文件大小和 mtime 没有在 Phase 4 改变：

- database.sqlite：14745600 bytes，`2026-11-01T06:31:42.5204789Z`；
- metadata.sqlite：12439552 bytes，`2026-11-01T06:31:41.3243276Z`。

## 备份和回滚

备份目录：`D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup`

包含：`20261101T063141Z-database.sqlite`、`20261101T063141Z-metadata.sqlite`、`20261101-rebuild-apply-report.json`。

Phase 4 没有修改真实数据库，因此本阶段没有数据库回滚动作。若交付后发现运行时问题，停止新运行时，保留工作树和同时间戳备份，按 Phase 1 人工恢复文档恢复两库；不使用跨库 2PC、自动补偿或自动恢复层。

## 测试命令和实际结果

阶段 0/1/2/3 汇总定向测试：

```text
node --test test/source-key.test.js test/migrate-metadata-two-tables.test.js test/database.test.js test/metadata-ownership-contract.test.js test/book_detail.test.js test/library-application.test.js test/audit-metadata-source.test.js test/audit.test.js test/ehviewer-repair.test.js test/dedupe-review.test.js test/dedupe-title.test.js test/ai-dedupe-integration.test.js test/ai-review-service.test.js test/import-sqlite.test.js test/collection-lan-compat.test.js
```

结果：`216/216` 通过。

```text
npm run test:audit
```

结果：`540/540` 通过。

语法检查：

```text
node --check index.js
node --check server/index.js
node --check server/runtime.js
node --check server/lanraragi.js
node --check modules/database.js
node --check modules/book_detail.js
node --check modules/library_application.js
node --check modules/metadata_application.js
```

结果：全部 exit `0`。

```text
npm run build
git diff --check
npm run test:browser -- --list
```

结果：构建 exit `0`，diff check 无错误，browser smoke 清单命令 exit `0`。

## Smoke 范围

临时 Web runtime smoke 使用真实数据库副本，覆盖新 schema 启动、健康检查、列表、搜索、详情、同 hash 多 Manga.id 独立读取、LAN 多匹配 409/指定 id 200、来源刷新、标题/标签 patch、rating 的 0/null/Metadata fallback/本地覆盖、resetMetadata、Manga 第二步失败后保留 Metadata，以及 Web runtime 的 runtime/audit/AI API 初始化。

Smoke 实际摘要：

```json
{"smoke":"phase4-temp-web-runtime","ok":true,"startup":{"health":"ok","initialized":true,"mangas":7747},"lan":{"ambiguousStatus":409,"selectedStatus":200},"sourceRefresh":{"sourceKey":"exhentai:3900000:phase4smoke"},"patchRating":{"zero":true,"nullFallsBackToMetadata":true,"explicitOverride":2.5},"resetMetadata":{"metadataKey":null,"url":null,"metadataRetained":true},"partialFailure":{"metadataRetained":true}}
```

已有 Phase 3 harness 提供集合、LAN、SQLite 导入、查重、审计和 AI 快照证据；全量 540/540 测试覆盖这些调用链。系统 Chrome 集合 smoke 通过；内置 Chromium 的 `spawn UNKNOWN` 只作为环境限制记录。

## 未修改内容和运行时状态

Phase 4 没有修改迁移脚本、数据库 schema、真实 SQLite、书库、封面、配置、历史 apply 报告或 Git 历史。没有自动 commit、push、merge 或删除 worktree。

Phase 4 没有停止或启动项目 WebUI、Vite 或 Electron。临时 HTTP server 已关闭，4173/8080 当前没有监听端口。现有 Node 进程属于 Codex 或其他环境进程，未被终止。

## 静态来源边界

生产目录静态检索没有发现 `Metadata.hash` 来源查找、`Metadata.findByPk(hash)`、`metadataByHash` 或 `hashPeers`。旧 Manga 来源快照列没有新的运行时双写；Manga.url 作为当前本地实例实际访问地址保留，Metadata.url 作为 canonical 来源 URL，不替代 Manga.url。

## Git 未提交修改列表

分支：`develop`，相对 `origin/develop` ahead 16。

已跟踪修改：

```text
index.js
modules/audit/ai_snapshot.js
modules/audit/anomaly_action_executor.js
modules/audit/anomaly_analyzer.js
modules/audit/dedupe_action_executor.js
modules/audit/dedupe_analyzer.js
modules/audit/dedupe_candidates.js
modules/audit/dedupe_verification.js
modules/audit/execution_common.js
modules/audit/library_snapshot.js
modules/audit/review_validator.js
modules/audit/utils.js
modules/book_detail.js
modules/database.js
modules/library_application.js
server/lanraragi.js
src/App.vue
src/components/BookCard.vue
src/components/BookDetailDialog.vue
src/pinia.js
test/ai-dedupe-integration.test.js
test/ai-review-service.test.js
test/audit-metadata-source.test.js
test/audit.test.js
test/book_detail.test.js
test/dedupe-review.test.js
test/dedupe-title.test.js
test/ehviewer-repair.test.js
test/electron-ai-smoke.cjs
test/fixtures/dedupe-fixture.cjs
test/library-application.test.js
```

未跟踪阶段产物和测试：

```text
.superpowers/sdd/phase-3-plan/progress.md
docs/superpowers/metadata-refactor/*
docs/superpowers/plans/*
docs/superpowers/two-table-metadata-detailed-design.md
scripts/migrate-metadata-two-tables.cjs
test/collection-lan-compat.test.js
test/database.test.js
test/import-sqlite.test.js
test/metadata-ownership-contract.test.js
test/migrate-metadata-two-tables.test.js
test/source-key.test.js
```

无关未跟踪文件：`.vite-dev.err`。`dist` 被 `.gitignore` 忽略。

## 提交计划

建议维护者人工分成以下提交组，先审查再执行 `git add`：

1. Phase 0/1 sourceKey、模型、迁移工具、迁移测试和 Phase 1 文档；
2. Phase 2 普通读写共享应用层、Pinia、书籍组件、测试和 Phase 2 文档；
3. Phase 3 审计/查重/AI 来源传播、测试和 Batch 1–3 文档；
4. Phase 3 桌面导入、集合、LAN、测试和 Batch 4/5 文档；
5. Phase 3/4 计划、实施、核验和最终报告文档。

`.vite-dev.err`、`dist`、用途未确认的旧 plans 和内部 progress ledger 不自动加入。本报告不执行提交命令。

## 历史报告非阻塞问题

历史 apply 报告中的 `legacyHashCompat.unique=true` 与实际 SQLite `Metadata_hash_idx unique=0` 的语义相反。这是历史报告字段计算问题，不是当前 schema 错误。后续迁移脚本已经修复未来报告的计算方式，但历史报告保持原样，Phase 4 没有修改它，也没有再次执行迁移。

## 当前停点

Sol 侧 Phase 4 验收、最终报告和 Astra 只读核验均已完成，Astra 结论为 `Ready for delivery`。当前停在交付边界：不自动 commit、push、merge、删除 worktree、启动生产运行时或进入下一功能阶段。

