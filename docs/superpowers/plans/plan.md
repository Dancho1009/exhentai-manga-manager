# 任务：深化“两表数据库设计与元数据归属重构”方案

## 一、任务背景

当前项目目录：
D:\APP\exhentai-manga-manager-source\exhentai-manga-manager

已有一份《两表数据库设计与元数据归属重构实施方案》，但目前只是高层大纲，不能直接用于代码实施。请基于真实仓库代码，把它深化成文件级、函数级、字段级、测试级的可执行技术方案。

最终目标：
- 主数据库 database.sqlite 的 Mangas 表保存每个本子实例和本地运行状态。
- 元数据库 metadata.sqlite 的 Metadata 表按 hash 保存共享来源元数据。
- 继续只使用 Mangas 和 Metadata 两张业务表。
- 共享关联只使用现有 Mangas.hash = Metadata.hash。
- 不新增第二种 hash，不新增覆盖表、映射表、同步表或额外业务层。

## 二、绝对执行边界

本轮只做只读分析和方案深化，禁止：

- 修改、删除、移动或新建代码文件
- 修改数据库或执行任何迁移
- 创建 migrate-metadata-two-tables.cjs
- 修改配置、环境变量或权限
- 执行数据库写入、Metadata.sync、upsert、delete、update 或 apply
- 执行 git checkout、reset、commit、push、pull 或 rebase
- 安装依赖、安装软件或运行未知远程脚本
- 自动修复发现的问题

可以执行：

- 读取项目源码、配置、测试和文档
- 读取 SQLite schema、表结构、索引和统计信息
- 执行只读 SQL 查询
- 执行 git status、git branch、git log、git remote -v
- 运行不会产生写入的静态分析或测试发现命令
- 输出伪代码、设计文档、字段映射、测试设计和实施计划

## 三、必须遵守的简单性和范围约束

1. 不做过度防御性代码设计。
2. 不为了假设中的未来需求增加抽象层、策略模式、配置系统、缓存层、同步层或通用框架。
3. 保持现有两张业务表：Mangas 和 Metadata。
4. 禁止新增覆盖表、映射表、同步表、历史表或第三张业务表。
5. 只使用现有 hash 作为关联键。
6. 禁止新增 metadataHash、sourceHash、contentHash、normalizedHash、复合 hash、hash 版本号或 hash 映射层。
7. 禁止重新计算、重命名、迁移或替换现有 hash。
8. 禁止根据 URL、文件名、目录名、同 hash 兄弟记录或其他启发式再次判断是否允许共享。
9. 共享规则只能是：Mangas.hash = Metadata.hash。
10. 不增加没有现有数据或需求依据的防御性分支。
11. 只处理已经存在且必须处理的异常：数据库访问失败、记录不存在、NULL/空值、重复执行迁移和已有数据格式错误。
12. 不静默吞错，不自动修复未知数据，不自动生成新 hash。
13. 不能安全处理时，应明确报错并停止。
14. 不同时保留多套有效值合并算法。
15. 不删除旧字段，不重构无关模块，不替换 ORM，不更改前端接口。
16. 任何新增字段、表、函数、分支或抽象，都必须说明：解决的具体现有问题、对应测试、不增加它的后果。无法说明的内容不要添加。
17. 优先采用最简单、可读、可测试、可回滚的方案。

## 四、第一阶段：读取规则和现状核验

先读取并遵守：

- 根目录和当前目录适用的 AGENTS.md
- AGENTS.override.md
- README 和项目文档
- package.json、锁文件、构建脚本
- 当前实施方案
- docs/superpowers/ 下已有文档
- 测试配置和 fixture

重点检查：

- modules/database.js
- modules/book_detail.js
- modules/library_application.js
- index.js
- 所有 SQLite 初始化代码
- 所有 Mangas 查询、保存、upsert、删除入口
- 所有 Metadata 查询、保存、upsert、删除入口
- 批量标签路径
- 查重路径
- 异常修复路径
- AI 快照或缓存路径
- 桌面端和 WebUI 的共享入口

必须输出：

1. 项目技术栈和启动入口。
2. 数据库文件真实路径来源。
3. database.sqlite 和 metadata.sqlite 的初始化、连接和模型创建流程。
4. Mangas 和 Metadata 的真实 schema、字段类型、默认值、主键、唯一约束和索引。
5. 每个表的实际记录数量。
6. 所有与两表读写有关的函数清单。
7. 每个函数的调用方和调用链。
8. 当前工作树、当前分支和未提交文件。
9. 不能访问或无法确认的内容，明确列为阻塞项，不得猜测。

## 五、第二阶段：建立字段级设计

生成一张完整的字段归属清单。每个字段必须包含：

- 字段名
- 当前所在表
- 当前真实用途
- 新的唯一归属表
- 是否允许普通编辑写入
- 是否由后台来源刷新写入
- 读取优先级
- NULL/空字符串时的回退规则
- 是否影响同 hash 的其他本子
- 是否保留旧兼容列
- 是否需要测试

至少覆盖：

Mangas：
- id
- hash
- filepath
- relativePath
- libraryKey
- type
- pageCount
- bundleSize
- mtime
- date
- exist
- coverPath
- coverHash
- readCount
- hiddenBook
- mark
- rating
- status
- title
- title_jpn
- tags
- filecount
- posted
- filesize
- category
- url

Metadata：
- hash
- title
- title_jpn
- tags
- category
- url
- filecount
- posted
- filesize
- rating
- status
- mark

如果真实 schema 与上述字段不同，以代码和数据库为准，并单独标记差异。

## 六、第三阶段：明确有效读取规则

请将有效对象读取规则写成接近代码的伪代码，并说明每个字段来源。

目标规则：

1. 先读取 Mangas 的本地实例字段和运行状态。
2. Mangas.hash 有值时，按 hash 查询 Metadata。
3. Metadata 存在时，使用共享来源字段：title、title_jpn、tags、category、url、filecount、posted、filesize。
4. Metadata 缺失时，回退到 Mangas 中的旧重复字段。
5. id、hash、路径、封面、readCount、hiddenBook、mark、status 始终来自 Mangas。
6. rating 使用 Mangas.rating；Mangas.rating 为空时才回退 Metadata.rating。
7. 不构建 hashPeers。
8. 不解析 URL、文件名、目录名来判断来源身份。
9. 不增加第二套合并规则。

必须详细说明：

- mergeEffectiveBook 当前实现做了什么
- 哪些逻辑需要删除
- 哪些逻辑保留
- 哪些逻辑新增
- 合并后的字段覆盖顺序
- NULL、空字符串和非法数据的处理
- 当 Metadata 查询失败时是停止、报错还是只允许已有回退，必须给出理由

## 七、第四阶段：明确写入规则

分别分析以下入口：

- 普通编辑保存
- 扫描入库
- 来源元数据刷新
- 批量标签
- 查重保留
- 异常修复
- resetMetadata
- AI 快照或缓存更新
- 桌面端保存
- WebUI 保存

对每个入口输出：

- 当前写入表
- 当前写入字段
- 当前存在的问题
- 新的写入表
- 新的写入字段
- 事务边界
- 失败时的行为
- 是否影响同 hash 兄弟记录
- 对应测试

要求明确区分：

本地字段写入 Mangas：
- 路径
- 文件属性
- 封面
- 阅读次数
- 隐藏状态
- 书签
- 本地评分
- 标签处理状态

共享来源字段写入 Metadata：
- 标题
- 日文标题
- 标签
- 分类
- URL
- 来源页数
- 发布时间
- 来源文件大小
- 来源评分

## 八、第五阶段：详细迁移设计

只设计，不执行迁移。

请详细设计：

scripts/migrate-metadata-two-tables.cjs

它必须支持：

- --dry-run
- --apply
- --backup-dir
- --verbose

请说明：

1. 参数解析方式。
2. 数据库打开方式。
3. 只读 dry-run 与 apply 的区别。
4. 备份文件命名规则。
5. 迁移前检查。
6. 迁移后的统计信息。
7. 重复 hash 的确定性处理规则。
8. 多个 Manga 共享 hash 但字段不一致时的处理。
9. 无 Metadata 的 hash 如何补齐。
10. 已有 Metadata 时是否保留、覆盖或报告冲突。
11. NULL、空字符串、非法 JSON 的处理。
12. 重复运行是否幂等。
13. 中途失败如何回滚。
14. apply 前必须满足的条件。
15. 明确禁止自动删除 Manga 旧重复字段。

迁移方案必须坚持：

- 不增加表。
- 不增加 hash。
- 不重新计算 hash。
- 不自动猜测来源身份。
- 不静默覆盖有冲突的数据。
- 无法确定时输出冲突并停止或跳过，不能自行发明规则。

## 九、第六阶段：测试设计

为每条规则设计可执行测试，必须给出：

- 测试文件路径
- 测试框架
- fixture 数据
- 初始化的两张表
- 操作步骤
- 预期结果
- 精确断言字段
- 是否使用临时 SQLite
- 是否需要真实文件系统
- 是否需要备份恢复

至少覆盖：

1. 单个 Manga 有对应 Metadata。
2. 单个 Manga 缺失 Metadata，回退旧字段。
3. 多个 Manga 共享同一个 hash。
4. 同 hash 本子共享标题和标签。
5. 同 hash 本子保持独立书签和阅读次数。
6. Manga.rating 非空时优先本地评分。
7. Manga.rating 为空时回退 Metadata.rating。
8. Metadata.status 和 Metadata.mark 不再覆盖本地状态。
9. 无 hash 的 Manga 仍可显示和保存。
10. NULL 与空字符串的处理。
11. Metadata 查询失败时的行为。
12. dry-run 不修改数据库。
13. apply 前自动备份。
14. apply 中途失败能够恢复。
15. 迁移重复执行保持幂等。
16. 重复 hash 冲突能被统计和报告。
17. 桌面端和 WebUI 使用相同有效值规则。
18. 批量标签、查重、异常修复和 AI 快照遵守字段归属。

## 十、第七阶段：生成阶段化实施方案

请将最终方案拆成以下阶段，并为每个阶段列出：

- 目标
- 允许修改的文件白名单
- 禁止修改的文件
- 前置条件
- 具体任务
- 文件级改动
- 函数级改动
- 测试任务
- 验证命令
- 验收标准
- 回滚方式
- 风险
- 阶段出口

阶段必须是：

### 阶段 0：冻结读取规则

只修改读取逻辑和对应测试，不做迁移，不切换所有写入口。

### 阶段 1：迁移工具设计和 dry-run

只新增经过批准的迁移工具和测试。默认只允许 dry-run，不允许 apply。

### 阶段 2：普通读写切换

统一普通保存、来源刷新和本地状态写入。

### 阶段 3：后台入口切换

切换批量标签、查重、异常修复、AI 快照和缓存相关入口。

### 阶段 4：兼容验证

确认旧重复列仍可回退，确认不再有运行时写入，暂不删除旧字段。

## 十一、输出格式

最终输出一份完整的：

`docs/superpowers/two-table-metadata-detailed-design.md`

但本轮禁止真的创建文件，只把完整内容输出到对话中。

文档必须包含：

1. 设计目标和非目标
2. 当前代码现状
3. 数据库 schema
4. 字段级归属表
5. 读取规则
6. 写入规则
7. 函数级改造清单
8. 伪代码
9. 迁移设计
10. 冲突处理
11. 测试设计
12. 阶段化文件白名单
13. 验收标准
14. 回滚方案
15. 安全和权限边界
16. 未决问题
17. 明确说明哪些内容已由代码证实，哪些内容仍需人工确认

## 十二、最终停止条件

完成只读分析和方案输出后立即停止。

不要：

- 修改代码
- 创建文档文件
- 创建迁移脚本
- 修改 SQLite
- 修改配置
- 运行 apply
- 提交 Git
- 推送远程仓库
- 自动进入下一阶段

如果信息不足：

1. 列出缺少的信息。
2. 指出需要查看的具体文件或命令。
3. 不要用猜测替代事实。
4. 不要自行扩大范围。

最终必须明确回答：

- 当前方案哪些内容已经被真实代码验证？
- 哪些仍然只是设计假设？
- 哪些问题阻止进入阶段 0？
- 阶段 0 最小可行改动是什么？
- 是否存在不必要的 hash、表、映射层或防御性设计？
- 下一步需要人工批准什么？

注意：

1、如果我给你的这份任务文档有不对或者不合适的地方，你可以提出并征求我的意见，而并不是直接按照你的想法进行方案修改。
2、方案将在develop分支下进行开发