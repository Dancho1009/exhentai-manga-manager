# 单本 AI 缓存独立一次性升级说明（Web / 桌面）

日期：2026-11-17（Asia/Shanghai）。本次采用 `test/migrate-ai-semantic-cache.cjs` 独立工具，分别转换当前桌面与 Web 缓存。不把本次历史转换加入产品启动、正常缓存读取或发布模块；不 add/commit。

此说明取代此前的“启动时自动原地升级”方案。Round 2 已实现的 raw-only 新缓存键、单本结果复用和查重规则继续使用。

## 1. 操作和范围

由执行者确认两端实际数据目录、正在使用的元数据及对应旧运行时，运行独立工具。用户无需手动导出中间 JSON。

工具的 `upgrade` 入口自动衔接旧输入导出与当前转换；默认只读预检，`--apply` 才写入指定缓存。中间文件由工具管理，逐本结果写到指定报告。

- 桌面和 Web 分别处理各自的 `database.sqlite` 与 `audit/audit-cache.sqlite`，不相互替换缓存。
- 正式写入前停止目标应用的缓存写入，保留 SQLite 一致性备份；Web 完成后恢复原容器。桌面原来关闭则保持关闭。
- 不调用 AI、不打开书籍归档、不重算内容摘要；少量缺失、输入已变或证据无效的单本结果留给正常 AI 分析补算。
- 工具只写新版键对应的单本结果；旧 AI 行、原语义结论与来源、其他内容缓存及数据库表结构保持。
- 不为本次升级写 `user_version`，不添加完成文件。再次执行时已有有效新版结果优先，跳过重复写入。
- 本次缓存升级不包含 Web 镜像部署或真实 v8 关系分类调用。Web 若仍运行旧程序，保留的旧行继续服务旧程序；更新至 Round 2 后读取已补齐的新版行。

## 2. 转换规则

1. 使用实际旧运行时的 metadata loader、snapshot 和 normalize 契约，精确查找 `ai-book-input-v3` 对应的旧规范单本记录。当前桌面匹配已核实的冻结旧源，Web 使用从实际运行容器提取的旧源。
2. 使用当前运行时重新读取同一批原始元数据，计算 `ai-book-input-v4` raw-only 身份；输入不一致时不按书籍 ID 搬值。
3. 旧包络、promptVersion 和旧证据必须通过原有校验；当前目标通过校验时优先保留。
4. 对当前证据失配，沿用已验证的原文引用重绑：引文或 publication rawText 必须可在未变标题中证明；派生值须由真实旧 titlePart 证明来源。
5. 只允许改变新行的 snapshotKey 及有依据的 evidenceRefs。仅 filename 来源或无法证明原题的条目不转换，不删除证据凑过校验。
6. 所有新行在原缓存数据库的一次事务内提交；失败上抛，在 finally 关闭独立连接，由 SQLite 回滚未提交事务。

沿用已有 `stableId`、缓存命名空间和 validators，不新增 hash 算法、缓存层、历史格式猜测链或通用升级框架。旧源只由独立工具使用，不随产品接入。

## 3. 已核对的边界

- 缓存文件不存在，或仅有 `gallery_availability` / `gallery_gdata` 而没有 `ai_results`：工具正常报告无可转换结果，不创建缓存或审计表、不读取全库、不设置完成标记。先查 `sqlite_master` 再查目标表。
- 缓存存在且表为空：不需要转换，保持数据和结构。
- 路径取本安装实际配置。桌面执行时使用与审计一致的 `setting.library || desktopRuntime.paths.libraryPath`；当前配置已确认非空。本工具不顺带修改正常产品 loader。
- 真实原始输入改变时不复用旧结果；只替换元数据文件而输入未变时，按既有键和校验仍可复用。
- 有效新版记录优先；重复执行不覆盖它，也不依靠额外完成状态。
- SQL、I/O 和程序错误上抛，不包成缓存缺失；不增加显式回滚 catch、应用层重试或恢复状态机。

## 4. 文件与调用

| 文件 | 责任 |
| --- | --- |
| `test/migrate-ai-semantic-cache.cjs` | 从原 scripts 位置迁入的独立工具；提供自动 upgrade、只读预检和显式 apply，复用原 export/migrate 转换逻辑。 |
| `test/ai-semantic-migration.test.js` | 保留工具的真实输入、证据、旧行保持回归，增加自动 upgrade、缺文件/缺表及重复执行验收。 |
| `scripts/migrate-ai-semantic-cache.cjs` | 原位置移除，避免维护两份入口。 |
| 本说明与 Round 2 文档 | 记录独立工具操作、验收和两端实际结果。 |

不新增 `modules/audit/ai_semantic_upgrade*.js`，不修改 `index.js`、`server/runtime.js` 或产品启动配置。此前为自动启动提出的 loader 提取、新升级测试名称和两端启动 smoke 不再是本次实施要求。

命令形式如下，路径由执行者使用当前安装实测值填入：

```powershell
node test/migrate-ai-semantic-cache.cjs upgrade `
  --runtime-root <实际匹配的旧代码目录> `
  --database <database.sqlite> --metadata <metadata.sqlite> `
  --cache <audit-cache.sqlite> --library-root <本安装书库根目录> `
  --store-path <本安装数据目录> --report <升级报告.json>
```

先用缓存副本执行预检和 `--apply` 验证；正式升级同样增加 `--apply`。工具运行时需要项目现有 Node 依赖；Web 在原镜像的独立临时容器中运行工具和当前转换代码，不修改正在使用的程序文件。

## 5. 验证

- 定向测试：`node --test test/ai-semantic-migration.test.js`，检查工具语法和 `git diff --check`。
- 两套实库冻结副本预检/apply：确认旧输入匹配数量、成功及未转换条目 ID、引用调整数量。
- 正式备份后原地写入：核对每条旧 AI 记录保持、非 AI 表保持、schema 与 user_version 保持、quick_check=ok。
- 使用当前 `loadAiBooks()` 与当前键独立读取，检查目标包络、snapshotKey、promptVersion 和当前 normalize 校验；复用结果的语义与 source 保持。
- 再次预检：已转换结果计入 alreadyMigrated，缺失/无效仍保持原原因，不重复写入。
- Web 恢复原容器并确认健康，桌面确认无新进程和后台任务启动。工具及升级过程 AI 请求为 0。

历史参考：同一 7,747 本下，NAS 来源副本曾有 7,743 本可转换、4 本缺少原题证据；桌面曾有 7,736 本可转换、11 本无原题证据。这些是历史预检值，正式操作以本次读取和验证报告为准。

## 6. 本次执行记录

独立工具及实际两端缓存转换已完成；以下是本次正式结果：

| 项目 | 桌面 | Web |
| --- | ---: | ---: |
| 全库书籍 | 7,747 | 7,747 |
| 新增有效新版单本缓存 | 7,736 | 7,743 |
| 剩余未转换 | 11 | 4 |
| 新版命中但校验无效 | 0 | 0 |
| 有依据的引用调整 | 6,258 | 5,135 |
| 原 AI 行逐条保持 | 10,894 / 10,894 | 11,051 / 11,051 |
| 升级后 AI 总行数 | 18,630 | 18,794 |

两端 quick_check=ok；逐表双向 EXCEPT 核对非 AI 数据保持，schema 与 user_version=0 均保持；所有新行的存储语义结论和 source 逐条保持。再次只读预检已分别得到 alreadyMigrated=7736/7743，migrated=0。

15 条未转换结果均为 evidence-has-no-proven-title-origin，保留旧行；没有通过删除证据凑过校验，也没有调用 AI 补算。

本次工作目录：`.superpowers/sdd/dedupe-candidate-optimization-round2/independent-upgrade-20261117-155159/`。其中 result.md 是结果说明，desktop-apply.json / web-apply.json 是正式转换报告，desktop-verification.json / web-verification.json 是独立核验报告（unconverted 含未转换书名与 ID），desktop-recheck.json / web-recheck.json 是再次预检。

桌面一致性备份为工作目录内 desktop-backup.sqlite；原应用未运行，操作后仍关闭。Web 一致性备份位于 `\\Dancho_NAS\docker\Reader\exhentai-manga-manager\cache-upgrade-20261117-155159\backup\`，含 audit-cache.sqlite、database.sqlite、metadata.sqlite。

工具 19/19 定向测试、1054/1054 完整测试通过，GPT-6 Astra xhigh 审查 Approved；审查另用第二条 INSERT 强制失败确认整批回滚。未 add/commit。Web 原容器已恢复，2026-11-17 16:08:32（Asia/Shanghai）运行时 ready，随后 Docker healthy、健康接口返回 HTTP 200 / status=ok；原镜像未更换。原启动格式检查读取历史证据约四分钟，已正常结束。
