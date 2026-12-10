#!/usr/bin/env node
/**
 * unified-search.mjs — MCP stdio server
 *
 * 搜索策略：
 * 1. 论文 / GitHub / Wikipedia 走对应的免费垂直 API；
 * 2. 普通查询优先 Exa，失败再 Anysearch，最后 Bing HTML；
 * 3. 不再使用 Grok：模型返回“看起来像搜索结果”的文本不能作为搜索证据。
 *
 * 密钥：环境变量优先，其次 ~/.config/unified-search/keys.json：
 *   EXA_KEY、ANYSEARCH_KEY
 */
if (typeof process.loadEnvFile==='function') { /* 不额外读取 .env，密钥仍从私有文件加载。 */ }
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function loadKeys() {
  const env = { exa: process.env.EXA_KEY || "", anysearch: process.env.ANYSEARCH_KEY || "", tavily: process.env.TAVILY_KEY || "" };
  try {
    const j = JSON.parse(readFileSync(join(homedir(), ".config", "unified-search", "keys.json"), "utf8"));
    return { exa: env.exa || j.exa || "", anysearch: env.anysearch || j.anysearch || "", tavily: env.tavily || j.tavily || "" };
  } catch { return env; }
}

const KEYS = loadKeys();
const EXA_KEY = KEYS.exa;
const ANY_KEY = KEYS.anysearch;
const TAVILY_KEY = KEYS.tavily;
const CACHE_TTL = 5 * 60 * 1000;
const cache = new Map();
const TIMEOUT = 30000;
const ANY_TIMEOUT = 45000;

/**
 * 带自动降级的 fetch：先直连；连不上再走本机代理重试一次。
 * 不引入 undici 依赖，依靠 Node 内置的 NODE_USE_ENV_PROXY。
 * 代理地址可被 HTTPS_PROXY 覆盖；探测失败就把原始错误抛出去，不静默吞。
 */
const DIRECT_CACHE = new Map();

function proxyCandidates() {
  return [...new Set([process.env.HTTPS_PROXY, process.env.https_proxy].filter(Boolean))];
}

/**
 * 用系统 curl 走代理取数据，返回 {ok,status,text}。
 * 这是本机唯一能可靠穿代理的通道：Node 的 NODE_USE_ENV_PROXY 只在进程启动时读取，
 * 运行期改 process.env 对已初始化的 fetch 无效（实测直连与"代理"都超时）。
 */
function curlGet(url, proxy) {
  return new Promise((resolve, reject) => {
    execFile("curl", ["-sL", "--max-time", "30", "-x", proxy, url], { maxBuffer: 20 * 1024 * 1024 },
      (err, stdout) => err ? reject(err) : resolve({ ok: true, status: 200, text: () => stdout, json: async () => JSON.parse(stdout) }));
  });
}

async function fetchSmart(url, opts = {}) {
  let host = url; try { host = new URL(url).host; } catch {}
  const cached = DIRECT_CACHE.get(host);
  if (cached?.mode === "direct") return fetch(url, opts);
  if (cached?.mode === "curl") return curlGet(url, cached.proxy);
  try {
    const r = await fetch(url, opts);
    DIRECT_CACHE.set(host, { mode: "direct" });
    return r;
  } catch (err) {
    for (const proxy of proxyCandidates()) {
      try {
        const r = await curlGet(url, proxy);
        DIRECT_CACHE.set(host, { mode: "curl", proxy });
        return r;
      } catch { /* 换下一个代理候选 */ }
    }
    throw err;
  }
}

function log(...args) { console.error("[unified-search]", ...args); }
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c])); }
function textOfHtml(s) { return s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim(); }
/** 把摘要里的 Markdown 噪音清掉，尽量在不截断句意的地方收尾。 */
function cleanSnippet(raw, limit = 200) {
  let t = String(raw || "")
    .replace(/\r?\n+/g, " ")
    .replace(/[#*_`>]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s*\.\.\.\s*/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (t.length <= limit) return t;
  const cut = t.slice(0, limit);
  const stop = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf(". "), cut.lastIndexOf("；"), cut.lastIndexOf("; "), cut.lastIndexOf("！"), cut.lastIndexOf("! "));
  return (stop > limit * 0.5 ? cut.slice(0, stop + 1) : cut.trimEnd()) + "…";
}

function resultText(title, url, desc = "") {
  const snippet = cleanSnippet(desc);
  return snippet ? `${title}\n${url}\n${snippet}` : `${title}\n${url}`;
}

function normalizeResults(items) {
  const seen = new Set();
  return items
    .filter(x => x?.url && /^https?:\/\//i.test(x.url))
    .filter(x => {
      const key = x.url.replace(/[?#].*$/, "");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((x, i) => `${i + 1}. ${resultText(x.title || x.url, x.url, x.description || x.snippet || "")}`)
    .join("\n\n");
}

async function exaSearch(query, count) {
  if (!EXA_KEY) throw new Error("EXA_KEY 未配置");
  const started = Date.now();
  const r = await fetchSmart("https://api.exa.ai/search", {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": EXA_KEY },
    body: JSON.stringify({ query, numResults: Math.min(Math.max(count, 1), 10), type: "auto", contents: { highlights: { numSentences: 2 } } }),
    signal: AbortSignal.timeout(TIMEOUT)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 180)}`);
  const j = await r.json();
  const items = (j.results || []).map(x => ({ title: x.title, url: x.url, description: (x.highlights?.[0] || x.text || "").trim() }));
  if (!items.length) throw new Error("返回空结果");
  return { text: normalizeResults(items), via: "exa", ms: Date.now() - started };
}

async function anySearch(query, count) {
  if (!ANY_KEY) throw new Error("ANYSEARCH_KEY 未配置");
  const started = Date.now();
  const r = await fetchSmart("https://api.anysearch.com/mcp", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ANY_KEY}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name: "search", arguments: { query, max_results: Math.min(Math.max(count, 1), 10) } } }),
    signal: AbortSignal.timeout(ANY_TIMEOUT)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`${j.error.code}: ${j.error.message}`);
  const text = (j.result?.content || []).map(c => c.text || "").join("\n").trim();
  if (!text) throw new Error("返回空内容");
  return { text, via: "anysearch", ms: Date.now() - started };
}

function bingTarget(raw) {
 try {
 const u=new URL(raw.replace(/&amp;/g,'&'));
 if (u.hostname.endsWith('bing.com') && u.pathname.startsWith('/ck/')) {
 const v=u.searchParams.get('u')||'';
 const dest=v.startsWith('a1')?Buffer.from(v.slice(2),'base64url').toString():v;
 return /^https?:\/\//.test(dest)?dest:'';
 }
 return u.href;
 } catch {return '';}
}
async function tavilySearch(query, count) {
  if (!TAVILY_KEY) throw new Error("TAVILY_KEY 未配置");
  const started = Date.now();
  const r = await fetchSmart("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TAVILY_KEY}` },
    body: JSON.stringify({ query, max_results: Math.min(Math.max(count,1),10), search_depth: "basic", include_answer: false }),
    signal: AbortSignal.timeout(TIMEOUT)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0,180)}`);
  const j = await r.json();
  const items = (j.results || []).map(x => ({ title: x.title, url: x.url, description: x.content || "" }));
  if (!items.length) throw new Error("返回空结果");
  return { text: normalizeResults(items), via: "tavily", ms: Date.now() - started };
}

async function bingSearch(query, count) {
  const started = Date.now();
  const r = await fetchSmart(`https://www.bing.com/search?q=${encodeURIComponent(query)}`, { headers: { "user-agent": "Mozilla/5.0 unified-search" }, signal: AbortSignal.timeout(TIMEOUT) });
  const html = await r.text();
  if (!r.ok || !/<li class="b_algo"/.test(html)) throw new Error(`HTTP ${r.status} 或无结果`);
  const items = [...html.matchAll(/<li class="b_algo"[\s\S]*?<h2[^>]*><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/g)]
    .slice(0, count).map(([, url, title, desc]) => ({ title: textOfHtml(title), url: bingTarget(url), description: textOfHtml(desc) }));
  if (!items.length) throw new Error("解析不到结果");
  return { text: normalizeResults(items), via: "bing", ms: Date.now() - started };
}

async function githubSearch(query, count) {
  const started = Date.now();
  const NOISE = /^(github|repo|repositories|repository|仓库|开源|开源项目|源码|代码库)$/i;
  const tokens = query.split(/\s+/).map(t => t.trim()).filter(t => t && !NOISE.test(t));
  const perPage = Math.min(count, 10);

  // GitHub 的 q 是 AND 语义：多词全叠会掉到 0 条。先试全部词，0 条再用最长的词重试。
  const attempts = [];
  if (tokens.length > 1) attempts.push(tokens.join(" "));
  if (tokens.length) attempts.push([...tokens].sort((a, b) => b.length - a.length)[0]);
  if (!attempts.length) attempts.push(query.trim());

  for (const term of attempts) {
    const q = encodeURIComponent(term).replace(/%20/g, "+");
    const r = await fetchSmart(`https://api.github.com/search/repositories?q=${q}&per_page=${perPage}`, {
      headers: { "user-agent": "unified-search", accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(TIMEOUT)
    });
    if (!r.ok) {
      // 403/429 是匿名搜索限流（10 次/分钟），换下一源更合适
      throw new Error(`HTTP ${r.status}${r.status === 403 || r.status === 429 ? " 匿名限流" : ""}`);
    }
    const j = r.json ? await r.json() : JSON.parse(r.text());
    const items = (j.items || []).map(x => ({
      title: `${x.full_name} (${x.stargazers_count} stars)`,
      url: x.html_url,
      description: x.description || ""
    }));
    if (items.length) {
      return { text: normalizeResults(items), via: "github", ms: Date.now() - started };
    }
  }
  throw new Error("GitHub 无匹配仓库");
}

async function wikipediaSearch(query, count) {
  const started = Date.now();
  const r = await fetchSmart(`https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=${Math.min(count, 10)}`, { headers: { "user-agent": "unified-search" }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  const items = (j.query?.search || []).map(x => ({ title: x.title, url: `https://zh.wikipedia.org/wiki/${encodeURIComponent(x.title.replace(/ /g, "_"))}`, description: textOfHtml(x.snippet || "") }));
  if (!items.length) throw new Error("Wikipedia 返回空结果");
  return { text: normalizeResults(items), via: "wikipedia", ms: Date.now() - started };
}

async function crossrefSearch(query, count) {
  const started = Date.now();
  const r = await fetchSmart(`https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${Math.min(count, 10)}`, { headers: { "user-agent": "unified-search/2.0" }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  const items = (j.message?.items || [])
    .filter(x => (x.title || []).length && x.DOI)
    .map(x => ({
      title: (x.title || [x.DOI])[0],
      url: x.URL || `https://doi.org/${x.DOI}`,
      description: `${x["container-title"]?.[0] || ""} ${x.created?.["date-parts"]?.[0]?.[0] || ""}`.trim(),
      _caption: /^(Figure|Table|Scheme|Chart)\s*\d/i.test((x.title || [""])[0] || "")
    }))
    .sort((a, b) => Number(a._caption) - Number(b._caption))
    .map(({ _caption, ...rest }) => rest);
  if (!items.length) throw new Error("Crossref 返回空结果");
  return { text: normalizeResults(items), via: "crossref", ms: Date.now() - started };
}

async function arxivSearch(query, count) {
  const started = Date.now();
  const r = await fetchSmart(`https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=${Math.min(count, 10)}`, { headers: { "user-agent": "unified-search" }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const xml = await r.text();
  const items = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0,count).map(([,entry])=>{
 const tag=(name)=>(entry.match(new RegExp('<'+name+'[^>]*>([\\s\\S]*?)</'+name+'>'))||[])[1]||'';
 return {title:textOfHtml(tag('title')).replace(/\s+/g,' '),url:tag('id'),description:textOfHtml(tag('summary')).replace(/\s+/g,' ').slice(0,500)};
 });
  if (!items.length) throw new Error("arXiv 返回空结果");
  return { text: normalizeResults(items), via: "arxiv", ms: Date.now() - started };
}

function classify(query) {
  if (/(github|仓库|repo|开源项目|源码|代码库)/i.test(query)) return "github";
  if (/(wikipedia|维基百科)/i.test(query)) return "wikipedia";
  if (/(arxiv|论文|paper|doi|research|学术|文献)/i.test(query)) return "papers";
  return "web";
}

async function webSearch(args = {}) {
  const query = String(args.query || "").trim();
  if (!query) throw new Error("缺少 query 参数");
  const count = args.count===undefined?6:Number(args.count);
  if(!Number.isInteger(count)||count<1||count>10) throw new Error('count 必须为 1–10 整数');
  const source=args.source||'auto';
  const sources={exa:exaSearch,tavily:tavilySearch,anysearch:anySearch,bing:bingSearch,github:githubSearch,wikipedia:wikipediaSearch,arxiv:arxivSearch,crossref:crossrefSearch};
  if(source!=='auto' && source!=='web' && !sources[source]) throw new Error('未知搜索源');
  const key = `${source}::${query}::${count}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL) return { ...hit.value, cached: true };
  const errors = [];
  const kind = source==='web'?'web':classify(query);
  const plans = sources[source]?[sources[source]]:kind === "github" ? [githubSearch, anySearch, exaSearch, bingSearch]
    : kind === "wikipedia" ? [wikipediaSearch, anySearch, exaSearch, bingSearch]
    : kind === "papers" ? [arxivSearch, crossrefSearch, exaSearch, tavilySearch, anySearch, bingSearch]
    : [exaSearch, anySearch, bingSearch];
  let value;
  for (const fn of plans) {
    try { value = await fn(query, count); break; }
    catch (e) { errors.push(`${fn.name.replace("Search", "")}: ${e.message}`); log(`${fn.name} failed`, e.message); }
  }
  if (!value) throw new Error(errors.join(" | "));
  const result = { ...value, query, errors, kind };
  cache.set(key, { value: result, ts: Date.now() });
  return result;
}

const send = obj => process.stdout.write(JSON.stringify(obj) + "\n");
const TOOLS = [{ name: "web_search", description: "多源联网搜索：普通查询 Exa→Tavily→Anysearch→Bing；GitHub、Wikipedia、论文自动走专门免费源。结果首行标注实际通路。", inputSchema: { type: "object", properties: { query: { type: "string" }, source: {type:"string",enum:["auto","web","exa","tavily","anysearch","bing","github","wikipedia","arxiv","crossref"],description:"默认 auto；指定来源时仅调用该源，不静默降级。垂直搜索请提供干净关键词。"}, count: { type: "integer", minimum: 1, maximum: 10, default: 6 } }, required: ["query"] } }];
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async line => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "unified-search", version: "2.1.0" }, instructions: "多源搜索：普通查询 Exa→Tavily→Anysearch→Bing；垂直查询自动路由 GitHub、Wikipedia、arXiv、Crossref。" } });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  if (method === "tools/call") {
    if(params?.name!=='web_search') return send({jsonrpc:'2.0',id,error:{code:-32602,message:'Unknown tool'}});
    try { const r = await webSearch(params?.arguments || {}); const h = `[via ${r.via}${r.errors?.length ? ` · fallback: ${r.errors.join(" | ")}` : ""} · ${r.ms}ms${r.cached ? " · cached" : ""}]`; return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${h}\n\n${r.text}` }] } }); }
    catch (e) { return send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `搜索失败：${e.message}` }] } }); }
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method: ${method}` } });
});

log(`启动完成 · exa=${EXA_KEY ? "已配置" : "缺失"} · tavily=${TAVILY_KEY ? "已配置" : "缺失"} · anysearch=${ANY_KEY ? "已配置" : "缺失"}`);
