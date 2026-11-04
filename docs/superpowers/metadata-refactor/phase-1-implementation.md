# 两表数据库重构阶段 1 实施文档

> 实施角色：GPT-6.1-Sol xhigh  
> 工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
> 分支：`develop`  
> 阶段状态：实现和验证命令已完成，等待 GPT-6-Astra xhigh 独立核验

## 目标

实现 `scripts/migrate-metadata-two-tables.cjs`，使用原始 SQLite 连接生成两表重构迁移报告，并提供只在临时 fixture 中验证的显式 apply 路径。

本阶段不加载 Sequelize 模型，不修改生产读写入口，不执行真实数据库 apply。默认模式是 dry-run；只有显式 `--apply` 才进入写路径。

## 约束

- `sourceKey` 只能由实际 URL 通过 `extractMetadataSourceKey` 生成。
- 不从 hash、文件名、目录名、标题或同 hash 记录推断来源。
- 报告中的数组和冲突字段按稳定键排序；不写入运行时间等非确定值。
- 保留旧表字段作为迁移输入和备份来源；新 Metadata 表以 `sourceKey` 为主键，旧 `hash` 仅保留为非唯一兼容列。
- 同一 sourceKey 的冲突来源字段写入 `NULL` 并报告；无法生成 sourceKey 的孤立 Metadata 不伪造 `legacy:<hash>`。
- 评分报告同时区分 NULL、非 NULL、0、相等、不等、Manga-only、Metadata-only 和无匹配行。

## 计划接口

### `scripts/migrate-metadata-two-tables.cjs`

导出：

```text
runMigration({
  databasePath,
  metadataPath,
  mode: 'dry-run' | 'apply',
  backupDir
}) -> Promise<Report>
```

CLI 参数：

```text
--database <database.sqlite>
--metadata <metadata.sqlite>
--dry-run
--apply
--backup-dir <directory>
```

没有 `--apply` 时使用只读 SQLite 连接。`--apply` 必须显式提供备份目录；本阶段只在临时数据库测试该路径。

### 报告结构

报告包含：

- 两库的表结构、主键和索引；
- Manga/Metadata 行数、hash 数和 sourceKey 数；
- 无 URL、非法 URL、非法标签 JSON；
- 同 hash 多来源和同来源跨 hash；
- 孤立 Metadata；
- 同 sourceKey 的候选行、候选 hash 和冲突字段；
- Manga/Metadata 评分总量及按 hash 对齐后的 NULL、0、相等、不等、缺失分类；
- apply 模式的备份路径、写入数量和 quick_check 结果。

## 已实现的代码边界

- `buildAnalysis(snapshot)` 只从 Manga/Metadata 的 `url` 调用 `extractMetadataSourceKey`；hash 只用于报告分组和评分旧数据对齐。
- `runMigration({ databasePath, metadataPath, mode, backupDir })` 默认 `mode = 'dry-run'`，dry-run 通过 `sqlite3.OPEN_READONLY` 打开两库。
- `applyMetadata` 在显式 apply 中重建 Metadata 表，使 `sourceKey` 成为主键并保留旧 `hash` 非唯一列；冲突来源字段置 `NULL`，tags 冲突/非法/缺失统一写 `{}`，不生成 `legacy:<hash>`。
- `applyMangas` 在显式 apply 中增加 `Mangas.metadataKey` 和索引，只回填 URL 能生成的 sourceKey；无效或无 URL 保持 `NULL`。旧 Manga/Metadata 评分相等时清除 Manga.rating，不等或 Metadata 缺失/为空时保留本地评分。
- apply 先使用 `VACUUM INTO` 生成两库备份，再执行两个 SQLite 事务；临时 fixture 验证 quick_check 和关联结果。
- 模块没有引入 Sequelize、模型 `sync` 或 `upsert`。

## TDD 任务

1. [x] 在临时 SQLite fixture 中固定两库旧 schema、同 hash 多来源、同来源跨 hash、孤立 Metadata、非法 URL、非法 tags 和评分分类。
2. [x] 先运行迁移测试，确认脚本尚未实现时因模块不存在而失败。
3. [x] 实现只读 schema/数据读取和稳定报告。
4. [x] 运行迁移测试和阶段 0 测试。
5. [x] 增加显式 apply 的临时 fixture 测试：Metadata 表重建、`Mangas.metadataKey` 回填、评分迁移、tags 归一化、备份和 quick_check。
6. [x] 运行全部 `npm run test:audit`、`git diff --check`，再对真实数据库执行一次 dry-run；真实库没有使用 `--apply`。
7. [ ] 由 GPT-6-Astra xhigh 读取方案、diff、脚本、测试和本文件，生成 `phase-1-verification.md`，结论必须为 Ready 才能进入下一阶段。

## 实际验证证据

定向迁移测试：

```text
node --test test/migrate-metadata-two-tables.test.js
tests 4
pass 4
fail 0
exit_code 0
```

阶段 0 测试：

```text
node --test test/source-key.test.js test/metadata-ownership-contract.test.js
tests 11
pass 11
fail 0
exit_code 0
```

完整审计测试：

```text
npm run test:audit
tests 525
pass 525
fail 0
cancelled 0
skipped 0
todo 0
exit_code 0
```

完整测试输出包含项目既有的 `[DEP0169] url.parse()` 弃用警告和 AI 测试日志，没有失败测试。

真实数据库 dry-run：

```text
node scripts/migrate-metadata-two-tables.cjs --database <database.sqlite> --metadata <metadata.sqlite> --dry-run
ExitCode=0
Mode=dry-run
MangaRows=7747
MangaHashes=7676
MangaSourceKeys=7657
MetadataRows=7677
MetadataSourceKeys=7625
SameHashMultiSource=30
SameSourceMultiHash=51
OrphanMetadata=1
InvalidTags=1
Rating.equal=7721
Rating.different=16
Rating.bothNull=10
Rating.metadataMissing=0
Rating.migration.equalCleared=7721
Rating.migration.differentPreserved=16
Rating.migration.metadataMissingPreserved=0
Rating.migration.metadataNullPreserved=0
Rating.migration.mangaNull=10
FilesUnchanged=true
```

真实数据库没有执行 apply；主库和元库的大小、修改时间保持不变。`git diff --check` 无输出。

## 阶段出口

阶段出口要求：

- 定向迁移测试通过；
- 阶段 0 测试和完整审计测试通过；
- dry-run 的真实数据库文件大小和修改时间不变；
- 真实数据库没有执行 apply；
- 实施文档和 Astra 核验文档均已生成；
- 本阶段之外的生产文件没有修改。

