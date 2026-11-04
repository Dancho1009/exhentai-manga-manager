# Phase 2 新 schema 普通读写实施计划与记录

> 实施角色：GPT-6.1-Sol xhigh  
> 工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
> 分支：`develop`  
> 真实数据库 apply：本阶段禁止执行  
> 方案依据：[two-table-metadata-detailed-design.md](../two-table-metadata-detailed-design.md)

## 目标和边界

在 Phase 1 已完成的 schema 上切换普通读写：`Mangas.metadataKey` 只关联 `Metadata.sourceKey`；`Mangas.hash` 继续只表示本地内容指纹。普通有效读取、普通保存、来源刷新、扫描和 resetMetadata 只使用新的字段归属规则。

本阶段不修改 `index.js`、LAN、集合、审计、查重、AI 快照入口、迁移脚本、书库、封面、配置或 Git 历史；不增加第二种 hash、映射表、覆盖表、同步层、2PC 或防御性兼容探测。

## 文件计划

- `modules/database.js`：将 Sequelize 模型声明切换到现有新 schema，增加 `Mangas.metadataKey` 和 Metadata `sourceKey` 主键，保留旧 `hash` 为非主键兼容列及索引。
- `modules/book_detail.js`：按 metadataKey/sourceKey 读取有效来源字段，删除 hashPeers、hash 关联和 URL/文件名启发式覆盖；显式执行 rating、Manga.url 和缺失 Metadata 规则。
- `modules/library_application.js`：普通保存按明确 patch 分流；增加来源刷新和部分失败行为；扫描/本地修复只写 Manga；resetMetadata 只清除当前 Manga 关联和 URL。
- `modules/metadata_application.js`：保持网络获取职责，不让网络结果直接写旧 hash 关联。
- `src/pinia.js`、`src/components/BookCard.vue`、`src/components/BookDetailDialog.vue`：普通交互发送明确 patch，rating 只在评分操作中显式出现。
- `test/book_detail.test.js`、`test/library-application.test.js`、`test/metadata-application.test.js`：使用临时对象或临时 SQLite fixture 覆盖新 schema 读取、patch、来源刷新和部分失败。

## 实际实施

- `modules/database.js` 已将 `Mangas` 模型增加为 `metadataKey` 和普通索引，将 `Metadata` 模型切换为 `sourceKey` 主键，并保留 `hash` 非主键和普通索引。
- `modules/book_detail.js` 已删除 `hashPeers`、同 hash 冲突闸门以及 URL/文件名身份启发式；有效来源字段只从 `Manga.metadataKey -> Metadata.sourceKey` 读取。缺 key、缺 Metadata、空来源字段不回退 Manga 旧来源列；`Manga.url` 保持当前实例 URL；本地评分非 NULL 时优先，NULL 时使用 Metadata.rating。
- 普通有效读取和扫描读取现在显式限定新 schema 所需的本地字段和来源字段，不再用 `SELECT *` 读取 Manga 旧来源列或 Metadata 旧兼容字段。
- `modules/library_application.js` 的普通保存现在只按明确 patch 字段分流。标题、标签、页数、分类等来源字段更新当前 Metadata；评分只写当前 Manga.rating；URL 来源刷新先 upsert Metadata，再写当前 Manga.metadataKey/url；第二步失败保留 Metadata 并向上返回错误。扫描和本地封面修复只更新 Manga。
- `src/pinia.js`、`BookCard.vue` 和 `BookDetailDialog.vue` 已改为发送明确 patch；resetMetadata 只清除当前 Manga.metadataKey/url，保留评分、路径、阅读状态和历史快照。
- 为适配已经切换到新模型的临时测试数据库，测试 fixture 显式提供 sourceKey/metadataKey；没有修改审计、查重或 AI 生产代码。

## TDD 证据

先写新行为测试并运行旧实现，得到预期失败：

```text
node --test test/book_detail.test.js test/library-application.test.js
tests 21
pass 12
fail 9
```

失败覆盖旧 hash 读取、旧来源列回退、整体保存、缺失 refresh-metadata 操作和 reset patch。完成最小实现后：

补充“普通读取不选择旧来源列”测试后，旧查询在实现前单独失败，随后通过显式 `attributes` 列表修复：

```text
node --test test/book_detail.test.js --test-name-pattern='effective reads'
先失败：1 个断言失败
修复后：通过
```

```text
node --test test/book_detail.test.js test/library-application.test.js
tests 22
pass 22
fail 0
exit_code 0

node --test test/database.test.js
tests 1
pass 1
fail 0
exit_code 0
```

Phase 2 与阶段 0/1 定向测试合并运行：

```text
node --test test/database.test.js test/book_detail.test.js test/library-application.test.js
tests 23
pass 23
fail 0
exit_code 0

node --test test/source-key.test.js test/metadata-ownership-contract.test.js
tests 11
pass 11
fail 0
exit_code 0

node --test test/migrate-metadata-two-tables.test.js
tests 4
pass 4
fail 0
exit_code 0
```

静态检查和构建：

```text
node --check modules/database.js
node --check modules/book_detail.js
node --check modules/library_application.js
通过

npm run build
vite build
✓ built in 8.06s

git diff --check
无输出
```

实际全量测试也已执行：

```text
npm run test:audit
tests 531
pass 509
fail 22
exit_code 1
```

22 个失败集中在 Phase 3 明确禁止修改的审计/查重/后台来源修复路径：这些旧入口仍调用 `Metadata.upsert` 时只提供 hash，或仍按旧 hash 主键查找 Metadata。Phase 2 没有修改这些生产入口；如果把它们改进本阶段，会越过用户给定边界。该全量红灯是进入 Phase 3 前必须处理的已知阻塞风险，不能宣称全量测试通过。

## 数据库和范围证据

本阶段没有执行迁移脚本、`--apply`、Sequelize sync 到真实数据库，也没有打开真实库写连接。真实数据库和 Phase 1 备份保持原状态。

生产代码修改仅涉及：

```text
modules/database.js
modules/book_detail.js
modules/library_application.js
src/pinia.js
src/components/BookCard.vue
src/components/BookDetailDialog.vue
```

测试修改仅为 Phase 2 定向测试、模型 fixture 及新 schema 下运行既有测试所需的最小 schema 字段；没有修改 `index.js`、LAN、集合、审计、查重或 AI 生产代码，也没有增加 hash、映射表、覆盖层、同步层或恢复层。

## 阶段状态

Phase 2 普通读写实现和定向验证已完成；全量测试仍因 Phase 3 禁止范围内的旧后台入口失败。GPT-6-Astra xhigh 已完成只读核验并给出 **Not Ready for Phase 3**。本阶段停止，不进入 Phase 3。

