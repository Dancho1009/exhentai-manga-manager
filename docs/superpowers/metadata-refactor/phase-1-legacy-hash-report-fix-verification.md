# Phase 1 legacyHashCompat.unique 语义修复核验

日期：2026-11-01（Asia/Shanghai）  
核验范围：迁移报告字段语义修复  
结论：**Ready**

## 问题确认

真实 apply 报告
`D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup\20261101-rebuild-apply-report.json`
记录了：

```text
apply.verification.legacyHashCompat.unique=true
```

对真实迁移后元数据库使用 SQLite 只读连接执行 `PRAGMA index_list(Metadata)`，得到：

```text
Metadata_hash_idx unique=0, column=hash
```

因此旧 hash 兼容索引是非唯一索引，报告字段原先确实反向表达了 SQLite 的实际值。

## 修复内容

只修改迁移脚本和临时 SQLite 测试：

- `verifyDatabases` 现在使用 `Boolean(hashIndex && hashIndex.unique === 1)`，报告字段直接表达 SQLite 的唯一性；非唯一 `Metadata_hash_idx` 输出 `unique=false`。
- `assertPostApplyVerification` 现在在 `legacyHashCompat.unique` 为 `true` 时失败，从而要求旧 hash 索引保持非唯一。
- 临时 SQLite apply 测试的期望值改为 `unique=false`。

历史真实 apply 报告没有被覆盖或改写，作为迁移时的审计记录保留。修复影响后续生成的 apply 报告，不需要再次对真实数据库执行 apply。

## TDD 和验证证据

先修改临时测试期望值，再运行：

```text
node --test test/migrate-metadata-two-tables.test.js
tests 4
pass 3
fail 1
```

失败值为实际 `true`、期望 `false`，确认测试在修复前能捕获该问题。

修复脚本后重新运行：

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

静态检查：

```text
node --check scripts/migrate-metadata-two-tables.cjs
通过

git diff --check
无输出
```

真实数据库只重新执行了默认 dry-run，没有 `--apply`，命令退出码为 `0`。本次修复没有写入真实数据库、备份文件或运行时。

## 范围审查

没有修改生产模型、保存入口、Pinia、Vue、`index.js`、LAN、审计或查重入口；没有增加第二种 hash、映射表、provenance 字段、覆盖层、同步表、2PC 或恢复层。`unique` 字段只是修正已有后置校验报告的布尔语义。

## 结论

问题真实存在，已用临时 SQLite 测试先复现再修复。修复后报告字段和 SQLite `PRAGMA index_list` 语义一致，旧 hash 兼容索引仍明确要求非唯一。全部定向、阶段 0、完整审计和静态检查通过，结论为 **Ready**。
