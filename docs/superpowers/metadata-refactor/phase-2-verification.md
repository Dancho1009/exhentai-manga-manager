# Phase 2 新 schema 普通读写独立核验

核验日期：2026-11-01（Asia/Shanghai）  
核验角色：GPT-6-Astra xhigh，只读独立核验  
工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
分支：`develop`  
结论：**Not Ready for Phase 3**

## Verified

- `modules/database.js` 声明了 `Mangas.metadataKey`，并声明 `Mangas_metadataKey_idx`；`Metadata.sourceKey` 是主键，旧 `hash` 是非主键并声明 `Metadata_hash_idx`。
- `modules/book_detail.js` 的有效读取只用 `Manga.metadataKey` 查询 `Metadata.sourceKey`，批量读取用 sourceKey map；已删除 `hashPeers`、同 hash 冲突闸门和 URL/文件名身份启发式。
- 有效读取通过显式 `attributes` 列表排除 Manga 旧来源字段和 Metadata 旧兼容字段，扫描/保存前置读取也只取新普通读写所需字段。
- 缺少 `metadataKey` 或缺少 Metadata 行时，来源字段使用 NULL/`{}` 默认值，不读取 Manga 旧来源快照；`Manga.url` 保持当前本地实例 URL，不被 Metadata.url 覆盖。
- 有效评分满足本地 Manga.rating 非 NULL 优先，NULL 时使用 Metadata.rating；0 被当作合法值保留。
- `library_application.saveBook` 按明确字段集合分流；标题、标签、页数和分类不写 Manga.rating；评分只有在 patch 显式出现时才写 Manga.rating，`rating:null` 和 `rating:0` 均由定向测试覆盖。
- 来源刷新 `refresh-metadata` 先 `Metadata.upsert`，再更新当前 Manga.metadataKey/url；第二步失败测试确认 Metadata 保留并向上返回错误。
- 扫描和本地封面修复只更新 Manga；resetMetadata 的 patch 只包含当前 Manga 的 `metadataKey:null` 和 `url:null`，不删除共享 Metadata，不触碰本地评分和路径状态。
- Pinia、BookCard、BookDetailDialog 已改成明确 patch；Electron/WebUI 仍通过共享 library application。
- 未修改 `index.js`、LAN、集合、审计、查重或 AI 生产入口；没有增加第二种 hash、映射表、覆盖表、同步层、2PC 或自动补偿。
- Phase 2 定向及模型测试：`23/23` 通过。
- 阶段 0 测试：`11/11` 通过。
- 阶段 1 迁移测试：`4/4` 通过。
- `npm run build`：Vite 构建成功，exit code `0`。
- `node --check modules/database.js modules/book_detail.js modules/library_application.js`：通过。
- `git diff --check`：无输出。
- 真实两个 SQLite 文件只读检查的大小和修改时间未改变；本阶段没有执行 `--apply`、sync 或真实数据库写入。

## Blocking

实际全量测试仍失败：

```text
npm run test:audit
tests 531
pass 509
fail 22
exit_code 1
```

失败集中在 Phase 3 明确禁止修改的审计、查重、后台来源修复和部分 AI/后台调用链。它们仍以旧 `Metadata.hash` 主键语义调用 `Metadata.upsert`、`findByPk(hash)` 或按 hash 写回；在当前真实新 schema 下会出现 `Metadata.sourceKey` 缺失或旧主键查询不匹配。Phase 2 不应偷偷修改这些入口，因此这些失败仍是进入 Phase 3 的阻塞项。

## Non-blocking

- 全量测试日志包含项目既有的 Node `url.parse()` 弃用警告和构建的 chunk size warning；没有把它们作为 Phase 2 失败原因。
- 为让临时 Sequelize fixture 能在新 schema 下运行，测试 fixture 增加了显式 sourceKey/metadataKey；没有改变审计、查重或 AI 生产实现。

## 唯一结论

Phase 2 普通读写实现的定向行为和构建检查通过，但全量测试尚有 22 个旧后台入口失败。由于这些失败属于 Phase 3 范围，GPT-6-Astra xhigh 的独立只读结论为 **Not Ready for Phase 3**。不进入 Phase 3，等待后续指令。
