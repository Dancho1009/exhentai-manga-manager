# 两表数据库重构阶段 0 实施记录

日期：2026-11-01（Asia/Shanghai）  
工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
分支：`develop`  
基线提交：`f46dd0e4aadc767a47710c3405fba5c30b57bf94`  
状态：阶段 0 代码和测试已完成；未进入阶段 1。

## 目标和边界

本阶段只冻结两个契约：

1. 从实际来源 URL 生成站点化 `sourceKey`；
2. 用临时 fixture 固定 `metadataKey/sourceKey` 归属、评分优先级和评分 patch 意图。

本阶段不切换生产读取逻辑，不改变 Sequelize 模型，不改变保存入口，不读取或写入真实数据库，也不根据 `hash` 推断来源关联。

## 现状依据

- `modules/audit/utils.js` 已有 `extractMetadataSourceIdentity`，但它会把 ExHentai 和 E-Hentai 归并为同一 `provider`，不能直接承担站点化 `sourceKey` 生成。
- `package.json` 的测试入口是 `npm run test:audit`，实际执行 `node --test test/*.test.js`。
- 当前运行期仍使用旧的 `Mangas.hash` 和 `Metadata.hash` 关联；阶段 0 不触碰这些调用点。
- 详细方案在 `docs/superpowers/two-table-metadata-detailed-design.md` 的“阶段 0：冻结来源键和写入契约”中明确了本阶段允许文件和出口。

## 实施内容

### 1. `modules/audit/utils.js`

新增纯函数：

```text
extractMetadataSourceKey(value): string | null
```

处理规则：

- 接受 `https://` 和 `http://`；
- 精确接受 `exhentai.org`、`e-hentai.org`、`nhentai.net`；
- 输出格式分别为：
  - `exhentai:<gid>:<token>`；
  - `ehentai:<gid>:<token>`；
  - `nhentai:<gid>`；
- 忽略查询参数、片段和尾部斜杠差异；
- 统一主机名和 token 大小写；
- 拒绝 `ehentai.org`、不支持的主机、非 HTTP(S) 协议、非法 gallery 路径和伪造嵌套 URL；
- 返回 `null` 时不猜测文件名、目录名或 `Mangas.hash`。

解析使用 WHATWG `URL` 的标准规范化。阶段 0 不额外检查少数会被 WHATWG 自动规范化的原始 scheme/斜杠写法；这类低概率输入不属于当前来源键契约，也不增加额外原始语法防御。

旧的 `extractMetadataSourceIdentity`、`getMetadataSourceProvider` 和审计调用方没有修改，避免阶段 0 改变旧运行时行为。

### 2. `test/source-key.test.js`

新增契约测试：

- ExHentai 和 E-Hentai 的站点命名空间分离；
- 协议、主机、token、查询、片段和尾部斜杠归一化；
- nHentai 只使用 gallery ID；
- 非法 URL、错误域名、错误协议、错误路径和不存在的 `ehentai.org` 不生成 key。

### 3. `test/metadata-ownership-contract.test.js`

新增临时 fixture 测试，不接入生产读写：

- `metadataKey` 为空时不建立来源关联；
- 相同本地 hash、不同 `metadataKey` 保持两个来源；
- 不同本地 hash、相同 `metadataKey` 可以共享来源；
- `Manga.rating !== null ? Manga.rating : Metadata.rating`；
- 本地评分 `0` 合法；
- Metadata 行不存在时保留非空本地评分；
- `rating: null` 清除本地评分并恢复来源评分；
- patch 不包含 `rating` 时不改变本地评分。

## TDD 实施顺序

1. 先新增两个测试文件。
2. 首次运行聚焦测试得到 4 个 sourceKey 失败和 7 个契约测试通过；失败原因是 `extractMetadataSourceKey` 尚不存在。
3. 在 `utils.js` 内增加最小纯解析函数并导出。
4. 聚焦测试变为 11/11 通过。
5. 运行完整审计测试，确认既有运行时和全部测试保持通过。

## 明确未做的工作

- 未修改 `modules/database.js`、`modules/book_detail.js`、`modules/library_application.js`、`modules/metadata_application.js`。
- 未修改 Pinia、Vue 组件、`index.js`、审计/查重入口或 LAN 路由。
- 未新增 `metadataKey`/`sourceKey` 数据库列。
- 未创建迁移脚本。
- 未执行 `sync`、`ALTER`、`CREATE`、`UPDATE`、`DELETE`、`upsert` 或真实数据库 apply。
- 未修改书库、封面、配置或 Git 历史。

## 阶段出口

阶段 0 只证明解析和字段契约，不提前切换生产读取。阶段 1 必须另行实现原始 SQLite dry-run 工具，并在本阶段报告后停止。

