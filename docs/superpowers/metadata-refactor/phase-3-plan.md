# Phase 3 后台、集合和 LAN 入口迁移实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在已经完成两表 schema 迁移和 Phase 2 普通读写切换的基础上，消除后台审计、查重、AI 快照、旧桌面导入、集合和 LAN 入口对 `Metadata.hash` 主键语义的依赖，同时保留 `Mangas.hash` 作为内容级兼容标识。

**Architecture:** 来源元数据只沿 `Mangas.metadataKey -> Metadata.sourceKey` 读取和写入；本地实例更新始终按 `Manga.id`。内容 `hash` 只在查重证据、集合历史引用和 LAN 外部路由中保留。集合和 LAN 的 hash 多匹配必须由已有 Manga.id 选择实例，不新增映射表或第二种 hash。

**Tech Stack:** Node.js CommonJS、Sequelize SQLite 双库、原始 SQLite 快照读取、Node test runner、Electron IPC、Express LAN 适配器、Vue 2 renderer。

**Spec:** `docs/superpowers/two-table-metadata-detailed-design.md` 第 3、5、6、7、阶段 3 和阶段 4；Phase 2 现状记录见 `docs/superpowers/metadata-refactor/phase-2-implementation.md` 和 `phase-2-verification.md`。

## Global Constraints

- `Mangas.hash` 只表示本地代表图内容指纹；它不能作为来源元数据关联键。
- `Mangas.metadataKey` 与 `Metadata.sourceKey` 是唯一的来源关联；ExHentai、E-Hentai、nHentai 必须分开。
- Manga 旧来源列只作迁移快照和回滚，运行时不读取、不写入、不作为回退或双写目标。
- 本地 Manga 实例的状态、路径、评分和删除必须按 `Manga.id` 操作。
- 同 hash 多来源不能自动合并；集合继续保存 hash，LAN 唯一 hash 保持旧行为，多匹配要求已有 Manga.id。
- 不新增第二种内容 hash、映射表、覆盖表、同步表、历史表、provenance 字段、缓存层、跨库 2PC 或自动补偿层。
- 不修改 schema、迁移脚本、真实数据库、书库、封面、配置或 Git 历史。
- 迁移后的真实数据库不再执行 `--apply`；所有实现测试使用临时 SQLite fixture。
- 旧报告或旧审批对象只含 `metadataHash` 时不得静默回退到 hash 查找；应按当前审批/报告过期或不匹配处理，并重新生成当前 sourceKey 证据。

## Review Focus

1. 同一个本地 `hash` 对应多个来源时，快照和有效对象仍必须分别读取各自的 `metadataKey`；测试要求两个来源字段不串行覆盖。
2. 同一个 `sourceKey` 横跨多个本地 hash 时，更新或查重只能影响指向该来源的 Metadata 和明确的 Manga.id；测试要求不按 hash 扩散。
3. `Metadata` 缺失、sourceKey 为空或旧审批只带 hash 时，必须报告可解释的过期/孤立状态，不得从旧列、标题、文件名或 hash 猜来源。
4. 集合和 LAN 的 hash 多匹配必须要求现有 Manga.id；唯一匹配仍保持旧客户端行为，不能静默选择第一行。
5. 查重 keeper 合并只能合并本地状态；不同 sourceKey 的 Metadata 不得因为内容等价而合并或删除。

## 已核对的当前事实

Phase 2 定向测试和构建通过，但实际全量命令仍为：

```text
npm run test:audit
tests 531
pass 509
fail 22
exit_code 1
```

完整失败输出保存于当前会话的 `$env:TEMP\emm-phase2-audit-output-3.txt`。当前工作树为 `develop`，未切换分支；本计划阶段只新增本文件。

真实迁移已完成，当前两库只读核验为 `Mangas=7747`、`Metadata=7658`、`Metadata.sourceKey` 唯一、`Mangas.metadataKey` 非空关联完整、`Metadata_hash_idx unique=0`、两库 `PRAGMA quick_check=ok`。Phase 3 不重新迁移。

## 22 个失败的分组和判定

### A. 快照、有效对象和 AI 输入

**失败：**

- `test/ai-dedupe-integration.test.js:77` — `full local verification keeps contained chapters as direct pair cases without inferring indirect equivalence`；实际 `direct-pair`，期望 `whole-book`。

**当前调用链和旧操作：**

- `modules/audit/library_snapshot.js:134-146` 建立 `metadataByHash` 和 `hashPeers`，再把 `raw.hash` 传给 `mergeEffectiveBook`。
- `modules/audit/ai_snapshot.js:12-19` 再次按 `row.hash` 建 Metadata map 和 peers，并把它们放入 AI 语义输入。
- `modules/audit/dedupe_analyzer.js` 和 `modules/audit/dedupe_worker.js` 消费快照的 `effective` 与 `metadataFingerprint`；其中按 `raw.hash` 分组的候选内容逻辑属于内容证据，不能整体替换成 sourceKey。

**判定：**

- 来源字段查找必须改为 `raw.metadataKey -> Metadata.sourceKey`，移除 `hashPeers` 作为来源覆盖闸门。
- `raw.hash`、文件内容证据、`metadataFingerprint` 的稳定缓存契约仍保留；不能因为这一个语义失败直接修改 `reviewShape` 期望。
- 先增加一个同 hash 不同 sourceKey 和同 sourceKey 不同 hash 的快照测试，再确认该失败是快照来源错误还是独立的内容/覆盖关系回归；若是后者，修复对应 analyzer 的真实关系算法，不能改测试期望来消除失败。

### B. 异常分析、来源修复和孤立 Metadata

**失败：**

- `test/audit.test.js:372` — nHentai 审批执行失败/成功路径中的旧 hash Metadata 查询；
- `test/audit.test.js:521` — Metadata 事务失败时来源确认保存行为；
- `test/audit.test.js:1094` — 孤立 Metadata 删除审批；fixture 仍创建无 `sourceKey` 行；
- `test/audit.test.js:1449` — `.ehviewer` 来源恢复进入原异常；
- `test/audit.test.js:1551` — 同 hash 另一 Manga 存在时独立修复；
- `test/audit.test.js:1668` — 当前 URL 可用时重建过期 `.ehviewer`；
- `test/audit.test.js:1754` — 当前身份不可用、`.ehviewer` 身份可用时替换；
- `test/ehviewer-repair.test.js:120` — 事务失败回滚和本地文件统计更新。

**当前调用链和旧操作：**

- `modules/audit/anomaly_analyzer.js:23,60,97,141-154` 用 `metadataHash`、`raw.hash` 和 `metadata.hash` 识别缺失/孤立来源，并把 hash 放进审批对象。
- `modules/audit/anomaly_action_executor.js:192-245` 以 `Metadata.findByPk(action.metadataHash)`、`Manga.count({ where: { hash } })`、同 hash peers 和 `affectedHashes` 验证来源。
- `modules/audit/anomaly_action_executor.js:314-335` 以 `where: { hash }` 删除或 `Metadata.upsert(selectModelFields(Metadata, book.toJSON()))` 写回 Metadata。
- `modules/audit/execution_common.js` 的 `snapshotMetadataRows`/`restoreMetadataRows` 以 hash 集合保存和恢复 Metadata。
- `modules/audit/source_confirmation.js` 中的本地文件 hash 是来源证据指纹；它不应改成 sourceKey，也不能被用来查询 Metadata。

**判定：**

- 对当前 Manga 的来源修复，先按 `action.bookId` 读取 Manga，再以该 Manga 的 `metadataKey` 找 Metadata；目标 URL 产生的新 sourceKey 才能写入 Metadata，并只更新当前 Manga 的 `metadataKey`/`url`。
- 孤立删除审批改用 `sourceKey`，并检查 `Mangas.metadataKey` 引用计数；不能用 `Manga.hash` 判断引用，也不能删除仍被其他 Manga 引用的 Metadata。
- 旧审批只含 `metadataHash` 时必须标记为 stale/rejected，不能回退到 `findByPk(hash)`。
- `snapshotMetadataRows`/`restoreMetadataRows` 的参数和查询改为 sourceKeys；物理文件 hash 函数保持不变。
- 需要把 anomaly analyzer 列入“对应入口”范围；它是 executor 的上游且当前直接生成旧 hash 审批字段。若 Astra 判定用户白名单不包含该文件，应在实施前停下请求明确范围，不用 fixture hack 绕过。

### C. 查重验证、keeper 执行和 Metadata 清理

**失败：**

- `test/audit.test.js:2026` — keeper 合并并保留用户状态；
- `test/audit.test.js:2107` — collection 持久化失败时恢复文件、数据库和集合；
- `test/audit.test.js:2182` — stale approval 跳过并继续有效修复；
- `test/dedupe-review.test.js:257,322,348,371,396,566,728` — 多种手动 containment、嵌套书、共享物理路径、共享 archive、弱候选和 checkbox 执行；
- `test/dedupe-review.test.js:713` — archive 字节未变但 Metadata provenance 改变时重新验证。

**当前调用链和旧操作：**

- `modules/audit/dedupe_verification.js:12-18` 以 `item.hash` 调 `Metadata.findByPk`，并以同 hash Manga 构造 `hashPeers`。
- `modules/audit/dedupe_action_executor.js:63` 把候选 hash 放入 `affectedHashes`，用于 Metadata 快照和恢复。
- `modules/audit/dedupe_action_executor.js:167-176` 以 `keepBook.hash` 查 Metadata、构造 peers、按 hash upsert keeper Metadata，并以 `Manga.count({ where: { hash } })` 删除 Metadata。
- `modules/audit/dedupe_action_executor.js:138-145` 和 `collectionHashMap` 是集合历史 hash 兼容逻辑，必须单独保留并改成多匹配需要已有 id 的决策。

**判定：**

- `verifyDedupeItem` 先用 `item.id` 验证 Manga 的路径和 `raw.hash` 内容证据，再用 `raw.metadataKey` 查 Metadata；不再查 hash peers。
- keeper 和被删除项始终按 Manga.id 操作；Metadata snapshot/restore 以涉及 Manga 的 `metadataKey` 去重。
- keeper 的本地阅读状态、书签、隐藏状态仍合并到 keeper Manga；不把有效对象整体 upsert 回 Metadata，不把不同 sourceKey 的 Metadata 合并。
- 删除 Metadata 前检查没有 Manga 的 `metadataKey` 引用；`Metadata.hash` 仅可继续作为兼容列或报告证据，不能作为删除条件。
- 集合 list 中保存的 hash 不改成第二种 hash；当 hash 仍有多个现存 Manga 时，执行计划必须持有已有 Manga.id，否则返回明确的歧义错误。

### D. AI/查重语义失败的独立核对

**失败：**

- `test/dedupe-review.test.js:215` — 不同 magazine issue 的 whole-book/direct-pair 关系；
- `test/dedupe-title.test.js:141` — daily worker 的 same-issue editions；

**判定：**

- 这两个失败的 fixture 使用 `hash: null`/空 URL，当前输出不直接证明是 Metadata 主键问题。
- 先在 Phase 3 Batch 0 固化失败输出和快照输入，核对 `dedupe_title.js`、`dedupe_analyzer.js`、`dedupe_worker.js` 的候选关系和规则版本；不得为了让全量测试变绿而放宽 issue/chapter 规则。
- 如果根因是快照中来源字段没有按 metadataKey 进入语义输入，随 Batch 1 修复；如果根因是独立的 dedupe 规则回归，只在对应入口白名单确认后做最小 TDD 修复。

### E. 旧桌面入口和 SQLite 导入

**本阶段必须覆盖的入口（即使不单独产生 22 个失败）：**

- `index.js:724-755` 批量 Metadata 写入路径；
- `index.js:723-755` `loadBookListFromDatabase` 的启动/批量加载路径；
- `index.js:768-777` `saveBookToDatabase` 的 Manga 更新、同 hash sibling 判断和 Metadata.upsert；
- `index.js:923-1015` `runImportSqliteWorkers`/`enqueueSave`；
- `index.js:1327` 其他旧保存调用；
- `index.js:1920-1938` `ipcMain.handle('import-sqlite')`；
- `modules/import_sqlite_worker.js:139-183,221-227` EhViewer 元数据规范化与匹配。

**判定：**

- 导入 worker 继续只负责从外部 SQLite 返回 URL 和来源字段；调用方必须从返回 URL 生成 sourceKey，不能从外部 hash、文件名或标题猜来源。
- `loadBookListFromDatabase` 与 `saveBookToDatabase` 都必须删除独立 hash 关联：启动加载按共享有效读取规则使用 `metadataKey/sourceKey`，缺失来源只返回本地 Manga，不按 hash 创建 Metadata；保存路径删除同 hash identity gating 和直接 `Metadata.upsert(book)`，转发到共享保存/来源刷新服务，当前 Manga 仍按 id 更新。
- 同站点同 gallery 的导入复用同一 sourceKey；不同站点或不同 gallery 必须分开。
- 该批次不改迁移脚本、不改 schema、不写真实库；测试使用临时两库，并断言旧 Manga 来源列没有新写入。

### F. 集合和 LAN 兼容

**本阶段必须覆盖的入口：**

- `src/App.vue:1638-1689` collection load/open；
- `server/lanraragi.js:17-96` archive metadata/files/page/thumbnail 路由；
- `index.js` 中 LAN archive 路由和 Manga hash 查询。

**判定：**

- 集合文件继续保存现有 hash；加载时 hash 唯一则行为不变，多个 Manga 匹配时必须使用集合已有的 Manga.id 或明确返回选择/歧义错误。
- LAN 继续接受 `/archives/:hash/...` 旧路由；hash 唯一时返回原书，多匹配时要求请求中已有的 `mangaId`，没有就返回 4xx/冲突错误，不静默取第一行。
- session key、请求参数和 renderer 只做当前调用所需的组合，不持久化新的映射表；不把 sourceKey 替换为 LAN 外部 hash。

## 允许、禁止和范围闸门

### 已明确允许修改

- `index.js` 的旧桌面保存、SQLite 导入和 LAN 兼容入口；
- `server/lanraragi.js`、`src/App.vue` 的集合/LAN 兼容入口；
- `modules/audit/anomaly_action_executor.js`、`dedupe_action_executor.js`、`execution_common.js`、`dedupe_verification.js`、`library_snapshot.js`、`ai_snapshot.js`；
- SQLite 导入相关入口及对应临时 fixture/test；
- 对应测试、阶段实施文档和核验文档。

### 必须先由 Astra 判定的对应入口

这些文件当前直接参与旧 hash 关联，但不在用户逐项列出的固定文件名中：

- `modules/audit/anomaly_analyzer.js`：生成 `metadataHash` 审批字段；
- `modules/audit/dedupe_analyzer.js`：消费快照并计算 `metadataFingerprint`，其中 raw.hash 分组是内容候选证据；
- `modules/audit/dedupe_worker.js`：生成查重快照和验证输入；
- `modules/audit/dedupe_title.js`、`modules/audit/dedupe_candidates.js`：当前 D 组独立 issue/chapter 规则失败的实际分类入口；
- `modules/audit/dedupe_execution_plan.js`、`review_validator.js`：可能需要携带 sourceKey 或现有 Manga.id；
- `modules/audit/source_confirmation.js`：只读审计来源证据，可能无需改动。

计划阶段只记录这些触点，不修改它们。实施前若确实需要改动，必须由用户白名单中的“对应入口”明确覆盖；不能通过绕过 analyzer、修改 fixture 或增加兼容层规避。

### 明确禁止

- `modules/database.js`、迁移脚本、真实数据库、书库、封面、配置和 Git 历史；
- 新增 hash、hash 版本、hash 映射表、覆盖/同步/历史/provenance 表；
- 新旧模型运行期探测、隐式双写、跨库 2PC、自动补偿、自动恢复；
- 修改与本阶段无关的 Electron/WebUI 功能。

## 分批实施顺序

每一批都必须先写失败测试、确认红灯，再做最小实现、定向验证；每批完成后生成对应实施记录和只读核验记录，未达到 Ready 不进入下一批。

### Batch 0：契约、fixture 和失败基线

**Files:**

- Create: `test/audit-metadata-source.test.js`、`test/import-sqlite.test.js`、`test/collection-lan-compat.test.js` when absent；
- Test: `test/ai-dedupe-integration.test.js`、`test/audit.test.js`、`test/dedupe-review.test.js`、`test/ehviewer-repair.test.js` and the created fixtures；
- Modify only test fixtures as needed; no production code.

**Steps:**

- [ ] 固化 sourceKey/metadataKey fixture：同 hash 多来源、同来源多 hash、缺 key、缺 Metadata 和合法孤立 Metadata。
- [ ] 为旧 `metadataHash` 审批对象增加 stale/rejected 断言；为集合/LAN 增加唯一 hash、多匹配带 id、多匹配无 id 三种断言。
- [ ] 运行每个失败文件，保存实际失败分组；不要修改断言期望以掩盖来源查找错误。

**Checks:** `node --test` 运行对应文件，失败数量和当前 22 项能逐组对应。

### Batch 1：快照和有效来源读取

**Files:**

- Modify: `modules/audit/library_snapshot.js` (`buildSnapshot`)、`modules/audit/ai_snapshot.js` (`loadAiBooks`)；
- Corresponding scope candidate: `modules/audit/dedupe_analyzer.js`/`dedupe_worker.js` only if tests prove they interpret source fields incorrectly；
- Test: `test/audit-metadata-source.test.js`、`test/ai-dedupe-integration.test.js`。

**Interfaces:**

- `buildSnapshot` continues returning `metadataRows` and wrapped books, but each wrapper's source metadata is selected by `raw.metadataKey` and `row.sourceKey`.
- `loadAiBooks` preserves the current stable cache key contract and content evidence fields; it no longer constructs a hash-based Metadata map or `hashPeers`.

**Steps:**

- [ ] 写同 hash 多来源和同来源多 hash 的快照失败测试，断言来源标题、标签和 URL 不串行覆盖。
- [ ] 运行 `node --test test/audit-metadata-source.test.js test/ai-dedupe-integration.test.js` 确认旧实现失败。
- [ ] 删除 `metadataByHash`/`hashPeers` 来源关联，改用 sourceKey map；保留 raw.hash 作为内容证据。
- [ ] 将 `loadDatabaseSnapshot` 的 `SELECT * FROM Mangas` 改为显式本阶段所需列投影，排除 Manga 旧来源列；Metadata 快照也只选择运行时契约字段。新增断言证明旧列内容不会进入 `effective` 或 AI 输入。
- [ ] 重新运行定向测试，并单独检查失败 #1 的 reviewShape/coverage 关系没有被错误放宽。

### Batch 2：异常分析、执行和来源确认

**Files:**

- Modify: `modules/audit/anomaly_action_executor.js`、`modules/audit/execution_common.js`；
- Scope gate: `modules/audit/anomaly_analyzer.js` 必须在实现前确认纳入对应入口；
- Test: `test/audit.test.js`、`test/ehviewer-repair.test.js`、`test/audit-metadata-source.test.js`。

**Interfaces:**

- `snapshotMetadataRows(Metadata, sourceKeys)` and `restoreMetadataRows(Metadata, sourceKeys, rows)` use `Metadata.sourceKey`.
- Anomaly actions use `sourceKey` for Metadata snapshots/deletion and `bookId` for Manga updates; old hash-only actions are stale.

**Steps:**

- [ ] 写孤立 sourceKey、共享 sourceKey、同 hash 不同 sourceKey、旧 metadataHash 审批 stale 的失败测试。
- [ ] 运行审计和 EhViewer 定向测试确认旧 executor 仍按 hash 失败。
- [ ] 改造 analyzer/executor 的 sourceKey 传播、引用计数、Metadata 写入和 rollback；source_confirmation 的本地文件 hash 保持原语义。
- [ ] 验证 Metadata 事务失败时不保存来源确认，Manga.id 独立修复不影响同 hash 的其他 Manga。

### Batch 3：查重验证和 keeper 执行

**Files:**

- Modify: `modules/audit/dedupe_verification.js`、`modules/audit/dedupe_action_executor.js`、`modules/audit/execution_common.js`；
- Scope candidate: `dedupe_analyzer.js`、`dedupe_worker.js`、`dedupe_execution_plan.js`、`review_validator.js` only when tests show a sourceKey/id propagation gap;
- Required rule scope gate: `dedupe_title.js`、`dedupe_candidates.js` when the independent D-group issue/chapter failures reproduce in their direct rule path; this is a required gate for the zero-failure exit, not permission to relax the rules;
- Test: `test/audit.test.js`、`test/dedupe-review.test.js`、`test/dedupe-keep.test.js`、`test/dedupe-title.test.js`。

**Interfaces:**

- `verifyDedupeItem` validates the existing Manga by `item.id` and raw content hash, then reads Metadata by `raw.metadataKey`.
- Dedupe metadata snapshots are keyed by the set of affected `metadataKey` values; collection hash targets remain an in-memory compatibility calculation.

**Steps:**

- [ ] 写 sourceKey 变更、Metadata 缺失、同 hash 多来源、同 sourceKey 多 hash、keeper 状态合并和 collection hash 多匹配测试。
- [ ] 运行定向查重测试确认旧 `findByPk(hash)`/`upsert` 失败。
- [ ] 改造验证、keeper Metadata 读取/写入、引用保护和 rollback；删除条件改为没有 `Mangas.metadataKey` 引用。
- [ ] 保持 `Manga.id` 删除和状态合并语义；不把有效对象整体写回 Metadata。
- [ ] 重新验证 collection persistence failure 的文件、两库和集合恢复路径。
- [ ] 独立运行 `test/dedupe-review.test.js:215` 和 `test/dedupe-title.test.js:141` 对应的规则测试；若根因落在 `dedupe_title.js`/`dedupe_candidates.js`，只在本范围闸门确认后做最小规则修复，并保留 issue/chapter 负例。

### Batch 4：旧桌面保存和 SQLite 导入

**Files:**

- Modify: `index.js` (`loadBookListFromDatabase`、`saveBookToDatabase`、批量元数据路径、`runImportSqliteWorkers`、`enqueueSave`、`import-sqlite` IPC)；
- Modify if needed: `modules/import_sqlite_worker.js` only for explicit URL/sourceKey handoff, not for hash inference;
- Test: `test/import-sqlite.test.js` and desktop smoke tests.

**Interfaces:**

- `loadBookListFromDatabase` must return the same effective objects as the shared book detail/application path: local Manga fields remain local, and source fields are selected by `metadataKey/sourceKey`.
- `saveBookToDatabase` and `enqueueSave` must pass a Manga.id plus explicit local/source patch to the shared application boundary; no caller may pass a complete effective object as a dual-table write command.

**Steps:**

- [ ] 为同站点同 gallery、跨站点同 gid、同 gallery 不同本地 hash 的导入写失败测试。
- [ ] 运行导入测试确认旧 `saveBookToDatabase` 的 hash identity gating/Metadata.upsert 失败。
- [ ] 为 `loadBookListFromDatabase` 增加启动加载 fixture，断言它不创建 `metadataByHash`、不把 Metadata 合并到 Manga 旧来源列，也不在缺失 sourceKey 时执行 upsert。
- [ ] 删除独立 hash sibling 判断，调用共享有效读取/保存服务；Metadata 来源键只由返回 URL 生成，Manga 更新按 id。
- [ ] 断言启动加载和新导入都不按 hash 建 Metadata map、不在缺失 sourceKey 时 upsert，并且旧 Manga 来源列不被新导入写入；验证外部 worker 的 URL 规范化保持原契约。

### Batch 5：集合和 LAN 兼容

**Files:**

- Modify: `src/App.vue` (`loadCollectionList`、`openCollection` 相关逻辑)、`server/lanraragi.js` 路由、`index.js` LAN 路由；
- Create: `test/collection-lan-compat.test.js`，使用临时 Manga fixture、Express router harness 和 reader stub，不连接真实数据库或真实 LAN；
- Test: `test/collection-lan-compat.test.js`，并用现有 browser smoke harness 验证 renderer 的集合打开路径。

**Steps:**

- [ ] 写唯一 hash、hash 多匹配且有 Manga.id、hash 多匹配无 Manga.id 的集合和 LAN 测试。
- [ ] 运行测试确认旧实现会静默选第一条或无法区分实例。
- [ ] 保留集合持久化 hash 和 LAN `/archives/:hash/...` 路由；唯一匹配不变，多匹配要求已有 Manga.id 并返回明确错误。
- [ ] 验证 reader session、thumbnail、page 和 metadata 路由全部使用同一个已选 Manga 实例。
- [ ] 在临时 Web runtime 上运行 `npm run test:browser -- --list` 确认脚本清单，再以临时 `BROWSER_BASE_URL` 运行受影响集合/读者 smoke；不得指向真实库或用户运行时。

### Batch 6：全量验证和阶段出口

**Files:**

- Test/documentation only after previous batches are Ready；
- Create: `test/import-sqlite.test.js`，使用临时 database.sqlite/metadata.sqlite 和导入 worker fixture；
- Create/update: `docs/superpowers/metadata-refactor/phase-3-implementation.md` and `phase-3-verification.md`。

**Steps:**

- [ ] 静态检索业务来源关联，确认没有 `Metadata.findByPk(Manga.hash)`、`Metadata.upsert` 缺 sourceKey 或按 `Metadata.hash` 删除；允许的内容 hash、集合和 LAN 兼容点逐项登记。
- [ ] 运行 Phase 3 定向测试、阶段 0/1/2 定向测试、`npm run test:audit`、实际存在的审计测试、`npm run build` 和 `git diff --check`。
- [ ] 运行 `npm run test:browser -- --list`，再在临时 Web runtime 上执行受影响 browser smoke；运行临时 LAN HTTP harness 测试，记录没有真实数据库写入。
- [ ] 只读检查真实数据库路径、大小/mtime、schema 和 quick_check；不执行 `--apply`、sync 或任何真实库写入。
- [ ] 只有全量测试为零失败、范围审计无越界且 Astra 文档为 Ready，才允许进入下一阶段。

## 回滚边界和风险

计划阶段不写代码以外的任何文件；本文件是唯一计划产物。实施阶段全部数据库测试使用临时 SQLite，真实两库保持迁移后状态，不触碰 Phase 1 备份。

Phase 3 是 schema-neutral 的运行时切换，回滚边界是恢复代码工作树和重新启动经过验证的旧/新运行时；不设计数据库自动回滚、跨库补偿或 2PC。若维护窗口外发现运行时问题，停止运行时，保留现有同时间戳双库备份，按 Phase 1 人工恢复文档执行，不在本阶段添加恢复层。

主要风险是：旧审计审批 JSON 仍可能来自 hash 语义；同 hash 多来源会使旧报告不可执行；集合和 LAN 客户端可能没有 id；anomaly/dedupe analyzer 不在固定白名单中但直接生产旧字段。计划通过 Batch 0 的 stale 断言和范围闸门暴露这些问题，不用隐式兼容或额外映射表掩盖。

## 计划自检

- 设计文档阶段 3 的五项任务均有对应批次：桌面保存、sourceKey 入口、引用保护、集合/LAN hash 兼容和阶段出口静态检索。
- 22 个失败已全部列入 A-D 分组；E-F 覆盖方案明确要求但不一定在 22 个失败中出现的旧入口。
- 每批都有失败测试、最小实现边界和定向验证命令；没有把 `Metadata.hash` 当成新的来源兼容层。
- `loadBookListFromDatabase`、`dedupe_title.js`/`dedupe_candidates.js`、显式快照投影、临时 LAN harness 和 browser smoke 均已写入对应批次；analyzer/worker 等超出固定白名单的文件仍只登记为范围闸门，未假设已获准修改。

## 阶段停点

本文件只描述实施顺序和验证证据，不执行代码修改、不执行数据库写入、不执行真实 `--apply`。Astra 初次核验发现的四个计划缺口已在本次修订中补入：启动加载入口、独立 dedupe 规则 scope gate、临时 LAN/browser 验证和显式快照投影。下一步由 GPT-6-Astra xhigh 重新只读核验本计划、实际失败输出、当前 diff 和方案，结论只能为 `Ready` 或 `Not Ready`；Astra 未给出 Ready 前不得进入 Batch 0 实施。
