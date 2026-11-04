# Phase 1 apply-readiness 独立核验

核验日期：2026-11-01（Asia/Shanghai）  
核验角色：GPT-6-Astra xhigh 只读核验  
工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
核验对象：`phase-1-apply-readiness.md`、`phase-1-implementation.md`、`phase-1-verification.md`、`two-table-metadata-detailed-design.md`、`scripts/migrate-metadata-two-tables.cjs`、`test/migrate-metadata-two-tables.test.js`、当前 Git 状态和差异。

## 结论

Ready for maintenance window

## 核验边界和动作记录

本次只读核验没有修改代码、脚本、测试、真实数据库或配置，也没有停止或杀死进程。唯一新增文件是本核验文档。定向测试和完整审计测试使用测试自身创建并清理的临时 fixture；没有对真实两库执行 `--apply`，没有生成真实备份，也没有执行真实 schema 变更。

核验期间只通过进程查询确认项目专属的 Vite/Electron 进程状态，没有向任何进程发送停止操作。当前没有发现命令行包含本项目、Vite、Electron 或迁移脚本的 Node 进程；维护窗口开始前仍须由执行人员再次确认桌面版、WebUI/Vite 和后台任务全部停止。

## Apply 后置校验

最终脚本的 `verifyDatabases`（`scripts/migrate-metadata-two-tables.cjs:423-460`）在两个事务完成后以只读连接重新读取两库，并返回以下证据：

- 两库实际行数；
- `Mangas` 和 `Metadata` 的主键列；
- 两张表的索引名称；
- `Metadata.sourceKey` 非空且去重后的数量等于行数；
- `Mangas.metadataKey` 非空引用的总数、空值数和缺失引用数；
- 旧 `Metadata.hash` 列是否存在、是否仍为主键、是否有 hash 索引，以及该索引是否为非唯一索引；
- 两库 `PRAGMA quick_check` 结果。

`assertPostApplyVerification`（`scripts/migrate-metadata-two-tables.cjs:463-477`）会拒绝以下任一失败结果：

- 主库或元库 `quick_check` 不是 `ok`；
- 主键不是 `Mangas.id` 或 `Metadata.sourceKey`；
- `Mangas_metadataKey_idx` 或 `Metadata_hash_idx` 缺失；
- `sourceKey` 非空唯一性失败；
- 存在缺失的 `metadataKey` 关联；
- Manga 行数不等于 apply 前快照行数；
- Metadata 行数不等于分析得到的 sourceKey 并集数量；
- 旧 `hash` 列缺失、仍是主键、没有索引或 hash 索引变成唯一索引。

校验失败不会被当作成功返回。备份、Metadata 事务、Manga 事务或后置校验失败都会附带包含备份计划、已完成步骤、失败信息和人工恢复步骤的迁移结果；传入 `--report` 时也会保存该失败结果（`scripts/migrate-metadata-two-tables.cjs:491-535`）。这满足“检查失败即停止，不自动补偿”的维护窗口边界。

## 双库备份和恢复边界

`makeBackupPlan`（`scripts/migrate-metadata-two-tables.cjs:334-347`）在写入前只生成一次 UTC 秒级时间戳，并在同一目录下固定生成：

```text
<timestamp>-database.sqlite
<timestamp>-metadata.sqlite
```

最终 apply 路径用同一份 `backup` 计划并行创建两份 `VACUUM INTO` 备份（`scripts/migrate-metadata-two-tables.cjs:491-509`），因此两份文件共享同一时间戳和目录。测试验证了时间戳格式、两个固定文件名及备份文件存在（`test/migrate-metadata-two-tables.test.js:157-180`）。指定维护目录已存在且当前为空：

```text
D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup
```

脚本没有跨库 2PC、自动补偿事务或自动恢复逻辑。`recovery.automatic` 固定为 `false`，人工步骤是停止应用/任务、把两个同时间戳备份复制回原路径、分别执行 `PRAGMA quick_check`，再重新执行 dry-run。若备份、任一事务或后置校验失败，异常和显式报告仍携带这些步骤；真正恢复仍由维护人员执行。

## sourceKey、冲突候选和报告

来源键只通过 `extractMetadataSourceKey` 从实际 URL 生成（`modules/audit/utils.js:87-108`、`scripts/migrate-metadata-two-tables.cjs:106-142`）：

- ExHentai、E-Hentai 和 nHentai 保留独立命名空间；
- 协议、主机大小写、查询参数、片段、尾部斜杠和 token 大小写按既定解析规则规范化；
- 不从 hash、文件名、目录名、标题或同 hash 记录猜测来源；
- 无法解析的 Manga 只保留 `metadataKey = NULL`，无法映射的孤立 Metadata 不伪造 `legacy:<hash>`。

冲突候选使用设计规定的来源字段集合 `title`、`title_jpn`、`filecount`、`posted`、`filesize`、`category`、`url`、`rating`、`tags`（脚本第 7 行）。每组报告包含 `sourceKey`、按旧 hash 排序的 `candidateHashes`、每个候选的 hash 和上述来源字段值，以及按稳定字段顺序输出的冲突字段列表。`tags` 在报告中保留有效 JSON 对象，非法或缺失值显式标记；旧 `status`、`mark`、时间戳不是来源归属冲突字段，按设计作为迁移期旧字段处理。

候选数组、sourceKey 组、hash 组和字段列表均在输出前排序。定向测试先后运行两次相同 fixture 的 dry-run 并比较完整报告，同时验证冲突 sourceKey、候选 hash、字段值和稳定报告文件（`test/migrate-metadata-two-tables.test.js:99-155`）。`runMigration` 与 CLI 都支持显式 `reportPath`/`--report`；报告文件是用户明确要求的审计输出，默认 dry-run 不创建报告文件。

## dry-run 只读性

`openDatabase(filename, true)` 使用 `sqlite3.OPEN_READONLY`（`scripts/migrate-metadata-two-tables.cjs:40-44`），`readSnapshot` 和验证读取均使用只读连接。`runMigration` 在 `mode === 'dry-run'` 分支于备份、`ALTER TABLE`、`CREATE INDEX`、`UPDATE` 和事务之前直接返回（`scripts/migrate-metadata-two-tables.cjs:479-489`）。唯一可能的文件写入是用户显式指定 `--report` 的审计文件，不会打开数据库写连接。

本次对真实两库执行了以下只读命令，没有传入 `--apply` 或 `--report`：

```text
node scripts/migrate-metadata-two-tables.cjs --database C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite --metadata \\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite --dry-run
```

实际结果：

```text
ExitCode=0
Mode=dry-run
MangaRows=7747
MangaHashes=7676
MangaSourceKeys=7657
MetadataRows=7677
MetadataHashes=7677
MetadataSourceKeys=7625
SameHashMultiSource=30
SameSourceMultiHash=51
OrphanMetadata=1
InvalidTags=1
ConflictGroups=51
RatingEqual=7721
RatingDifferent=16
RatingMigration.equalCleared=7721
RatingMigration.differentPreserved=16
FilesUnchanged=true
```

dry-run 前后两库均保持原文件大小和 UTC 修改时间：主库 `14,745,600` 字节，元库 `6,365,184` 字节；没有发生真实数据库写入。运行过程中只出现项目既有的 Node `url.parse()` 弃用警告，没有失败。

## 测试和静态证据

最终代码状态下重新执行并通过：

```text
node --test test/migrate-metadata-two-tables.test.js
 tests 4
 pass 4
 fail 0
 cancelled 0
 skipped 0
 todo 0
 exit_code 0

node --test test/source-key.test.js test/metadata-ownership-contract.test.js
 tests 11
 pass 11
 fail 0
 cancelled 0
 skipped 0
 todo 0
 exit_code 0

npm run test:audit
 tests 525
 pass 525
 fail 0
 cancelled 0
 skipped 0
 todo 0
 exit_code 0

node --check scripts/migrate-metadata-two-tables.cjs
通过

git diff --check
无输出
```

迁移定向测试覆盖了 dry-run 不写真实 fixture、显式 apply、双备份命名、sourceKey 主键、旧 hash 非唯一兼容列、`metadataKey` 回填、关联完整性、`quick_check`、评分归类、tags 归一化、冲突报告和没有 Sequelize/model sync 的静态边界。完整审计测试在最终脚本状态下为 525/525；测试日志中的既有弃用警告没有转化为失败。

## 当前 Git 范围和额外结构检查

当前工作树状态为：

```text
M  modules/audit/utils.js
?? .vite-dev.err
?? docs/superpowers/
?? scripts/migrate-metadata-two-tables.cjs
?? test/metadata-ownership-contract.test.js
?? test/migrate-metadata-two-tables.test.js
?? test/source-key.test.js
```

阶段 1 专属实现文件是 `scripts/migrate-metadata-two-tables.cjs` 和 `test/migrate-metadata-two-tables.test.js`，阶段 1 文档位于 `docs/superpowers/metadata-refactor/`。`modules/audit/utils.js`、`test/source-key.test.js` 和 `test/metadata-ownership-contract.test.js` 是阶段 0 的 carry-over；`.vite-dev.err` 是无关的未跟踪日志。本次 Astra 核验没有修改这些已有工作树内容。进入提交或维护窗口前应保持提交边界清楚，apply 命令只对显式传入的两库路径操作。

静态检索未发现第二种内容 hash、hash 映射表、provenance 字段、覆盖表、同步表或额外业务层。`Mangas.hash` 与过渡期 `Metadata.hash` 是既有/兼容列；新增的 `Mangas.metadataKey` 与 `Metadata.sourceKey` 正是设计要求的来源关联键，不构成额外 hash 或映射层。

## 维护窗口前仍需人工执行的事项

- 再次确认桌面版、WebUI/Vite 和所有后台任务已停止，并在两库校验结束前保持停止。
- 确认指定备份目录可写；本次只读核验没有向该目录写入测试文件。
- 先保存 dry-run 报告，再在显式 `--apply --backup-dir ...` 下执行维护窗口迁移；只在两个数据库后置校验全部通过后启动新运行时。
- 如果任一步失败，按同一时间戳备份和报告中保存的人工步骤恢复两库，再分别执行 `PRAGMA quick_check` 和 dry-run。
