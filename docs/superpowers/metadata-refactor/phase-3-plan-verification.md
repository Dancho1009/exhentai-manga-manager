# Phase 3 计划只读核验

核验日期：2026-11-01（Asia/Shanghai）  
核验角色：GPT-6-Astra xhigh，只读复核  
工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
分支：`develop`

本次复核只读取修订后的 Phase 3 计划、两表设计、Phase 1/2 记录、Git 状态与 diff、Phase 2 审计输出、指定源码和测试；仅更新本核验文档。没有修改生产代码、测试、数据库、配置、书库、封面或 Git 历史，没有执行真实 `--apply`、sync 或运行时启动/停止。

## Verified

### 22 项失败的分组和身份边界

- `$env:TEMP\emm-phase2-audit-output-3.txt` 的汇总仍为 `tests 531 / pass 509 / fail 22 / exit_code 1`。计划的计数可复算为 A=1、B=8、C=11、D=2，共 22 项；文件和行号与失败输出对应。
- A 组的 `test/ai-dedupe-integration.test.js:77`，以及 D 组的 `test/dedupe-review.test.js:215`、`test/dedupe-title.test.js:141`，实际是 `direct-pair`/`whole-book`、issue/chapter 和 daily worker 关系语义失败。修订后的计划仍明确要求先固化快照输入、规则版本和负例，不能把这些失败直接改判为 `Metadata.hash` 主键问题。
- B 组的异常来源修复/孤立 Metadata 失败和 C 组的 keeper/rollback 失败与当前源码调用链一致：`anomaly_analyzer.js:60,97,142-155` 以 `row.hash` 生成旧审批字段；`anomaly_action_executor.js:198-215,314-335` 以 hash 查找、引用计数、删除和 upsert；`dedupe_verification.js:11-18` 以 `item.hash` 查 Metadata；`dedupe_action_executor.js:63,104,165-176` 以 hash 快照、读取 keeper 和清理。审计输出中的 `Metadata.sourceKey cannot be null`/`NOT NULL constraint failed: Metadata.sourceKey` 支持该判定。
- 计划始终区分三种身份：`Mangas.metadataKey -> Metadata.sourceKey` 是来源关联；`Manga.id` 是本地实例更新/删除边界；`Mangas.hash` 只保留内容证据及集合/LAN 历史外部兼容。旧审批只含 `metadataHash` 时标为 stale/rejected，不回退到 hash 查找。

### 修订后的四个范围缺口已落到具体批次

- 旧桌面启动加载已明确纳入：入口清单新增 `index.js:723-755`；Batch 4 接口要求 `loadBookListFromDatabase` 返回与共享有效读取一致的对象，步骤要求不建 `metadataByHash`、不把 Metadata 合并到 Manga 旧来源列、缺失 sourceKey 时不 upsert，并覆盖临时启动 fixture（计划 141、151、287-302）。这与设计对 `loadBookListFromDatabase` 的要求一致。
- 独立 D 组规则入口已明确为 scope gate：`dedupe_title.js` 和 `dedupe_candidates.js` 被列入对应入口清单；Batch 3 要求只有在独立规则失败复现并完成范围确认后才做最小 TDD 修复，同时保留 issue/chapter 负例（计划 186、264-267、281）。这与“全量零失败”出口相容，也没有把 scope gate 变成放宽规则的许可。
- 集合/LAN 验证已变成可执行边界：计划创建 `test/collection-lan-compat.test.js`，使用临时 Manga fixture、Express router harness 和 reader stub；Batch 5 同时要求 browser smoke；Batch 6 要求 `npm run test:browser -- --list`、临时 `BROWSER_BASE_URL` smoke、临时 LAN HTTP harness，并明确不连接真实数据库或真实 LAN（计划 304-318、330-333）。
- 快照旧列边界已明确：Batch 1 要求把 `loadDatabaseSnapshot` 的 `SELECT * FROM Mangas` 改成显式列投影，排除 Manga 旧来源列，Metadata 快照也限制到运行时契约字段，并新增旧列不进入 `effective`/AI 输入的断言（计划 232-238）。这补齐了设计中“旧来源列只作迁移/回滚”的约束。

### 范围、禁止项、批次和阶段出口

- `library_snapshot`/`ai_snapshot` 的最小边界是 sourceKey map 与既有内容证据契约；`anomaly_action_executor`、`execution_common`、`dedupe_verification`、`dedupe_action_executor` 的修改分别围绕 sourceKey、引用计数、Manga.id 和 rollback；旧桌面、导入、集合和 LAN 入口均有对应函数/行区间。
- `anomaly_analyzer`、`dedupe_analyzer`、`dedupe_worker`、`dedupe_title`、`dedupe_candidates`、`dedupe_execution_plan`、`review_validator`、`source_confirmation` 仍被标成实施前范围闸门或条件候选。计划阶段不假定它们已获准修改；需要时必须由用户白名单明确覆盖，不能靠绕过 analyzer、修改 fixture 或兼容层规避。
- 全局约束和静态出口继续禁止第二种内容 hash、hash 映射表、覆盖/同步/历史/provenance 表、跨库 2PC、自动补偿和自动恢复；集合/LAN 只保留现有 hash 外部兼容，歧义时要求已有 Manga.id。
- Batch 0 到 Batch 6 仍是先失败 fixture，再快照、异常、查重、旧桌面/导入、集合/LAN，最后静态、全量和 smoke 验证；每批未 Ready 不进入下一批。真实两库只做大小/mtime/schema/quick_check 只读检查，计划不执行 `--apply`、sync 或真实写入。

## Blocking

未发现新的实质性阻断项。上次指出的四项缺口已在计划中分别有文件边界、接口、fixture/harness、命令和阶段出口；当前仍存在的旧 hash 调用是待实施对象，而不是计划遗漏。

## Non-blocking

- `test/import-sqlite.test.js` 和 `test/collection-lan-compat.test.js` 在当前工作树仍不存在，但修订计划已把它们列为 Batch 0/Batch 5 的创建项，并为导入使用临时 SQLite、为集合/LAN 使用临时 Express harness；这是待实施内容，不构成计划阶段阻断。
- Batch 0 与 Batch 6 都提到创建 `test/import-sqlite.test.js`，存在轻微重复表述。实际顺序可理解为 Batch 0 先创建失败基线，Batch 4 实施，Batch 6 复跑；不改变范围或出口。
- Batch 4 的 `modules/import_sqlite_worker.js` 仍是“仅在 URL/sourceKey handoff 必要时修改”的条件入口；当前 worker 只返回规范化 URL/来源字段、不写业务库，符合最小边界。若实施中无需修改，应保持不动。
- Git 状态仍包含既有 Phase 2 修改、未跟踪阶段文档和 `.vite-dev.err`；这些是当前基线噪声，Batch 6 需保留并单独登记，不应作为 Phase 3 代码越界。
- Node `url.parse()` 弃用警告和 Vite chunk size warning 仍是既有非阻断输出。

## 实际只读命令和证据

```text
git status --short
git branch --show-current
git diff --stat
git diff --name-only
```

结果：分支为 `develop`；当前 diff 仍只有 Phase 2 生产/测试文件，`.vite-dev.err`、阶段文档和 Phase 1/2 新增文件为未跟踪项；未发现 Phase 3 生产代码修改。

```text
rg -n "^✖|^not ok|^# Subtest:" $env:TEMP\emm-phase2-audit-output-3.txt
```

结果：全量基线为 `531/509/22`，失败起点为 `test/ai-dedupe-integration.test.js:77`，末项为 `test/ehviewer-repair.test.js:121`，与计划 A-D 清单逐项对应。

```text
rg -n "Metadata\.findByPk|Metadata\.upsert|Metadata\.destroy|metadataHash|hashPeers|metadataByHash|collectionHash" modules/audit index.js modules/import_sqlite_worker.js src/App.vue server/lanraragi.js
```

结果：旧触点仍在 `library_snapshot.js:134-146`、`ai_snapshot.js:11-18`、`anomaly_analyzer.js:60,97,142-155`、`anomaly_action_executor.js:198-215,314-335`、`execution_common.js:148-161`、`dedupe_verification.js:11-18`、`dedupe_action_executor.js:63,104,165-176`、`index.js:732-755,2412,2437,2471,2514`；这些均已在修订计划的明确实施批次或范围闸门中登记。

```text
Test-Path test/audit-metadata-source.test.js
Test-Path test/import-sqlite.test.js
Test-Path test/collection-lan-compat.test.js
Test-Path test/electron-startup-smoke.cjs
npm run test:browser -- --list
```

结果：`audit-metadata-source` 和 `electron-startup-smoke` 已存在；导入/LAN 新测试尚未创建；browser smoke 命令退出码 `0`，列出 `ai-analysis`、`ai-inspector`、`audit-metadata-source`、`book-list-view`、`dedupe-review`、`page-recovery-offset`、`page-recovery-write-selection`、`startup-loading`，可作为计划要求的临时 Web runtime smoke 清单。

Phase 1/2 记录仍提供真实库边界证据：`Mangas=7747`、`Metadata=7658`、`Metadata.sourceKey` 唯一、`Mangas.metadataKey` 无空值/缺失引用、两库 `PRAGMA quick_check=ok`；Phase 2 全量基线保持 22 项失败。本次没有重新执行真实 `--apply`，也没有启动或停止运行时。

## 唯一结论

**Ready**

修订后的 Phase 3 计划已经补齐启动加载入口、独立 dedupe 规则 scope gate、临时 SQLite/Express 与 browser smoke 验证、显式快照投影四项缺口；失败身份边界、最小改造范围、禁止项、批次顺序、验证命令、回滚边界和“只读、不 apply、不写真实库”的阶段停点均与两表设计和当前源码证据一致。可以进入 Batch 0 实施，但仍须遵守各对应入口的范围闸门和每批 Ready 出口。
