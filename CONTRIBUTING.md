# 参与 unified-search-mcp

[README.md](README.md) · [Pull Requests](https://github.com/zxbdzh/unified-search-mcp/pulls)

从 `master` 建分支。服务入口和工具声明都在 [src/index.mjs](src/index.mjs)。使用 Node.js 20 或更高版本。

1. 先运行 `node --check src/index.mjs`，再按[客户端配置](README.md#mcp-配置)指向当前分支，确认能列出 `web_search`。
2. 路由改动请给出三种情况：自动选择、显式指定、指定来源失败。注明预期通路、结果首行和是否命中缓存。新增参数同时检查工具声明、运行时默认值与 README。
3. 优先用公开关键词和模拟响应；不要依赖付费服务，也不要附带用户密钥、私有搜索词或代理地址。PR 中列出已验证的来源和未覆盖的网络环境。
