# Phase 1 apply-readiness 修复记录

日期：2026-11-01（Asia/Shanghai）  
实施角色：GPT-6.1-Sol xhigh  
工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
分支：`develop`  
真实 apply：未执行  
当前结论：代码修复和验证完成，等待 GPT-6-Astra xhigh 核验；未进入维护窗口。

## 修复范围

只修改了阶段 1 白名单中的迁移脚本、迁移测试和本文件。没有修改生产模型、生产读写入口、Pinia、Vue、`index.js`、LAN、审计或查重入口。

## 修复内容

### Apply 后置校验

显式 `mode: 'apply'` 完成两个 SQLite 事务后，脚本现在重新只读打开两库并检查：

- 两库实际行数；
- `Mangas.id` 和 `Metadata.sourceKey` 主键列；
- Manga/Metadata 索引名称；
- `Metadata.sourceKey` 非空且唯一；
- `Mangas.metadataKey` 非 NULL 行的关联完整性；
- Metadata 旧 `hash` 列存在、不是主键，并有 hash 索引；
- 两库 `PRAGMA quick_check`。

验证结果通过后才作为 apply 结果返回。校验失败不会自动补偿或自动恢复；无论备份、Metadata 事务、Manga 事务或后置校验在哪一步失败，异常对象和显式 `--report` 输出都会保留备份计划、已完成步骤、失败信息和人工恢复步骤。

### 同时间戳双库备份

`--apply --backup-dir <directory>` 在开始写入前只生成一次 UTC 时间戳，例如：

```text
20261101T061530Z-database.sqlite
20261101T061530Z-metadata.sqlite
```

本次维护窗口指定目录为：

```text
D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup
```

脚本不实现跨库 2PC、自动补偿事务或自动恢复。结果中只提供人工恢复步骤：停止应用和任务、把两个同时间戳备份复制回原路径、分别执行 `PRAGMA quick_check`，再重新执行 dry-run。

### 冲突报告和审计输出

冲突按 `sourceKey` 排序，候选按旧 hash 排序，字段名按稳定顺序输出。每组包含：

- `sourceKey`；
- `candidateHashes`；
- 每个候选的 hash 和来源字段值；
- 冲突字段列表。

`runMigration` 和 CLI 支持显式 `reportPath`/`--report <report.json>`。报告写入是用户明确指定的审计输出，不会打开数据库写连接；默认 dry-run 不生成报告文件。

## 实际验证命令和结果

迁移定向测试：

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

完整审计测试最终结果：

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

期间有一次环境瞬时失败：`test/server-api.test.js` 的临时 HTTP review 测试报 `fetch failed / bad port`，未修改该测试或 server；立即重跑后 525/525 通过。

静态检查：

```text
node --check scripts/migrate-metadata-two-tables.cjs
通过

git diff --check
无输出
```

最终真实数据库 dry-run：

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
ConflictGroups=51
RatingMigration.equalCleared=7721
RatingMigration.differentPreserved=16
RatingMigration.metadataMissingPreserved=0
RatingMigration.metadataNullPreserved=0
RatingMigration.mangaNull=10
FilesUnchanged=true
```

真实数据库路径：

```text
C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite
\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite
```

两库文件大小和修改时间保持不变。没有传入 `--apply`。

## 当前人工条件

- 用户已确认 WebUI/Vite 已停止；复核时没有观察到项目专属的 Vite/Electron 进程。
- 指定备份目录已存在：`D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup`。
- 本次只读复核没有向备份目录写入测试文件，因此目录可写性仍应在维护窗口开始时由实际备份命令确认。
- 维护窗口仍需确认桌面版、WebUI/Vite、后台任务全部停止，并保持到两库校验结束。
- 真实 apply、真实备份和真实数据库 schema 变更均未执行。

## 范围审查

没有增加第二种内容 hash、映射表、provenance 字段、覆盖层、同步表、2PC、自动补偿或自动恢复层。dry-run 仍使用只读 SQLite 连接；写操作只位于显式 apply 路径和用户显式指定的报告文件输出路径。

本阶段完成后停止，等待 GPT-6-Astra xhigh 生成 `phase-1-apply-readiness-verification.md` 并给出最终结论。

