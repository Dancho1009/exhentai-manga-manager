# 重复审核候选组筛选与缓存性能第二轮优化方案

## 目标理解

本轮方案在第一轮已落实的本地标题去重收紧基础上，围绕**降低误判、合集工作组统一、AI 缓存稳定复用与热缓存扫描提速**五个目标做系统收口，并按当前确认的审核口径执行：

1. **零字节重合的单篇 vs 单行本降级**：仅对已有同作依据、无明确分篇互斥、字节匹配为 0、页数悬殊（`>= 2.0x`）且大本明确为合集/单行本、小本为单篇/残本的候选对，降级进入 `coverage-review` 人工核对。它表示疑似覆盖，不表示已证实包含，更不形成等价副本或自动隔离建议。
2. **合集与多话统一聚合**：修复 `familyTitle`、多语言译名分隔符及合集前缀干扰，并将同作品下包含、交叠与强同作版本边聚合为同一个 `coverage-cluster` 工作组，避免一作多卡拆审。
3. **放行安全附属文件等价组**：图像字节、顺序一致，现有 `sourceEvidence.status === 'known'` 且 `sourceEvidence.key` 一致，无嵌套/未覆盖条目，仅差 `.ehviewer`、`.thumb`、`meta.json` 或网盘同步标记 `.id_*` 时，放行进入可建议隔离的等价子集。不额外要求 `metadataKey` 非空或全等。
4. **整本杂志隔离边界**：整本杂志（`whole-issue`）与单行本/总集篇（`compiled`）即使存在页面覆盖也彻底退出去重队列；单篇与整本杂志或单行本的重复/覆盖继续保留在 `direct-pair` 审核，且整本杂志永不参与多成员 `coverage-cluster` 串联。
5. **消除隐性失效率、热缓存写入瓶颈与前置流程对齐**：把 `ai_snapshot.js` 的单本语义缓存键与易变的本地标题解析脱耦，通过一次性迁移避免历史上 `1,202 / 1,207` 类纯解析变化引起的缓存重算；同步在 `semantic_candidates.js` 与 `ai_relation_contract.js`（`AI_CLASSIFY_VERSION = 8`）补齐 `familyTitles`/`namedPart`/`bookRole` 上下文，并让 `dedupe_worker.js` 在本地扫描时通过 `cache.getAiResultsMany()` 只读回填既有 `aiSemantic` 缓存。去掉热缓存空写与未入组书籍的证据落盘，对最终候选成员保留一次文件复核；耗时改善以同库热缓存实测为准。

> **当前执行范围**：原 Round 2 代码、测试和本地副本演练已完成。2026-11-17 要求最终调整为将一次性独立工具放入 test，并执行当前桌面/Web缓存升级；已授权核对、备份、转换和恢复原Web容器，不部署新镜像、不调用真实AI、不add/commit。执行结果见 [独立一次性升级说明](ai-semantic-cache-migration.md)。

> **2026-11-17 方案修订历史**：最初仅更新方案，补齐 `namedPart` 分类闭环、同作依据、来源契约、连续正文、真实候选边聚合和缓存迁移要求。之后已进入获准实施阶段；当前结果与未完成的生产验收见下文，不能把这段历史说明理解为尚未修改代码。

## 当前实施与验收状态（2026-11-17，Asia/Shanghai）

- **本次独立缓存升级已正式写入**：工具已移至 `test/migrate-ai-semantic-cache.cjs`；19/19 定向测试和1054/1054完整测试通过，Astra审查Approved。桌面新增7,736条有效规范单本缓存、11条旧证据无原题依据未转换；Web新增7,743条、4条未转换。原AI行、其他缓存表、schema和user_version保持，两端quick_check=ok；重复预检全部已转换结果记为alreadyMigrated，无重复写入。备份和逐条核验见[独立升级说明](ai-semantic-cache-migration.md)。Web恢复原镜像，未部署Round 2镜像、未运行真实v8关系判断。
- Step 1–5 及实库追加的 `heart-count` 分篇修正已实现；Astra 最终 **Spec Approved / Quality Approved**，无剩余 Important/Critical 阻塞，记录为 `final-astra-acceptance.md`。分类请求同步携带 `pageCount`，使 `actualPageCount ?? declaredPageCount ?? pageCount` 在 discovery 无实际页数且元数据页数缺失时仍有数据库页数依据；该字段仅用于分类，normalize 结构与提示词版本 6 不变，分类版本为 8。
- 最终独立等价子集形成已修正来源与排序边界：跨 source 的安全侧车第三成员不能吞掉合法同源子集，较窄同源桶不能截断完整有效 exact 类，无效宽 exact 桶不能提前消耗合法残余。只有本来 eligible 的同源桶和有效 exact 类享有相应顺序；安全侧车内容等价资格还逐成员对检查分篇范围，显式非 equal/unknown 的冲突不生成自动隔离资格。工作组连接不代替独立子集资格，unknown 不被猜成某一话。
- 历史第二轮离线影子使用同一 7,747 本缓存证据和全部 7,747 条已验证旧单本语义：398 个审核组、247 条覆盖、514 个直接关系对、**1,657 对语义候选**。38 个已知等价子集按准确成员全部保留资格，特殊三成员组的第三本未混入。Lovely Aina 的两条跨心形计数直接边和一条跨计数召回归零，同计数的两条关系及两条召回保留。此历史输入结果见 `shadow-second-report.md`，不能把 1,657 当作迁移后当前候选数。
- 当前迁移缓存有 **7,743 个规范语义命中、4 个缺失**，缺失书使用本地语义回退，实际纯语义候选为 **1,661 对**。与旧完整语义影子共有 1,656 对，新增 5 对均涉及缺失的 `89ea62d9...`，另移除 1 对明确前篇/后篇关系；记录为 `warm-runtime/semantic-count.json`。四条补算后实际候选仍可能变化，1,661 不是预设分类量或承诺；尚未调用真实 v8 AI。
- 新规则对旧直接关系识别出 41 对 whole-issue/compiled 关系，全部移除；按当前精确谓词识别的 7 对稀疏跨作者首尾页关系也全部移除。它们分别是当前规则下的“关系对”，不能与历史文档的“32 组杂志/单行本”“24 组疑似误召回”混用口径。
- 一次性工具已在全新本地缓存副本完成正式旧 runtime 导出→默认 dry-run→显式本地 apply：旧输入与有效旧包络 7,747 条，实际迁移 7,743 条，其中 5,135 条只重绑有原文来源证明的 evidenceRefs；4 条仅 filename ID 尾数产生的旧分篇证据无法证明，保持未迁移，正常补算。新规范键独立验证为 7,743 命中、4 缺失、0 无效；原 11,051 条 AI 行原样保留，表结构不变。这是原离线工具的历史验收，完整记录为 `task-5-report.md`；当前改为使用 [test 中的独立一次性升级工具](ai-semantic-cache-migration.md)，不接入产品启动；本次实际升级结果另行记录。
- 新行除 evidenceRefs 外的存储语义字段及 source/provenance 均保持。当前校验器读取时有 157 条仅新增 uncertainties，核心 workTitle/chapter/volume/partCoverage/publication 等字段变化为 0；“存储结论不变”与“读取规范化返回值不变”是两个验收指标，不能混为保证。
- 最终完整审计测试 **1,047/1,047 通过**，构建通过，构建产物上的浏览器四视口（1920/1320/1024/760）验证通过且 errors 为空；迁移独立回归 12/12 通过。对应 `final-audit-tests.log`、`final-build.log`、`final-browser.log`、`task-5-final-tests.log`。
- 当前范围资格与候选排序最终修复后的实际 warm full Worker 已在 **Windows UNC 只读 NAS 书库 + 本地数据库/缓存/报告**环境完成，`status=validated`，总耗时 **13,658 ms（13.658 秒）**，7,747 本全部检查，manifest/content 缓存各命中 7,747，archiveHashBytes/contentHashBytes 均为 0，Worker warning=0、excluded=0。实际产出 398 组、861 个独立成员、247 条覆盖、514 个直接关系对、38 个 eligible 子集；这些组/关系计数与第二轮影子吻合，861 个证据引用全部可读，38/38 已知准确成员子集另经逐项核对保留。记录为 `warm-runtime/report.md` 与 `warm-runtime/runtime-result.json`。**该耗时不代表生产 Web 容器性能，也不能据此与旧 Web/NAS 数据库耗时计算同环境提速倍率。** 生产 Web 容器升级/迁移、生产 Web 耗时及真实 v8 AI 分类重算仍未执行。

---

## 现状依据

### 1. R10 实库报告与运行耗时基线

实库报告路径：`\\Dancho_NAS\docker\Reader\exhentai-manga-manager\data\audit\jobs\dedupe\2026-11-15T21-14-25-451Z_T5pqXw3D\report.json`（`dedupeRulesVersion = 10`，全库 7,747 本全部为 `zip`，`metadataRows = 7,656`）。

| 指标 | R10 现状 | 问题归因 |
|---|---:|---|
| 候选组总数 `duplicateGroups` | 530 组 | 含跨作者尾页误召回、整本杂志串联、合集拆分与 11 组错标 |
| 可直接建议隔离 `eligibleDuplicateGroups` | 0 组 | 当前内容等价分桶要求 `ancillarySignature` 全等；按安全附属文件规则可识别 38 个可放行等价子集 |
| 覆盖关系 `coverageRelations` | 281 对 | 含 24 组跨作者译者尾页/广告页误召回、32 组整本杂志 vs 单行本 |
| `whole-book / version-review` | 185 组 | 混入 24 对零字节重合的单篇 vs 单行本/残本 |
| `coverage-cluster` | 11 组 | 9 组标为 `coverage-review`，2 组标为 `shared-hash-review`；此前发现的 31 个连通分量、114 个审核项是聚合核对范围，不能直接视为全部应合并 |
| `shared-hash-review` | 11 组 | 11/11 均已有 `category === 'coverage'`，被 `sources[0]` 覆盖错标 |
| 最近一次完成的 AI discovery 候选数 | 1,733 对 | 原规则运行基线，不是 Round 2 新候选数上限 |
| 全缓存命中已记录阶段耗时（`archiveHashBytes = 0`, `contentHashBytes = 0`） | 约 47.1 分钟 | `enumerating-manifests` 1,130,170 ms + `inspecting-content` 1,695,728 ms；Worker 未接入 `buildSnapshot()` 的计时回调，不能用它代表完整任务耗时 |

上述报告与运行记录于 2026-11-17 只读复核。最新完成的 AI 记录为 `audit/ai/runs/discovery-8f390de0-8a38-460c-8697-50c262360d16.json`（`status = completed`，`candidateCount = 1733`），其中 `books` 保存了 7,747 本书的旧 `snapshotKey` 映射。新规则同时过滤误候选并补充召回，实际关系重算量须由新候选生成结果统计。

38 个等价子集由 37 个双成员 `content-review` 组，加上三成员 `version-review` 组 `cc358d84ab7d2cb1166e6d802e5824d24faffc86` 内的两本副本组成。后者为 `[Do well !!! (Tatsuka)] KANOJO HA BOKU NO TAIEKI DE UGOITEIRU`，两本图像及来源一致，仅差 `.ehviewer`/`.thumb`；第三本不属于该等价子集。按本次复核所选保留项计算，可建议处理体积约 926 MB（十进制），具体值随保留项选择变化。验收应检查这 38 个子集的成员及资格，不要求最终 `eligibleDuplicateGroups` 恰好为 38。

### 2. 源码级根因定位

1. **[modules/audit/dedupe_title.js](../modules/audit/dedupe_title.js)**
   - `isPublicationName()`（第 13 行）与 `parsePublication()`（第 47–54 行）仅识别 `comic/コミック/雑誌/magazine/dascomi/ダスコミ` 及 `Vol/No/第X号/YYYY-MM`，遗漏 `コミックゼロス #55`、`COMIC X-EROS #136`、`異世快楽天`、`WEEKLY Kairakuten`、`ANGEL Club`、`サイベリアplus`、`BugBug`、`二次元ドリームマガジン`、`別冊コミックアンリアル` 等刊物名及 `#期号` 语法。
   - `parseTitleParts()`（第 61 行）先剥离全部 `[...]`，导致 `[Zen Pen]`、`[Kouhen]` 等卷话标记丢失；`parseNeutralPart()`（第 27–40 行）中 `suffix` 要求前导空白 `(?:^|\s)`，漏掉 863 本紧凑编号（如 `援助交配10`、`援助交配 総集編1`、`TS朗君的性生活3`）；且 `attached` 匹配先于紧凑范围，导致 `小悪魔ちゃんのこうげき!1-6` 被截断成单话 `1`。
   - `normalizeTitle()`（第 8 行）吞掉连续心形符（`❤❤` vs `❤❤❤`），使 `Kyockcho` 等作品不同话号碰撞；未覆盖中文/日文文本卷话（`前編/後編/上巻/下巻`）、罗马数字（`II..VI`）、括号序号（`(2)`）和射/话目（`6-shame`）。
   - `familyTitleOf()`（第 41–46 行）与 `parseBookSemantics()`（第 145、152 行）保留 `Soushuuhen` / `総集編` / `1+` / `|` 双语别名，且只要日文/英文主标题不同就把 `semantic.familyTitle` 设为 `null`（影响 2,081 本双语作品和 142 本总集篇）。
2. **[modules/audit/dedupe_candidates.js](../modules/audit/dedupe_candidates.js)**
   - `hasInteriorPageRun()`（第 20 行）以 `||` 判断连续匹配段是否至少在一侧末尾 8 页之前，不能排除仅另一侧尾页匹配；改为 `&&` 检查双方位置，并不排除首页。`collectDuplicateCandidates()`（第 73–93 行）还会召回只共享少量首尾页的不同作者作品。高频页当前不计入 `specificPages`，但仍可构成连续正文；不能把 `distinctContents >= 3` 的页从连续匹配中全部删除，否则三本合集共有的正文也会丢失。
   - `buildDuplicateClassification()` 的 `contentBuckets`（第 355 行）要求附属文件全部一致，使 38 个图像与已知来源一致、仅有安全附属文件差异的等价子集无法放行。第 362 行已经通过 `sourceEvidence.status/key` 判断来源，无需再校验 `metadataKey` 相等；`exactProof()` 的既有强证据语义不因白名单放行而扩大。
   - `whole-issue` 与 `compiled`（32 组）未在建边前隔离。
   - `coverageClusters`（第 257–300 行）仅遍历 `coverage.values()`，既没有吸收簇内强同作非覆盖边（如 `412aab03 147p ↔ 4ef87095 37p`、`Mojarin`、`Kyockcho`），又因未清理 `Soushuuhen`/`|` 的 `familyIntersection` 失败，导致 `Enjo Kouhai`（9 本拆成 12 组）、`Kaede to Suzu`（7 本拆成 8 组）、`pastime774`（22 本拆成 16 组）等 31 个分量共拆成 114 组。
   - 第 321 行只记录 `relation.sources[0]`，第 380 行又覆盖 `kind = 'shared-hash-review'`，导致 11 组真实覆盖关系被错标。
   - `title-author` 的桶键是作者加 `canonicalPart.key`，包含分篇信息，并非 `familyTitle`。`test/dedupe-title.test.js:102` 的三个输入实际只有共同 `sample-hash` 桶，因此不能据该用例断言保留 `title-author` 强边必然破坏测试；聚合应使用已经过现有来源及分篇过滤的真实候选边。
3. **[modules/audit/ai_snapshot.js](../modules/audit/ai_snapshot.js)、[modules/audit/ai_relation_contract.js](../modules/audit/ai_relation_contract.js)、[modules/audit/ai_review_service.js](../modules/audit/ai_review_service.js)、[modules/audit/semantic_candidates.js](../modules/audit/semantic_candidates.js)**
   - `bookSnapshotKey()`（`ai_snapshot.js:22-28`）把 `parseBookSemantics()` 产出的整棵 `semantic`（含 `normalizeTitle()` 生成的 `titleParts[].key`）打进哈希，而 `buildRelationRequest()`（`ai_relation_contract.js:137-164`）根本不向 AI 发送 `titleParts[].key`。第一轮仅改了 `normalizeTitle` 保留 `+`/`!`，就导致 1,207 个缓存未命中中有 **1,202 个（99.6%）** 为纯本地键耦合误失效。
   - `buildRelationRequest()` 缺失 `declaredPageCount`、`tags.other`/`tags.parody` 与本地 `bookRole` 提示，导致 `unknown` 关系中 225 对页数悬殊（`>= 2.0x`）或单行本 vs 单话无法稳定判断；同时 `loadAiBooks()`（`ai_snapshot.js:8-16`）在 `discovery` 阶段不扫磁盘，因此 `actualPageCount === null`（`test/ai-review-service.test.js:102`），而 `book.pageCount`（`Mangas.pageCount`）与 `book.declaredPageCount`（`Metadata.filecount`）均已填充。
   - `semantic_candidates.js`（第 20–116 行）中 `describe(book)` 缺少 `familyTitles`、`namedPart` 与 `compiled`，导致 `bookCoverageRelation()`（第 97 行）看不到 `前編/後編`、`上巻/下巻` 互斥，且 `iterateSemanticCandidateChunks()` 在发送 AI 分类前不会跳过 `whole-issue` vs `compiled`。
   - `buildRelationRequest()` 未传递 `namedPart`，`validateClassificationResult()` 接收的也只是请求体；仅更新本地比较函数不能使 AI 分类端识别命名分篇互斥，需要同步传字段并接入现有关系处理。
4. **[modules/audit/dedupe_worker.js](../modules/audit/dedupe_worker.js)**
   - 第 74–80 行和第 110–133 行在 `cached` / `fromCache === true` 时仍对全部 7,747 个压缩包逐一执行 `verifyStat()`（额外约 15,494 次 SMB `stat`）、`cache.updateManifest()` / `cache.update()`（约 15,494 次 SQLite 读写事务），以及为 ~6,800 本未入任何候选组的书执行 `atomicWriteJson(evidence/<sha1>.json)`（`open + write + fsync + rename`）。
   - `dedupe_worker.js` 在 `daily`/`full` 模式下仅读取上一份报告透传的 `aiCandidatePairs`，不从 `audit-cache.sqlite` 读取单本 `aiSemantic`；且 `dedupe_worker.js` 中 `wrapped` 携带 `actual`/`manifest`/`inspection`，若直接对其调用 `summarizeBook(wrapped)` 再算 `bookSnapshotKey()`，会因 `mtimeMs`/`actualPageCount` 非空而与 `loadAiBooks()` 的键完全不一致。

---

## 总体方案

### 核心架构调整与五条主线

1. **本地标题本体与多语言别名规范化（`dedupe_title.js`、`part_coverage.js`）**：
   补齐刊物前缀、别名映射与 `#期号` 语法；在不改动 `chapter`/`volume` 数值契约的前提下新增正交的 `namedPart`（`前編/後編`、`上巻/下巻`），修复紧凑编号、先范围后附标题、`shamen`、括号序号、罗马数字与 `>=2` 连续心形符；剥离 `familyTitle` 中的总集篇标记并拆分 `|` / `｜` 双语变体。同步将 `DEDUPE_REPORT_RULES_VERSION` 升为 `11`。
2. **候选判定防误召回与规则校准（`dedupe_candidates.js`）**：
   - 翻译组尾页过滤：`hasInteriorPageRun` 改用 `&&`，保留全部匹配页参与连续性判断；`distinctContents >= 3` 只沿用现有 `specificPages` 降权，不新增 `stopDigests`。对已知作者完全不相交的非整本杂志样本（双方 `>= 12p`），全部匹配都在双方首 2 页或尾部 8 页、且总匹配页数不足 4 页时，不再靠 `page-overlap` 召回。已有整本包含与连续正文通道继续保留。
   - `shared-hash-review` 修复：当存在 `coverageRelations` 时优先输出覆盖线索，禁止第 380 行覆盖为 `shared-hash-review`。
   - 安全附属文件等价组：只调整 `equivalenceClasses` 内的附属文件比较，复用 `sourceEvidence`、路径冲突和未覆盖条目等既有资格条件。图像顺序一致且附属文件差异仅在 `SAFE_ANCILLARY_PATH`（`.ehviewer`、`.thumb`、`meta.json`、`/^(?:\.drive_sync\/)?\.id_[^/]+$/`）内时，可形成 `strict-content`（`eligible: true`）子集；38 个实库子集作为逐项验收基线。非白名单差异（如 `note.txt`）与来源冲突继续按现有规则处理，不对 `metadataKey` 增加校验。
   - 整本杂志边界：单向/双向跳过 `whole-issue` 与 `compiled` 的所有非 `exactProof` 候选边及覆盖边（去除 32 组），保留 `whole-issue` vs `single`（41 组）与同刊同期整本杂志（1 组）且禁止 `whole-issue` 进入多成员聚类。
3. **两条核心业务重构路径（指令 #1 与指令 #2）**：
   - **指令 #1（零字节单篇 vs 单行本降级）**：对已有同作依据、`scope !== 'disjoint'`、`matchedPages === 0 && ratio >= 2.0` 的非 `exactProof`、非 `whole-issue` 候选对，仅当大本明确为合集/单行本、小本 `< 80p` 且非合集时，通过 `addCoverage(larger, smaller, 'left_contains_right', ...)` 进入疑似覆盖人工核对。同作依据使用已有标题与作者交集、已知相同来源或明确 AI 同作关系；只有弱指纹、文件名编号或页数比的组合不触发该分支。保留 `contentRelation: 'no-exact-pages'`，不升级成内容已证实包含，不自动隔离；小规模双版本同人志（如 12p vs 27p、25p vs 52p）继续按整本版本关系处理。
   - **指令 #2（合集与多话统一工作组）**：基于已归一的 `familyKeysOf(item)`（双语切分 + 去合集词 + AI 别名补充），在非 `whole-issue` 成员上沿 `wholeComponents`、`coverage` 边及**强同作非覆盖边**（`exact`、`image-*`、`source`、`title-author`、`publication-issue`、AI `same_work_same_part` / `same_work_different_edition`，明确排除纯 `sample-hash`/`cover-pages`/`page-sizes`/`filename-id` 弱桥与显式 `disjoint` 边）做连通聚合。成员数 `>= 3` 且含 `coverage` 边时输出 `reviewShape: 'coverage-cluster'`，并把簇内所有直连边、覆盖边及多等价类一并纳入工作组。
4. **AI 缓存键解耦与请求上下文增强（`ai_snapshot.js`、`ai_review_service.js`、`ai_relation_contract.js`、`semantic_candidates.js`）**：
   将已有 `bookSnapshotKey` 升级为 `ai-book-input-v4`，去掉本地 semantic 对缓存身份的影响，复用现有 stableId 与缓存表。有效旧结果由 `test/migrate-ai-semantic-cache.cjs` 独立工具一次性转换，使用实际匹配的旧代码自动衔接导出与转换。不接入产品启动、不新增 user_version 或日常旧键探测链；既有 legacyBookSnapshotKey 保持职责。关系分类版本为 8，normalize 版本仍为 6，分类字段和语义规则沿用本轮实现。
5. **热缓存扫描 I/O 瘦身与 `aiSemantic` 只读回填（`cache.js`、`dedupe_worker.js`）**：
   在 `cache.js` 新增只读批量查询 `getAiResultsMany(fingerprints)`；`dedupe_worker.js` 在分类前，按与 `loadAiBooks()` 一致的纯元数据摘要计算规范键，只读回填内存态 `wrapped.aiSemantic`。热缓存归档省掉各阶段重复 `stat` 和无变化写事务，分类后对最终候选成员各执行一次现有 `verifyStat()`，再落盘对应证据。候选复核或证据写入失败直接沿既有任务失败路径上抛，不生成本轮成功报告，不增加重试、回退或额外异常包装。快照耗时接入现有 `onTiming` 回调，与阶段耗时一并实测。

---

### 前置流程适配与调用链对齐

Round 2 不新增独立预处理阶段或新缓存表，而是沿着现有两条执行路径完成单本语义解析与候选过滤的对齐：

```text
路径 A：不使用 AI（日常检查 daily / 完整内容检查 full）
  DedupePanel -> AuditApp.startDedupe -> job_manager.startDedupe (透传 previous.aiCandidatePairs)
    -> dedupe_worker.js:
         buildSnapshot() ─▶ enumerating-manifests ─▶ hashing-archives
           ─▶ collectDuplicateCandidates()  [parseBookSemantics() 按 Round 2 新规则解析 titleParts/familyTitles/namedPart]
           ─▶ inspecting-content            [热缓存跳过阶段重复 stat/空写；新读取与目录检查保持现有规则]
           ─▶ ★ 新增只读回填：用 summarizeBook({ raw, effective, semantic }) 对齐 loadAiBooks() 键，
                              经 cache.getAiResultsMany() 批量回填内存态 wrapped.aiSemantic
           ─▶ buildDuplicateClassification() [复用 wrapped.aiSemantic + local rules 执行指令 #1/#2、安全放行、杂志隔离]
           ─▶ 候选成员复核及证据落盘          [每个候选成员一次 verifyStat，完成后写本轮报告]

路径 B：使用 AI（AI 全库分析并查重 ai）
  DedupePanel -> AuditApp.startDedupe({ scanMode: 'ai' }) -> ai_application.discoverAndQueue -> ai_auto_queue.discoverAndQueue
    -> ai_review_service.run('discovery'):
         loadAiBooks() [pure metadata + Round 2 parseBookSemantics(), actualPageCount=null, declaredPageCount/pageCount 已有值]
           ─▶ normalizing [bookSnapshotKey = ai-book-input-v4；独立工具一次性承接有效旧结果；AI_PROMPT_VERSION=6 与请求字段结构不变]
           ─▶ candidates  [iterateSemanticCandidateChunks() 已对齐 familyTitles/namedPart/compiled 并跳过 whole-issue vs compiled]
           ─▶ classifying [AI_CLASSIFY_VERSION=8；非 normalize 附带 namedPart/declaredPageCount/editionTags/bookRole，校验端处理分篇互斥]
    -> job_manager.startDedupe({ scanMode: 'full', semanticPairs, coveragePairs })
    -> dedupe_worker.js [按路径 A 同样复用缓存并在内存中回填 wrapped.aiSemantic 后执行 buildDuplicateClassification()]
```

---

### 实库基线、方案预期与本机验收结果

| 指标 | R10 现状 | Round 2 预期 | 主要变化原因 |
|---|---:|---:|---|
| 候选组总数 | 530 组 | 由影子回放统计 | 按实际边过滤与聚合；不把可能重叠的移除/合并数量直接相减，不沿用 ~385–395 组的粗估承诺 |
| 可建议隔离资格 | `eligibleDuplicateGroups = 0` | 38 个既有等价子集正确放行，最终组数另计 | 37 个双成员组 + 1 个三成员组内的双成员子集，约 926 MB；来源冲突、独有正文与不安全附属文件继续阻止相应成员进入该子集 |
| `shared-hash-review` | 11 组均带覆盖关系 | 这 11 组的覆盖线索不再被错标 | 验收覆盖证据的正确呈现，不把所有未来纯抽样线索组一律要求清零 |
| `coverage-cluster` | 11 组（9 + 2） | 由真实强边与覆盖边生成 | 核对 `Enjo Kouhai`、`Mojarin` 等工作组及互斥分篇，不按减少到某个总数判定正确性 |
| AI 成对候选 | 最近完成运行 1,733 对 | 新规则生成后实测 | 过滤与新增召回同时存在，不承诺新关系重算量低于 1,733 |
| 单本 AI 缓存 | 旧完成运行保存 7,747 个快照键；历史一次失配为 1,207 本，其中 1,202 本仅由本地解析变化引起 | 原输入未变且已有有效结果的条目迁移后继续命中 | 历史剩余 5 本不等于本次缺失数；以实际迁移/未迁移数量验收，不预先保证全库零失效 |
| 热缓存复扫耗时 | 旧 Web/NAS 已记录阶段约 47.1 分钟，未含快照完整计时 | 最终 Windows UNC + 本地 DB/cache/report 实际 Worker 13.658 秒 | 两次环境和数据库位置不同，不能计算同环境提速倍率；生产 Web 尚未实测，不作性能保证 |

---

### 修改后的审核页面实际效果示意图

#### 示意图 1：指令 #1 —— 零字节重合的单篇 vs 单行本降级为 `direct-pair / coverage-review`

真实样本：`[Matsukawa] Anata no Senzoku Soap-jou`（R10 原 `03216d22` 组从 `whole-book / version-review` 降级为 `direct-pair / coverage-review`；同时它与整本杂志 `COMIC Kairakuten 2022-10` 的 `0a4579ce` 保持独立并存）。

##### (A) 「概览」页签示意

```text
+--------------------------------------------------------------------------------------------------+
| 内容覆盖 / 合集候选 · 直接内容关系                              2026-11-16 · 本轮读取验证          |
| [匹配线索 (2): 同作者与核心标题 / AI 发现的语义关联]  [AI 建议: same_work_same_part (供人工核对)]  |
+--------------------------------------------------------------------------------------------------+
| [ 概览 ]   页面对照   附属文件                                                                     |
| 共 2 本 · 保留 2 本 · 拟隔离 0 本   [全部保留]  [恢复已保存选择]                                      |
| 取消勾选将拟隔离整本；请先核对双方独有页面。                                                         |
|                                                                                                  |
| +---------------------------------------------+  +---------------------------------------------+ |
| | 副本 1  [✓] 保留这本  [基准本]              |  | 副本 2  [✓] 保留这本                         | |
| | [封面] [Matsukawa] Anata no Senzoku Soap-   |  | [封面] [Matsukawa] Anata no Senzoku Soap-   | |
| |        jou (COMIC Kairakuten 2022-10)       |  |        jou | 我獨占的專屬風俗娘            | |
| |        [Chinese] [大鸟可不敢乱转汉化]       |  |        [Chinese] [Decensored] [Digital]     | |
| | 本地/声明页数: 35 / 35 · zip · 16.9 MB      |  | 本地/声明页数: 195 / 195 · zip · 94.2 MB    | |
| | 2319056-[松河] 貴方の専属ソープ嬢...zip     |  | 3492148-[松河] 貴方の専属ソープ嬢...zip     | |
| | [内容已验证]                                |  | [内容已验证]                                | |
| | 刊载来源: COMIC 快楽天 2022年10月号         |  | 刊载来源: 未标注（单行本/合集体积 195p）    | |
| | 版本: 数字版                                |  | 版本: 数字版 · 无修正                       | |
| | 来源一致性: 身份已知且一致 (2319056)        |  | 来源一致性: 身份已知且一致 (3492148)        | |
| +---------------------------------------------+  +---------------------------------------------+ |
|                                                                                                  |
| 直接关系与内容证据（点击查看页面）                                                                |
| +----------------------------------------------------------------------------------------------+ |
| | [Matsukawa] Anata no Senzoku Soap-jou (35p) ↔ ... | 我獨占的專屬風俗娘 (195p)                | |
| | ← 疑似覆盖（待人工核对） · 未找到字节完全相同的页面                                            | |
| | 相同页面 0 页 · 双方 35 / 195 页 · 双方独有页 35 / 195                                         | |
| +----------------------------------------------------------------------------------------------+ |
+--------------------------------------------------------------------------------------------------+
| 审核结论: [确认重复并保存]  [保留不同版本]  [不是重复]  [稍后处理]                                |
+--------------------------------------------------------------------------------------------------+
```

##### (B) 点击关系行进入「页面对照」页签示意

```text
+--------------------------------------------------------------------------------------------------+
| 基准本: [Matsukawa] ... (COMIC Kairakuten 2022-10) (35p)  ↔  对照本: ... | 我獨占的專屬風俗娘 (195p) |
| 概览   [ 页面对照 ]   附属文件                                                                     |
| 相同字节页面 0 页 · 双方 35 / 195 页 · 页面覆盖：基准 0.0% / 对照 0.0%                             |
| 对齐方式: [按阅读序号对照 v]  [ ] 只看不同项  [首个不同页]    [上一页] [ 1 ] / 195 [下一页]  [字节不同]|
| +---------------------------------------------+  +---------------------------------------------+ |
| | 基准本: ... (2022-10 单话)                  |  | 对照本: ... | 我獨占的專屬風俗娘 (单行本)    | |
| | 1 · 001.jpg                                 |  | 1 · 001.jpg                                 | |
| | [杂志单话彩页/扉页预览]                     |  | [单行本封面/目录页预览]                     | |
| | 1280×1810 · jpg · 482.0 KB                  |  | 1600×2260 · jpg · 690.5 KB                  | |
| +---------------------------------------------+  +---------------------------------------------+ |
| 基准独有页: 1 2 3 ... 35                         对照独有页: 1 2 3 ... 195                         |
+--------------------------------------------------------------------------------------------------+
```

#### 示意图 2：指令 #2 —— 合集与多话合并为统一 `coverage-cluster / coverage-review` 工作组

真实样本：`[Athome Shuka (Takunomi)] Enjo Kouhai` 系列 1–12 话的 9 个本子（R10 中被拆成 `09760f40` 整本组 + 11 个 `direct-pair` 共 **12 组**；`Enjo Kouhai 14` 两本 `2299f741` 51p / `f9d1de2d` 53p 属于第 14 话，保持独立整本版本组不混入）。

##### (A) 「概览」页签示意（9 本共处同一工作组）

```text
+--------------------------------------------------------------------------------------------------+
| 内容覆盖 / 合集候选 · 覆盖组合组                                2026-11-16 · 本轮读取验证          |
| [匹配线索: 同作者与核心标题 / 实际页构成包含关系 / 实际页面部分交叠 / 标题卷话覆盖]               |
+--------------------------------------------------------------------------------------------------+
| [ 概览 ]   页面对照   附属文件                                                                     |
| 共 9 本 · 保留 9 本 · 拟隔离 0 本   [全部保留]  [恢复已保存选择]                                      |
|                                                                                                  |
| +-------------------------+ +-------------------------+ +-------------------------+              |
| | 副本 1 [✓]保留 [基准本] | | 副本 2 [✓]保留          | | 副本 3 [✓]保留          |              |
| | Enjo Kouhai Soushuuhen  | | Enjo Kouhai Soushuuhen  | | Enjo Kouhai Soushuuhen  |              |
| | 1+ 5-11 (385p · 144.5MB)| | 1 (147p · 30.6MB)       | | 1 [Incomplete] (37p)    |              |
| | 卷话: 1, 5–11 合集      | | 卷话: 第 1 部分         | | 卷话: 第 1 部分 (残本)   |              |
| +-------------------------+ +-------------------------+ +-------------------------+              |
| +-------------------------+ +-------------------------+ +-------------------------+              |
| | 副本 4 [✓]保留          | | 副本 5 [✓]保留          | | 副本 6 [✓]保留          |              |
| | Enjo Kouhai 9-12 (130p) | | Enjo Kouhai 9-10 (60p)  | | Enjo Kouhai 9 (28p)     |              |
| +-------------------------+ +-------------------------+ +-------------------------+              |
| +-------------------------+ +-------------------------+ +-------------------------+              |
| | 副本 7 [✓]保留          | | 副本 8 [✓]保留          | | 副本 9 [✓]保留          |              |
| | Enjo Kouhai 10 (36p)    | | Enjo Kouhai 11 (35p)    | | Enjo Kouhai 12 (35p)    |              |
| +-------------------------+ +-------------------------+ +-------------------------+              |
|                                                                                                  |
| 直接关系与内容证据（点击任一行直接切入对应两本的页面对照）                                        |
| +----------------------------------------------------------------------------------------------+ |
| | • Enjo Kouhai 11 (35p) ↔ Soushuuhen 1+ 5-11 (385p) | ← 包含 · 右侧包含左侧 · 相同 35 页       | |
| | • Enjo Kouhai 11 (35p) ↔ Enjo Kouhai 9-12 (130p)   | ← 包含 · 右侧包含左侧 · 相同 35 页       | |
| | • Soushuuhen 1+ 5-11 (385p) ↔ Enjo Kouhai 9-12     | 部分交叠 ↔ · 双方各有独有页 · 相同 95 页 | |
| | • Soushuuhen 1 (147p) ↔ Soushuuhen 1 [Incomplete]  | 同一范围 · 未找到字节完全相同 · 0/147/37 | |
| | • Soushuuhen 1 (147p) ↔ Soushuuhen 1+ 5-11 (385p)  | ← 疑似覆盖 · 待核对 · 相同 0/147/385 页 | |
| | • Enjo Kouhai 9/10/12 / 9-10 与 9-12 其余 7 条覆盖关系（均已自动归入本组，不再单独成组）       | |
| +----------------------------------------------------------------------------------------------+ |
+--------------------------------------------------------------------------------------------------+
| 审核结论: 勾选保留任意合集/单话组合，未勾选成员在保存时统一进入拟隔离列表                         |
+--------------------------------------------------------------------------------------------------+
```

##### (B) 在「页面对照」中任意切换成对核对示意（点击第 1 行后）

```text
+--------------------------------------------------------------------------------------------------+
| 基准本: Enjo Kouhai 11 (35p) [下拉可切簇内任一本] ↔ 对照本: Soushuuhen 1+ 5-11 (385p) [下拉切换] |
| 概览   [ 页面对照 ]   附属文件                                                                     |
| 相同字节页面 35 页 · 双方 35 / 385 页 · 页面覆盖：基准 100.0% / 对照 9.1%                          |
| 基准独有页: 0                                     对照独有页: 1 2 ... (其余话次 350 页)            |
+--------------------------------------------------------------------------------------------------+
```

---

## 代码改动清单

### 1. `modules/audit/part_coverage.js`

- **改哪里**：`bookCoverageRelation(left, right)`（第 48–57 行）及导出列表（第 59 行）。
- **怎么改**：增加 `namedRelation(left, right)` 与 `volume`/`chapter`/`part` 并行比较 `namedPart`。仅当双方都存在 `namedPart` 且 `left.axis === right.axis` 时进行比较：相同 `slot` 返回 `'equal'`，不同 `slot` 返回 `'disjoint'`；若任一方缺失或跨轴（如 `前編` vs `Ch.1`），返回 `'unknown'`，不硬映射数字。
- **代码骨架**：

~~~js
const namedRelation = (left, right) => {
  if (!left || !right || left.axis !== right.axis) return 'unknown'
  return left.slot === right.slot ? 'equal' : 'disjoint'
}

const bookCoverageRelation = (left, right) => {
  const relations = ['volume', 'chapter', 'part'].map(field => coverageRelation(
    left[`${field}Coverage`] || ordinalCoverage(left[field]),
    right[`${field}Coverage`] || ordinalCoverage(right[field])
  ))
  relations.push(namedRelation(left.namedPart, right.namedPart))
  const active = relations.filter(value => value !== 'unknown')
  if (!active.length) return 'unknown'
  if (active.includes('disjoint')) return 'disjoint'
  const distinct = [...new Set(active.filter(value => value !== 'equal'))]
  return distinct.length <= 1 ? distinct[0] || 'equal' : 'unknown'
}
~~~

- **为什么**：在不把 `前編/後編`、`上巻/下巻` 猜成数字 `1/2`（满足 [modules/audit/ai_relation_contract.js](../modules/audit/ai_relation_contract.js) 第 61 行约束）的前提下，在本地消除 `[Enokido] Nen Ichi Ouse [Zen Pen]` vs `[Kouhen]` 等 221 本非数字分篇作品的误碰撞。
- **调用闭环**：`parseBookSemantics()` 产出 → `semantic_candidates.describe()` 在召回前比较 → `buildRelationRequest()` 在非 `normalize` 请求传递 → `validateClassificationResult()` 复用本函数处理互斥 → `buildDuplicateClassification()` 的普通候选及外部 `coveragePairs` 建边使用同一规则。`namedPart` 来自本地解析，不给单本 AI 输出增加必填字段，也不引入独立分篇校验器。
- **验证**：在 [test/dedupe-title.test.js](../test/dedupe-title.test.js) 增加 `前編/後編` 互斥、`前編/前篇/Zen Pen` 等价、`前編` 与 `Ch.1` 保持 `unknown` 断言；分类请求字段及误报处理由 `test/ai-relations.test.js` 验证，确保本地与 AI 入口一致。

### 2. `modules/audit/dedupe_title.js`

- **改哪里**：
  - `DEDUPE_REPORT_RULES_VERSION`（第 7 行）：由 `10` 升为 `11`（`DEDUPE_RULES_VERSION` 保持 `5`）。
  - `normalizeTitle()`（第 8 行）。
  - `publicationNameKey()`、`isPublicationName()`、`parsePublication()`（第 9–13、47–54 行）。
  - `parseNeutralPart()`、`familyTitleOf()`、`parseTitleParts()`、`parseBookSemantics()`（第 27–46、56–160 行）。
- **怎么改**：
  1. `normalizeTitle(value)`：先识别 `❤`、`♥` 及其可选变体选择符 `\uFE0F`，按实际心形个数将长度为 2 个及以上的连续串统一归为 `'♥'.repeat(len)`，再执行既有 NFKC/小写/`[^\p{L}\p{N}+!♥]/gu` 清理。单个装饰性 `♡` 仍会被剔除，仅 `❤❤` vs `❤❤❤` 等连心计数保留差异；变体选择符不计入个数。
  2. 刊物识别扩充与 `#期号` 支持：在 `isPublicationName` 增加已确认的实库杂志前缀/全称（`異世快楽天|isekai\s*rakuten|weekly\s*(?:kairakuten|快楽天)|angel\s*(?:club|倶楽部)|サイベリア\s*plus|cyberia\s*plus|bugbug|二次元ドリームマガジン|2d\s*comic\s*magazine|別冊コミック(?:アンリアル)?|bessatsu\s*comic\s*unreal|快楽天`），在 `publicationNameKey` 补充日英别名合并；在 `parsePublication` 补充 `#(\d+(?:\s*[-~～–—]\s*\d+)?)` 与 `((?:19|20)\d{2})\s+(?:No\.?|#)\s*(\d+)`，保留空格/分隔符要求以继续确保 `COMIC ExE60`、`Obscure Press 60`、`Title 60 (COMIC ExE)` 不被误识别。
  3. 文本分篇与括注提取：在 `parseTitleParts()` 第 61 行剥离普通 `[...]` 前，先提取方括号或正文末尾中的显式分篇词（`前編/前篇/Zen ?Pen` → `{ axis: 'zenkou', slot: 'first' }`，`中編/中篇/Chuuhen` → `'middle'`，`後編/後篇/Kouhen` → `'last'`；`上巻/Joukan` → `{ axis: 'jouge', slot: 'first' }` 等）并从 `body` 移入 `namedPart`；同时把立即可判的纯序号括号（如 `(2)`、`(1-3)`，排除 4 位年份、日期与分辨率）转为候选 `neutralPart`。
  4. `parseNeutralPart()` 紧凑编号、附标题与新符号：
     - `sequence` 允许匹配紧接中日假名或 `!` 后的列表/范围（如 `!1-6`、`総集編1+ 5-11`），优先于 `attached` 执行，消除 `!1-6` 被截断成 `1` 的问题。
     - `attached` 仅匹配副标题引导分隔（`~`/`〜`/`～`/` - ` 两侧有标题语义），不匹配数字范围与 `15年~`、`50%~` 等时间/百分比修饰。
     - `suffix` 允许紧接中日假名后的 `1..199(\.\d+)?`（含可选 `その` / 总集词），排除后接 `年/ヶ月/日/時/分/秒/枚/円/万/%/％` 的数字及 4 位数年份。
     - 增补 `(\d+(?:\.\d+)?)\s*[-]?\s*sha-?me\b` / `話目`（写入 `chapter`）与末尾罗马数字 `II..VI` / `Ⅱ..Ⅵ`（写入 `partCoverage`）。
  5. `familyTitleOf()` 与 `parseBookSemantics()`：在生成 `familyTitle` 时剥离尾部合集/完整度标记（`総集編`/`総集篇`/`总集编`/`Soushuuhen`/`合本版`/`合集`/`Complete Edition`/`Collection`/`Incomplete`/`(全)` 及随之残余的 `1+`/`+`）；在 `parseBookSemantics` 中聚合非冲突的 `namedPart`（同一 `axis` 不同 `slot` 时计入 `ordinalConflict`），并返回 `familyTitles`（仅按 `/[|｜]/` 拆分各译名并归一化去重，与 `semantic_candidates.js:12` 保持一致，不按 `' / '` 切分以免破坏 `Fate/stay night` 等自带斜杠标题），同时不再因 `title_jpn` 与 `title` 语种不同就把 `familyTitle` 归零为 `null`。
  6. 导出共享判定辅助 `isWholeIssue(book)` 与 `isCompiledWork(book, { wholeIssue } = {})`：按 `actualPageCount ?? declaredPageCount ?? pageCount`（取首个大于 0 的整数，分别兼容 `wrapped.inspection/manifest`、`wrapped.effective.filecount`/`book.declaredPageCount`、`wrapped.raw.pageCount`/`book.pageCount`）判断页数 `>= 120`，并结合 `anthology`/`tankoubon`/`compilation` 标签、合集关键词与多话范围/列表，供 `dedupe_candidates.js`、`semantic_candidates.js` 与 `ai_relation_contract.js` 共用。
- **为什么**：直接修正实库中 `Enjo Kouhai Soushuuhen 1+ 5-11`、`援助交配10`、`小悪魔ちゃんのこうげき!1-6`、`Kyockcho ❤❤/❤❤❤`、`コミックゼロス #55` 等全部已证实的解析失真，同时让 `discovery`（无 `actualPageCount`）与 `dedupe_worker`（有 `actualPageCount`）采用同一套合集/单行本判定口径。
- **验证**：`node --test test/dedupe-title.test.js`（新增紧凑后缀、连心、`[Zen Pen]`/`[Kouhen]`、`#55`、双语 `|` 拆分及 `Enjo Kouhai 1+ 5-11` 用例）。

### 3. `modules/audit/dedupe_candidates.js` 与 `modules/audit/dedupe_review_repository.js`

- **改哪里**：
  - `dedupe_candidates.js`：`hasInteriorPageRun()`（第 14–24 行）、`collectDuplicateCandidates()`（第 73–93 行）、`buildDuplicateClassification()`（第 108–399 行）。
  - `dedupe_review_repository.js`：`loadDedupeDecisions()`（第 16 行历史规则版本数组）。
- **怎么改**：
  1. **翻译组尾页防误召回**：
     - `hasInteriorPageRun(left, right)` 保留当前两个参数和全部 `comparison.matched`，连续长度阈值仍为 5，位置条件改为 **`first.leftIndex < comparison.leftPageCount - 8 && first.rightIndex < comparison.rightPageCount - 8`**。不新增 `stopDigests`，不剔除三种及以上内容共有的正文页；高频页继续只是不贡献现有 `specificPages` 计数。
     - 在 `collectDuplicateCandidates()` 中，先保留已有完整页包含通道；对于其余 `page-overlap`，仅当非 `whole-issue` 两本书页数均 `>= 12`、双方已知作者/社团集合完全不相交、总匹配页数 `< 4`，且每个匹配在双方各自都落于首 2 页或尾 8 页时，跳过该边。不能仅检查“排除高频页后的剩余页”，否则空集合会误滤掉全由高频正文构成的真实重印。
     - `&&` 的含义是匹配段起点在双方末尾 8 页之前，允许从首页开始。测试覆盖：24p 单篇从首页对上合集内部的连续正文；三本各有独有页且共享连续 6 页；仅一侧尾部连续匹配；不足 5 页的正文与短篇由现有完整包含/特异页证据决定，不额外添加补救分支。
  2. **放行安全附属文件等价组**：
     定义白名单 `SAFE_ANCILLARY_PATH = /^(?:\.ehviewer|\.thumb|meta\.json|(?:\.drive_sync\/)?\.id_[^/]+)$/i` 与 `unsafeAncillaryKey(inspection)`（将 `inspection.ancillary` 中不匹配 `SAFE_ANCILLARY_PATH` 的条目按 `path:sha256` 排序串联）。在 `equivalenceClasses`（第 355–372 行）中把 `contentBuckets` 键由 `${item.inspection.imageSignature}:${item.inspection.ancillarySignature}` 改为 **`${item.inspection.imageSignature}:${unsafeAncillaryKey(item.inspection)}`**。仅差安全附属文件的两本可进入 `strict-content`（`eligible: true`），同组带独有 `note.txt` 的第三本不进入该等价子集，来源冲突继续阻止放行。保留 `test/dedupe-review.test.js:443-456` 的不安全附属文件断言，并补充这种三成员场景。
     继续使用第 362 行已有 `identityConsistent` 与第 366 行已有资格判断，不添加 `metadataKey` 校验，也不要求所有来源字段都必须存在；由 `resolveBookIdentity()` 判断已提供的来源是否有效且一致。这里复用现有页面摘要和附属文件摘要进行比较，不计算新的 hash，不放宽 `exactProof()` 对其他建边分支的含义。
  3. **整本杂志与单行本隔离**：
     复用 `dedupe_title.js` 导出的 `isWholeIssue(wrapped)` 与 `isCompiledWork(wrapped)`（`!wholeIssue && (页数 >= 120 || 含 anthology/tankoubon/compilation 标签 || 含总集/合本关键词 || 多话列表/范围)`）。当一对书一方为 `whole-issue`、另一方为 `compiled` 且不满足 `exactProof` 时，普通候选与外部 `coveragePairs` 建边都跳过，不触发 `addCoverage`。两处同样复用 `bookCoverageRelation()`，不让非 `exactProof` 的明确 `disjoint` 对通过旧 AI 覆盖结果重新入组。
  4. **指令 #1（零字节单篇 vs 单行本降级）**：
     在 `buildDuplicateClassification()` 当前候选处理处形成 `sameWorkEvidence`，不增加持久化字段或新的规则模块。同作依据满足其一：已通过现有过滤的 `title-author` 边；双方已知且相同的 `sourceEvidence.key`；已有 AI 对本对明确给出的 `same_work_*` 关系；或清洗后的 `familyKeysOf` 有交集且双方已知作者/社团有交集。单本 AI 别名仅补充标题集合，不能单独当作成对同作结论。不得仅由 `sample-hash`、`filename-id`、页数差或合集标记推定同作。

     遍历 `bucket` 且尚未进入 `coverage`、`!exact`、双方非 `whole-issue`、`scope !== 'disjoint'`、`comparison?.verified && comparison.matchedCount === 0` 时，执行以下分支。`sameWorkEvidence` 表示上述已有证据，不是仅检查 `bucket.kind` 是否出现在宽泛白名单：

~~~js
const [smaller, larger] = comparison.leftPageCount <= comparison.rightPageCount
  ? [left, right] : [right, left]
const smallPages = Math.min(comparison.leftPageCount, comparison.rightPageCount)
const largePages = Math.max(comparison.leftPageCount, comparison.rightPageCount)
const singleVsCompiled = smallPages > 0 && largePages / smallPages >= 2 &&
  isCompiledWork(larger) && !isCompiledWork(smaller) && smallPages < 80
if (sameWorkEvidence && singleVsCompiled) {
  addCoverage(larger, smaller, 'left_contains_right', bucket.kind, bucket.relation || null)
  continue
}
~~~

     保留 `contentRelation === 'no-exact-pages'`、`matchedPages === 0` 与实际双方独有页；`verified` 仅表示已完成字节比较，不表示推测的包含关系已被证实。沿用 `coverage-review` 和现有提示位置显示“疑似覆盖，待人工核对”，不创建新的关系类型、状态字段或等价类。验证同作的 35p/195p 能进入核对，只有弱线索碰撞的无关大小本不能触发该降级，显式分篇互斥也不能借该分支入组。

  5. **指令 #2（合集与多话统一工作组）**：
     - 用 `familyKeysOf(item)` 抽出清洗后的全部 `semantic.familyTitles` 归一化别名（加上内存态 `item.aiSemantic?.familyTitle` / `workTitle` / `titleAliases` 经 `familyTitleOf` 与 `/[|｜]/` 拆分后的归一化别名）。
     - 定义 `CLUSTER_STRONG_SOURCES = new Set(['archive-sha256', 'image-content', 'image-set', 'source', 'title-author', 'publication-issue', 'ai-semantic'])`。
     - 该集合只用于筛选已经过候选过滤的真实边，不把同 `familyTitle` 的任意成员补成 `title-author` 边。保留已有不同来源下的纯标题过滤与分篇互斥；`source` 是精确图库身份 `provider:id:token`，不是同作者或同站点；`ai-semantic` 桥接只取明确同作关系，不能仅凭来源标签纳入 `unknown` 或不同分篇结论。
     - 先把 `coverage.values()` 中两端均为 `!whole-issue` 且（`familyKeysOf` 有交集 或 `matchedPages >= 2`）的边并入工作组并查集；随后把 `candidateEdges` / `pairCandidates` 中两端均为 `!whole-issue`、非 `disjoint`、`familyKeysOf` 有交集且来源属于 `CLUSTER_STRONG_SOURCES` 的边并入同一工作组并查集（**绝不沿纯 `sample-hash`/`cover-pages`/`page-sizes`/`filename-id` 弱边合并**）。
     - 凡最终成员数 `>= 3` 的组件：若内部含任一 `coverageRelations`，`reviewShape` 设为 `'coverage-cluster'`；否则保持 `'whole-book'`；簇内所有 `accepted` 边、`pairCandidates` 及 `coverageRelations` 均收敛进该组 `relations`，并在 `pairs` 过滤阶段跳过已同属一簇的关系。
     - `test/dedupe-title.test.js:102` 的 `Title Ch.1-3`、`Title`、`Title Ch.2` 分别使用 `title|chapter:1-3`、`title|unmarked`、`title|chapter:2`，只有共同 `sample-hash` 桶。保留该测试及其两成员审核断言，不能为了聚合放宽它；另用真实强边的用例验证多成员工作组与独立等价子集。工作组连接不等于组内任意两本都等价，不新增传递性隔离推断。
  6. **修复 `shared-hash-review` 错标**：
     第 321 行改为把 `relation.sources`（或空时 `'coverage'`）全部写入 `reasons`；第 380 行改为 `if (!coverageRelations.length && kinds.size === 1 && kinds.has('sample-hash')) kind = 'shared-hash-review'`。
  7. **历史审核决定兼容**：
     `dedupe_review_repository.js` 第 16 行升级版本列表为 `[10, 9, 8, 7, 6, 5]`，保证未改动的既有组审核结论不丢失。
- **为什么**：在不破坏 `test/dedupe-title.test.js:102-110`（防弱 `sample-hash` 串联不同话）与 `test/dedupe-review.test.js:443-456`（非安全附属文件拦截）的前提下，落地所有实库聚类、降级、放行与防误召回规则。
- **验证**：`node --test test/dedupe-title.test.js test/dedupe-review.test.js test/ai-dedupe-integration.test.js`。

### 4. `modules/audit/ai_snapshot.js`、`modules/audit/ai_review_service.js`、`modules/audit/ai_relation_contract.js`、`modules/audit/semantic_candidates.js`

- **改哪里**：
  - `ai_snapshot.js`：`bookSnapshotKey(book)`（第 22–28 行）；既有 `legacyBookSnapshotKey(book)` 保留，不新增旧键重建函数。
  - `ai_review_service.js`：`getSemanticCache(book)` 的规范键入口（第 280–305 行），复用既有 `validateSemanticCache()` 所用结果校验契约，不扩展运行时回退链。
  - `ai_relation_contract.js`：`AI_CLASSIFY_VERSION`（第 7 行）、`AI_CLASSIFY_RULES`（第 67–76 行）、`buildRelationRequest()`（第 137–164 行）、`validateClassificationResult()`（第 278–335 行）。
  - `semantic_candidates.js`：`describe()` 与 `iterateSemanticCandidateChunks()`（第 20–116 行）。
- **怎么改**：
  1. **单本缓存键脱耦（`ai_snapshot.js` + `ai_review_service.js`）**：
     `bookSnapshotKey(book)` 改用 `stableId('ai-book-input-v4', book.id, book.libraryKey || 'default', book.relativePath || book.filepath, book.type, book.size, book.mtimeMs, book.metadataFingerprint, book.title, book.title_jpn, book.tags, book.hash, book.rawUrl, book.url, book.actualPageCount, book.declaredPageCount)`，不再依赖 `book.semantic`。
     `getSemanticCache()` 继续从 `stableId('ai-semantic-v4', bookSnapshotKey(book), AI_PROMPT_VERSION)` 读取。旧 `v3` 输入身份的有效结果由 test 中的独立工具一次性写入该规范键；不增加产品启动接入、升级专用模块、日常 `previousBookSnapshotKeys()` 或 Worker 内的旧键回退。既有 `legacyBookSnapshotKey()` 及已支持的历史迁移分支保持原职责。

     **独立一次性升级（当前要求）**：工具位于 `test/migrate-ai-semantic-cache.cjs`，复用原导出、输入匹配、validator 和原题证据重绑。一条 upgrade 命令管理中间导出；默认只读预检，显式 apply 才写。有效新版目标优先；新行只改变 snapshotKey 及有依据的 evidenceRefs，其他语义/source 与旧行保持。正式写入前备份并停止目标写入，完成后恢复原服务。不添加产品启动入口、旧格式模块或完成标记。详见 [独立升级说明](ai-semantic-cache-migration.md)。

     **独立工具边界**：先查文件和 sqlite_master，无缓存或缺 ai_results 时直接跳过，不建表、不加载全库；空表按没有旧结果处理，不写入。桌面操作传入与审计一致的 `setting.library || desktopRuntime.paths.libraryPath`，不顺带修改产品 loader。事务失败上抛，finally 关闭连接回滚，不加显式回滚 catch 或应用层重试。此前拟定的两端启动接入、loader 提取及 user_version 标记全部撤销。

     原离线工具副本验收与本次两端实际升级分开记录。核对存储语义/source、validator 读时新增 uncertainties 和核心语义变化；原输入未变且有效的样本在新键命中，真实输入变化不复用。
  2. **同步开启关系分类字段增强与提示词约束（`ai_relation_contract.js`）**：
     - `AI_PROMPT_VERSION` 保持 `6`，`task === 'normalize'` 不增加字段、不修改单本输出结构；本地解析的既有字段值可随规则修正，不能把“结构不变”写成“每个输入值完全不变”。有效旧单本结果按上述迁移与现有校验复用，不因分类字段增强而全库重算单本。
     - 将 `AI_CLASSIFY_VERSION` 由 `7` 升为 `8`（第 7 行）。
     - 在 `buildRelationRequest()`（第 147–163 行，仅当 `task !== 'normalize'`）追加只读上下文字段：
       - `namedPart: semantic.namedPart || null`（当输入未提供聚合语义时，从现有 `parts` 聚合同轴无冲突的分篇；与 `parseBookSemantics()` 保持一致，整本杂志不传作品分篇）。不要求 AI 在单本结果中生成或补填该字段。
       - `declaredPageCount: Number.isInteger(book.declaredPageCount) && book.declaredPageCount >= 0 ? book.declaredPageCount : null`
       - `pageCount: Number.isInteger(book.pageCount) && book.pageCount >= 0 ? book.pageCount : null`，提供数据库页数的第三级回退，避免 actual 和 declared 均缺失时丢失本来存在的页数依据；仅分类请求增加该字段。
       - `editionTags: strings([...(tags.other || []), ...(tags.parody || [])])`
       - `bookRole: wholeIssue ? 'whole-issue' : isCompiledWork(book, { wholeIssue }) ? 'compiled' : 'single-or-unmarked'`（其中 `wholeIssue` 遵循 `Object.hasOwn(book.aiSemantic || {}, 'publication') ? book.aiSemantic.publication?.kind === 'whole-issue' : publications.some(item => item.kind === 'whole-issue')`；`isCompiledWork` 通过 `actualPageCount ?? declaredPageCount ?? pageCount` 在 `discovery` 阶段 `actualPageCount === null` 时也能识别 `120p+` 单行本/合集）。
     - 在 `AI_CLASSIFY_RULES`（第 67–76 行）增加规则：当一方 `bookRole === 'compiled'` 且页数（`actualPageCount ?? declaredPageCount ?? pageCount`）大于等于另一方单话的 `2x` 时，禁止判为 `same_work_same_part`；仅在作品身份与覆盖范围明确时判为包含/交叠，否则判为 `unknown`。
     - 同步说明 `namedPart`：同轴不同 `slot` 表示不同分篇，不能仅因核心标题相同判为重复或相互包含；缺失或跨轴保持未知，不猜数字话号。
     - `validateClassificationResult()` 读取请求体中的 `namedPart`，复用 `bookCoverageRelation()`。对由命名分篇造成的明确互斥、且没有现有 `contentEqual` 强证据的 `same_work_*` 结果，归为 `unknown` 并沿用现有 `warnings` 说明冲突；不强猜 `same_series_different_part`，也不因这一对冲突让整批任务失败。内容强证据与标题互斥并存时，保留现有强证据及元数据冲突处理，不把该对直接过滤为无关。无论来自新 AI 结果还是旧 `coveragePairs`，本地建边也执行同一互斥规则。
  3. **语义候选召回同步（`semantic_candidates.js`）**：
     - `describe(book)`（第 20–57 行）对齐 Round 2：补充 `semantic.familyTitles`（已按 `/[|｜]/` 拆分并剥离合集后缀）至 `rawTitles`；仅当 `!wholeIssues.length` 时写入 `namedPart`（`semantic.namedPart` 或无冲突的 `parts[].namedPart`），并写入 `compiled: !wholeIssues.length && isCompiledWork(book, { wholeIssue: wholeIssues.length > 0 })`（保持 `test/semantic-candidates.test.js:122-128` 中 `aiSemantic.publication === null` 覆盖本地杂志判断的既有契约）。
     - `iterateSemanticCandidateChunks()`（第 97–98 行，`task === 'dedupe'`）在 `scope === 'disjoint'` 旁同步跳过 `(left.wholeIssue && right.compiled) || (right.wholeIssue && left.compiled)`，使整本杂志与单行本在进入 AI 分类前即被拦截。
- **为什么**：解除本地解析与单本缓存身份的耦合，通过一次性迁移覆盖已有结果；让候选召回、分类请求、结果处理及本地建边使用同一分篇规则，减少页数悬殊误判与无效 API 请求，不另造规则系统。
- **验证**：`node --test test/ai-review-service.test.js test/ai-relations.test.js test/semantic-candidates.test.js`。补充非 `normalize` 请求传递 `namedPart`、同轴异篇 AI 误报归为 `unknown`、跨轴不强判、单本请求不增加字段、迁移命中与真实输入变更不复用的断言。

### 5. `modules/audit/cache.js` 与 `modules/audit/dedupe_worker.js`

- **改哪里**：
  - `cache.js`：在 `AuditCache` 类内新增只读批量查询方法 `getAiResultsMany(fingerprints)`（位于 `getAiResult` 第 93–96 行旁）。
  - `dedupe_worker.js`：`buildSnapshot()` 调用（第 27 行，接入已有 `onTiming`）、`enumerating-manifests`（第 74–80 行）、`hashing-archives`（第 82–89 行）、`inspecting-content`（第 110–133 行）、分类之前的只读 `aiSemantic` 回填与之后的候选成员复核/证据落盘。
- **怎么改**：
  1. `buildSnapshot()` 已在并发 `FILE_STAT_CONCURRENCY = 8` 阶段读取归档 `size` 与 `mtimeMs`。在调用前准备现有性能记录，接入已有 `onTiming` 回调记录 `fileStatsMs` / `snapshotMs`，不新增性能监控系统。对于未开启 `forceRecompute` 的缓存命中归档，跳过 `enumerating-manifests`、`hashing-archives` 的重复 `verifyStat()` 与无变化写事务；新读取后的复核及目录变更检查维持现有行为。
  2. `inspecting-content` 的缓存命中归档同样省掉阶段重复复核及 `cache.update()`，包括归档等价复用路径中的重复调用；实际重新读取内容时仍复核并写缓存。此处只缩减阶段内重复操作，最终候选成员还须执行第 4 项的一次复核。
  3. **只读批量回填 `wrapped.aiSemantic`（严格对齐 `bookSnapshotKey()` 纯元数据输入）**：
     - 在 `cache.js` 新增 `getAiResultsMany(fingerprints)`：按 500 个/批执行只读 `SELECT fingerprint, result FROM ai_results WHERE fingerprint IN (...)`，返回 `Map<fingerprint, parsedResult>`，不改 SQLite 表结构、不触发写事务。
     - 在 `dedupe_worker.js` 第 146 行调用 `buildDuplicateClassification()` 前，为 `books` 中每本书构造纯元数据摘要 `metaSummary = summarizeBook({ raw: wrapped.raw, effective: wrapped.effective, semantic: wrapped.semantic })`（与 `loadAiBooks()` 在 `ai_snapshot.js:12-15` 的构造完全一致，保证 `size === raw.bundleSize`、`mtimeMs === null`、`actualPageCount === null`；直接对携带 `actual`/`inspection` 的 `wrapped` 调用 `summarizeBook(wrapped)` 会算出错误快照键）。
     - 只批量查询规范键 `stableId('ai-semantic-v4', bookSnapshotKey(metaSummary), AI_PROMPT_VERSION)`，独立工具的一次性升级负责让有效旧结果可从该键读取。命中现有单本结果包络时，仅在内存赋值 `wrapped.aiSemantic = saved.value`；缺失则继续本地规则，不启动 AI，不查启发式旧键。因 `summarizeBook()`（`dedupe_analyzer.js:5-44`）不复制 `aiSemantic`，该回填只供内存分组使用，不把 AI 单本结果直接写入报告或证据版本字段。
  4. 把证据文件的 `atomicWriteJson` 移至分类之后：收集去重的 `groupMemberIds`，各调用一次现有 `verifyStat(wrapped)`，再写对应证据并赋 `evidenceRef`。局部复扫只处理本轮重建组成员，原报告未受影响的组继续使用原引用；未入组书籍不写证据文件。沿用当前证据文件命名，不增加文件摘要或新检查层。
     候选复核失败或证据写盘失败直接上抛到既有任务失败处理，不发布本轮成功报告，不新增 `try/catch`、自动重试或二次分类。必须明确这是相对当前 `perform('inspecting-content')` 逐本排除行为的变化；其他读取阶段仍使用原有逐本错误处理。后续实际隔离前的既有内容复核保持原职责。
- **为什么**：省掉全库热缓存空写与未入组书籍的落盘，减少重复阶段 `stat`，同时保留最终候选引用与文件状态的一致性。全库 7,747 本规范键读取约 16 批，局部任务只读取本轮范围；不以减少操作次数直接推导分钟级性能承诺。
- **验证**：验证热缓存二扫省掉空写、候选成员仍被最终复核、成功报告中 `evidenceRef` 完整可读，以及 Worker 与 `loadAiBooks()` 的规范键一致。实施时补充候选最终复核检测到 `FILE_CHANGED_DURING_CHECK` 和证据写失败的任务结果测试；当前已有 `DEDUPE_CONTENT_CHANGED` 测试覆盖的是隔离前复核，不能替代这两项。用现有计时字段测量快照与总耗时。

### 6. `src/audit/DedupePanel.vue` 与多语言文案（最小检查，按需微调）

- **改哪里**：仅检查 [src/audit/DedupePanel.vue](../src/audit/DedupePanel.vue) 第 59 行与 [src/locales/zh-CN.json](../src/locales/zh-CN.json) 等三份 locale（`zh-CN`/`zh-TW`/`en-US`）。
- **怎么改**：`DedupePanel.vue` 继续复用现有 `coverageCluster`、`coverage-review`、`relations-list` 与点击跳 `页面对照`。零匹配页关系沿用既有关系行或提示槽位显示“疑似覆盖，待人工核对”，依据该条关系的 `contentRelation === 'no-exact-pages'` 判断；同一工作组若混合有字节证据与无字节证据的关系，也不能把后者显示成已证实包含。只补必要文案，不新增弹窗、Tab 或状态字段。
- **为什么**：遵守最小改动原则，不引入多余 UI 控件。
- **验证**：`npm run build` 及既有 `test/browser/dedupe-review.cjs`。

---

## 实现顺序

以下保留原 Round 2 实施顺序；原本地副本和 Worker 验收已完成。新增的 test 独立工具和两端实际升级按专项说明执行，本次不接入自动启动功能。

1. **Step 1（基础语义与缓存身份解耦）**：修改 `part_coverage.js`、`dedupe_title.js`（保持 `DEDUPE_RULES_VERSION = 5`，升级 `DEDUPE_REPORT_RULES_VERSION = 11`，导出共享角色判断），调整 `ai_snapshot.js` 的规范键输入；`ai_review_service.js` 沿用规范键和现有结果校验。准备一次性迁移操作，不在运行时增加旧键推测。跑通 `dedupe-title.test.js` 与 `ai-review-service.test.js`。
2. **Step 2（候选过滤与工作组聚合）**：修改 `dedupe_candidates.js` 的连续页判定、带同作依据的零匹配页降级、现有来源契约下的附属文件放行，以及真实强边聚合。`semantic_candidates.js` 对齐 `familyTitles`/`namedPart`/`compiled`；普通候选与旧 `coveragePairs` 均执行杂志隔离及分篇互斥。`dedupe_review_repository.js` 仅更新既有规则版本列表。跑通候选、审核和 AI 集成定向测试，保持弱桥用例原断言。
3. **Step 3（Worker 热缓存 I/O 与证据边界）**：新增只读批量查询，按规范键回填单本结果；去掉阶段空写，对最终候选逐本复核及写证据，接入已有快照计时回调。验证成功报告证据引用、候选文件变化与写盘失败结果、键值一致性，不以现有隔离前测试代替 Worker 最终复核测试。
4. **Step 4（AI 分类闭环及必要文案）**：`AI_CLASSIFY_VERSION` 升至 `8`；非 `normalize` 请求增加 `namedPart`/`declaredPageCount`/`pageCount`/`editionTags`/`bookRole`，提示词和 `validateClassificationResult()` 同步处理命名分篇互斥。单本提示词版本和字段结构保持原状，界面沿用现有位置标明疑似覆盖。运行相关测试、完整审计测试、构建与浏览器验证。
5. **Step 5（影子验证与独立缓存升级）**：原副本演练与 Windows UNC Worker 验收已完成。当前将工具迁入 test 并自动衔接中间步骤，通过定向测试和 Astra 审查后分别备份/升级桌面和 Web 缓存。Web 短暂停止并恢复原容器，不更换镜像。结果见 [独立升级说明](ai-semantic-cache-migration.md)。新版直接读取转换后的规范单本结果，真实 v8 关系分类和生产性能测试另行处理。

---

## 验证方案

1. **自动化单测**：
   - `node --test test/dedupe-title.test.js test/dedupe-review.test.js test/semantic-candidates.test.js test/ai-review-service.test.js test/ai-relations.test.js test/ai-dedupe-integration.test.js test/audit-performance.test.js`
   - 必须覆盖：`namedPart` 请求传递与互斥处理；无同作依据的零匹配页不降级；不同 `metadataKey` 但来源身份一致的合法副本；三本共享连续正文仍可召回；只有弱边的未标话中间本不桥接；同一工作组保留独立等价子集；规范键迁移不复用真正变化的输入；候选最终复核及证据写失败不生成成功报告。
   - 原 Round 2 完整测试/构建结果按现有记录保留；本次独立工具定向测试为 `node --test test/ai-semantic-migration.test.js`，更新为引用 test 下工具，并增加自动 upgrade、缺文件/缺表、重复执行用例。原 scripts 工具入口移除，不维护两份。此前拟定的 ai-semantic-upgrade.test.js、ai-semantic-upgrade-runtime.test.js 与 Electron 启动升级 smoke 不再新增。
   - 本次实际升级验收：两端副本预检/apply与正式结果一致；缺文件/缺表直接跳过且保持原数据；输入变化不复用，有效新版优先；关闭连接回滚未提交事务；旧AI行、其他缓存表、schema及user_version保持。用当前loader/键和validator独立确认命中，Web恢复后健康，AI请求为0。
2. **实库只读影子校验脚本**：
   - 分别报告审核组数、直接关系数、工作组成员及可建议隔离等价子集，不混用这些口径。逐项确认当前 38 个等价子集被保留，其中 `cc358d84...` 组三本中的第三本不能被纳入双成员子集；`Kaede to Suzu 4.5` 与 `TOZAN:BU` 来源冲突继续阻止对应资格。不以最终 `eligibleDuplicateGroups === 38` 作为验收条件。
   - 核对当前 11 个覆盖关系错标、32 组整本杂志与单行本关系及 24 组首尾页误召回的实际去向，确认保留单篇与杂志/合集的有效覆盖以及多本共享连续正文；不要求所有未来 `shared-hash-review` 无条件清零。
   - 核对 `Enjo Kouhai` 的 1–12 话合集组件能否聚成一个工作组，第 14 话仍独立；`Mojarin` 同作版本聚合而不同分篇不被弱桥串联；`Matsukawa` 35p/195p 在同作依据下进入疑似覆盖核对，保持 0 匹配页及独有页证据。
   - 以已完成运行的 1,733 对为旧基线，统计新规则实际候选对数及对应分类重算量。用缓存副本验证一次性迁移的命中、未迁移数量与原因，不因存在 7,747 个旧键就预设 7,747 条有效结果均可复用。
3. **Web 运行时性能与 UI 验收**：
   - 最终 Windows UNC + 本地数据库/缓存/报告的完整 Worker 已实测 13.658 秒，`snapshotMs=3846`、`fileStatsMs=3265`，manifest/content 各命中 7,747，详情见 `warm-runtime/runtime-result.json`。生产 Web 仍需在相同环境、扫描模式和缓存条件下记录完整耗时与阶段指标，才能比较改善幅度；原 1–3 分钟仅为 Web 待测目标，不作为承诺。
   - 浏览器核对 `Matsukawa` 与 `Enjo Kouhai` 的「概览」和「页面对照」，包含混合证据的工作组：有实际匹配页与零匹配页的关系必须分别展示，疑似覆盖不生成默认隔离建议。

---

## 明确不做的事情

- 不修改 SQLite 表结构（`Mangas`、`Metadata`、`audit-cache.sqlite` 不新增列或表）。
- 不引入跨作者/跨标题的通用图片哈希（pHash/dHash）或近似图像相似度阈值，不引入模糊字符串编辑距离聚类。
- 不增加新的 hash 算法、缓存层或附属文件指纹体系；已有缓存键只调整输入与版本，已有页面/文件摘要直接复用。
- 不新增正常查重中的 previousBookSnapshotKeys 或多版本探测链。本次旧格式转换仅由 test 独立工具配合实际匹配旧源完成，不增加产品升级模块。
- 不在 `sourceEvidence` 之外重复校验 `metadataKey`，不因高频出现直接删除连续正文证据。
- 不将未标注话号（`unknown`）的本子自动猜为第 1 话或等价副本。
- 不把 12p vs 27p、25p vs 52p 等小规模双版本同人本强行降级进 `coverage-review`。
- 不为单次使用逻辑提前抽离过度抽象的工厂/适配器/兼容层，不添加多余的兜底 `try/catch`。

---

## 风险与注意点

1. **已确认同步开启 `buildRelationRequest()` 分类字段增强与 `AI_CLASSIFY_VERSION = 8` 的一次性重算范围**：
   `ai_review_service.js:313` 使用 `stableId('ai-relations-v3', AI_CLASSIFY_VERSION, payload)` 作为成对关系分类缓存键。版本升至 `8` 且非 `normalize` 请求增加 `namedPart`、`declaredPageCount`、`editionTags`、`bookRole` 后，新规则生成的关系候选须分类重算一次。1,733 对仅是最近完成的旧运行基线，新规则新增召回与过滤共同决定实际数量，不预设只减不增。单本提示词版本仍为 `6`，原输入未变且结果有效的单本缓存通过一次性迁移复用；缺失或真实输入变更才正常补算。
   > 独立工具先在副本核对，再备份实际库进行升级。历史NAS副本为7,743条可转换/4条未转换，桌面预检为7,736条可转换/11条未转换，本次结果以新报告为准。输入变化或证据无效留给后续补算；不调用真实v8 AI，不把缓存升级当作关系分类完成。
2. **`DEDUPE_REPORT_RULES_VERSION` 升级到 `11` 后的既有报告提示**：
   容器升级后，现有 `dedupeRulesVersion = 10` 的旧报告会在界面顶部显示 `outdatedRules` 只读提示，需重新点击一次重复检查以按规则 11 重建审核队列；本地重建与 AI 关系重算仍是不同步骤，不能只看队列总数判断规则是否生效。
3. **工作组拆分/合并后的 `group.id` 变更**：
   多话合并为 `coverage-cluster` 后，原本拆成 12 组的 `Enjo Kouhai` 将生成新的 `coverage-cluster` 组 ID，此前针对旧 `direct-pair` ID 保存的零散决定无法直接自动映射到大簇，需在审核界面按新工作组核对保存一次；未发生结构拆并的既有组则通过 `dedupe_review_repository.js` 继续保留原审核结论。
4. **候选最终复核与证据写入失败的实际影响**：
   延后处理后，该阶段失败会使本轮任务失败，而非像当前 `inspecting-content` 阶段那样仅记录单本排除。采用已有任务错误路径，不增加异常恢复框架；实施测试必须验证失败不会被报告为成功。性能验收同时包含这次候选复核，不能只测省掉写入后的中间阶段。

