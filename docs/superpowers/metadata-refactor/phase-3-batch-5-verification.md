# Phase 3 Batch 5 只读核验

- 核验日期：2026-11-01
- 工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`；分支：`develop`。
- 范围：集合 load/open、`server/lanraragi.js` LAN archive 路由、`index.js` 桌面 LAN 路由、LAN reader session，以及前序批次回归。
- 本次未执行 `--apply`，未写真实 SQLite、书库或封面，未触碰用户运行时；browser smoke 使用临时 preview，完成后已关闭；只更新本核验文档。
- 依据：`docs/superpowers/metadata-refactor/phase-3-plan.md`、当前 Git 状态/diff、`src/App.vue`、`server/lanraragi.js`、`index.js`、`test/collection-lan-compat.test.js`、`test/import-sqlite.test.js` 和实际命令输出。

## Verified

1. LAN adapter 的选择和路由边界符合计划。
   - `server/lanraragi.js:13-20` 的 `selectBook` 按内容 hash 收集匹配项：唯一匹配保持旧行为；多匹配无 `mangaId` 返回歧义；带 id 只选择相同已有 `Manga.id`，错误 id 不会静默选第一条。
   - `server/lanraragi.js:80-126` 的 metadata、thumbnail、files、page、reader 均通过该选择器和统一 409/404 出口；旧 `/archives/:hash/...` 路由仍存在。
   - files/page session key 为 `${book.hash}:${book.id}`（`server/lanraragi.js:99-110`），page URL 附带已选 `mangaId`（`server/lanraragi.js:101`），同 hash 的实例不会串会话。
   - hash 仍只作 LAN 外部兼容标识；没有第二种 hash、持久化映射表、覆盖层、2PC 或自动补偿层。

2. 桌面 LAN 路由使用同一实例选择边界。
   - `index.js:1106-1126` 的 `selectLANManga/findLANManga/sendLANManga` 覆盖内存列表和数据库查询；多匹配无 id 409，带 id 只接受已有 `Manga.id`。
   - `index.js:2377-2504` 的 metadata、thumbnail、files、page、reader 均改用该选择器；`mangaId` 只来自请求，不以 `Metadata.sourceKey`、`metadataKey` 或旧来源列选取。
   - `index.js:2412-2473` 的 `existBook` 同时保存 hash/id，page 缓存命中要求二者相同；files 返回 page URL 带 id。

3. renderer 集合解析为 id 优先、hash 唯一才解析。
   - `src/App.vue:1634-1656` 建立 `booksById` 和一对多 `booksByHash`；先按 id，只有 `matches.length === 1` 才按 hash，多匹配省略。
   - `src/App.vue:1693-1702` 的 `openCollection` 使用同一规则；集合引用没有被改写成新 hash，也没有映射表。
   - Manga.id（本地实例）、Metadata.sourceKey/metadataKey（来源身份）与内容 hash（集合/LAN 兼容）未混用。

4. 临时 LAN/集合 harness 通过。
   - `test/collection-lan-compat.test.js:22-56` 使用临时 Express、图片文件、内存 books 和 reader stub，验证唯一 hash 200、多匹配无 id 409、带 `mangaId=two` 选择指定实例、files page URL 带 id、page 返回图片。
   - `test/collection-lan-compat.test.js:58-68` 静态检查 App.vue 和 index.js 的 id/歧义契约。
   - 实际：`node --test test/collection-lan-compat.test.js` 为 `tests 2 / pass 2 / fail 0`。

5. 语法和格式检查通过。
   - `node --check index.js`、`node --check server/lanraragi.js` 通过。
   - `git diff --check` 无错误，仅有既有测试文件 LF→CRLF 警告。

6. browser harness 清单、构建和临时 renderer smoke 均有证据。
   - `npm run test:browser -- --list` 列出 8 个脚本：`ai-analysis`、`ai-inspector`、`audit-metadata-source`、`book-list-view`、`dedupe-review`、`page-recovery-offset`、`page-recovery-write-selection`、`startup-loading`。
   - `npm run build` 实际 exit 0；随后以 `npm run preview -- --host 127.0.0.1 --port 4173` 启动临时 preview，未连接真实库或用户 runtime。
   - 内置 Playwright Chromium 在 Windows spawn `UNKNOWN`，记录为环境限制；改用系统 Chrome `C:\Program Files\Google\Chrome\Application\chrome.exe` 对同一 dist 运行自包含 Playwright 临时 smoke。
   - 临时 fixture 使用集合 `list=[shared, unique]`，其中两个 Manga 共享 hash；smoke 输出 `{"browserSmoke":"collection-ambiguous-hash","ok":true,"visibleIds":["one","two","c"]}`，exit 0；preview 已关闭。该结果确认歧义 hash 不会在 renderer 中静默丢弃或选第一条。

## Blocking

无。前序静态契约截取碰撞已收窄至 `setProgressBar` 边界；当前跨批定向测试和 Batch 5 harness 全部通过，临时 Chrome smoke 也满足计划的集合路径验证。

## Non-blocking

- 内置 Playwright Chromium 在 Windows spawn `UNKNOWN`；系统 Chrome 对同一 dist 的临时 smoke 已通过，因此这是环境限制而不是 Batch 5 行为阻断。
- Node 输出中的既有 `url.parse()` `DEP0169` warning 不是失败原因。
- 当前工作树仍包含此前 Phase 2/3 变更、临时 fixture、文档和 `.vite-dev.err`；本次没有修改或清理它们，只更新本核验文档。

## 实际只读命令和证据

```text
git status --short
git diff --check
git diff -- server/lanraragi.js index.js src/App.vue
node --test test/collection-lan-compat.test.js
node --test test/import-sqlite.test.js
node --test test/import-sqlite.test.js test/collection-lan-compat.test.js test/audit-metadata-source.test.js test/audit.test.js test/ehviewer-repair.test.js test/dedupe-review.test.js test/dedupe-title.test.js test/ai-dedupe-integration.test.js
node --check index.js
node --check server/lanraragi.js
npm run build
npm run preview -- --host 127.0.0.1 --port 4173  (临时 preview，完成后关闭)
npm run test:browser -- --list
系统 Chrome Playwright 临时 smoke：`C:\Program Files\Google\Chrome\Application\chrome.exe`，同一 dist、临时 IPC fixture、集合 list=[shared, unique]
rg -n "const selectBook|sessionKey|mangaId=|router.get\(/archives/:hash|const selectLANManga|const findLANManga|const sendLANManga|booksById|booksByHash|matches.length === 1" server/lanraragi.js index.js src/App.vue
rg -n "SQLite import saves|doesNotMatch|Manga\\.findAll|LAN hash routes|collection and desktop" test/import-sqlite.test.js test/collection-lan-compat.test.js
```

关键输出：LAN/集合 harness `2/2`；`test/import-sqlite.test.js` `4/4`；跨 Batch 定向命令 `tests 123 / pass 123 / fail 0`；build exit 0；内置 Chromium spawn UNKNOWN 后，系统 Chrome 临时 smoke 输出 `browserSmoke=collection-ambiguous-hash, ok=true, visibleIds=[one,two,c]`；preview 已关闭；diff check 无错误，仅有 CRLF 警告。

## 唯一结论

**Ready for Batch 6**



