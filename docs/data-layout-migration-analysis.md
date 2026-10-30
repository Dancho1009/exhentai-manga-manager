# 桌面版与 Docker WebUI 数据布局、迁移和项目瘦身分析

> 分析日期：2026-10-30  
> 范围：只分析当前实现和当前运行数据，不修改程序代码、数据库、Docker 容器或外部书库。

## 结论摘要

1. 目标目录结构可以实现。桌面版已经具备“程序目录旁边使用 data/”的便携模式，Docker WebUI 已具备把宿主机目录挂载到容器 /data 的能力。
2. 书库和元数据库目前已经可以共用同一份 NAS 数据。主数据库 database.sqlite 目前仍是桌面版和 WebUI 各自一份，不能只靠填写书库路径和元数据库路径让两个程序安全共用。
3. 项目已有离线迁移脚本，可以迁移主数据库、元数据库、集合和审核资料，并重写 Windows/Linux 路径；它不是两个运行中程序之间的实时双向同步。
4. Mangas 和 Metadata 存在重复字段。元数据表适合保存作品/来源级信息，主表适合保存本地文件实例和阅读状态；当前数据存在共享 hash 下的字段差异，不能直接删除重复列。
5. 项目目录中可以清理的主要是构建产物、依赖目录、历史日志和测试产物。未跟踪的 WebUI 重构源码不能因为未提交就删除。

## 1. 目标目录结构是否可行

### 1.1 当前实现

桌面版的数据根目录由 modules/init_folder_setting.js 决定：

- 优先检查程序根目录下的 data/；
- 再检查程序根目录下的 portable 标记；
- 都不存在时使用 Electron 用户数据目录。

打包后程序根目录由 modules/utils.js 解析为 exe 所在目录。因此目标结构已经得到代码层支持：

~~~text
程序目录/
├─ exhentai-manga-manager.exe
├─ resources/
└─ data/
   ├─ database.sqlite
   ├─ setting.json
   ├─ collectionList.json
   ├─ cover/
   ├─ audit/
   ├─ nhentai/
   └─ 其他数据
~~~

Docker 版对应：

~~~text
宿主机 data 目录  -> 容器 /data
宿主机书库目录    -> 容器 /library
宿主机元数据目录  -> 容器 /metadata
宿主机隔离目录    -> 容器 /quarantine
~~~

相关实现位置：

- modules/init_folder_setting.js
- modules/utils.js
- modules/runtime/app_runtime.js
- server/runtime.js
- docker-compose.yml
- Dockerfile

### 1.2 当前实际数据位置

桌面版当前主数据库：

~~~text
C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite
~~~

桌面版当前元数据库：

~~~text
\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite
~~~

Docker WebUI 当前使用：

~~~text
宿主机主数据库：/volume3/docker/Reader/exhentai-manga-manager-web-smoke/data/database.sqlite
容器内主数据库：/data/database.sqlite

宿主机元数据库：/volume3/homes/Dancho/备份/EhViewer/Metadata/metadata.sqlite
容器内元数据库：/metadata/metadata.sqlite

宿主机书库：/volume3/homes/Dancho/备份/EhViewer/Library
容器内书库：/library
~~~

当前核对结果：

- 桌面主库 Mangas：7747 条；
- WebUI 主库 Mangas：7747 条；
- 共享元库 Metadata：7677 条。

两个主库数量相同，但文件位置不同，不能据此认定是同一个 SQLite 文件。书库和元数据库已经指向同一份 NAS 数据。

### 1.3 直接共享主数据库前必须解决的问题

#### 运行环境配置不能继续全部放在同一个 setting.json

桌面版需要保存 Windows UNC 路径，WebUI 需要保存 /library、/metadata。共享同一个设置文件会导致两个版本互相改写路径。

应拆分为：

- 共享设置：界面偏好、筛选、排序、通用业务选项；
- 运行环境设置：书库路径、元数据库路径、隔离目录、端口、访问控制和桌面窗口状态。

#### 主数据库中的绝对路径需要规范化

当前桌面主库保存 Windows UNC filepath 和桌面 coverPath；WebUI 主库保存 /library/... 和 /data/cover/...。

共用数据库时应保存：

~~~text
relativePath = EhViewer/book.zip
coverRef     = cover/<hash>.webp
libraryKey   = default
~~~

运行时再根据当前平台的书库根目录和数据根目录解析绝对路径。

当前代码已有 relativePath、libraryKey 和路径映射基础，但桌面启动流程和 WebUI 配置流程还没有形成完整的“数据库只存逻辑路径、运行时解析本地路径”契约。

#### SQLite 不适合让两个程序同时直接写同一个 NAS 文件

扫描、阅读次数、标签保存、查重审核和异常修复都会写数据库或审核资料。

可行模式：

1. 两个版本交替运行，启动前确认另一个版本已经退出；
2. 由一个版本或独立服务作为唯一数据库写入者，另一个版本通过 API 访问。

如果要求两个界面同时可写，第二种模式更合适。

## 2. 导入导出迁移边界

### 2.1 当前已有能力

桌面版设置中的导出/导入数据库实际只处理：

- metadata.sqlite；
- collectionList.json。

它不是完整的 database.sqlite 备份。WebUI 也没有完整数据库导入导出界面。

scripts/migrate-data.cjs 是离线迁移工具，当前会：

- 读取源 database.sqlite；
- 读取 metadata.sqlite；
- 使用 SQLite 备份方式生成目标数据库；
- 复制 JSON、封面、审核报告等文件；
- 把 Windows 书库路径转换为 /library；
- 把数据根路径转换为 /data；
- 重写部分审核证据版本和 AI 缓存键；
- 将目标设置写成 /library、/metadata、/quarantine。

### 2.2 迁移分类

| 内容 | 建议处理 | 原因 |
|---|---|---|
| database.sqlite | 迁移 | 使用 SQLite 备份方式，不能运行中直接覆盖 |
| metadata.sqlite | 迁移 | 元数据表可以保留 |
| collectionList.json | 迁移 | 依赖主库中的书籍 ID |
| audit/ 报告和审核记录 | 有条件迁移 | 需要重写路径、证据版本和报告来源 |
| cover/ | 复制或重建 | 复制可减少启动时间，删除后可重新生成 |
| nhentai/ehtag-db.json | 可复制 | 标签缓存，丢失后可重新获取 |
| setting.json | 转换 | 书库、元数据库、隔离目录和平台字段不同 |
| filepath | 转换 | Windows UNC 与 Linux /library 不同 |
| coverPath | 转换 | 桌面封面路径和 WebUI /data/cover 不同 |
| AI 分析缓存 | 有条件迁移 | 依赖快照键、路径和规则版本 |
| AI 凭据 | 通常重建 | 加密环境和系统密钥可能不同 |
| tmp/ | 重建 | 临时文件没有持久数据价值 |
| viewer/ | 重建 | 阅读会话临时文件 |
| 浏览器缓存 | 重建 | 属于本机运行缓存 |
| 活跃任务状态 | 重建 | 中断任务不应直接迁移 |
| SQLite -wal、-shm、journal | 不单独迁移 | 应由 SQLite 备份生成一致文件 |

如果清空主库后重新扫描，会导致书籍 ID、收藏集合、阅读状态和审核引用可能失效。优先保留原 database.sqlite，只转换路径和运行环境相关文件。

## 3. 主数据库和本子元数据的字段归属

### 3.1 当前模型

Mangas 当前包含：

~~~text
id, title, coverPath, hash, filepath, relativePath, libraryKey,
type, pageCount, bundleSize, mtime, coverHash, status, date,
rating, tags, title_jpn, filecount, posted, filesize, category,
url, mark, hiddenBook, readCount, exist
~~~

Metadata 当前包含：

~~~text
hash, title, status, rating, tags, title_jpn, filecount,
posted, filesize, category, url, mark
~~~

### 3.2 当前数据暴露出的风险

- Mangas：7747 条；
- Metadata：7677 条；
- 两表 hash 重叠：7676 个；
- 69 个 hash 对应多个本子，共 140 条 Manga 记录；
- 共享 hash 的记录在标题、URL、标签、评分等字段上存在差异；
- 元数据库有 1 条记录没有对应的主库 hash。

因此不能直接删除 Mangas 中的重复字段。必须先决定同一 hash 的不同文件是否共享这些字段，以及单个文件的人工修改如何覆盖共享元数据。

### 3.3 推荐划分

#### 主表保存本地文件实例

~~~text
id
hash 或 metadataId
relativePath
libraryKey
type
pageCount
bundleSize
mtime
coverRef
coverHash
firstSeenAt
readCount
hiddenBook
~~~

filepath 最好由 libraryKey + relativePath 在运行时解析。exist 更适合作为扫描结果，不宜作为长期真值保存。

#### 元数据表保存作品或来源信息

~~~text
作品标题
日文标题
来源 URL 或来源身份
分类
来源标签
发布时间
来源页数
来源文件大小
来源评分
元数据抓取状态和时间
~~~

#### 本子级修改使用覆盖层

如果用户可以单独修改某个文件的标题、标签、评分或书签，应使用独立的本子覆盖记录，而不是把共享值和本子值混在同一列。

mark、rating、status 需要先明确语义：

- 代表本地文件状态：放主表或覆盖表；
- 代表同一作品的共享状态：放元数据表。

当前 modules/book_detail.js 会在满足条件时用元数据覆盖主表字段，因此未来重构必须先定义覆盖优先级。

## 4. 项目目录瘦身清单

### 4.1 当前目录体积

| 目录 | 约大小 | 性质 |
|---|---:|---|
| node_modules/ | 1.2 GB | 依赖，可由 npm ci 重建 |
| out/ | 375 MB | Electron 打包产物 |
| screenshots/ | 26 MB | 已跟踪的文档截图，应保留 |
| dist/ | 5.2 MB | Web 构建产物 |
| resources/ | 2.1 MB | 7z 等运行时资源，应保留 |
| test/ | 0.9 MB | 测试源码，应保留 |
| artifacts/ | 很小 | 测试输出 |

### 4.2 可以清理的生成物

停止 Vite、Electron 和测试进程后，可以清理：

~~~text
.ai-*.log
.audit-test.log
.web-ui-build.log
.browser-preview.*
.vite-dev.*
artifacts/browser/
out/
dist/
node_modules/
secret_key.json
$out/.ehviewer
~~~

其中：

- out/ 和 dist/ 可以重新构建；
- node_modules/ 可以通过 npm ci 重建；
- secret_key.json 当前为空值，启动脚本会在缺失时创建；
- $out/.ehviewer 是未跟踪残留文件，源码中没有找到引用；
- .ai-*.log、浏览器预览日志和测试截图属于历史验证产物。

git clean -ndX 的干运行清单确认了这些生成物，但该命令同时会列出工作区工具目录，因此不能直接把全部输出作为删除清单。

### 4.3 必须保留的源码和资源

不能删除：

~~~text
server/
src/runtime/
modules/runtime/
scripts/migrate-data.cjs
scripts/docker-smoke.cjs
test/
docs/
resources/extraResources/7z.exe
resources/extraResources/7z.dll
manga_reader/
screenshots/
package-lock.json
~~~

这些文件承担 WebUI 运行时、桌面/Web 适配、迁移、Docker 验收、测试、阅读器和文档功能。它们虽有未提交文件，但不是临时文件。

.agents/、.codex/、.joycode/ 属于工作区工具目录，也不应纳入项目瘦身删除范围。

### 4.4 清理边界和执行结果

清理前已停止监听 15374 端口的 Vite 开发进程，并核对所有目标的绝对路径都位于项目目录内。随后已删除 29 个目标：

- 1.2 GB 的 node_modules/；
- 375 MB 的 out/；
- 5.2 MB 的 dist/；
- artifacts/ 测试输出；
- 历史 AI、审核、预览和 Vite 日志；
- secret_key.json 和 $out/ 残留目录。

未删除数据库、封面、审核记录、NAS 书库、NAS 元数据库、源码、测试源码、文档或运行时 7z 资源。node_modules/ 删除后需要执行 npm ci 才能恢复本地开发依赖；dist/ 和 out/ 需要分别通过构建命令重新生成。

## 5. 建议实施顺序

1. 确定共享设置和运行环境设置的边界；
2. 统一使用 relativePath、libraryKey 和 coverRef；
3. 明确元数据与本子级覆盖规则；
4. 用 SQLite 备份和路径转换迁移当前桌面库；
5. 验证书籍 ID、收藏、阅读状态、审核记录和封面；
6. 源码变更固定后，再清理生成物和历史日志；
7. 不允许两个独立程序同时直接写同一个 NAS SQLite 文件。

本文件记录分析结果和本次项目目录清理结果。本次没有修改程序代码、数据库或 Docker 容器。

