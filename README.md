<div align="center">

<img src="https://raw.githubusercontent.com/SchneeHertz/exhentai-manga-manager/master/public/icon.png" alt="icon.png" width="128"/>

# exhentai-manga-manager

**标签化管理, 阅读从ExHentai下载的短篇漫画**

<p>
  <a href="https://discord.gg/pS9jR8C8f6">
    <img src="https://img.shields.io/badge/Discord-purple?style=flat-square" alt="Discord" />
  </a>
</p>

<p>
  <a href="#">
    <img src="https://img.shields.io/badge/require-Windows_10-blue?style=flat-square" alt="Windows_10" />
  </a>
  <a href="https://github.com/SchneeHertz/exhentai-manga-manager/stargazers">
    <img src="https://img.shields.io/github/stars/SchneeHertz/exhentai-manga-manager?style=flat-square&color=cornflowerblue" alt="Github Stars" />
  </a>
  <a href="https://github.com/SchneeHertz/exhentai-manga-manager/releases/latest">
    <img src="https://img.shields.io/github/v/release/SchneeHertz/exhentai-manga-manager?label=latest&style=flat-square&color=cornflowerblue" alt="Github Stable Release" />
  </a>
</p>

中文介绍 | [English Readme](https://github.com/SchneeHertz/exhentai-manga-manager/blob/master/README_EN.md) | [日本語の説明](https://github.com/SchneeHertz/exhentai-manga-manager/blob/master/README_JA.md)


**[使用说明](https://github.com/SchneeHertz/exhentai-manga-manager/wiki/中文说明)** | **[FAQ](https://github.com/SchneeHertz/exhentai-manga-manager/wiki/FAQ)**

</div>

![cover.jpg](https://raw.githubusercontent.com/SchneeHertz/exhentai-manga-manager/master/screenshots/cover.jpg)
![detail.jpg](https://raw.githubusercontent.com/SchneeHertz/exhentai-manga-manager/master/screenshots/detail.jpg)
![edit_tag.jpg](https://raw.githubusercontent.com/SchneeHertz/exhentai-manga-manager/master/screenshots/edit_tag.jpg)
![viewer.jpg](https://raw.githubusercontent.com/SchneeHertz/exhentai-manga-manager/master/screenshots/viewer.jpg)
![viewer2.jpg](https://raw.githubusercontent.com/SchneeHertz/exhentai-manga-manager/master/screenshots/viewer2.jpg)
![thumbnails.jpg](https://raw.githubusercontent.com/SchneeHertz/exhentai-manga-manager/master/screenshots/thumbnails.jpg)


**欢迎加入[Discord讨论组](https://discord.gg/pS9jR8C8f6)**

## 功能
- 从一个文件夹建立漫画库
- 从漫画文件中提取封面，然后批量从ExHentai获取漫画的标签
- 编辑标签
- 基于标签，漫画名，文件路径，时间的搜索
- 关联外部图片浏览器
- 内置图片浏览器

## 更多功能
- 库元数据的导出和导入
- 可选免安装版
- 收藏漫画
- 按上传时间，添加时间，评分排序
- 显示ExHentai上的评论
- 漫画内容缩略图，进度定位与选择
- 支持已解压漫画文件夹，zip，rar，7z压缩包
- 多章节漫画的合集管理
- 隐藏指定漫画
- 标签翻译为中文
- 可选的多个配色主题
- 标签分析
- 支持自定义封面
- 展示库文件夹结构，按文件夹查看漫画
- 支持导入exhentai整体元数据数据库备份
- 内置图片浏览器支持单页，双页，卷轴式浏览
- 标签频率分析
- 局域网浏览
- 配套脚本
  - [从ExHentai画廊页面复制元数据](https://sleazyfork.org/zh-CN/scripts/472321)
  - [EH高亮本地本子](https://greasyfork.org/zh-CN/scripts/510077)

## Docker WebUI

Docker WebUI 使用一个应用状态挂载和一个或多个存储挂载。Compose 只需要准备 `./data:/data`，存储挂载的容器目标路径可以按部署环境自行决定。

```yaml
services:
  exhentai-manga-manager:
    image: exhentai-manga-manager-web:offline
    restart: unless-stopped
    ports:
      - "8080:8080"
    environment:
      APP_MODE: web
      WEB_AUTH_TOKEN: "change-this-password"
    volumes:
      - "./data:/data"
      - "/volume3/homes/Dancho/备份/EhViewer:/volume3/homes/Dancho/备份/EhViewer"
```

启动后在 WebUI 设置页面从容器可见的挂载目录中选择书库、元数据和隔离目录，例如 `/volume3/homes/Dancho/备份/EhViewer/Library`、`/volume3/homes/Dancho/备份/EhViewer/Metadata` 和 `/volume3/homes/Dancho/备份/EhViewer/Quarantine`。保存后目录设置立即生效；书库目录不会自动扫描，点击“扫描库”后才会读取新目录。`/data/database.sqlite` 保存 WebUI 自己的数据，元数据目录中保存 `metadata.sqlite`。

多个宿主机根目录可以分别映射到任意容器路径，例如 `/mnt/EhViewer`、`/srv/Other`，设置文件只保存容器内路径。`/data` 仅用于 WebUI 自己的运行数据。

旧版使用 `/library`、`/metadata` 和 `/quarantine` 时，先使用 `scripts/migrate-data.cjs` 迁移数据，再按 Compose 中实际的容器目标路径检查设置并在 WebUI 中执行一次书库扫描。迁移工具运行在迁移机上，`--library-from` 和 `--metadata-from` 必须指向迁移机实际可访问的旧书库目录和 `metadata.sqlite` 文件。旧容器内的 `/library`、`/metadata` 需要先通过宿主机目录或只读副本提供给迁移机。

## 运行日志与任务状态

桌面版和 WebUI 共用日志格式与“运行日志”面板。主界面点击“活动任务”可查看任务名、阶段、完成数/总数、当前对象和已运行时间；审计窗口也显示同一面板。面板保留最近 400 条，可按等级和模块筛选，默认跟随最新日志，向上查看历史时暂停跟随，滚回底部后恢复。“清空显示”只清除当前界面的记录，不删除磁盘日志。

运行日志追加到应用状态目录 `storePath` 下：桌面版为 `storePath/logs/desktop.jsonl`，Web 版为 `storePath/logs/web.jsonl`。Docker 默认对应 `/data/logs/web.jsonl`。每个文件默认上限 50 MB（`50 * 1024 * 1024` 字节），超出时滚动，保留 `.1` 至 `.5` 共 5 个历史文件；`.1` 最新。重启会保留并读取这些历史记录。

默认等级为 `INFO`，记录任务生命周期、进度摘要、警告和失败。排查问题时，在启动进程前设置 `LOG_LEVEL=DEBUG`；Docker 可在 Compose 的 `environment` 中添加 `LOG_LEVEL: DEBUG` 并重新创建容器，详见 [Docker WebUI 文档](docs/docker-webui.md)。界面等级筛选只能筛选已经生成的日志，不能开启调试记录。

| 记录 | 用途与位置 |
| --- | --- |
| 运行日志 | `storePath/logs/desktop.jsonl` 或 `web.jsonl`，记录当前动作、阶段、计数、耗时和错误摘要。 |
| 审计任务证据 | `storePath/audit/jobs/.../log.jsonl`，保留具体审计任务的详细过程，供报告复核。 |
| AI trace | `storePath/audit/ai/trace/`，保留批次、请求、响应与 `validation.txt` 等校验诊断，通过审计窗口的 AI 批次面板查看。共享运行日志只记录 AI 生命周期摘要。 |
| 执行审计 | 执行任务目录中的 `action-audit.jsonl`，记录修复、恢复、隔离等实际动作。 |

旧的 `log.txt` 停止写入、读取和展示；已有文件保留，不迁移到运行日志。当前活动任务状态保存在进程内存中，重启后从新的运行状态开始；历史日志仍可查看。

## 贡献
- 请参考[贡献指南](https://github.com/SchneeHertz/exhentai-manga-manager/blob/master/CONTRIBUTING.md)

## Thanks
本项目受到了诸多开源项目的帮助

- [EhTagTranslation/Database](https://github.com/EhTagTranslation/Database)


## 赞助
[!["爱发电"](https://static.afdiancdn.com/static/img/logo/logo.png)](https://afdian.com/a/SeldonHorizon)
[如果这个软件帮到了你，可以请我喝杯奶茶](https://afdian.com/a/SeldonHorizon)
