# Docker WebUI

Docker 版运行 Node/Express Web 服务，与桌面版共用 `modules/`、`fileLoader/` 和 Vue 页面。Compose 只挂载应用状态目录和一个或多个存储目录。`/data` 固定保存 WebUI 自己的状态，存储挂载的容器目标路径可以按部署环境决定。

单根目录配置示例：

```yaml
services:
  exhentai-manga-manager:
    image: exhentai-manga-manager-web:offline
    container_name: exhentai-manga-manager
    restart: unless-stopped
    ports:
      - "8080:8080"
    environment:
      APP_MODE: web
      WEB_AUTH_TOKEN: "change-this-password"
      READ_ONLY: "false"
      HOST: 0.0.0.0
      PORT: "8080"
      TZ: Asia/Shanghai
    volumes:
      - "./data:/data"
      - "/volume3/homes/Dancho/备份/EhViewer:/volume3/homes/Dancho/备份/EhViewer"
```

离线包部署时，先将镜像 tar 加载到 Docker，再在 Compose 文件所在目录准备 `data` 并启动：

```sh
docker load -i exhentai-manga-manager-web.tar
mkdir -p data
docker compose up -d
```

首次启动后打开 WebUI，选择书库、元数据和隔离目录并保存。目录设置立即生效；书库目录不会自动扫描，点击“扫描库”后才读取新目录。

多个根目录可以分别映射到任意容器路径：

```yaml
volumes:
  - "./data:/data"
  - "/volume3/homes/Dancho/备份/EhViewer:/mnt/EhViewer"
  - "/volume3/homes/Dancho/其他漫画:/srv/Other"
```

`/data` 保存 WebUI 的运行数据库、设置、审核状态、缓存、日志和加密凭据。WebUI 会读取容器挂载表，将可用存储挂载显示在目录选择器中；宿主机路径只出现在 Compose 挂载左侧，设置文件只保存容器路径。

启动容器后打开 WebUI，在设置页面分别选择书库、元数据和隔离目录，例如：

```text
/volume3/homes/Dancho/备份/EhViewer/Library
/volume3/homes/Dancho/备份/EhViewer/Metadata
/volume3/homes/Dancho/备份/EhViewer/Quarantine
```

元数据数据库位于所选元数据目录下的 `metadata.sqlite`。WebUI 自己的数据库仍位于 `/data/database.sqlite`。

保存目录后，Web 版会立即切换元数据目录下的 `metadata.sqlite`，并刷新当前列表。书库目录只更新下一次扫描使用的根目录；隔离目录用于后续审核和查重操作。保存目录不需要重启容器或重新构建镜像。

`READ_ONLY=true` 时，WebUI 仍可读取书库、查看审核报告和运行只读检查。扫描写回、标签保存、修复、移动、删除、隔离和其他书库变更会返回 `LIBRARY_READ_ONLY`。该开关不阻止访问密码、普通设置和审核状态的持久化。

## 运行日志与状态

Web 运行日志位于 `storePath/logs/web.jsonl`，Docker 默认是 `/data/logs/web.jsonl`，随 `./data:/data` 挂载持久保存。桌面版使用 `storePath/logs/desktop.jsonl`；两端字段和界面相同，各自写入对应文件。日志采用 JSONL 追加写入，重启保留历史；每个文件默认上限 50 MB（`50 * 1024 * 1024` 字节），超出时滚动，保留 `.1` 至 `.5` 共 5 个历史文件，`.1` 为最新历史。

默认等级为 `INFO`。需要调试细节时，在 Compose 的 `environment` 中添加：

```yaml
LOG_LEVEL: DEBUG
```

然后执行 `docker compose up -d` 重新创建容器，使新的环境变量生效。直接运行 Node 时，在启动前设置 `LOG_LEVEL=DEBUG`。界面筛选只影响显示，不能让原来未生成的 DEBUG 记录出现。

主界面点击“活动任务”打开“运行日志与任务”，审计窗口也使用同一面板。面板显示最近 400 条，可按等级、模块筛选，并显示活动任务的名称、阶段、完成数/总数、当前对象和耗时。默认自动跟随最新记录；向上查看历史会暂停跟随，滚回底部恢复。“清空显示”只清除当前页面显示，不删除日志文件。刷新页面或 SSE 重连后会读取最近日志及当前状态；任务状态仅保存在当前进程内存中，重启后不恢复旧活动任务。

| 记录 | 排障用途 |
| --- | --- |
| `/data/logs/web.jsonl` | 普通运行摘要，包括库、元数据、HTTP、审计和 AI 生命周期；不保存完整请求或响应。 |
| `/data/audit/jobs/.../log.jsonl` | 审计任务的详细过程证据，供任务报告复核。 |
| `/data/audit/ai/trace/` | AI 批次、请求、响应和 `validation.txt` 校验详情；可从审计窗口的 AI 批次面板进入。 |
| 执行任务目录的 `action-audit.jsonl` | 实际修复、恢复、隔离等操作的执行审计。 |

旧 `log.txt` 停止写入、读取和展示，已有文件保留但不迁移。运行日志不会替代上述任务证据。

健康检查：

```sh
curl http://127.0.0.1:8080/api/v1/healthz
```

镜像启动后可以运行健康、认证、HTTP 和 SSE 验收脚本：

```sh
SMOKE_BASE_URL=http://127.0.0.1:8080 \
WEB_AUTH_TOKEN="$WEB_AUTH_TOKEN" \
node scripts/docker-smoke.cjs
```

普通 Web 启动由镜像入口 `scripts/web-bootstrap.cjs` 先检查 `/data`。检测到旧格式时，入口在同一个 `/data` 挂载内完成格式升级，再启动 `server/index.js`；检测到规范格式时直接启动。容器更新后不需要手动执行转换命令，也不会因为格式升级改变宿主机挂载位置或改写书库、外部 `metadata.sqlite` 和隔离目录。

`scripts/migrate-data.cjs` 仅用于旧容器已经停止后的显式部署迁移或桌面导出。它不是普通 Web 启动步骤。执行前备份源目录，并保证 `--to` 为空目录；`--library-to`、`--metadata-to` 和 `--quarantine-to` 填写 Compose 中实际使用的容器目标路径。

从旧版固定 `/library`、`/metadata` 和 `/quarantine` 的部署迁移时，使用 `--mode web-store`：

```sh
node scripts/migrate-data.cjs \
  --mode web-store \
  --from <old-host-data> \
  --to <export-data-dir> \
  --library-from <migration-host-visible-old-library-root> \
  --metadata-from <old metadata.sqlite> \
  --metadata-output <storage-host-root>/Metadata \
  --library-to /volume3/homes/Dancho/备份/EhViewer \
  --metadata-to /volume3/homes/Dancho/备份/EhViewer/Metadata \
  --quarantine-to /volume3/homes/Dancho/备份/EhViewer/Quarantine \
  --apply
```

规范格式源目录只做纯文件迁移；旧格式源目录先生成规范数据，再提升到目标目录。命令输出会分别标记 `formatUpgrade` 和 `relocation` 阶段。迁移完成后，将导出的应用数据放入 Compose 的 `./data`，把书库宿主机目录映射到 Compose 中指定的容器目标路径，启动容器，在 WebUI 中检查三个目录并点击“扫描库”。

`migrate-data.cjs` 运行在迁移机上，只能读取迁移机实际可访问的源目录和 SQLite 文件。旧容器中的 `/library`、`/metadata` 是容器路径，迁移前需要把对应宿主机目录或只读副本提供给迁移机，不能直接把容器内路径当作迁移机源路径。

`--to` 是映射到 `/data` 的应用数据导出目录，`--metadata-output` 是映射到所选元数据目录的宿主机目录。两个参数分别对应两个 Compose 挂载，元数据文件不能只放进 `/data` 导出目录。
