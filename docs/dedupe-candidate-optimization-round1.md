# 重复审核候选组第一轮优化方案

## 目标理解

第一轮目标是减少已经被当前 Web 报告和本地规则共同证明的标题误召回，同时保留真实的跨来源、跨汉化版本候选，以及现有的页面包含与交叠关系。

本轮只调整候选生成和整本候选升级条件，不改 AI 单本语义缓存、AI 关系缓存、内容检查、页面 SHA-256、数据库结构或审核执行逻辑。第一轮完成后重新生成报告，再根据实际统计决定是否需要更严格地处理 AI 语义候选。

## 现状依据

### 当前报告

读取的 Web 报告：

~~~text
\\Dancho_NAS\docker\Reader\exhentai-manga-manager\data\audit\jobs\dedupe\2026-11-15T15-48-34-313Z_jZBia6NT\report.json
~~~

报告使用 dedupeRulesVersion=9，当前统计为：

| 指标 | 数值 | 说明 |
|---|---:|---|
| 候选组 | 537 | 审核队列中的候选集合，不代表已确认重复 |
| 覆盖关系 | 281 | 页面包含或部分交叠关系 |
| AI 语义关系输入 | 333 | 本轮提交给本地核验的同作关系 |
| AI 覆盖关系输入 | 58 | 本轮提交给本地核验的包含/交叠关系 |
| 可直接隔离组 | 0 | 当前没有满足自动隔离门槛的内容等价组 |

候选组形态：

| 形态与类型 | 数量 |
|---|---:|
| coverage-cluster / coverage-review | 9 |
| coverage-cluster / shared-hash-review | 2 |
| direct-pair / coverage-review | 242 |
| direct-pair / shared-hash-review | 9 |
| direct-pair / candidate-review | 32 |
| direct-pair / version-review | 1 |
| whole-book / content-review | 39 |
| whole-book / version-review | 203 |

高风险分层：

~~~text
256 组包含至少一条 no-exact-pages 关系
187 组是 whole-book 且没有完全相同页面
151 组是 whole-book、没有完全相同页面、且成员来源身份不同
215 组的 no-exact-pages 关系只来自 title-author / ai-semantic 等语义线索
~~~

no-exact-pages 只表示没有相同字节的页面，不等于两本一定无关。不同汉化、重新嵌字、重新编码可以导致零页字节匹配。因此第一轮不能按“无完全相同页面”直接删除所有候选；需要先处理本地规则已经能证明的误召回。

### 当前代码链路

1. [modules/audit/dedupe_title.js](../modules/audit/dedupe_title.js) 的 parseBookSemantics() 同时解析 title_jpn、title 和文件名，最终把多个标题变体放入 semantic.titles。
2. [modules/audit/dedupe_candidates.js](../modules/audit/dedupe_candidates.js) 的 collectDuplicateCandidates() 为作者和每一个 semantic.titles 组合 title-author 桶。
3. normalizeTitle() 删除所有非字母、非数字字符，导致 Connect+ 与 CONNECT 变成相同标题键。
4. buildDuplicateClassification() 为 AI 返回的 same_work_same_part 和 same_work_different_edition 关系直接加入候选边。
5. sameWholeBook() 在没有 exact 内容证据、没有覆盖关系、没有相同来源身份时，仍然可以通过共享语义标题返回 true。这会把标题命中的弱关系升级成 whole-book。
6. 现有方案 A 只在覆盖关系阶段把合格的三本以上覆盖链合成 coverage-cluster，不会过滤 title-author 或 AI 语义候选。因此规则 8 到规则 9 的实际变化是 560 组变成 537 组，候选召回规则本身仍然保持宽松。

### 已确认的误判样本

当前报告中下列关系满足“标题作者命中、零页匹配、不同来源或明确不同刊期”，不应仅凭标题进入 whole-book：

~~~text
[Hamao] Connect+ - Connect Plus (COMIC Kairakuten 2025-03)
[Hamao] CONNECT (COMIC Kairakuten 2024-10)

[Aomushi] Papakatsu!! (COMIC Shitsurakuten 2022-07)
[Aomushi] Papakatsu! (COMIC Shitsurakuten 2022-06)

[Enokido] Nen Ichi Ouse [Zen Pen] (COMIC Anthurium 2022-03)
[Enokido] Nen-ichi Ouse [Kouhen] (COMIC Anthurium 2022-05)
~~~

这些样本的共同点是：没有完全相同页面，页数或刊载期次不同，且 AI 并没有为其中部分关系提供同作结论。它们属于本地标题解析造成的候选，不属于内容证据或 AI 关系证据。

## 总体方案

第一轮只做三件事：

1. 把 title-author 的本地召回从“所有标题别名”收紧为“一个 canonical 本地标题”。
2. 对“只有标题作者命中、来源身份明确不同、没有内容匹配、没有 AI 同作关系”的关系直接停止候选生成。
3. 对明确不同的同名 embedded 刊物期次禁止通过标题兜底升级为 whole-book。

AI 关系仍然保留。这样可以继续发现不同汉化或不同版本的同一作品；第一轮只删除没有 AI 关系、没有内容关系、没有相同来源身份、仅靠标题作者碰撞形成的候选。

本轮不引入新的缓存键、hash、数据库字段、候选持久化表、兼容分支或通用防御性校验。

## 代码改动清单

### 1. modules/audit/dedupe_title.js

#### 改哪里

- normalizeTitle()，当前约第 8 行。
- parseBookSemantics() 返回的 titleParts 已经带有 origin 和 key，继续复用现有字段，不新增语义字段。

#### 怎么改

只保留已经被实际误判证明有标题意义的 `+` 和 `!`。大小写、NFKC 和其他现有归一化行为保持不变。

伪代码：

~~~js
const normalizeTitle = value => String(value || '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[^\p{L}\p{N}+!]/gu, '')
~~~

不要在这一轮把所有标点都改成保留，也不要建立一套新的标点语义表。第一轮修复 `Connect+ / Connect` 与 `Papakatsu!! / Papakatsu!` 两类已知碰撞。

#### 为什么

当前的全标点删除会让作品标题中有意义的 `+`、`!` 消失，直接造成 Hamao 和 Aomushi 样本的标题键碰撞。只保留这两个已确认符号，同时避免重新定义所有标题标点的语义。

#### 验证

在 [test/dedupe-title.test.js](../test/dedupe-title.test.js) 增加：

~~~js
assert.notEqual(parseTitleParts('Connect+').key, parseTitleParts('Connect').key)
assert.notEqual(parseTitleParts('Papakatsu!!').key, parseTitleParts('Papakatsu!').key)
~~~

同时保留现有的大小写、全角半角、Ch.01 / 第1話 等测试，确认本轮没有改变作品卷话解析。

### 2. modules/audit/dedupe_candidates.js：收紧本地 title-author 召回

#### 改哪里

- collectDuplicateCandidates() 中当前遍历 wrapped.semantic.titles 的部分，约第 47 到 50 行。
- 不改页面倒排索引、page-overlap、page-coverage 和来源身份桶。

#### 怎么改

为 title-author 只选择一个 canonical 本地标题键：

1. 优先从 semantic.titleParts 选 origin === 'title_jpn' 的作品部分。
2. 没有 title_jpn 时选 origin === 'title'。
3. 最后才选 origin === 'filename'。
4. 整本刊物不再通过 title-author 召回；整本刊物继续由现有 publication-issue 桶处理。
5. AI 解析出的别名仍然由 AI 语义关系使用，不再混入本地确定性 title-author 桶。

伪代码：

~~~js
const canonicalPart = wrapped.semantic.titleParts.find(part => part.origin === 'title_jpn') ||
  wrapped.semantic.titleParts.find(part => part.origin === 'title') ||
  wrapped.semantic.titleParts.find(part => part.origin === 'filename')

if (canonicalPart && !canonicalPart.publications?.some(publication => publication.kind === 'whole-issue')) {
  for (const artist of wrapped.semantic.artists) {
    add(normalizeTitle(artist) + ':' + canonicalPart.key, 'title-author', wrapped)
  }
}
~~~

如果当前实现需要兼容 titleParts 中不存在 canonical 部分的异常输入，不增加新的防御层；直接跳过本地 title-author 桶，其他来源和 AI 候选仍按现有流程工作。

#### 为什么

当前使用所有标题变体，会把日文原题、英文标题、译名、文件名中的任意一个碰撞都提升为本地候选。canonical 标题把本地确定性召回限定在一个稳定来源，跨语言别名仍由已经存在的 AI 关系负责。

#### 验证

增加以下断言：

- 不同 canonical 标题但共享作者时，不因另一语言别名相同而生成 title-author 桶。
- 同一 title_jpn、不同 title 的两个版本仍可通过 title-author 进入候选。
- COMIC ExE 60 这样的整本刊物仍只由 publication-issue 处理。
- 页面包含和页面交叠候选不受影响。

### 3. modules/audit/dedupe_candidates.js：过滤只有弱本地标题证据的跨来源关系

#### 改哪里

- buildDuplicateClassification() 中 candidate edge 遍历，当前约第 147 到 172 行。
- sameWholeBook() 和 rememberPair() 附近，当前约第 182 到 212 行。

#### 怎么改

先从 semanticPairs 和 coveragePairs 建立当前报告已经确认的 AI 配对集合，只用于判断某个本地标题碰撞是否已经有 AI 关系支撑：

~~~js
const semanticPairKeys = new Set(semanticPairs.map(pair =>
  pairKey(byId.get(String(pair.leftId)), byId.get(String(pair.rightId)))
))
const coveragePairKeys = new Set(coveragePairs.map(pair =>
  pairKey(byId.get(String(pair.leftId)), byId.get(String(pair.rightId)))
))
~~~

在处理 title-author 边时，仅当下列条件全部成立才跳过该边：

~~~text
- bucket.kind === 'title-author'
- 当前 pair 没有 exactProof
- 当前 pair 没有页面包含或页面交叠关系
- 当前 pair 不在 coveragePairKeys 中
- 当前本地 scope 不是 left_contains_right、right_contains_left 或 overlap
- 两本书都有 known source identity
- 两本 source identity 不同
- 当前 pair 不在 semanticPairKeys 中
~~~

伪代码：

~~~js
const leftIdentity = resolveBookIdentity(left, left.inspection?.ehviewer || left.manifest?.ehviewer)
const rightIdentity = resolveBookIdentity(right, right.inspection?.ehviewer || right.manifest?.ehviewer)
const titleOnlyCrossSource = bucket.kind === 'title-author' && !exact && !containedPages &&
  !coverage.has(pairKey(left, right)) && !coveragePairKeys.has(pairKey(left, right)) &&
  !['left_contains_right', 'right_contains_left', 'overlap'].includes(scope) &&
  leftIdentity.status === 'known' && rightIdentity.status === 'known' &&
  leftIdentity.key !== rightIdentity.key &&
  !semanticPairKeys.has(pairKey(left, right))

if (titleOnlyCrossSource) continue
~~~

实际实现时应复用当前已计算的 comparison、exact、scope 和 pairKey，不要重复读取压缩包或重复计算内容证据。containedPages 的判断继续使用现有分支，不新增阈值。

#### 为什么

当前报告中至少有一批组完全由 title-author 造成，既没有本地内容证据，也没有 AI 同作关系。Hamao、Aomushi、Enokido、Tera Stellar、Mameojitan 和 Sample/完整版本类样本都属于这个风险形态。

这条规则不会删除：

- 相同来源身份的候选；
- 有页面包含或交叠的候选；
- 有 archive/content 证据的候选；
- AI 已经确认 same_work_same_part 或 same_work_different_edition 的候选。

#### 验证

增加回归测试：

~~~text
Hamao Connect+ / CONNECT：不再因 title-author 单独命中形成候选。
Aomushi Papakatsu!! / Papakatsu!：不再因 title-author 单独命中形成候选。
Enokido Zen Pen / Kouhen：不再因 title-author 单独命中形成候选。
同一标题、不同来源、AI 返回 same_work_same_part：仍进入人工候选。
同一来源、无页面字节匹配：仍保留候选。
~~~

### 4. modules/audit/dedupe_candidates.js：阻止明确不同 embedded 期次的标题兜底升级

#### 改哪里

- 在 distinctWholeIssues() 附近增加同一刊名的 embedded 期次比较。
- 在 sameWholeBook() 的最终共享标题兜底之前使用该比较。
- 不改变 AI 关系的接收和保存。

#### 怎么改

新增一个只处理已识别期次的局部判断：

~~~js
const distinctEmbeddedIssues = (left, right) => {
  const leftIssues = (left.semantic?.publications || []).filter(item => item.kind === 'embedded')
  const rightIssues = (right.semantic?.publications || []).filter(item => item.kind === 'embedded')
  return leftIssues.some(a => rightIssues.some(b =>
    a.nameKey === b.nameKey &&
    (a.issue || a.date) &&
    (b.issue || b.date) &&
    (a.issue || a.date) !== (b.issue || b.date)
  ))
}
~~~

在 sameWholeBook() 中保持现有优先级：

1. exactProof、相同路径、相同页面集合继续返回 true。
2. 已有 coverage 关系继续阻止整本合并。
3. 相同来源身份继续保留。
4. 相同整本刊物期次继续保留。
5. 如果是明确不同的同名 embedded 期次，并且当前 pair 没有 AI 同作关系，则不再进入最后的共享标题兜底。
6. 只有在上述条件通过后，才使用共享标题作为最后的整本判断。

伪代码：

~~~js
if (distinctEmbeddedIssues(left, right) && !semanticPairKeys.has(pairKey(left, right))) {
  return false
}
~~~

这条规则只禁止整本升级；如果另一个强候选边仍然存在，仍按原有 pair 审核流程处理，不做额外删除。

#### 为什么

现有代码只针对 whole-issue 刊物判断不同期次，没有阻断“故事嵌入不同杂志期次”的标题兜底。Hamao 和 Aomushi 的误判正是这个缺口。AI 关系不在第一轮被否定，因为现有 AI 合约允许同一故事出现在不同杂志期次。

#### 验证

- 不同 embedded issue、无 AI 同作关系、无内容证据：不形成 whole-book。
- 相同 embedded issue、不同翻译或版本：仍保留人工候选。
- 不同 embedded issue 但 archive/content exact：仍保留内容等价候选。
- 不同 embedded issue 但 AI 返回 same_work_same_part：仍保留人工候选，并显示页面差异。
- whole-issue 的现有 publication-issue 测试保持通过。

### 5. test/dedupe-title.test.js 与 test/dedupe-review.test.js

#### 改哪里

只增加第一轮规则所需的回归测试，不改现有覆盖簇测试和审核执行测试的语义。

#### 怎么改

测试矩阵：

| 场景 | 预期 |
|---|---|
| Connect+ vs Connect | 标题键不同 |
| 不同来源、仅 title-author、0 页匹配 | 不生成候选 |
| 不同来源、title-author + AI 同作 | 保留人工候选 |
| 相同来源、0 页匹配 | 保留候选 |
| 不同 embedded issue、无 AI/内容证据 | 不升级为 whole-book |
| 不同 embedded issue、AI 同作 | 保留候选，但不自动确认重复 |
| 相同页面覆盖链 | 继续生成原有 coverage-cluster |
| 完整内容相同、标题冲突 | 继续保留内容候选 |

## 实现顺序

1. 先修改 normalizeTitle()，补充 Connect+ / Connect 与 Papakatsu!! / Papakatsu! 的单元测试。
2. 修改 collectDuplicateCandidates()，将 title-author 从所有标题变体收紧到 canonical 本地标题。
3. 在 buildDuplicateClassification() 中加入 semanticPairKeys，过滤只有弱本地标题证据的跨来源边。
4. 在 sameWholeBook() 中加入 distinctEmbeddedIssues() 的整本兜底阻断。
5. 补齐 Hamao、Aomushi、Enokido 以及“AI 同作关系仍保留”的回归测试。
6. 运行审计单元测试和构建。
7. 重新生成一次 Web 全库报告，比较规则 10 修改前后的统计，不勾选重新计算，不清理现有 AI 或内容缓存。

## 验证方案

### 自动测试

~~~text
node --test test/dedupe-title.test.js test/dedupe-review.test.js
npm run test:audit
npm run build
~~~

如果仓库的 npm run test:audit 已经包含上述两个测试，则不重复执行等价测试，只保留完整审计测试和构建结果。

### 报告对比

重新生成报告后，至少比较以下字段：

~~~text
summary.duplicateGroups
summary.coverageRelations
options.semanticPairCount
options.coveragePairCount
reviewShape + kind
contentRelation
reasons.code
relations.sources
~~~

第一轮验收重点不是只看总组数，而是确认：

1. Hamao、Aomushi、Enokido 三组不再由 title-author 单独形成 whole-book。
2. whole-book + no-exact-pages 数量下降。
3. title-author 且无内容证据的跨来源组数量下降。
4. AI 同作关系仍然进入人工审核，未被本地标题过滤误删。
5. 页面包含/交叠关系数量和覆盖簇结构没有被破坏。
6. eligibleDuplicateGroups 仍由现有内容等价门槛控制，没有因为本轮规则变化而自动扩大。

### 人工抽查

从新报告抽查三类各 10 组：

- whole-book / version-review；
- direct-pair / candidate-review；
- coverage-review。

每组记录 relations.contentRelation、relations.sources、来源身份是否相同、页面数量和标题解析结果。第一轮只确认误召回是否减少，不根据 10 组抽查推断全库准确率。

## 第一轮明确不做的事情

- 不删除所有 same_work_same_part 或 same_work_different_edition。
- 不把所有 no-exact-pages 判定为无关。
- 不重写完整方括号解析器。
- 不在这一轮解析 Zen Pen、Kouhen、Sample、Incomplete 的全部版本语义。
- 不修改 AI 单本缓存、关系缓存、缓存键或模型复用策略。
- 不新增 hash、内容指纹、数据库列、兼容层或候选历史表。
- 不修改页面内容比较阈值，不新增任意页数比例阈值。
- 不改方案 A 的 coverage-cluster 合并逻辑。

## 风险与注意点

第一轮会降低标题作者召回率。一个本子没有可用 title_jpn、title 或文件名 canonical 标题时，可能失去本地 title-author 候选；如果 AI 关系也没有返回，该关系本来就缺少足够证据进入人工重复审核。

跨来源、零页匹配但确实属于同一原作的不同汉化版本不会因为本轮规则被删除，只要 AI 返回了同作关系。它们仍然会进入人工审核，这是保留召回率的必要取舍。

本轮最小回滚边界是恢复 normalizeTitle()、canonical title-author 召回、弱标题边过滤和 distinctEmbeddedIssues() 四处逻辑；不涉及缓存、数据库和报告存储格式。文档完成后不提交任何代码变更。


