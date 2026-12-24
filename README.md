# unified-search-mcp

多源搜索 MCP server。一个 `web_search` 工具，按质量优先级串起 8 个搜索源，普通查询自动降级，垂直查询自动路由。

给 Claude Code、Codex、DSH、Pi 这类支持 MCP 的 agent 用。

## 特性

- **普通查询**：`Exa → Tavily → Anysearch → Bing`，逐个尝试，失败才降级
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
- **5 分钟结果缓存**，按 `source::query::count` 去重
- **代理自动降级**：直连失败后走 `HTTPS_PROXY`，走系统 `curl`

## 安装

```bash
npm install -g unified-search-mcp
```

或从源码：

```bash
git clone https://github.com/zxbdzh/unified-search-mcp.git
cd unified-search-mcp
node src/index.mjs   # 直接可跑，无第三方依赖
```

无 runtime 依赖，只用 Node 内置模块。

## 密钥

三把 key 都是可选的：没有的源会被跳过，不影响其他源工作。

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

```json
{
  "mcpServers": {
    "unified-search": {
      "command": "npx",
      "args": ["-y", "unified-search-mcp"],
      "env": {
        "EXA_KEY": "...",
        "TAVILY_KEY": "..."
      }
    }
  }
}
```

## 代理

只有在直连失败时才会尝试代理，读标准环境变量：

```bash
export HTTPS_PROXY=http://127.0.0.1:7890
```

不设代理也能用，只是做不到直连的源会失败。

论坛源（V2EX / linux.do / NodeSeek）在直连失败后还会兜底尝试 `http://127.0.0.1:7890`，因为 Node 的 fetch 拿不到系统代理。Windows 10+ / macOS / 主流 Linux 都自带 `curl`。

## 工具参数

```json
{
  "query": "搜索内容",
  "source": "auto",
  "count": 6
}
```

- `source`：`auto`（默认）、`web`，或指定单一来源 `exa` / `tavily` / `anysearch` / `bing` / `github` / `wikipedia` / `arxiv` / `crossref` / `forum` / `sov2ex`
- 指定 `source` 时只调用该源，静默降级关闭，失败直接报错
- `count`：1–10，默认 6
- `pages`：论坛翻页深度 1–10，默认 4（仅 `forum` 生效；linux.do 每页会抓 top+latest 两条时间线）

## 设计取舍

- **不用 LLM 生成搜索结果。** 模型返回的"看起来像搜索结果"的文本不能作为证据，宁可直接失败。
- **Bing 只作兜底**，走 HTML 解析，脆弱，随时可能因为页面改版失效。
- **垂直源优先**是刻意的：GitHub 的仓库搜索比通用搜索准确得多，论文走 arXiv/Crossref 也比网页搜索靠谱。

## License

MITNC-1.0
