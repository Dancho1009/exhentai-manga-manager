# Phase 3 实施记录：运行时来源归属切换、桌面保存、导入与集合/LAN 兼容

日期：2026-11-01  
分支：`develop`  
实施角色：GPT-6.1-Sol xhigh  
状态：等待 GPT-6-Astra xhigh 最终只读核验

## 范围和边界

本阶段按 `phase-3-plan.md` 执行，目标是让运行时使用
`Mangas.metadataKey -> Metadata.sourceKey` 作为来源关联，同时保留
`Mangas.hash` 作为内容证据、集合历史标识和 LAN 外部兼容标识。`Manga.id`
仍是本地实例更新、删除和多匹配选择边界。

本阶段没有执行真实数据库写入、没有执行 `--apply`、没有调用 Sequelize
`sync`，没有修改书库、封面、配置或 Git 历史。真实两库只使用
`sqlite3.OPEN_READONLY` 检查；迁移备份仍保留在：

`D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup`

## 已实施内容

### Batch 1–3：快照、审计异常和查重来源传播

- `modules/audit/library_snapshot.js` 使用显式 Manga/Metadata 投影，按
  `raw.metadataKey` 查找 `Metadata.sourceKey`，不再建立 `metadataByHash`
  或 `hashPeers` 来源映射，也不把 Manga 旧来源列伪装成有效来源字段。
- `modules/audit/ai_snapshot.js`、`modules/audit/utils.js`、
  `modules/audit/dedupe_analyzer.js`、`modules/audit/dedupe_candidates.js`
  消费 sourceKey 关联的有效对象；内容 hash 仍只用于内容证据。
- `modules/audit/anomaly_analyzer.js`、`anomaly_action_executor.js`、
  `execution_common.js`、`review_validator.js` 使用 sourceKey 和 Manga.id
  进行异常报告、快照、恢复、孤立 Metadata 清理和来源修复。旧的
  hash-only 审批被标记为过期，不回退到 hash 查找。
- `modules/audit/dedupe_verification.js` 和 `dedupe_action_executor.js`
  按 Manga.id 验证本地实例，按 metadataKey/sourceKey 处理 Metadata，
  只在没有 Manga.metadataKey 引用时删除 Metadata，不把完整有效对象整体
  回写为来源更新。
- 增加同 hash 不同 sourceKey、同 sourceKey 不同 hash、孤立来源、旧审批
  过期、来源修复回滚等临时 fixture 测试。

### Batch 4：桌面保存和 SQLite 导入

- `index.js` 的启动加载改为共享有效读取路径；旧 JSON fallback 只写本地
  Manga 字段，再通过共享加载读取有效来源。
- 删除旧的 hash identity gating、`metadataByHash` 组装和直接把完整有效对象
  `Metadata.upsert` 的保存路径。普通保存向共享应用层传递当前 Manga.id
  和实际 patch；来源写入只由 URL 解析 sourceKey。
- SQLite 导入 worker 只返回外部 URL/来源字段；调用方不从外部 hash、文件名、
  目录名或标题推断 sourceKey。导入和加载契约均有临时 SQLite/worker 测试。

### Batch 5：集合和 LAN 兼容

- `server/lanraragi.js`、`index.js` 的 LAN 路由保留既有 hash URL，唯一 hash
  行为不变；hash 多匹配时必须带已有 Manga.id，否则返回明确 409。
- metadata、thumbnail、files、page、reader 和 session 使用同一个已选
  Manga 实例；session key 和 page URL 携带已有 Manga.id，不新增持久化映射。
- `src/App.vue` 的集合解析优先 Manga.id，仅在 hash 唯一时按 hash 解析；多匹配
  不静默选择第一条，也不把集合引用重写为新 hash。
- `test/collection-lan-compat.test.js` 使用临时 Express、图片和 reader stub；
  系统 Chrome 对构建产物执行了临时集合 smoke。没有连接真实数据库或用户运行时。

## 迁移报告语义修正

历史 apply 报告
`D:\APP\exhentai-manga-manager-source\emm备份\20261101-rebuild-backup\20261101-rebuild-apply-report.json`
中的 `apply.verification.legacyHashCompat.unique` 为 `true`，而该报告对应的
实际 SQLite `Metadata_hash_idx` 为 `unique=0`。这是历史报告字段计算语义相反的
非阻塞问题；并非当前数据库结构错误。

`scripts/migrate-metadata-two-tables.cjs` 已修正为：

```js
unique: Boolean(hashIndex && hashIndex.unique === 1)
```

临时 apply fixture 断言 `unique: false`，并验证 `Metadata_hash_idx` 仍为非唯一
兼容索引。没有为了修正历史报告而再次对真实数据库执行 apply，也没有改写备份
目录中的原始报告。

## 实际验证证据

以下命令均在当前 `develop` 工作树执行：

```text
node --test test/audit-metadata-source.test.js test/audit.test.js test/ehviewer-repair.test.js test/dedupe-review.test.js test/dedupe-title.test.js test/ai-dedupe-integration.test.js test/import-sqlite.test.js test/collection-lan-compat.test.js
```

结果：`tests 123 / pass 123 / fail 0`。

```text
node --test test/source-key.test.js test/migrate-metadata-two-tables.test.js test/database.test.js test/metadata-ownership-contract.test.js test/book_detail.test.js test/library-application.test.js
```

结果：`tests 38 / pass 38 / fail 0`。

```text
npm run test:audit
```

结果：`tests 540 / pass 540 / fail 0`。

```text
node --check index.js
node --check server/lanraragi.js
node --check modules/audit/library_snapshot.js
node --check modules/audit/anomaly_action_executor.js
npm run build
git diff --check
```

结果：语法检查通过，构建 exit 0，`git diff --check` 无错误；构建仅生成/更新
本地 `dist` 工件，未连接真实数据库。

```text
npm run test:browser -- --list
```

结果：列出当前实际存在的 8 个 browser smoke 脚本。内置 Playwright Chromium
在当前 Windows 环境 `spawn UNKNOWN`；随后使用系统 Chrome
`C:\Program Files\Google\Chrome\Application\chrome.exe` 对同一构建产物和临时
IPC fixture 运行集合 smoke，结果为：

`{"browserSmoke":"collection-ambiguous-hash","ok":true,"visibleIds":["one","two","c"]}`

## 真实数据库只读核验

检查路径：

- `C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite`
- `\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite`

使用 `sqlite3.OPEN_READONLY` 检查，结果：

- `Mangas` 行数 `7747`，主键 `id`，`Mangas_metadataKey_idx` 存在；
- `Metadata` 行数 `7658`，主键 `sourceKey`，`Metadata_hash_idx` 存在且非唯一；
- `Metadata.sourceKey` 非空且 distinct 数量 `7658`，重复数 `0`；
- `Mangas.metadataKey` 非空引用 `7747` 行，唯一来源键 `7657`，缺失引用 `0`；
- 存在 1 条未被 Manga 引用的合法 Metadata：
  `exhentai:3878754:12d4210421`，仅报告，不自动删除；
- 两库 `PRAGMA quick_check` 均为 `ok`；
- `Mangas.hash` 存在重复值，符合其内容代表图指纹和兼容用途，不被当作
  Metadata 来源唯一键。

## 未解决风险和人工边界

- 内置 Chromium 的 `spawn UNKNOWN` 是测试环境限制，系统 Chrome 临时 smoke 已
  覆盖本阶段集合歧义路径；完整现有 browser 脚本仍需在具备其运行环境时补跑。
- 历史 apply 报告的 `legacyHashCompat.unique=true` 保留为审计历史事实；代码和
  临时 fixture 已修正未来报告语义。
- 真实运行时重新启动、生产目录切换和任何真实写入不属于本阶段自动动作；必须在
  Astra 最终 Ready 后由维护者按已批准窗口决定。

## 当前停点

Sol 实施和本地验证已完成，等待 GPT-6-Astra 只读核验并生成
`phase-3-verification.md`。在 Astra 给出 Ready 前不进入下一阶段，不执行
真实 `--apply`，不停止或启动用户运行时。
