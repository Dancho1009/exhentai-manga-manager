# Phase 1 迁移后只读核验

核验日期：2026-11-01（Asia/Shanghai）  
核验角色：GPT-6-Astra xhigh，只读核验  
工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
分支：`develop`  
核验范围：Phase 1 真实 SQLite apply 后状态；不进入 Phase 2。  
结论：**Ready**

## 核验边界

本次核验没有执行 `--apply`，没有打开数据库写连接，没有修改真实数据库、生产代码、测试或配置，也没有停止、启动或终止运行时。数据库检查使用 SQLite `OPEN_READONLY`；报告、备份和 Git 状态只读读取。

真实路径为：

```text
C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite
\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite
```

apply 报告为：

```text
D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup\20261101-rebuild-apply-report.json
```

## 实际只读命令和证据

### 报告、备份和进程

读取 apply 报告得到：

```text
mode=apply
backup.timestamp=20261101T063141Z
metadata.rebuilt=true
metadata.rows=7658
mangas.assigned=7747
```

同一备份目录包含两份同时间戳备份和报告文件：

```text
20261101T063141Z-database.sqlite   10838016 bytes
20261101T063141Z-metadata.sqlite    5935104 bytes
20261101-rebuild-apply-report.json  193702 bytes
```

只读打开两个备份并执行 `PRAGMA quick_check`，结果均为 `ok`；备份行数为主库 `7747`、元库 `7677`。备份文件可读，未执行复制、覆盖或恢复。

使用只读进程查询确认没有命令行包含本项目、Vite、Electron、WebUI、后台服务或迁移脚本的项目进程；没有向任何进程发送停止或终止操作。

### 当前真实数据库结构和完整性

独立只读查询输出：

```text
Mangas rows                    7747
Metadata rows                  7658
Mangas primary key             id
Metadata primary key           sourceKey
Mangas_metadataKey_idx         unique=0
Metadata_hash_idx              unique=0, column=hash
Metadata sourceKey total       7658
Metadata sourceKey distinct    7658
Metadata sourceKey empty/null  0
Metadata legacy:% rows         0
Mangas metadataKey total       7747
Mangas metadataKey null        0
Mangas metadataKey missing     0
database PRAGMA quick_check    ok
metadata PRAGMA quick_check    ok
```

`Mangas` 中的 `metadataKey`、`Metadata` 中的 `sourceKey` 和旧 `Metadata.hash` 兼容列均存在。`Metadata_hash_idx` 的 SQLite 实际 `unique` 值为 `0`，因此旧 hash 仍是非唯一兼容索引；`sourceKey` 是唯一主键。没有发现 `legacy:<hash>`。

迁移时生成的历史 apply 报告曾将 `legacyHashCompat.unique` 反向写成 `true`。该问题已在脚本中修复：字段现在直接表达 SQLite `PRAGMA index_list` 的实际唯一性，因此 `Metadata_hash_idx` 应报告为 `unique=false`；后续 apply 报告不会再产生相反语义。历史报告作为迁移审计证据保留，不改写真实迁移记录。

### 迁移统计和孤立行

apply 前 dry-run 报告保存的统计为：

```text
MangaRows=7747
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
```

`Metadata` 从原来的 `7677` 行变为 `7658` 行，与报告中的 sourceKey 并集数量一致：无 URL 的 1 行不能生成 `sourceKey`，同一 `sourceKey` 的重复候选归并为单行，同时保留合法的 metadata-only sourceKey 并补入 Manga-only sourceKey。有效孤立 Metadata 只作为报告/元数据行保留，不伪造 `legacy:<hash>`，当前有 1 个合法 sourceKey 没有 Manga 关联；这不构成 `metadataKey` 缺失引用。

冲突候选仍按 `sourceKey`、旧 hash、字段稳定排序保存在 JSON 审计报告中；本次核验没有重新生成或覆盖报告。

## 范围和风险审查

- 未执行真实 `--apply` 以外的任何数据库写操作；本次核验本身只读。
- 未发现第二种内容 hash、映射表、provenance 字段、覆盖层、同步表、历史表、缓存层、跨库 2PC、自动补偿或自动恢复。
- 旧 hash 备份仍可按报告中的人工步骤恢复；本次没有自动恢复。
- apply 报告和同一 UTC 时间戳双库备份均已保存。若后续运行时验证发现业务问题，应先停止运行时，使用这两份备份人工恢复并重新执行只读 dry-run。

## 结论

真实迁移后的两库满足本阶段结构和完整性验收：行数、主键、索引、`sourceKey` 唯一性、`metadataKey` 关联、旧 hash 非唯一兼容列以及两库 `PRAGMA quick_check` 均通过；备份可读且同一时间戳。Phase 1 迁移后只读核验结论为 **Ready**。按用户要求停在 Phase 1，等待后续指令，不进入 Phase 2。
