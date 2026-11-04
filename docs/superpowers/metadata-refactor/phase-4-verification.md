# Phase 4 最终只读核验

核验日期：2026-11-01（Asia/Shanghai）  
核验角色：GPT-6-Astra xhigh  
工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
分支：`develop`

本核验只读取 Phase 1/2/3 文档、Phase 4 实施记录和最终报告、当前 Git 状态/差异、临时测试输出及真实数据库既有只读证据。没有修改生产代码、测试、迁移脚本、schema、真实 SQLite、书库、封面、配置或 Git 历史；没有执行 `--apply`、Sequelize `sync`、提交、推送、合并或项目运行时启停。会写库的 Web runtime smoke 只使用真实数据库复制出的临时副本。

## Verified

### 测试、构建和差异

- Phase 0/1/2/3 汇总定向测试：`tests 216 / pass 216 / fail 0`。
- `npm run test:audit`：`tests 540 / pass 540 / fail 0`。
- `node --check index.js server/index.js server/runtime.js server/lanraragi.js modules/database.js modules/book_detail.js modules/library_application.js modules/metadata_application.js`：全部 exit 0。
- `npm run build`：exit 0。
- `git diff --check`：无错误，仅有 LF/CRLF 转换警告。
- `npm run test:browser -- --list`：exit 0，脚本清单完整。

Phase 2 早期核验记录的 22 个旧后台入口失败已经由 Phase 3 按计划迁移，当前全量测试为 540/540，不再构成阻塞。

### 新 schema 启动和普通读写 smoke

临时 Web runtime 使用真实两库的复制品、临时 library 根目录、`canMutateLibrary=true` 和 LAN 兼容开关。实际结果：

```json
{"smoke":"phase4-temp-web-runtime","ok":true,"startup":{"health":"ok","initialized":true,"mangas":7747},"ordinaryRead":{"searchFoundTarget":true,"detailIds":["d0ulQ5eWJPenPXrOqnTPx","iVgcYAkmcn8IebxpCygcW"]},"sameHash":"4b0f15dc8afdcfd9311e3220e49c1faecd134a6e","lan":{"ambiguousStatus":409,"selectedStatus":200},"sourceRefresh":{"sourceKey":"exhentai:3900000:phase4smoke","metadataTitle":"Phase 4 source title"},"patchRating":{"zero":true,"nullFallsBackToMetadata":true,"explicitOverride":2.5},"resetMetadata":{"metadataKey":null,"url":null,"metadataRetained":true},"partialFailure":{"error":"PHASE4_FORCED_MANGA_FAILURE","metadataRetained":true},"api":{"runtime":"web","audit":200,"ai":200}}
```

该 smoke 覆盖了新 schema 启动、列表、搜索、详情、同 hash 多实例独立读取、LAN 多匹配 409/指定 Manga.id 200、来源刷新、标题/标签 patch、`rating:0`、`rating:null`、Metadata.rating fallback、本地评分覆盖、resetMetadata 和 Manga 第二步失败后保留 Metadata。临时 server、连接和目录均已关闭/删除。

### 身份边界和运行时双写

- `Metadata.sourceKey` 是来源唯一键；`Mangas.metadataKey` 是来源关联；`Manga.id` 是本地实例操作边界；`Mangas.hash` 只用于内容证据、集合历史和 LAN 外部兼容。
- 同 hash 不同 sourceKey 保持独立；同 sourceKey 不同 hash 可共享 Metadata；集合和 LAN 多匹配要求已有 Manga.id，不静默选择第一条。
- 生产目录静态检索未发现 `Metadata.hash` 来源查找、`Metadata.findByPk(hash)`、`metadataByHash` 或 `hashPeers`。
- 旧 Manga 来源快照列没有新的运行时双写；来源字段按 sourceKey 写 Metadata；Manga.url 仍表示当前本地实例访问地址，不由 Metadata.url 隐式替代。
- 普通保存只处理明确 patch；rating 省略、0、null 和具体值语义均有测试；来源刷新先写 Metadata，再更新当前 Manga；部分失败保留 Metadata；resetMetadata 不删除共享 Metadata。

### 审计、查重、导入、AI、集合和 LAN

Phase 3 Batch 1–3、Batch 4、Batch 5 核验记录与本阶段测试共同覆盖审计快照、异常修复、查重验证/keeper、AI 快照、SQLite 导入、集合解析和 LAN 路由。旧 hash-only 审批按过期处理，不回退到 hash 查找。系统 Chrome 集合歧义 smoke 结果为：

```text
browserSmoke=collection-ambiguous-hash
ok=true
visibleIds=[one,two,c]
```

### 真实数据库只读完整性

真实路径：

- `C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite`
- `\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite`

结果：

- `Mangas=7747`，主键 `id`；
- `Metadata=7658`，主键 `sourceKey`；
- sourceKey 空值 0、distinct 7658、重复 0；
- metadataKey 空值 0、缺失引用 0、唯一引用来源键 7657；
- `Mangas_metadataKey_idx` 存在；
- `Metadata_hash_idx` 存在且 `unique=0`；
- 两库 `PRAGMA quick_check` 均为 `ok`；
- 1 条合法孤立 Metadata `exhentai:3878754:12d4210421` 仅报告、不自动删除。

数据库文件大小和 mtime 与迁移完成时一致：database.sqlite 14745600 bytes、`2026-11-01T06:31:42.5204789Z`；metadata.sqlite 12439552 bytes、`2026-11-01T06:31:41.3243276Z`。

### Git 和历史报告

当前分支 `develop`，相对 `origin/develop` ahead 16。修改集中在 Phase 2/3 共享读写、审计/查重/AI、导入、集合、LAN、测试和阶段文档；没有发现超出方案的生产文件。`.vite-dev.err` 已明确排除，`dist` 被 `.gitignore` 忽略。没有自动 commit、push、merge 或删除 worktree。

历史 apply 报告中的 `legacyHashCompat.unique=true` 与实际 SQLite `Metadata_hash_idx unique=0` 语义相反。迁移脚本已修正未来报告计算，历史报告保持原样，Phase 4 没有改写它，也没有再次迁移。

## Blocking

无。

## Non-blocking

- 当前 Windows 内置 Chromium 启动返回 `spawn UNKNOWN`；系统 Chrome smoke 已通过，未增加浏览器兼容层。
- 1 条合法孤立 Metadata 按设计保留并只报告。
- 工作树仍未提交，提交分组需要维护者人工复核；`.vite-dev.err` 不纳入交付提交。

## 唯一结论

**Ready for delivery**
