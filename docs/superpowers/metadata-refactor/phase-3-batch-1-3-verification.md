# Phase 3 Batch 1–3 只读核验

- 核验日期：2026-11-01
- 工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`
- 分支：`develop`
- 核验范围：Batch 1（快照和有效来源读取）、Batch 2（异常分析/执行/来源确认）和 Batch 3（查重验证/keeper 执行）。
- 本次只读核验没有进入 Batch 4，没有执行 `--apply`，没有写真实数据库，没有启动或停止运行时；仅更新本核验文档。
- 依据：`docs/superpowers/metadata-refactor/phase-3-plan.md`、当前 Git diff、Batch 1–3 实际源码和对应临时 fixture/test。

## Verified

1. 快照边界已切到 sourceKey/metadataKey。
   - `modules/audit/library_snapshot.js:17-18,81,136-141` 使用显式 Manga/Metadata 列投影；Manga 旧来源列没有进入快照；有效来源通过 `raw.metadataKey -> row.sourceKey` 选择。
   - `modules/audit/ai_snapshot.js:8-14` 通过 `row.sourceKey` 建索引，使用 `raw.metadataKey` 读取来源；`raw.hash` 仍作为内容/缓存证据，没有重新作为 Metadata 关联键。
   - `test/audit-metadata-source.test.js` 验证同 hash 多来源不串行覆盖、Manga 旧来源列不进入 runtime consumer、AI 来源读取不依赖 hash peers。

2. 异常分析、审批和执行的来源传播已按 sourceKey 与 Manga.id 分离。
   - `modules/audit/anomaly_analyzer.js:60,94-100,140-155` 以 `metadataKey/sourceKey` 识别缺失和孤立 Metadata，审批对象不再生成 `metadataHash`。
   - `modules/audit/anomaly_action_executor.js:199-208,214-246,292,311-337,374` 以 sourceKey 查询/计数/删除/快照，以 `bookId` 更新 Manga；目标 URL 由 `extractMetadataSourceKey()` 生成新 sourceKey 后写入 Metadata，并只更新当前 Manga 的 `metadataKey/url`。
   - `modules/audit/execution_common.js:148-164` 的快照和恢复按 `Metadata.sourceKey` 查询。`modules/audit/review_validator.js:78-80` 明确拒绝带 `metadataHash` 的旧孤立审批，而不是回退查找。
   - `test/audit-metadata-source.test.js` 与 `test/audit.test.js` 覆盖孤立删除、nHentai/来源恢复、同 hash 另一 Manga 独立修复、审批 stale、Metadata 事务失败来源确认行为，以及 Manga commit 失败后新建 sourceKey 行的恢复。新增测试显式模拟 `MANGA_COMMIT_FAILED`，确认目标 Metadata 行被清理。

3. 查重验证和 keeper 执行已分离内容 hash、Manga.id 和来源 key。
   - `modules/audit/dedupe_verification.js:9-17` 先以 `item.id` 验证 Manga 路径和 `raw.hash` 内容证据，再以 `raw.metadataKey` 读取 Metadata；没有 `findByPk(item.hash)` 或 hash peers 来源覆盖。
   - `modules/audit/dedupe_action_executor.js:57-66,99,156-164,173-177,206,231` 以参与 Manga 的 metadataKey 集合保存/恢复 Metadata，删除按 Manga.id，清理 Metadata 前检查 `Mangas.metadataKey` 引用；集合 hash 仅保留内存兼容计算，多匹配会抛出 `COLLECTION_HASH_AMBIGUOUS`。
   - `modules/audit/dedupe_analyzer.js:27,101-106` 和 `modules/audit/dedupe_candidates.js:45` 保留 raw.hash 作为内容候选证据；这不是第二种 hash，也没有将其用于来源元数据关联。`metadataFingerprint` 在 `modules/audit/utils.js:135-145` 以 sourceKey 和来源字段构成，hash 变化不会改变来源指纹。
   - `test/dedupe-review.test.js` 定向覆盖 keeper 状态合并、不同来源保护、Metadata provenance stale、集合 hash 唯一/多匹配和 rollback 路径。

4. D 组独立规则闸门已通过，且修复是 fixture 的来源输入补齐，不是放宽规则。
   - `test/fixtures/dedupe-fixture.cjs` 现在从显式 URL/`metadataKey` 生成 `sourceKey` 并创建 Metadata；这保持了 `hash: null` 的内容测试，同时给 dedupe title/coverage 规则提供真实 source metadata。
   - `test/ai-dedupe-integration.test.js` 的同 hash/无 hash 语义 fixture 显式提供不同 sourceKey 和 URL；`test/dedupe-title.test.js` 的同 issue fixture 也显式提供独立 sourceKey/URL。没有把 raw.hash 改作来源键，也没有放宽 issue/chapter 负例。
   - `node --test test/dedupe-title.test.js test/ai-dedupe-integration.test.js`：`tests 17`, `pass 17`, `fail 0`。此前的 reviewShape 与 same-issue 失败不再复现，规则负例仍通过。

5. 四文件核心定向范围和静态出口通过。
   - `node --test test/audit-metadata-source.test.js test/audit.test.js test/ehviewer-repair.test.js test/dedupe-review.test.js`：`tests 100`, `pass 100`, `fail 0`。
   - 当前审计模块静态检索没有发现 `metadataByHash`、`hashPeers`、按 hash 查询 Metadata 或按 hash 删除 Metadata。保留的 `dedupe_candidates`/`dedupe_analyzer` raw.hash 分组属于内容证据。
   - `index.js:755,777` 的旧 `Metadata.upsert`、`index.js:730,770` 的旧桌面加载/同 hash 路径仍未改动；这与计划的 Batch 4 边界一致。LAN/集合/导入入口也未提前扩大到本批次。

6. 只读完整性检查通过。
   - `git diff --check` 无错误；仅出现 Git 的 CRLF 转换警告。
   - 未执行 apply、真实数据库写入、书库/封面修改、配置修改、运行时启动/停止或 Git 历史操作。

## Blocking

无。Batch 1–3 的 sourceKey/metadataKey 传播、Manga.id 更新边界、raw.hash 内容证据边界、同 hash 多来源隔离、同 sourceKey 跨 hash 保护、旧审批 stale 拒绝、集合 hash 多匹配歧义处理、跨库 commit 失败后的新 sourceKey 恢复，以及 D 组独立规则闸门均有当前源码和通过测试支持。

## Non-blocking

- `index.js:755,777` 及相关旧桌面启动/保存/导入、集合/LAN 入口仍是计划的 Batch 4 范围，不能作为 Batch 1–3 已完成的证据，但不阻断进入 Batch 4。
- `modules/audit/review_validator.js:80` 对 `metadataHash` 的显式 stale/rejected 检查是当前 schema 的预期防线；它不是运行时 hash 回退。
- Node 定向测试输出包含既有 `url.parse()` `DEP0169` deprecation warning；没有测试失败之外的运行错误。
- 当前工作树存在计划阶段既有的未跟踪文件/日志；本核验没有修改或清理它们。

## 实际只读命令和证据

```text
git status --short
git diff --stat
git diff --check
node --test test/audit-metadata-source.test.js test/audit.test.js test/ehviewer-repair.test.js test/dedupe-review.test.js
node --test test/dedupe-title.test.js test/ai-dedupe-integration.test.js
rg -n "metadataHash|metadataByHash|hashPeers|Metadata.findByPk|Metadata.findAll|Metadata.upsert|where:.*hash|Manga.count.*hash" modules/audit index.js modules/import_sqlite_worker.js src/App.vue server/lanraragi.js
rg -n "MANGA_SNAPSHOT_ATTRIBUTES|metadataBySourceKey|affectedSourceKeys|COLLECTION_HASH_AMBIGUOUS|verifyDedupeItem|sourceKey" modules/audit/*.js
git diff -- test/ai-dedupe-integration.test.js test/dedupe-title.test.js test/fixtures/dedupe-fixture.cjs
```

关键输出：核心定向测试 100/100 通过；D 组 gate 测试 17/17 通过；`git diff --check` 无错误；Batch 1–3 审计代码中的来源查询/写入均以 sourceKey/metadataKey 为键，raw.hash 仅保留内容证据；旧桌面 hash 写入仅出现在 Batch 4 的 `index.js`。

## 唯一结论

**Ready for Batch 4**

