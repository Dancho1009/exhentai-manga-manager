# 两表数据库重构阶段 1 Astra 核验

核验日期：2026-11-01  
核验工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
核验范围：`two-table-metadata-detailed-design.md`、`phase-1-implementation.md`、`scripts/migrate-metadata-two-tables.cjs`、`test/migrate-metadata-two-tables.test.js`、当前 Git 状态和 diff。核验过程没有修改代码、脚本或测试。

## 结论

**Ready**。阶段 1 的迁移工具和测试满足设计边界，可以进入下一阶段；真实数据库只执行了 dry-run，没有执行 apply。

## 实际验证输出

定向迁移测试：

```text
node --test test/migrate-metadata-two-tables.test.js
tests 4
pass 4
fail 0
cancelled 0
skipped 0
todo 0
exit_code 0
```

阶段 0 组合测试：

```text
node --test test/source-key.test.js test/metadata-ownership-contract.test.js
tests 11
pass 11
fail 0
cancelled 0
skipped 0
todo 0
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

静态格式检查：

```text
git diff --check
无输出
```

真实数据库 dry-run 记录：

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

真实数据库没有使用 `--apply`；主库和元库文件大小、修改时间保持不变。

## 核验结果

- dry-run 默认 `mode = 'dry-run'`，通过 `sqlite3.OPEN_READONLY` 打开两库，并在备份和写事务之前返回；测试比较了 dry-run 前后的 schema、文件大小和时间戳。
- 脚本不加载 Sequelize，不调用模型 `sync` 或 `upsert`。`ALTER TABLE`、`CREATE INDEX` 和 `UPDATE` 只位于显式 `mode === 'apply'` 的路径。
- `sourceKey` 只由 Manga/Metadata 的 URL 调用 `extractMetadataSourceKey` 生成。`exhentai:gid:token`、`ehentai:gid:token` 和 `nhentai:gid` 保持独立；hash 仅用于报告分组和旧评分对齐。
- 报告包含两库 schema/index、行数、hash 数、sourceKey 数、无 URL、非法 URL、同 hash 多来源、同来源跨 hash、孤立 Metadata、冲突候选、非法 tags，以及评分 NULL/0/相等/不等/缺失和迁移分类。对象数组按明确字段稳定排序。
- apply 只在显式 `mode: 'apply'` 下运行，并要求备份目录。测试只使用 `os.tmpdir()` 下的临时 SQLite，验证备份、Metadata `sourceKey` 主键、旧 `hash` 非唯一列、Mangas `metadataKey`、quick_check、评分迁移和 tags `{}` 归一化。
- 等值评分会清除本地 `Mangas.rating`，不等值、Metadata 缺失或 Metadata 评分为空时保留本地评分；不可解析或缺失 tags 写为 `{}`。脚本不生成 `legacy:<hash>`。
- 当前没有真实 apply 证据；真实执行记录只有上述 dry-run，且文件状态保持不变。

## 当前工作树范围

阶段 1 专属代码文件是：

- `scripts/migrate-metadata-two-tables.cjs`
- `test/migrate-metadata-two-tables.test.js`

当前工作树还包含已存在的阶段 0 文件 `modules/audit/utils.js`、`test/source-key.test.js` 和 `test/metadata-ownership-contract.test.js`，以及方案/实施文档和未跟踪的 `.vite-dev.err`。没有发现阶段 1 修改生产读写入口、Sequelize 模型或真实数据库的证据；`.vite-dev.err` 是无关工作树产物。

## 严重性清单

- 严重问题：无。
- 重要问题：无。
- 非阻塞事项：工作树包含阶段 0 carry-over、文档工件和 `.vite-dev.err`；这些不改变阶段 1 代码核验结论，但在提交或进入下一阶段前应按提交边界处理。
