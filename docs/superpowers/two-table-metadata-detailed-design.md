# 两表数据库设计与元数据归属重构实施方案（优化版）

> 本文是代码施工前的设计方案。本轮只更新方案，不修改代码、SQLite、配置、书库或 Git 状态。

## 1. 目标、边界和核心取舍

### 1.1 目标

项目继续只使用两个业务数据库和两张业务表：

| 数据库 | 表 | 职责 |
|---|---|---|
| database.sqlite | Mangas | 每个本地文件实例、路径、文件属性、封面和运行状态 |
| metadata.sqlite | Metadata | 按实际上游来源保存唯一的一份来源元数据 |

两种身份必须分开：

    Mangas.hash        = 本地文件内容指纹
    Mangas.metadataKey = 上游来源键
    Metadata.sourceKey = 上游来源键（唯一）

Mangas.hash 不再作为 Metadata 的关联键。它当前由代表图片计算，压缩包通常取第 8 张图片，少于 8 张时取第一张，因此不能代表上游 gallery 身份。

### 1.2 关联规则

Mangas.metadataKey 保存与 Metadata.sourceKey 完全相同的字符串。一个 Metadata 可以被多个 Manga 使用，一个 Manga 最多关联一个 Metadata：

    Mangas 0..N  -- metadataKey -->  Metadata 1

关联键使用站点化来源身份：

    exhentai:1001:abc123
    ehentai:1001:abc123
    nhentai:1001

ExHentai 和 E-Hentai 默认是两个来源，不自动合并。只有同一站点、同一个 gallery ID、同一个 token 才共享一条 Metadata。

### 1.3 不做的事

- 不新增覆盖表、映射表、同步表、历史表或第三张业务表。
- 不增加第二种内容 hash，不计算完整压缩包 hash，不增加 hash 版本或 hash 映射层。
- 不根据文件名、目录名、标题、作者或同 hash 兄弟记录猜测来源关联。
- 不把同 hash 自动解释为同一来源。
- 不把 ExHentai 和 E-Hentai 的 URL 自动归并成一条来源记录。
- 不引入跨数据库 2PC、通用策略框架、缓存层或长期监控系统。
- 不在本方案中删除 Manga 旧的重复来源字段。

### 1.4 必须接受的行为

- 同一来源的多个本地实例共享一条 Metadata。
- 同一来源的本地文件 hash 可以不同，仍可共享 Metadata。
- 同一 hash 对应不同来源时，必须保存多条 Metadata。
- 来源元数据更新会影响所有指向该 sourceKey 的本地实例。
- 路径、封面、页数、阅读次数、隐藏状态和书签仍按本地实例保存。
- 新库中没有来源值时直接使用字段默认值；不通过旧列回退或补造来源值。
- `metadataKey` 为空表示当前实例尚未关联来源；不从 hash、文件名或目录名推断。
- 本方案不提供“同一来源下每个本子独立标题/标签覆盖”字段；如果将来需要，应明确增加本地覆盖字段，不能继续把旧重复列当作隐式覆盖层。

## 2. 当前代码和数据库现状

### 2.1 已由代码确认的事实

| 事实 | 依据 |
|---|---|
| Mangas 和 Metadata 是两个 Sequelize 模型 | modules/database.js 的 prepareMangaModel、prepareMetadataModel |
| Mangas.id 是主键，当前 Metadata.hash 是主键 | modules/database.js |
| 当前 Mangas.hash 由代表图片 SHA-1 得到 | fileLoader/index.js、fileLoader/archive.js、fileLoader/folder.js |
| 当前有效本子读取按 hash 查询 Metadata，并构建 hashPeers | modules/book_detail.js:124-230 |
| 当前读取会用 URL/文件名身份决定是否允许 Metadata 覆盖 | modules/book_detail.js:124-143 |
| 共享运行时的普通保存入口是 modules/library_application.js:66-89 | Electron IPC 和 Web HTTP/SSE 都转发到共享应用层 |
| 旧桌面入口仍有独立的 saveBookToDatabase 和 Metadata.upsert | index.js:723-777、992、1327 |
| 审核、查重和异常修复仍直接按 hash 读取、写入或删除 Metadata | modules/audit/anomaly_action_executor.js、dedupe_action_executor.js、execution_common.js |
| 当前来源身份工具把 E-Hentai 和 ExHentai 都归为同一 provider；目标 sourceKey 解析必须保留站点前缀 | modules/audit/utils.js:67-88 |
| Electron 和 WebUI 共用应用层，IPC、HTTP/SSE 只是适配器 | src/runtime/*、server/runtime.js、modules/app_service.js |

### 2.2 当前真实数据库基线

当前设置中的路径为：

    主库：%APPDATA%\exhentai-manga-manager\database.sqlite
    元库：\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite

只读核验结果：

| 项目 | 数量或结果 |
|---|---:|
| Mangas 行数 | 7747 |
| Manga 不为空的 hash | 7747 |
| Manga distinct hash | 7676 |
| Metadata 行数 | 7677 |
| Metadata 有 URL | 7676 |
| Metadata 无 URL | 1 |
| Manga.rating 非 NULL | 7737 |
| Metadata.rating 非 NULL | 7667 |
| 旧 Manga/Metadata 评分相等的已关联行 | 7721 |
| 旧 Manga/Metadata 评分不等的已关联行 | 16 |
| 重复 hash 组 | 69 |
| 重复 hash 组涉及 Manga | 140 |
| 重复 hash 组中来源键超过 1 个 | 30 |
| 同一来源键横跨多个本地 hash | 51 |
| 没有 Manga 引用的旧 Metadata | 1 |

Manga URL 的站点分布：

| 站点 | Manga 数量 |
|---|---:|
| exhentai.org | 7708 |
| e-hentai.org | 18 |
| nhentai.net | 21 |

上述来源键统计是对当前 URL 做站点化解析的只读统计，不是数据库中的现有字段，也没有写回数据库。它证明当前数据同时存在：

1. 一个代表图 hash 对应多个 gallery；
2. 一个 gallery 来源对应多个本地 hash；
3. ExHentai、E-Hentai 和 nHentai 不能只用数字 ID 区分。

### 2.3 当前调用链

普通保存：

    BookCard/BookDetailDialog/EditView
      -> src/pinia.js.saveBook
      -> src/runtime/desktop.js 或 src/runtime/web.js
      -> Electron IPC 或 POST /library/save
      -> modules/library_application.js.saveBook

旧桌面批量路径：

    index.js 批量元数据/标签流程
      -> saveBookToDatabase
      -> Manga.update + Metadata.upsert

新设计必须统一这两条路径，否则桌面和 WebUI 仍会使用不同的关联规则。

## 3. 目标数据库设计

### 3.1 database.sqlite 的 Mangas 表

| 字段 | 目标语义 | 处理方式 |
|---|---|---|
| id | 本地实例 ID | 保留主键 |
| hash | 本地代表图片内容指纹 | 保留；不再关联 Metadata |
| metadataKey | 上游来源键 | 新增；可为 NULL；建立普通索引 |
| filepath | 本地路径 | 保留 |
| relativePath | 相对书库路径 | 保留 |
| libraryKey | 书库标识 | 保留 |
| type | folder/archive/zip | 保留 |
| pageCount | 本地实际页数 | 保留 |
| bundleSize | 本地文件大小 | 保留 |
| mtime | 本地修改时间 | 保留 |
| date | 本地登记时间 | 保留 |
| coverPath | 本地封面路径 | 保留 |
| coverHash | 本地封面指纹 | 保留 |
| exist | 最近一次扫描是否存在 | 保留 |
| status | 本地标签处理状态 | 保留 |
| mark | 本地书签 | 保留 |
| hiddenBook | 本地隐藏状态 | 保留 |
| readCount | 本地阅读次数 | 保留 |
| rating | 本地手动评分覆盖值 | 保留；NULL 表示未手动评分，未手动评分时使用 Metadata.rating |
| url | 当前本地实例的实际访问 URL | 保留；来源修复和打开本子使用它 |
| title | 旧来源标题快照 | 迁移期保留；运行时不作为来源值 |
| title_jpn | 旧日文标题快照 | 迁移期保留；运行时不作为来源值 |
| tags | 旧来源标签快照 | 迁移期保留；运行时不作为来源值 |
| filecount | 旧来源声明页数快照 | 迁移期保留；运行时不作为来源值 |
| posted | 旧来源发布时间快照 | 迁移期保留；运行时不作为来源值 |
| filesize | 旧来源声明大小快照 | 迁移期保留；运行时不作为来源值 |
| category | 旧来源分类快照 | 迁移期保留；运行时不作为来源值 |
| createdAt | Sequelize 管理的创建时间 | 保留；不参与来源归属 |
| updatedAt | Sequelize 管理的更新时间 | 保留；不参与来源归属 |

Mangas 的旧来源字段先保留，避免迁移丢数据；新逻辑不读取、不写入它们，也不把它们当成隐式覆盖表或运行时回退来源。新库中这些字段没有值时直接使用模型默认值。

### 3.2 metadata.sqlite 的 Metadata 表

| 字段 | 目标语义 | 处理方式 |
|---|---|---|
| sourceKey | 站点化上游来源身份 | 新增；目标主键 |
| title | 上游标题 | 保留；缺失时保持 NULL/默认值 |
| title_jpn | 上游日文标题 | 保留；缺失时保持 NULL/默认值 |
| tags | 上游标签 | 保留；统一使用 `{}` 作为空值 |
| filecount | 上游声明页数 | 保留；缺失时保持 NULL/默认值 |
| posted | 上游发布时间 | 保留；缺失时保持 NULL/默认值 |
| filesize | 上游来源文件大小 | 保留；缺失时保持 NULL/默认值 |
| category | 上游分类 | 保留；缺失时保持 NULL/默认值 |
| url | 该站点来源的 canonical URL | 保留；不作为 Manga.url 的隐式回退 |
| rating | 上游评分 | 保留；Manga.rating 未手动设置时作为有效评分 |
| hash | 旧关联键 | 迁移期保留为非唯一兼容列；不再用于关联，后续清理 |
| status | 旧重复状态 | 迁移期保留；有效状态只取 Manga |
| mark | 旧重复书签 | 迁移期保留；有效书签只取 Manga |
| createdAt | Sequelize 管理的创建时间 | 保留；不参与来源归属 |
| updatedAt | Sequelize 管理的更新时间 | 保留；不参与来源归属 |

最终逻辑上不再需要 Metadata.hash。但施工阶段先保留该列，便于从旧数据建立来源键和回滚；所有新代码不得再读取、写入或用它查询 Metadata。

### 3.3 SQLite schema 变更边界

仅增加两个列还不够，因为当前 Metadata.hash 是主键，无法保存：

    旧：hash = H -> 只能有一行
    新：sourceKey = A、sourceKey = B，且两行都可能记录 hash = H

因此迁移必须：

1. 给 Mangas 增加 metadataKey；
2. 重建 Metadata 表，使 sourceKey 成为主键；
3. 在过渡期保留旧 hash 列为非唯一迁移列；
4. 切换全部读写入口后，再另立任务删除旧重复列。

这是改变旧主键语义的必要迁移，不是增加第二种 hash。

运行时切换必须晚于 schema 迁移。迁移脚本使用原始 SQLite 连接，不加载新 Sequelize 模型；旧版本运行时继续使用旧列，直到维护窗口完成备份、apply 和结构校验。只有两库都通过校验后，才启用包含 `metadataKey`、`sourceKey` 的新模型和读取代码。新旧模型不在运行期自动探测或隐式共存。

### 3.4 来源键生成

来源键由实际来源 URL 的站点和 gallery 身份生成：

| URL | sourceKey |
|---|---|
| https://exhentai.org/g/1001/abc123/ | exhentai:1001:abc123 |
| https://e-hentai.org/g/1001/abc123/ | ehentai:1001:abc123 |
| https://nhentai.net/g/1001/ | nhentai:1001 |

`ehentai:` 只是 `e-hentai.org` 的内部简称，不是域名；不存在 `ehentai.org`。只规范化同一站点内的协议、大小写、查询参数、片段和尾部斜杠。ExHentai 与 E-Hentai 不合并。

如果 URL 无法解析为已支持的来源，Mangas.metadataKey 保持 NULL；不从文件名或 hash 猜测。

## 4. 字段归属和有效值规则

### 4.1 Manga 本地字段

| 字段 | 普通编辑 | 后台写入 | 是否影响其他 Manga |
|---|---|---|---|
| filepath、relativePath、libraryKey | 不直接编辑 | 扫描、移动 | 否 |
| type、pageCount、bundleSize、mtime | 不直接编辑 | 扫描、封面修复 | 否 |
| coverPath、coverHash | 封面修复 | 扫描、修复 | 否 |
| exist | 不直接编辑 | 扫描 | 否 |
| status | 标签操作 | 标签处理 | 否 |
| mark、hiddenBook、readCount | 本地操作 | 查重保留时合并到 keeper | 否 |
| rating | 本地手动评分 | 用户编辑 | 否；仅改当前实例的覆盖值 |
| url | 来源地址编辑 | 来源修复、来源刷新 | 否；只改当前实例 |
| metadataKey | 来源切换 | 成功识别来源时写入 | 只改变当前实例关联 |
| hash | 不编辑 | 扫描生成 | 不决定 Metadata 共享 |

### 4.2 Metadata 来源字段

| 字段 | 写入入口 | 读取规则 | 影响范围 |
|---|---|---|---|
| sourceKey | 来源识别/迁移 | 作为唯一键 | 关联该来源的所有 Manga |
| title、title_jpn | 来源刷新、来源编辑 | 直接使用 Metadata 值；缺失保持默认值 | 同一 sourceKey |
| tags | 来源刷新、来源标签编辑 | 直接使用 Metadata.tags；空值统一为 `{}` | 同一 sourceKey |
| filecount、posted、filesize | 来源刷新 | 直接使用 Metadata 值；缺失保持默认值 | 同一 sourceKey |
| category | 来源刷新或来源分类编辑 | 直接使用 Metadata 值；缺失保持默认值 | 同一 sourceKey |
| url | 来源刷新 | 保存来源 canonical URL；不回退为当前 Manga 的访问地址 | 同一 sourceKey |
| rating | 来源刷新 | 保存来源评分；不覆盖 Manga.rating 手动覆盖值 | 同一 sourceKey |
| status、mark | 不再作为有效写入 | 忽略旧值 | 无 |

### 4.3 旧 Manga 来源列

Mangas.title、title_jpn、tags、filecount、posted、filesize、category 在过渡期只作为迁移快照：

- 迁移工具可以读取它们，帮助报告旧数据和生成备份；
- 运行时有效读取不读取这些列作为来源回退；
- 普通保存、来源刷新、审核修复和查重流程不再写入这些列；
- Metadata 字段为空时保持为空或默认值，不从 Manga 快照补值；
- 旧列的物理清理另立任务，不在本次重构中扩大范围。

这样主库可以暂时保留历史数据，但来源元数据只有 Metadata 一份，不存在第二套运行时有效值。

## 5. 有效读取规则

### 5.1 现有逻辑的问题

当前 mergeEffectiveBook：

1. 用 manga.hash 查询 Metadata；
2. 再查询全部同 hash Manga；
3. 解析 URL 或文件名前缀；
4. 发现身份冲突时放弃 Metadata 覆盖；
5. 没有冲突时把 Metadata 整行覆盖到 Manga。

这会产生两个问题：

- 同一代表图对应多个 gallery 时，Metadata 只能有一行；
- 同一 gallery 的本地 hash 不同，则无法共享 Metadata。

### 5.2 新伪代码

    readEffectiveBook(bookId):
        manga = Manga.findByPk(bookId)
        if manga is missing:
            return null

        result = copy(manga)
        result.title = null
        result.title_jpn = null
        result.tags = {}
        result.filecount = null
        result.posted = null
        result.filesize = null
        result.category = null
        result.url = manga.url || null
        result.rating = manga.rating is not null
            ? manga.rating
            : null
        metadata = null

        if manga.metadataKey is not null and manga.metadataKey is not empty:
            metadata = Metadata.findByPk(manga.metadataKey)
            if metadata query fails:
                throw METADATA_READ_FAILED

        if metadata exists:
            result.title = metadata.title
            result.title_jpn = metadata.title_jpn
            result.tags = parseTags(metadata.tags)
            result.filecount = metadata.filecount
            result.posted = metadata.posted
            result.filesize = metadata.filesize
            result.category = metadata.category
            result.rating = manga.rating is not null
                ? manga.rating
                : metadata.rating

        result.id = manga.id
        result.hash = manga.hash
        result.metadataKey = manga.metadataKey
        result.filepath = manga.filepath
        result.coverPath = manga.coverPath
        result.status = manga.status || 'non-tag'
        result.mark = Boolean(manga.mark)
        result.hiddenBook = Boolean(manga.hiddenBook)
        result.readCount = Number(manga.readCount || 0)
        return result

读取不再：

- 构建 hashPeers；
- 按 hash 判断共享资格；
- 解析文件名判断来源；
- 用 ExHentai/E-Hentai 域名差异做同 hash 冲突闸门。
- 从 Manga 旧来源列逐字段回退；
- 用 Metadata.url 替代当前 Manga.url；
- 无条件用 Metadata.rating 覆盖当前 Manga.rating。

### 5.3 空值规则

- metadataKey = NULL：来源字段使用 schema 默认值；本地路径、封面和运行状态仍读取 Manga。
- metadataKey 有值但 Metadata 行不存在：来源字段仍使用默认值，记录为关联异常；不读取旧 Manga 来源列补值。
- Metadata 标量字段为 NULL：有效值就是 NULL，不回退 Manga 同名字段。
- Manga.url 只表示当前本地实例的实际访问地址；为空时保持为空，不使用 Metadata.url 替代。
- Manga.rating 非 NULL 表示本地手动评分，优先于 Metadata.rating；为 NULL 时使用 Metadata.rating。
- 用户清除本地评分时将 Manga.rating 设为 NULL，立即恢复使用 Metadata.rating。
- Metadata.tags 统一使用 `{}` 表示空标签；不再用 NULL 与 `{}` 触发两套回退逻辑。
- 继续使用现有标签解析入口；迁移 dry-run 对无法解析的旧标签值报告并归一化为默认值。
- 数据库查询失败直接报错，不把数据库异常伪装成没有 Metadata。

## 6. 写入入口和行为变化

| 入口 | 目标写入 | 新规则 |
|---|---|---|
| 普通编辑保存 | Manga 或 Metadata | 接收只包含用户改动字段的 patch；本地状态写 Manga，来源标题、标签、分类等写 Metadata；不把完整有效对象回写两表，也不写旧 Manga 来源列 |
| 扫描入库 | Manga | 只写路径、hash、文件属性、封面和扫描状态；不因 hash 生成 Metadata |
| 来源元数据刷新 | Metadata + 当前 Manga | 从实际 URL 生成站点化 sourceKey，先写 Metadata，再写当前 Manga 的 metadataKey 和 url；缺失来源字段保持默认值 |
| 来源地址更换 | 当前 Manga + 新 Metadata | 新 URL 产生新 metadataKey；旧来源保留，不修改其他 Manga |
| 批量标签 | Metadata + Manga.status | 来源标签写 Metadata；标签处理状态写当前 Manga |
| 查重保留 | keeper Manga | 合并阅读次数、书签和隐藏状态；不自动合并不同 sourceKey |
| 异常修复 | 当前 Manga + 对应 Metadata | URL 修复后重新生成 metadataKey；来源数据写对应 Metadata |
| resetMetadata | 当前 Manga | 只清除当前 metadataKey 和 url，保留本地路径、阅读状态、手动评分及迁移快照；不写旧来源列、不删除共享 Metadata |
| AI 快照/缓存 | 只读 | 使用有效对象和 metadataKey；继续使用现有 stableId 缓存契约，不新增数据库 hash |
| 桌面保存 | 共享应用层 | 删除 index.js 的独立 hash 写入逻辑，转发到共享保存入口 |
| WebUI 保存 | 共享应用层 | 与桌面使用完全相同的字段归属和来源键规则 |
| SQLite 导入 | Manga + Metadata | 先解析 URL 生成 sourceKey；同站点同 gallery 合并 Metadata，不同站点或不同 gallery 分开 |

普通保存只按字段归属写入目标表，并且只把 patch 中出现的字段视为用户意图。读取后得到的完整有效对象不能原样作为保存输入：patch 不含 `rating` 时保持 Manga.rating 不变；明确包含 `rating`（包括 NULL）时才写入当前 Manga.rating。Metadata.rating 只由来源刷新或明确的来源编辑写入。

来源刷新仍按“先写 Metadata、再写当前 Manga”执行。第二步失败时返回失败，不删除或回滚 Metadata：该行可能已经被其他 Manga 共享，未引用行由后续审计报告处理，重试会复用同一个 sourceKey。这里不增加跨数据库事务或补偿同步层。

## 7. 函数级改造清单

| 文件 | 函数/区域 | 改造内容 |
|---|---|---|
| modules/database.js | prepareMangaModel | 增加 metadataKey 字段和索引准备；保留现有旧列 |
| modules/database.js | prepareMetadataModel | 迁移校验通过后增加 sourceKey；最终以 sourceKey 为主键，旧 hash 仅兼容 |
| modules/audit/utils.js | 新增来源键解析入口 | 只接受 `e-hentai.org`、`exhentai.org`、`nhentai.net`；从 URL 返回站点、gallery ID、token 组成 sourceKey；保留现有审计 provider 语义，不能把站点信息丢掉 |
| modules/audit/utils.js | metadataFingerprint | 保留现有 fingerprint/stableId 契约，只改为读取 sourceKey 对应的有效元数据；不新增数据库 hash |
| modules/book_detail.js | mergeEffectiveBook | 改为按 metadataKey 查 Metadata；删除 hashPeers 和 URL/文件名冲突覆盖逻辑 |
| modules/book_detail.js | getEffectiveBooks | 建立 sourceKey -> Metadata map；不建立 hash peer map |
| modules/book_detail.js | getEffectiveBookById | 只查询当前 Manga 和其 metadataKey 对应的 Metadata |
| modules/book_detail.js | getTagCatalog | 汇总有效对象标签；不把所有 Manga.tags 和 Metadata.tags 无条件相加 |
| modules/library_application.js | saveBook | 只接受字段 patch，按本地字段、来源字段、来源键分流；`rating` 只有在 patch 中出现时才写 Manga；不按 hash 兄弟决定 Metadata.upsert |
| modules/library_application.js | load/readCover | 继续只写 Manga；扫描不计算新 hash、不创建 Metadata |
| modules/metadata_application.js | 来源返回值 | 保留网络获取职责；由共享保存入口生成 sourceKey 并写库 |
| index.js | loadBookListFromDatabase | 改用共享有效读取规则 |
| index.js | saveBookToDatabase | 删除独立 Manga/Metadata 双写，转发共享保存服务 |
| modules/audit/anomaly_action_executor.js | 来源修复和 Metadata 清理 | 按 metadataKey/sourceKey 处理；不再按 Manga.hash 查找共享来源 |
| modules/audit/dedupe_action_executor.js | keeper 写回 | 保留本地状态；不同来源键不自动合并 |
| modules/audit/execution_common.js | Metadata 快照/恢复 | 使用 sourceKey 查询；不使用旧 hash 作为业务关联 |
| modules/audit/dedupe_verification.js | 有效元数据校验 | 指向 sourceKey；缓存 fingerprint 不新增数据库 hash |
| modules/audit/library_snapshot.js | 两表快照 | 保存 Manga.metadataKey 和 Metadata.sourceKey |
| src/pinia.js、src/components/BookCard.vue、src/components/BookDetailDialog.vue | 保存 payload | 发送字段 patch；评分控件明确发送 Manga.rating，其他编辑不把有效对象中的 rating 带回 |
| src/App.vue | 集合引用 | 继续保存现有 hash；解析到多个 Manga 时使用已有 Manga.id 选择实例，不新增映射表或 hash |
| index.js、server/lanraragi.js | LAN 归档入口 | 保留 hash 路由兼容；hash 唯一时原行为不变，多匹配时要求已有 Manga.id 作为选择条件 |
| scripts/migrate-metadata-two-tables.cjs | 新增迁移工具 | 使用原始 SQLite 连接负责 schema 迁移、sourceKey 回填、报告和备份，不加载新模型、不负责网络抓取 |

## 8. 迁移设计（只设计，不执行）

### 8.1 参数和路径

    node scripts/migrate-metadata-two-tables.cjs
      --database <database.sqlite>
      --metadata <metadata.sqlite>
      --dry-run
      --apply
      --backup-dir <directory>
      --verbose

默认只允许 dry-run。apply 必须显式指定备份目录，并且桌面版与 WebUI 都已停止。

### 8.2 dry-run

dry-run 使用 SQLite 只读连接，只输出：

1. 表结构、主键、索引和旧列；
2. Manga 行数、hash 数、URL 站点数；
3. 可生成的 sourceKey 数；
4. 没有来源 URL 的 Manga；
5. 一个 hash 对应多个来源键的组；
6. 一个来源键对应多个本地 hash 的组；
7. 旧 Metadata 无 Manga 引用的行；
8. 同一来源键对应多个旧 Metadata 候选的冲突；
9. 非法 URL、非法标签 JSON 和无法映射的旧 Metadata；
10. 预计新增 metadataKey 数和 Metadata 行数。
11. 旧 Manga.rating 与旧 Metadata.rating 相等、不等和缺失的迁移分类。

dry-run 不执行 sync、ALTER、CREATE、upsert、update、delete。

### 8.3 apply

apply 顺序：

1. 确认桌面版、WebUI 和后台任务均已停止，检查两个 SQLite 文件可读且 schema 符合预期；
2. 复制 database.sqlite、metadata.sqlite 到同一时间戳的备份目录；
3. 使用原始 SQLite 连接计算 sourceKey、评分归类和冲突报告；
4. 在元库事务中重建 Metadata 表，使 sourceKey 成为主键并保留旧 hash 非唯一列；
5. 在主库事务中增加 Mangas.metadataKey 并写入可生成的 sourceKey；
6. 两个事务都提交后，运行行数、键唯一性和 quick_check；
7. 输出迁移报告，报告通过后才允许启动新运行时。

两个 SQLite 文件之间不增加跨库事务层。apply 只在停机维护窗口执行；任一事务失败都停止启动新运行时，并使用同一时间戳备份恢复两库。运行时普通保存的部分失败遵循第 6 节的规则，不通过迁移脚本补偿。

### 8.4 旧 Metadata 的映射规则

- 同一 sourceKey 的旧 Metadata 候选只有一个时，复制该行来源字段。
- 候选多个但其中一个 URL 解析为相同 sourceKey 时，优先该候选。
- 候选来源不同或字段冲突时，不按第一行猜测；冲突字段留 NULL，并在报告中列出，后续由来源刷新补齐。
- 旧 Metadata 没有 Manga 引用且不能生成来源键时，不生成伪造的 `legacy:<hash>`；dry-run 报告，apply 跳过该行，原始数据由迁移备份保留。
- Manga 没有有效来源 URL 时，metadataKey 保持 NULL，不创建 Metadata。
- 不自动删除 Manga 旧来源列；无法映射的孤立 Metadata 不写入新的 sourceKey 主表，原始备份和报告保留它。
- 迁移不会把 Manga 旧来源快照回填到缺失的 Metadata 字段；新库缺失字段直接使用默认值。
- 评分迁移不增加来源标记字段：旧 Manga.rating 与旧 Metadata.rating 相等时，将 Manga.rating 置为 NULL，继续使用来源评分；两者不等时保留 Manga.rating，作为本地手动评分覆盖值，并在报告中计数。
- 没有对应旧 Metadata 时保留非 NULL 的 Manga.rating；无法从旧数据判断“手动评分但恰好等于来源评分”，这种情况的有效评分不变，不额外增加防御字段。

### 8.5 幂等

- sourceKey 相同的 Metadata 不重复创建。
- Manga.metadataKey 已等于目标值时不重复更新。
- 旧 hash 只用于迁移定位，不决定新的共享范围。
- 对同一备份和同一输入重复 dry-run，报告顺序和计数一致。
- apply 完成并通过校验后，旧版本不能继续读写这两库；新模型只能在该切换点之后加载。

## 9. 冲突和典型数据

| 场景 | 新结果 |
|---|---|
| A、B 第八张图相同，gallery 不同 | hash 相同，metadataKey 不同；保存两条 Metadata |
| 同一 gallery，两个本地 hash | metadataKey 相同；共享一条 Metadata |
| 同一 gallery，两个目录 | metadataKey 相同；路径、封面和阅读状态分开 |
| ExHentai 与 E-Hentai 相同 gid/token | exhentai:... 和 ehentai:... 两条 Metadata |
| ExHentai 与 nHentai 数字 ID 相同 | exhentai:... 和 nhentai:... 两条 Metadata |
| 没有来源 URL | metadataKey = NULL，来源字段使用默认值；只保留本地状态 |
| 来源字段更新 | 更新对应 sourceKey，不按 hash 广播 |

当前数据的 30 个多来源 hash 组会按来源键拆开；51 个跨 hash 来源键会合并到同一条来源 Metadata。这是新设计相对旧 hash 关联的预期变化。

## 10. 对其他功能的影响

| 功能 | 影响 |
|---|---|
| 书库列表、搜索、详情 | 有效来源字段改为按 metadataKey 查询；返回字段名不变 |
| 封面和扫库 | 继续只使用 Manga，不受来源键拆分影响 |
| 阅读、书签、隐藏、阅读次数 | 继续只使用 Manga |
| 分类和标签 | 来源分类/标签更新影响同一来源键的实例；处理状态仍按 Manga |
| 查重 | hash 仍可作为候选内容证据，但不能决定来源合并 |
| 异常检查 | URL 修复同时更新当前 Manga.metadataKey；不再把来源修复广播给同 hash 记录 |
| AI 分析 | 快照读取 sourceKey 对应的有效 Metadata；不增加数据库 hash |
| 桌面版/WebUI | 共用同一应用层后，来源关联规则一致 |
| SQLite 导入导出 | 必须同时导出两库；通过 metadataKey/sourceKey 恢复关联 |
| 集合 | 继续保存现有 hash；唯一匹配时行为不变，多匹配时用已有 Manga.id 选择本地实例 |
| LAN 归档 API | 保留现有 hash 路由；唯一匹配时行为不变，多匹配时要求 `mangaId` 选择实例，不把 hash 当来源键 |
| 旧 API 字段 | 保持 hash、url 等返回字段，内部关联改用 metadataKey |

来源元数据编辑的影响范围会从“同 hash 的本子”改为“同一站点 gallery 的本地实例”。这是本方案的核心行为变化。

## 11. 测试设计

测试使用 Node.js 内置 node:test 和临时 SQLite；迁移测试不使用真实书库，真实数据库只做 dry-run。

| 测试文件 | 场景 | 关键断言 |
|---|---|---|
| test/source-key.test.js | ExHentai URL | 生成 exhentai:gid:token |
| test/source-key.test.js | E-Hentai URL | 生成 ehentai:gid:token，且不等于 ExHentai |
| test/source-key.test.js | nHentai URL | 生成 nhentai:id |
| test/source-key.test.js | 非法 ehentai.org URL | 不生成 sourceKey |
| test/source-key.test.js | 查询参数/尾部斜杠 | 同站点键相同 |
| test/book_detail.test.js | 单 Manga 有 Metadata | 按 metadataKey 读取来源字段 |
| test/book_detail.test.js | 同 hash、不同来源键 | 两本显示各自 Metadata |
| test/book_detail.test.js | 同来源键、不同 hash | 两本读取同一 Metadata |
| test/book_detail.test.js | 无 metadataKey | 来源字段使用默认值，不读 Manga 旧来源列 |
| test/book_detail.test.js | Metadata 字段为空 | 保持默认值，不回退 Manga 旧来源列 |
| test/book_detail.test.js | Manga.url 与 Metadata.url | 实际访问 URL 只使用 Manga.url |
| test/book_detail.test.js | Manga.rating 有值或为空 | 有本地手动评分时优先，否则使用 Metadata.rating |
| test/library-application.test.js | 普通保存 | 本地字段只写 Manga，来源字段写 Metadata |
| test/library-application.test.js | 有效对象回写 | 标题等普通编辑不携带 rating；只有明确评分 patch 才改变 Manga.rating |
| test/library-application.test.js | 来源切换 | 当前 Manga 指向新 metadataKey，旧来源不变 |
| test/library-application.test.js | 双库部分失败 | Manga 写入失败返回错误，Metadata 保留且可重试，不自动删除共享行 |
| test/library-application.test.js | resetMetadata | 当前关联清除，手动评分、其他 Manga 和 Metadata 不变 |
| test/metadata-application.test.js | 来源刷新 | ExHentai/E-Hentai 写入不同 sourceKey |
| test/migrate-metadata-two-tables.test.js | 同 hash、不同来源 | 迁移后两条 Metadata |
| test/migrate-metadata-two-tables.test.js | 同来源、不同 hash | 迁移后一条 Metadata |
| test/migrate-metadata-two-tables.test.js | 孤立旧 Metadata | dry-run 报告，apply 跳过且不伪造来源键 |
| test/migrate-metadata-two-tables.test.js | 缺失来源字段 | 保持默认值，不从 Manga 快照回填 |
| test/migrate-metadata-two-tables.test.js | 评分迁移 | 相等值转为 NULL，不等值保留为本地覆盖 |
| test/migrate-metadata-two-tables.test.js | 重复运行 | 不重复创建行 |
| test/audit-metadata-source.test.js | URL 修复 | 更新当前 Manga.metadataKey 和目标 Metadata |
| test/dedupe-keep.test.js | 查重保留 | 只合并本地状态，不合并不同来源键 |
| test/ai-dedupe-integration.test.js | AI 快照 | 使用 sourceKey 有效对象，缓存键仍是现有 stableId |
| test/import-sqlite.test.js | 导入来源数据 | 站点化 sourceKey 正确恢复 |
| test/electron-startup-smoke.cjs | 桌面启动 | 新 schema 可打开 |
| test/server-api.test.js | Web 保存 | 与桌面返回同样有效对象 |
| test/collection-lan-compat.test.js | hash 多匹配 | 唯一 hash 保持旧行为，多匹配要求已有 Manga.id，不新增 hash 或映射表 |

建议命令：

    npm test -- --test-name-pattern="source-key|book_detail|library-application|migrate-metadata"
    npm run test:audit
    npm run build
    node scripts/migrate-metadata-two-tables.cjs --dry-run --verbose

## 12. 阶段化实施方案

### 阶段 0：冻结来源键和写入契约

目标：在临时 fixture 中固定来源键格式、字段归属和评分意图，不改变生产运行时。

允许修改：

    modules/audit/utils.js（只增加纯解析函数）
    test/source-key.test.js
    test/metadata-ownership-contract.test.js

任务：

1. 增加站点化 sourceKey 解析；
2. 用临时 Manga/Metadata 对象测试 metadataKey 读取契约和评分优先级；
3. 固定 A/B、同来源跨 hash、Ex/E 分离和无来源 URL fixture；
4. 固定普通保存使用字段 patch：不含 rating 就不改本地评分，明确的 rating（包括 NULL）才是本地评分编辑。

阶段 0 不修改 `book_detail.js`、数据库模型、保存入口、审计入口或旧桌面入口；旧运行时仍按现有 schema 工作。阶段出口是解析和字段契约测试通过，而不是提前切换生产读取。

### 阶段 1：原始 SQLite 迁移工具

目标：实现 schema 迁移、dry-run 和报告；运行时仍保持旧版本。

允许修改：

    scripts/migrate-metadata-two-tables.cjs
    test/migrate-metadata-two-tables.test.js

任务：

1. 迁移脚本使用原始 SQLite 连接，不加载新 Sequelize 模型；
2. 实现 dry-run、备份、Metadata 表重建和 Mangas.metadataKey 回填；
3. 输出多来源 hash 组、跨 hash 来源键、孤立 Metadata、无法解析 URL、冲突候选和评分分类；
4. 报告并跳过无法生成 sourceKey 的孤立数据，不伪造 `legacy:<hash>` 来源键；
5. 只有显式 `--apply` 才启用写入路径。

阶段出口：真实数据库 dry-run 不修改文件，报告可重复；apply 在停机窗口完成后，两库通过行数、唯一键和 quick_check 校验。

### 阶段 2：新 schema 下的普通读写

前置条件：阶段 1 apply 已完成，两库校验通过，旧版本已停止。此阶段才加载新模型。

允许修改：

    modules/database.js
    modules/book_detail.js
    modules/library_application.js
    modules/metadata_application.js
    src/pinia.js
    src/components/BookCard.vue
    src/components/BookDetailDialog.vue
    test/book_detail.test.js
    test/library-application.test.js
    test/metadata-application.test.js

任务：

1. 新模型读取 `metadataKey`/`sourceKey`，有效读取按 metadataKey 查询；
2. 普通保存只接受字段 patch，按本地字段和来源字段分流；
3. 来源刷新先写 Metadata，再写当前 Manga 的 metadataKey；部分失败按第 6 节返回错误并保留 Metadata；
4. 扫描只写 Manga，resetMetadata 只清除当前来源关联；
5. 桌面/WebUI 继续调用同一共享应用层。

阶段出口：新 schema 可启动，来源字段不按 hash 广播，本地评分只在明确 patch 中写入。

### 阶段 3：后台、集合和 LAN 入口切换

目标：移除绕过共享规则的旧入口，并处理 hash 作为历史外部标识时的多匹配情况。

允许修改：

    index.js
    server/lanraragi.js
    src/App.vue
    modules/audit/anomaly_action_executor.js
    modules/audit/dedupe_action_executor.js
    modules/audit/execution_common.js
    modules/audit/dedupe_verification.js
    modules/audit/library_snapshot.js
    modules/audit/ai_snapshot.js
    test/audit-metadata-source.test.js
    test/dedupe-keep.test.js
    test/ai-dedupe-integration.test.js
    test/import-sqlite.test.js
    test/collection-lan-compat.test.js

任务：

1. 删除旧 `saveBookToDatabase` 的 hash 兄弟判断；
2. 审核、查重、快照和导入按 sourceKey 读写；
3. 不删除仍被 Manga.metadataKey 引用的 Metadata；
4. 集合继续保存 hash，唯一匹配时保持旧行为，多匹配时用已有 Manga.id 选择实例；
5. LAN hash 路由唯一匹配时保持旧行为，多匹配时要求 `mangaId`；不新增 hash 或映射表。

阶段出口：静态检索不再发现业务入口按 Manga.hash 读取 Metadata 作为来源关联，集合和 LAN 的多匹配行为有测试覆盖。

### 阶段 4：兼容验证

目标：确认新规则稳定，保留旧列，不扩大清理范围。

任务：

1. 桌面/WebUI 浏览、搜索、详情、查重、异常检查、集合、LAN 和导入 smoke；
2. 运行全量测试、审计测试和构建；
3. 检查旧 Manga 来源列没有新的运行时双写；
4. 检查 Metadata.sourceKey 唯一；
5. 检查无本地评分时显示 Metadata.rating，有本地手动评分时显示 Manga.rating；
6. 暂不删除 Mangas 重复来源列和 Metadata.hash。

阶段出口：新设计可以独立运行；旧列物理清理另立任务。

## 13. 验收标准

必须同时满足：

- 业务表仍只有 Mangas 和 Metadata；
- Mangas.hash 只表示本地内容指纹；
- Mangas.metadataKey 与 Metadata.sourceKey 是来源关联；
- Metadata.sourceKey 包含站点信息，ExHentai/E-Hentai 不自动合并；
- 同 hash 不同来源可以保存多条 Metadata；
- 同来源不同 hash 可以共享一条 Metadata；
- 不新增第二种内容 hash；
- 读取不构建 hashPeers，不使用文件名/目录名猜来源；
- Metadata 缺失字段使用默认值，不回退 Manga 旧来源列；
- `metadataKey` 为空时不伪造来源关联；
- Manga 本地状态不会覆盖或写入 Metadata；
- 普通保存只处理明确出现的字段 patch；有效对象中的 rating 不会因标题或标签编辑被回写为本地评分；
- 来源刷新只更新对应 sourceKey；
- 来源刷新第二步失败时返回错误并保留已写入的 Metadata，不做跨库补偿删除；
- 当前 Manga.url 为空时不使用 Metadata.url 替代；
- Manga.rating 非 NULL 时覆盖 Metadata.rating，NULL 时使用 Metadata.rating；
- 迁移后的评分不增加 provenance/hash 字段；相等旧评分按来源值处理，不等旧评分按本地覆盖处理；
- 桌面版、WebUI、旧 LAN 入口使用同一有效读取规则；
- 旧集合和 LAN hash 引用保持可读；hash 唯一时行为不变，多匹配时使用已有 Manga.id 选择实例；
- 新模型只在迁移 apply、校验完成且旧运行时停止后加载；
- dry-run 不写真实数据库；
- apply 前有两库备份，失败可恢复；
- 旧 Manga 来源列仍保留，但只用于迁移和回滚，不参与运行时读写；
- 现有 Manga.id、hash、集合引用和审核引用不被重写。

## 14. 回滚、权限和真实风险

### 回滚

1. 停止桌面版和 WebUI；
2. 保存 apply 日志；
3. 使用同一时间戳的 database.sqlite 和 metadata.sqlite 备份恢复；
4. 运行 PRAGMA quick_check、行数和 sourceKey 唯一性检查；
5. 重新执行 dry-run。

本方案不修改书库文件、封面、配置或审核文件，因此回滚不处理这些内容。

### 权限

- 继续使用现有 WebUI 认证和 assertWritable；
- dry-run 使用只读连接；
- apply 需要显式备份目录；
- 不新增权限模型。

### 真实风险

1. Metadata.hash 当前是主键，迁移必须重建表；
2. 当前有 1 条孤立 Metadata，无法凭现有数据生成来源键；迁移会报告并跳过它，原始备份保留；
3. 当前旧代码和测试大量按 hash 查询 Metadata，必须完成入口切换后才能删除旧 hash 关联；
4. 现有库没有评分来源标记；迁移只能按 Manga.rating 与旧 Metadata.rating 是否相等推断，恰好相等的历史手动评分无法单独识别，但迁移时有效评分不变；
5. 普通保存跨两个数据库，Manga 写入失败会留下未引用 Metadata；系统返回失败并由后续报告处理，不自动删除可能已被其他 Manga 共享的行；
6. Mangas 旧来源列仍会存在一段时间，必须依靠入口切换保证它们不再成为第二套运行时有效值；
7. 历史集合和 LAN 路由以 hash 为标识；同 hash 多实例时必须使用已有 Manga.id 选择实例，不能继续静默选第一行。

## 15. 已证实、设计决定和进入施工前的确认

### 已由代码和只读数据证实

- 当前两张表的字段、主键和初始化流程；
- 当前 hash 是代表图片 hash；
- 当前读取和保存按 hash 及 hashPeers 工作；
- 当前存在 69 个重复 hash 组；
- 当前存在 30 个 hash 组对应多个来源键；
- 当前存在 51 个来源键横跨多个本地 hash；
- 当前主库和元库的真实路径及行数；
- Electron 和 WebUI 共用应用服务，但旧桌面仍有直写入口。

### 本方案做出的设计决定

- Mangas.metadataKey 和 Metadata.sourceKey 是新增来源关联字段；
- sourceKey 保留站点，ExHentai/E-Hentai 分开；
- Mangas.hash 不再关联 Metadata；
- Metadata canonical 字段唯一归属元库；
- Manga 旧来源列只作迁移快照和回滚数据，不作运行时回退；
- Manga.rating 是本地手动评分覆盖值；NULL 时有效评分使用 Metadata.rating；
- 迁移不增加 rating 来源标记或额外 hash；按旧评分相等关系完成一次性归类；
- resetMetadata 只解除当前 Manga 的来源关联，不删除共享 Metadata。
- 普通保存使用字段 patch；rating 只有显式出现时才表示本地评分编辑；
- 集合继续保存 hash，LAN 在 hash 多匹配时使用已有 Manga.id；不增加映射表或新的 hash；
- 迁移 apply 与新运行时加载分开，旧模型不与新模型隐式共存。

### 进入阶段 0 前仍需确认

1. 当前 detached HEAD 是否切换到 develop 后再施工；
2. 是否批准对 Metadata 主键从 hash 改为 sourceKey；
3. 是否接受迁移 apply 跳过当前 1 条无法映射的孤立 Metadata，并由备份和报告保留；
4. 是否接受来源标题/标签编辑影响同一 sourceKey 的所有本地实例；
5. 是否接受普通保存跨库部分失败时保留未引用 Metadata，由报告和重试处理；
6. 是否接受 hash 多匹配的集合/LAN 操作使用已有 Manga.id 选择实例；
7. 是否接受当前阶段保留 Manga 旧来源列，不增加本地覆盖字段。

本方案不建议增加任何额外 hash、映射表、覆盖表或防御性同步层。
