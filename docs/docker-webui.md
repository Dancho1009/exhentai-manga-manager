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

从旧版固定 `/library`、`/metadata` 和 `/quarantine` 的部署迁移时，先停止旧容器并备份 `/data`。迁移命令中的 `--library-to`、`--metadata-to` 和 `--quarantine-to` 应填写 Compose 中实际使用的容器目标路径。

```sh
node scripts/migrate-data.cjs \
  --from <desktop-data-dir> \
  --to <export-data-dir> \
  --library-from <migration-host-visible-old-library-root> \
  --metadata-from <old metadata.sqlite> \
  --metadata-output <storage-host-root>/Metadata \
  --library-to /volume3/homes/Dancho/备份/EhViewer \
  --metadata-to /volume3/homes/Dancho/备份/EhViewer/Metadata \
  --quarantine-to /volume3/homes/Dancho/备份/EhViewer/Quarantine \
  --apply
```

`migrate-data.cjs` 运行在迁移机上，只能读取迁移机实际可访问的源目录和 SQLite 文件。旧容器中的 `/library`、`/metadata` 是容器路径，迁移前需要把对应宿主机目录或只读副本提供给迁移机，不能直接把容器内路径当作迁移机源路径。

`--to` 是映射到 `/data` 的应用数据导出目录，`--metadata-output` 是映射到所选元数据目录的宿主机目录。两个参数分别对应两个 Compose 挂载，元数据文件不能只放进 `/data` 导出目录。

迁移完成后，将导出的应用数据放入 Compose 的 `./data`，把书库宿主机目录映射到 Compose 中指定的容器目标路径，启动容器，在 WebUI 中检查三个目录并点击“扫描库”。设置文件只保存容器路径。
