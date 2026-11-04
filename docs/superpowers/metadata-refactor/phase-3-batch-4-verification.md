# Phase 3 Batch 4 只读核验

- 核验日期：2026-11-01
- 工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`
- 分支：`develop`
- 核验范围：旧桌面启动加载、旧桌面 SQLite 导入、legacy book-list fallback、本地封面 patch，以及它们与共享 library application 的边界。
- 本次只读核验没有进入 Batch 5，没有执行 `--apply`，没有写真实数据库，没有启动或停止运行时；仅生成本核验文档。
- 依据：`docs/superpowers/metadata-refactor/phase-3-plan.md`、two-table metadata 设计、当前 Git diff、`index.js`、`modules/library_application.js`、`modules/import_sqlite_worker.js` 和临时 SQLite fixture/test。

## Verified

1. 旧桌面启动加载已委托共享有效读取。
   - `index.js:723-733` 的 `loadBookListFromDatabase` 使用 `desktopLibrary.load({ scan: false, mode: 'quick' })`，不再建立 `metadataMap`、`hashGroups` 或 `conflictingHashes`，也不再执行 `Metadata.upsert`。
   - 共享 `modules/library_application.js:104-106`/`modules/book_detail.js:188-215` 通过 `Manga.metadataKey -> Metadata.sourceKey` 返回有效对象；Manga 本地字段和来源字段仍由各自表负责。
   - 空库的 legacy fallback 仍保留原兼容入口，但现在 `index.js:736-743` 先按明确 `localFields` 过滤，使用 `Manga.bulkCreate(localRows)`；不会把 `title`、`title_jpn`、`tags`、`filecount`、`posted`、`filesize` 或 `category` 等旧 Manga 来源列写回，也不会从 hash 推导 `metadataKey`。
   - `test/import-sqlite.test.js` 的启动加载和 fallback 契约测试均通过；fallback 测试明确拒绝 `Manga.bulkCreate(data)` 和旧来源列名。

2. SQLite 导入已把来源写入交给共享保存边界。
   - `index.js:884-986` 的 `runImportSqliteWorkers`/`enqueueSave` 调用 `desktopLibrary.saveBook({ id: bookId, ...metadata, status: 'tagged' })`，删除旧 `saveBookToDatabase`、同 hash sibling 判断和直接 `Metadata.upsert`。
   - `modules/library_application.js:70-98` 对导入 patch 按 `Manga.id` 找当前实例；URL 通过 `extractMetadataSourceKey()` 生成站点化 `sourceKey`，先写 Metadata，再更新当前 Manga 的 `metadataKey/url` 和本地 status。来源字段只进入 Metadata，旧 Manga 来源快照列不会被写入。
   - `modules/import_sqlite_worker.js:139-183,217-229` 只负责从临时外部 SQLite 和 `.ehviewer` 读取/规范化 URL 及来源字段；没有业务库写入、没有 hash identity 推导、没有 Metadata 查找或 upsert。
   - worker fixture 使用临时 SQLite、临时文件夹和 `.ehviewer`，验证返回 URL 为 `https://exhentai.org/g/123456/abcdef1234/`，且匹配依靠 gallery identity/来源数据而不是本地 `coverHash`。

3. 本地封面 patch 的写入边界正确。
   - `index.js:1271-1292` 只以 `Manga.update({...local cover/file fields}, { where: { id: book.id } })` 更新本地封面、hash、页数、大小和修改时间，不调用 Metadata，不按 hash 查找兄弟 Manga，也不写旧来源列。
   - 活跃的 `load-book-list` 和 `force-gene-book-list` IPC 已使用 `desktopLibrary.load`/`desktopLibrary.rebuild`；保留的旧内部扫描 helper 没有 IPC 调用点，未作为 Batch 4 新入口扩大范围。

4. sourceKey、Manga.id 与内容 hash 的边界保持清晰。
   - `Metadata.sourceKey` 只由真实来源 URL 生成；导入 worker 不从 hash、文件名或标题猜 sourceKey。
   - `Manga.id` 是导入保存和封面 patch 的本地实例更新边界。
   - `Mangas.hash` 仅保留本地内容/集合/LAN 兼容语义；当前 Batch 4 代码没有用 hash 作为 Metadata 主键、关联键、同源冲突闸门或删除条件。
   - 静态检索只发现 Batch 5/LAN 兼容和本地集合语义中的 hash 使用；Batch 4 旧桌面加载/导入不再出现 hash metadata map 或 hash fallback。

5. 入口契约、临时 fixture、语法和定向验证通过。
   - `node --test test/import-sqlite.test.js`：`tests 4`, `pass 4`, `fail 0`。
   - 跨 Batch 定向命令：
     `node --test test/import-sqlite.test.js test/audit-metadata-source.test.js test/audit.test.js test/ehviewer-repair.test.js test/dedupe-review.test.js test/dedupe-title.test.js test/ai-dedupe-integration.test.js`
     结果：`tests 121`, `pass 121`, `fail 0`。
   - `node --check index.js`、`node --check modules/audit/anomaly_action_executor.js`、`node --check modules/audit/dedupe_action_executor.js` 均通过。
   - `git diff --check` 无错误；仅出现既有测试文件 CRLF 转换警告。

## Blocking

无。旧桌面加载、legacy fallback、SQLite 导入和本地封面 patch 均满足 sourceKey/metadataKey、Manga.id、旧列不写和无 hash fallback 的边界；临时 SQLite worker fixture 与跨 Batch 定向测试全部通过。

## Non-blocking

- `index.js` 中未被活跃 IPC 引用的旧内部扫描 helper 仍保留局部 `Manga.create/update/destroy` 逻辑；这些写入只涉及本地路径、封面和扫描字段，当前入口由共享 `desktopLibrary.load/rebuild` 接管，不构成 Batch 4 的来源关联越界。
- Node 输出包含既有 `url.parse()` `DEP0169` deprecation warning；没有测试失败或语法错误。
- 当前工作树仍有其他 Phase 2/3 变更、未跟踪日志和阶段文档；本核验没有修改或清理它们。

## 实际只读命令和证据

```text
git status --short
git diff --stat
git diff --check
git diff -- index.js test/import-sqlite.test.js modules/import_sqlite_worker.js modules/library_application.js
node --test test/import-sqlite.test.js
node --test test/import-sqlite.test.js test/audit-metadata-source.test.js test/audit.test.js test/ehviewer-repair.test.js test/dedupe-review.test.js test/dedupe-title.test.js test/ai-dedupe-integration.test.js
node --check index.js
node --check modules/audit/anomaly_action_executor.js
node --check modules/audit/dedupe_action_executor.js
rg -n "metadataMap|hashGroups|conflictingHashes|saveBookToDatabase|Metadata\.upsert|Manga\.findAll\(\{ where: \{ hash|desktopLibrary\.load|desktopLibrary\.saveBook|saveBookListToDatabase|localFields|Manga\.bulkCreate\(localRows\)" index.js test/import-sqlite.test.js
rg -n "sourceKey|metadataKey|extractMetadataSourceKey|Metadata\.upsert|Manga\.update|hash" modules/library_application.js modules/import_sqlite_worker.js test/import-sqlite.test.js
```

关键输出：Batch 4 入口契约和 fallback 测试 4/4 通过；跨 Batch 定向测试 121/121 通过；三个目标文件语法检查通过；diff 检查无错误；旧桌面加载/导入不再建立 hash Metadata map、执行 hash fallback 或写旧 Manga 来源列。

## 唯一结论

**Ready for Batch 5**
