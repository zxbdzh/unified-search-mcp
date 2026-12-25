# unified-search-mcp

**用同一个工具搜网页、找仓库、查论文。** 给 Claude Code、Codex、DSH、Pi 等 MCP 客户端接入 `web_search`，结果首行会告诉你实际用了哪个源、是否回退。

[![MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-385A76)](LICENSE) [![GitHub stars](https://img.shields.io/github/stars/zxbdzh/unified-search-mcp?color=385A76)](https://github.com/zxbdzh/unified-search-mcp/stargazers)

[安装](#安装) · [接入客户端](#mcp-配置) · [试一条查询](#工具参数) · [常见问题](#常见问题)

## 特性

- **普通查询**：`Exa → Anysearch → Bing`，失败才换源。与工具说明不同，当前普通查询不经过 Tavily；要用它请指定 `source=tavily`。
- **垂直路由**：查询里出现 GitHub / 维基 / 论文关键词时，先走对应免费 API
  - GitHub 仓库搜索（含 star 数，自动处理 AND 语义导致的零结果）
  - 中文维基百科
  - arXiv + Crossref 论文检索
- **论坛免登录直搜**（`source=forum` / `sov2ex`）：
  - V2EX → sov2ex 的 ES 索引，标题+正文+附言+回复全命中，准实时
  - linux.do → 匿名抓 `top.json`（全站热门）+ `latest.json`（最新）翻页，本地关键词过滤
  - NodeSeek → 抓列表页 `?page=N` 翻页，本地关键词过滤
  - 查询里写站名就只搜那一家，不写就三家一起搜；三者都**不需要账号**
- **结果首行标注实际通路**：`[via exa · 812ms]`，失败时附带降级记录，来源可核验
- **5 分钟结果缓存**，缓存键包含来源、查询、条数和翻页参数
- **代理**：部分请求可在直连失败后用系统 `curl` 重试，详见[代理限制](#代理)。

## 安装

需要 **Node.js 20+** 和 Git。直接使用仓库源码，无需安装第三方依赖。

```bash
git clone https://github.com/zxbdzh/unified-search-mcp.git
cd unified-search-mcp
node --version
node -p "require('node:path').resolve('src/index.mjs')"
```

复制最后一行输出的绝对路径，填到下方客户端配置。Windows 路径在 JSON 中请用正斜杠，或将每个反斜杠写成两个。

## 密钥

三把密钥均可选。自动查询遇到缺少密钥的源会继续尝试；显式指定该源时会报错。

**方式一：环境变量**

```
EXA_KEY=...
TAVILY_KEY=...
ANYSEARCH_KEY=...
```

**方式二：配置文件**

```
~/.config/unified-search/keys.json
```

```json
{
  "exa": "your-exa-key",
  "tavily": "your-tavily-key",
  "anysearch": "your-anysearch-key"
}
```

环境变量优先于配置文件。文件不存在时不会报错，只是对应源不可用。

- Exa: https://exa.ai
- Tavily: https://tavily.com
- Anysearch: https://anysearch.com

GitHub / Wikipedia / arXiv / Crossref 不需要 key（GitHub 匿名限流 10 次/分钟）。

## MCP 配置

在使用 `mcpServers` 的客户端中合并以下条目，把示例路径换成上一步得到的路径。保存后重新连接，确认工具列表出现 `web_search`。

```json
{
  "mcpServers": {
    "unified-search": {
      "command": "node",
      "args": ["/absolute/path/to/unified-search-mcp/src/index.mjs"]
    }
  }
}
```

先用无需密钥的来源试跑。若要使用付费源，请给启动服务的进程配置[密钥](#密钥)，不要把密钥提交到仓库。

## 代理

首次访问某个主机时，服务先尝试直连。需要代理时，可给启动 MCP 服务的进程设置以下环境变量（地址按实际情况修改）：

```bash
export HTTPS_PROXY=http://127.0.0.1:7890
```

- **普通请求**：直连抛出网络错误后才尝试代理，服务会记住该主机的连接方式。`curl` 重试只发 GET，不保留原始请求体和鉴权头，不能代替 Exa、Tavily、Anysearch 所需的 POST 请求。
- **论坛请求**：直连失败或返回被拦截页面时，依次尝试环境变量中的代理和 `http://127.0.0.1:7890`。即使没有设置环境变量，也可能连接这个本地端口。

## 工具参数

让助手「用 `web_search` 在 GitHub 找 3 个和 SQLite 有关的仓库」。对应参数如下，成功时首行应标注 GitHub。

```json
{ "query": "sqlite", "source": "github", "count": 3 }
```

- `source`：`auto`（默认）、`web`，或指定单一来源 `exa` / `tavily` / `anysearch` / `bing` / `github` / `wikipedia` / `arxiv` / `crossref` / `forum` / `sov2ex` / `x`
- `auto` 自动选择；`web` 强制走普通网页链路。指定 `github`、`tavily` 等具体来源时不会切换到其他来源。
- `source: "x"`：例如 `{"query":"coding agents","source":"x","handles":["bcherny","steipete"],"days":7}`。并行查询 AnySearch 和 Tavily（每次各一次，至少配置一种），按帖子 ID 去重，只保留 X / Twitter 状态页。可选 `handles` 限制最多 10 位作者，`days` 按帖子 ID 时间筛选最近 1–3650 天。通过 X oEmbed 核对作者和帖子 ID，取嵌入摘要；无法核验时丢弃。结果可能包含回复、遗漏新帖或截断长文，不等同于完整时间线。

- `count`：1–10，默认 6
- `pages`：`forum` 翻页深度，1–10。工具声明默认 3，服务收到空值时按 4 处理，推荐显式填写。linux.do 每页会抓取 top 和 latest 两条时间线。

## 常见问题

<details>
<summary>手动启动后为什么没有搜索框？</summary>

这是通过标准输入输出通信的 MCP 服务。让客户端按上面的配置启动；若没看到工具，检查客户端能否找到 `node`，以及脚本是否为绝对路径。

</details>

<details>
<summary>没有密钥怎么试？</summary>

先指定 `github` 或 `wikipedia`。如果明确指定了需要密钥的来源，请为它配置密钥，或改用 `auto`。看到缓存标记代表本次复用了之前的结果。

</details>

<details>
<summary>搜索词会发给谁？</summary>

请求会发给所选的外部来源。自动模式失败后还可能继续请求其他服务；论坛聚合也可能访问多个站点。不要输入密钥、客户资料或内部网址。

</details>

## 反馈与贡献

[反馈问题](https://github.com/zxbdzh/unified-search-mcp/issues/new?template=bug_report.yml) · [提出建议](https://github.com/zxbdzh/unified-search-mcp/issues/new?template=feature_request.yml) · [贡献指南](CONTRIBUTING.md)

附上脱敏参数和结果首行即可，不要贴 `keys.json` 或代理凭据。

## 设计取舍

- **不用 LLM 生成搜索结果。** 模型返回的"看起来像搜索结果"的文本不能作为证据，宁可直接失败。
- **Bing 只作兜底**，走 HTML 解析，脆弱，随时可能因为页面改版失效。
- **垂直源优先**是刻意的：GitHub 的仓库搜索比通用搜索准确得多，论文走 arXiv/Crossref 也比网页搜索靠谱。

## 许可

[MITNC-1.0](LICENSE)
