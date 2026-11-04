# 桌面版与 Docker WebUI 共享数据实施方案

> **给代理执行者：** 必须使用 `superpowers:subagent-driven-development`（推荐）或 `superpowers:executing-plans`，按任务逐项实施。本方案使用 `- [ ]` 跟踪进度。

**目标：** 让桌面版和 Docker WebUI 在单独部署、各自使用数据、共享同一套数据以及多个只读客户端同时运行时，都能自动使用正确的数据和访问权限。

**核心决定：** 删除用户可见的 `dataProfile` 配置。用户只配置数据目录；程序用数据目录中的内部身份文件识别数据集，用写入者锁自动决定当前实例是写入者还是只读客户端。普通用户不需要选择“私有/共享”或“主程序/从程序”。

**架构：** 数据库只保存平台无关的 `relativePath`、`libraryKey`、`coverRef`。桌面版在运行时解析本机路径或 UNC 路径，Docker 在运行时解析容器路径。默认访问模式为 `auto`：第一个实例取得写入者租约，后续实例自动以只读方式打开；用户可以用高级配置强制只读。两个可写实例不能同时修改同一份 SQLite 数据。

**技术栈：** Node.js、Electron、Express、Vue 3、Sequelize、SQLite、Docker Compose。

**依据：** `docs/data-layout-migration-analysis.md` 第 1 节“目标目录结构是否可行”。

## 一、用户最终需要配置什么

普通情况下只配置以下路径：

| 配置项 | 桌面版 | Docker WebUI |
|---|---|---|
| 数据目录 | 本机目录或 UNC 目录 | `DATA_DIR_HOST` 映射到 `/data` |
| 书库目录 | 本机目录或 UNC 目录，可省略 | `LIBRARY_DIR_HOST` 映射到 `/library` |
| 元数据库目录 | 本机目录或 UNC 目录，可省略 | `METADATA_DIR_HOST` 映射到 `/metadata` |
| 隔离目录 | 默认数据目录下的 `quarantine` | `QUARANTINE_DIR_HOST` 映射到 `/quarantine` |

省略书库、元数据库和隔离目录时，程序使用数据目录下的默认子目录：

```text
Data/library
Data/metadata/metadata.sqlite
Data/quarantine
```

用户不配置 `dataProfile`。两套程序指向不同数据目录时自然是两套独立数据；指向同一数据目录时自然是共享数据。

## 二、程序如何自动识别数据和访问角色

### 2.1 数据身份

每个数据目录根部维护一个内部文件：

```text
.emm-data.json
```

内容只保存数据身份和格式信息，不保存 Windows 或 Docker 的绝对路径：

```json
{
  "dataId": "稳定的 UUID",
  "schemaVersion": 1,
  "createdAt": "时间戳"
}
```

启动行为：

- 可写实例发现数据目录没有 `.emm-data.json` 时创建它；
- 只读实例发现数据库或身份文件不存在时返回 `DATA_STORE_NOT_INITIALIZED`，不能创建空数据库；
- 两个不同路径只要能读取同一个 `.emm-data.json`，就被识别为同一数据集；
- 程序不通过比较 UNC 字符串和 Linux 路径字符串判断是否共享。

### 2.2 自动访问角色

运行配置只保留一个访问模式：

```text
auto        默认值
read-only   高级配置，强制只读
read-write  高级配置，强制请求写入者
```

`auto` 的行为：

1. 确认数据目录和数据库存在性；
2. 尝试创建数据目录下的写入者锁；
3. 成功时以可写模式启动；
4. 已有写入者时以只读模式启动，并在界面显示当前为只读；
5. 只读模式禁用扫描写回、标签保存、阅读计数、审核执行、移动、删除和其他写入操作；
6. 写入者退出后，其他实例不会自动升级为写入者，避免正在使用的只读界面突然改变行为；重新启动即可重新竞争写入者角色。

强制 `read-write` 时，如果已有写入者，启动返回 `DATA_STORE_LOCKED`。强制 `read-only` 时不竞争写入者锁，允许多个实例同时读取。

### 2.3 访问组合

| 运行组合 | 结果 |
|---|---|
| 只有桌面版 | 自动成为写入者 |
| 只有 Docker WebUI | 自动成为写入者 |
| 两个版本使用不同数据目录 | 两边各自成为写入者，数据互不影响 |
| 两个版本共享数据目录 | 第一个成为写入者，后续实例自动只读 |
| 两个或多个只读实例 | 同时读取同一数据库 |
| 两个实例都强制可写 | 第二个返回 `DATA_STORE_LOCKED` |

“同时读取”不依赖用户判断当前界面有没有写操作，因为扫描、阅读计数、标签、审核和设置都可能产生写入。

## 三、数据和路径契约

共享数据库保存以下稳定字段：

```text
relativePath = 相对于 libraryRoot 的书籍路径
libraryKey   = 书库标识，默认 default
coverRef     = 相对于 dataRoot/cover 的封面引用
```

`filepath` 和 `coverPath` 保留为兼容字段和运行时 DTO 字段。执行文件操作、返回桌面版路径或生成 WebUI 资源 URL 时，才解析绝对路径。

同一本子的三个运行时路径示例：

```text
桌面版本机：C:\Manga\Library\EhViewer\book.zip
桌面版 UNC：\\Dancho_NAS\home\备份\EhViewer\Library\EhViewer\book.zip
Docker：    /library/EhViewer/book.zip

共享字段：relativePath=EhViewer/book.zip, libraryKey=default
```

桌面版可以使用本机数据目录和 UNC 书库，也可以全部使用 UNC；Docker 只看容器内的 `/data`、`/library`、`/metadata`、`/quarantine`。

## 四、SQLite 并发规则

- 多个只读连接可以同时打开同一份数据库。
- 一个写入者和只读客户端可以并行运行，但启动时要验证当前文件系统的 SQLite 锁定能力。
- 两个可写客户端不允许同时运行。
- 不强制把 NAS 数据库切换到 WAL。网络文件系统对 WAL 的共享内存文件支持不一致，先保持现有 journal 模式并做实际读写探测。
- 只读连接使用 SQLite 只读模式，不执行 `sync`、`ALTER TABLE`、字段补齐或任何写事务。
- 如果 NAS 文件系统无法可靠支持写入者和只读客户端并行，程序明确提示顺序运行；多个只读客户端仍可继续使用。

## 五、分阶段实施计划

### 阶段 0：固定自动识别规则和兼容边界

**文件：**
- 修改：`docs/data-layout-migration-analysis.md`
- 修改：`docs/docker-webui.md`
- 新建：`docs/shared-data-rollout.md`
- 新建：`test/data-identity.test.js`
- 新建：`test/data-access-contract.test.js`

**接口：**
- `normalizeAccessMode(value) -> 'auto' | 'read-only' | 'read-write'`
- `readDataIdentity(dataRoot) -> { dataId, schemaVersion }`
- `createDataIdentity(dataRoot) -> identity`
- `resolveEffectiveAccess({ requestedMode, writerLock }) -> 'read-only' | 'read-write'`

- [ ] 删除方案中的用户可见 `dataProfile` 和 `private/shared` 选择项。
- [ ] 明确 `auto` 为桌面版和 Docker 的默认访问模式。
- [ ] 明确旧配置 `READ_ONLY=true` 转换为 `read-only`，不改变现有部署行为。
- [ ] 明确无身份文件的目录只能由可写实例初始化，读实例不得创建空库。
- [ ] 测试单独部署、两套独立数据、共享数据、多个只读实例和两个写入者竞争。
- [ ] 运行 `node --test test/data-identity.test.js test/data-access-contract.test.js`。

### 阶段 1：实现数据身份文件和跨平台运行时路径

**文件：**
- 新建：`modules/runtime/data_layout.js`
- 修改：`modules/runtime/app_runtime.js`
- 修改：`modules/init_folder_setting.js`
- 修改：`index.js`
- 修改：`server/runtime.js`
- 修改：`server/index.js`
- 修改：`src/components/Setting.vue`
- 修改：`src/runtime/web.js`
- 修改：`.env.example`
- 新建：`test/data-layout.test.js`

**接口：**
- `normalizeDataLayout({ dataRoot, libraryRoot, metadataRoot, quarantineRoot, libraryKey }) -> layout`
- `loadDesktopRuntimeConfig(userDataPath) -> runtimeConfig`
- `splitSetting(setting) -> { sharedSetting, runtimeSetting }`
- `composeSetting(sharedSetting, runtimeConfig, effectiveAccessMode) -> settingDto`

- [ ] 桌面版从 `%APPDATA%\exhentai-manga-manager\runtime.json` 读取本地运行配置；没有配置时沿用当前便携模式 `data/` 和 Electron `userData` 回退。
- [ ] `dataRoot` 支持 Windows 本机路径和 UNC 路径。
- [ ] `libraryRoot`、`metadataRoot`、`quarantineRoot` 可独立覆盖，不要求和 `dataRoot` 位于同一磁盘。
- [ ] Docker 从 `DATA_DIR`、`LIBRARY_DIR`、`METADATA_PATH`、`QUARANTINE_DIR` 获取容器路径；宿主机路径只存在于 Compose 环境变量。
- [ ] 共享 `setting.json` 不保存平台绝对路径；路径只保存在桌面版本地配置或 Docker 环境中。
- [ ] 设置接口返回当前实例的有效路径和访问角色，忽略浏览器提交的路径覆盖值。
- [ ] 测试本机路径、UNC 路径、POSIX 路径、相对路径、空根目录和路径穿越。
- [ ] 运行 `node --test test/data-layout.test.js`。

### 阶段 2：实现写入者锁和只读数据库打开方式

**文件：**
- 新建：`modules/runtime/data_lock.js`
- 修改：`modules/database.js`
- 修改：`modules/runtime/app_runtime.js`
- 修改：`index.js`
- 修改：`server/runtime.js`
- 修改：`server/index.js`
- 新建：`test/data-lock.test.js`
- 新建：`test/read-only-runtime.test.js`

**接口：**
- `acquireWriterLock({ dataRoot, owner }) -> { release, owner }`
- `openDatabase({ filename, accessMode }) -> sequelize`
- `assertWritable(accessMode, operation) -> void`

- [ ] 写入者锁使用原子创建，锁文件包含实例类型、进程信息和启动时间。
- [ ] `auto` 竞争锁成功时打开可写数据库；竞争失败时打开只读数据库。
- [ ] `read-only` 使用 SQLite 只读连接，数据库不存在时返回 `DATA_STORE_NOT_INITIALIZED`。
- [ ] 只读启动跳过 `sync`、`ALTER TABLE` 和路径字段补齐。
- [ ] 所有扫描、标签、阅读计数、审核、移动、删除和设置写入都经过 `assertWritable`。
- [ ] 正常关闭释放锁；异常退出保留所有者信息，提供检查后清理的运维入口，不自动删除锁。
- [ ] `/api/v1/runtime` 和桌面诊断报告 `dataRoot`、请求访问模式、有效访问模式和锁状态，不返回凭据。
- [ ] 测试多个只读实例、写入者加只读实例、两个写入者和数据库不存在的只读启动。
- [ ] 运行 `node --test test/data-lock.test.js test/read-only-runtime.test.js`。

### 阶段 3：统一逻辑书籍路径和封面引用

**文件：**
- 修改：`modules/database.js`
- 修改：`modules/library_application.js`
- 修改：`modules/book_detail.js`
- 修改：`server/index.js`
- 修改：`test/runtime-paths.test.js`
- 修改：`test/library-application.test.js`
- 新建：`test/shared-book-paths.test.js`

**接口：**
- `resolveBookRuntimePath({ libraryRoot, libraryKey, relativePath }) -> absolutePath`
- `resolveCoverRuntimePath({ dataRoot, coverRef }) -> absolutePath`
- `toBookDto(book, runtime) -> bookDto`
- `migrateLegacyBookPaths({ Manga, libraryRoot, dataRoot, libraryKey }) -> { converted, skipped, errors }`

- [ ] 增加或迁移 `coverRef`，保留 `relativePath` 和 `libraryKey`。
- [ ] 旧版绝对 `filepath`、`coverPath` 转换为逻辑引用，正常启动不再把平台绝对路径写回共享数据库。
- [ ] 扫描、移动和保存本子时只持久化逻辑路径字段，文件操作使用当前实例的绝对路径。
- [ ] 桌面版 DTO 返回本机或 UNC 路径；WebUI DTO 返回资源 URL，服务端内部使用 `/library/...`。
- [ ] 书籍详情、阅读器、审核和查重统一消费 DTO，禁止各模块自行拼接路径。
- [ ] 测试本机路径、UNC 路径、Docker 路径、大小写差异、封面引用和路径穿越。

### 阶段 4：完善可选迁移和只读校验

**文件：**
- 修改：`scripts/migrate-data.cjs`
- 修改：`scripts/migrate-library-paths.cjs`
- 新建：`scripts/verify-shared-data.cjs`
- 新建：`scripts/data-lock.cjs`
- 修改：`test/migrate-data.test.js`
- 新建：`test/verify-shared-data.test.js`

**接口：**
- `migrateData({ from, to, libraryFrom, libraryTo, metadataFrom, metadataOutput, dataTo, quarantineTo, libraryKey, apply }) -> migrationSummary`
- `verifySharedData({ dataRoot, libraryRoot, metadataPath, expectedBookCount, accessMode }) -> verificationSummary`
- `releaseStaleWriterLock({ dataRoot, expectedOwner }) -> result`

- [ ] 新部署使用 `auto` 初始化自己的数据目录，不强制迁移。
- [ ] 只有把现有桌面数据切换为共享数据时才运行迁移工具。
- [ ] 迁移前使用 SQLite 备份方式生成主库和元数据库，不复制 `-wal`、`-shm`、journal 文件。
- [ ] 复制集合、封面、审核记录和持久化 JSON；忽略临时目录、浏览器缓存和加密凭据。
- [ ] 将旧版绝对路径转换为 `relativePath`、`libraryKey`、`coverRef`。
- [ ] 发现文件缺失、路径越界、记录数量不一致或 SQLite 检查失败时，在写入目标前停止。
- [ ] 只读校验检查数据库完整性、书籍数量、元数据数量、集合引用、封面存在性、数据身份和书库路径范围。
- [ ] 提供写入者确认已经停止后的锁清理命令，锁清理必须要求明确的数据目录和锁所有者信息。
- [ ] 运行 `node --test test/migrate-data.test.js test/verify-shared-data.test.js`。

### 阶段 5：让 Docker 和桌面版按场景工作

**文件：**
- 修改：`docker-compose.yml`
- 修改：`Dockerfile`
- 修改：`.env.example`
- 修改：`docs/docker-webui.md`
- 修改：`scripts/docker-smoke.cjs`
- 新建：`scripts/shared-data-smoke.cjs`
- 修改：`test/runtime-api.test.js`

**Docker 环境变量：**

```text
DATA_DIR_HOST
LIBRARY_DIR_HOST
METADATA_DIR_HOST
QUARANTINE_DIR_HOST
DATA_ACCESS_MODE=auto
```

**容器路径：**

```text
/data
/library
/metadata
/quarantine
```

- [ ] 桌面版单独使用本机数据目录，验证启动、扫描、阅读、设置和退出。
- [ ] 桌面版单独使用 UNC 数据目录和 UNC 书库，验证路径规范化、封面读取和写入。
- [ ] Docker 单独使用默认项目目录或指定宿主机目录，验证不会误读其他部署的数据。
- [ ] 两个版本使用不同数据目录时，验证数据完全隔离。
- [ ] 共享 NAS 时，验证桌面版和 Docker 同时运行，其中一个自动成为写入者，另一个自动只读。
- [ ] 启动两个只读实例，验证两边可以同时读取。
- [ ] 启动两个强制可写实例，验证第二个返回 `DATA_STORE_LOCKED`。
- [ ] Docker 缺少挂载目录时提前失败，不能创建并使用空数据库。
- [ ] 运行健康检查、认证、SSE、封面资源、书籍详情、阅读器和审核页面 smoke 流程。

共享 NAS 时的 Docker 配置示例：

```text
DATA_DIR_HOST=/volume3/homes/Dancho/备份/EhViewer/Data
LIBRARY_DIR_HOST=/volume3/homes/Dancho/备份/EhViewer/Library
METADATA_DIR_HOST=/volume3/homes/Dancho/备份/EhViewer/Metadata
QUARANTINE_DIR_HOST=/volume3/homes/Dancho/备份/EhViewer/Quarantine
DATA_ACCESS_MODE=auto
```

### 阶段 6：执行共享数据切换和回滚

**文件：**
- 使用：`scripts/migrate-data.cjs`
- 使用：`scripts/verify-shared-data.cjs`
- 使用：`scripts/data-lock.cjs`
- 使用：`docs/shared-data-rollout.md`

- [ ] 停止桌面版、WebUI 和后台扫描进程。
- [ ] 在 `D:\APP\exhentai-manga-manager-source\emm备份\` 下创建带时间戳的备份，包含主库、元数据库、集合、设置、封面、审核记录和清单。
- [ ] 先执行 dry-run，检查缺失文件、越界记录、数量和目标路径。
- [ ] 将数据迁移到：

  ```text
  \\Dancho_NAS\home\备份\EhViewer\Data\database.sqlite
  \\Dancho_NAS\home\备份\EhViewer\Data\cover\
  \\Dancho_NAS\home\备份\EhViewer\Data\audit\
  \\Dancho_NAS\home\备份\EhViewer\Library\
  \\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite
  \\Dancho_NAS\home\备份\EhViewer\Quarantine\
  ```

- [ ] 启动任一程序前运行完整校验。
- [ ] 桌面版 `runtime.json` 使用 Windows 本机或 UNC 路径；Docker `.env` 使用对应宿主机路径。
- [ ] 先启动一个实例，确认它自动成为写入者，并检查书籍数量、封面、集合、阅读状态、审核记录和元数据。
- [ ] 再启动另一个实例，确认它自动变为只读并能读取同一数据。
- [ ] 关闭当前写入者，重新启动另一个版本，验证它可以成为新的写入者并保留全部数据。
- [ ] 校验失败时停止所有实例，保留失败输出，恢复备份和旧运行时配置。

## 六、验收标准

1. 只部署桌面版时无需填写共享模式即可正常使用本机或 UNC 数据。
2. 只部署 Docker 时无需填写共享模式即可使用默认或指定宿主机目录。
3. 两个版本使用不同数据目录时互不读取、互不修改对方数据。
4. 两个版本使用同一数据目录时，通过 `.emm-data.json` 识别为同一数据集。
5. 多个实例可以同时只读打开同一数据库。
6. 一个写入者和只读客户端并行时，读取结果一致；文件系统锁定能力不满足时程序明确阻止该组合。
7. 两个写入者不能同时启动，第二个返回 `DATA_STORE_LOCKED`。
8. 桌面版本机路径、UNC 路径和 Docker 容器路径解析到同一组逻辑书籍引用。
9. 迁移前后的书籍 ID、集合、阅读状态、审核历史、封面和元数据数量保持一致。
10. 桌面版和 WebUI 重启不会创建第二份空数据库，也不会反复改写共享数据库中的平台绝对路径。
11. 迁移和校验命令生成可用于回滚的清单。
