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
import { searchX } from "./x.mjs";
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
function curlGet(url, proxy, seconds = 30) {
  return new Promise((resolve, reject) => {
    execFile("curl", ["-sL", "--max-time", String(seconds), "-x", proxy, url], { maxBuffer: 20 * 1024 * 1024 },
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
  return { items, text: normalizeResults(items), via: "tavily", ms: Date.now() - started };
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

/* ================= 论坛垂直搜索：V2EX / linux.do / NodeSeek（全程免登录） ================= */
const UA_BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const FORUM_HOST = { v2ex: "v2ex.com", linuxdo: "linux.do", nodeseek: "nodeseek.com" };
const FORUM_HINTS = [{ key: "v2ex", re: /v2ex/i }, { key: "linuxdo", re: /linux\.?do/i }, { key: "nodeseek", re: /nodeseek/i }];

/** 论坛站的直连常被 Cloudflare 拦，失败后逐个代理重试（含本机 7890 兜底）。 */
async function forumFetch(url, timeout = 30000) {
  // 不用 fetchSmart：它的 curl 兜底不带 -A/--compressed，会拿到压缩后的乱码当成功。
  try {
    const r = await fetch(url, { headers: { "user-agent": UA_BROWSER, "accept-language": "zh-CN,zh;q=0.9" }, signal: AbortSignal.timeout(timeout) });
    const t = await r.text();
    if (r.ok && t.length > 800 && /post-title|topic_list|"hits"/.test(t)) return t;
    throw new Error(`直连 HTTP ${r.status} 或返回被拦页面`);
  } catch (err) {
    for (const proxy of [...new Set([...proxyCandidates(), "http://127.0.0.1:7890"])]) {
      try { return await curlText(url, proxy); } catch { /* 换下一个代理 */ }
    }
    throw err;
  }
}

/** 去掉站名/site: 提示词，只留真正关键词。 */
function forumCleanQuery(query) {
  return String(query || "")
    .replace(/site:\s*(www\.)?(v2ex\.com|linux\.do|nodeseek\.com)/gi, " ")
    .replace(/\b(v2ex|linux\.?do|nodeseek)\b/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function forumTargets(query) {
  const hit = FORUM_HINTS.filter(h => h.re.test(query)).map(h => h.key);
  return hit.length ? hit : Object.keys(FORUM_HOST);
}

/** 多词按 AND 匹配标题；全无命中时退化为命中数排序取前 N。 */
function pickByTokens(pool, kw, count) {
  const tokens = kw.toLowerCase().split(/\s+/).map(t => t.trim()).filter(t => t.length >= 2);
  if (!tokens.length) return pool.slice(0, count);
  const scored = pool.map(p => {
    const t = String(p.title || "").toLowerCase();
    return { ...p, _hit: tokens.filter(x => t.includes(x)).length };
  }).filter(p => p._hit > 0);
  const all = scored.filter(p => p._hit === tokens.length);
  const pick = all.length ? all : scored.sort((a, b) => b._hit - a._hit);
  return pick.slice(0, count).map(({ _hit, ...rest }) => rest);
}

/** 走系统 curl（自动解压），Node fetch 被 Cloudflare 拦时用。 */
function curlText(url, proxy) {
  return new Promise((resolve, reject) => {
    execFile("curl", ["-sL", "--compressed", "--max-time", "30", "-A", UA_BROWSER, "-H", "accept-language: zh-CN,zh;q=0.9", "-x", proxy, url], { maxBuffer: 30 * 1024 * 1024 },
      (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}

/**
 * 论坛翻页缓存：linux.do 每页要走 r.jina.ai，重复查询能直接从内存拿。
 * TTL 5 分钟；同 URL 并发请求合并成一次，避免三个目标同时打同一页。
 */
const PAGE_TTL = 5 * 60 * 1000;
const pageCache = new Map();
const pageInflight = new Map();

function cachedForumFetch(url, ttl = PAGE_TTL) {
  const hit = pageCache.get(url);
  if (hit && Date.now() - hit.ts < ttl) return Promise.resolve(hit.text);
  const running = pageInflight.get(url);
  if (running) return running;
  const p = forumFetch(url).then(text => {
    pageCache.set(url, { ts: Date.now(), text });
    if (pageCache.size > 200) pageCache.delete(pageCache.keys().next().value);
    pageInflight.delete(url);
    return text;
  }, err => { pageInflight.delete(url); throw err; });
  pageInflight.set(url, p);
  return p;
}

/** V2EX：走 sov2ex 的 Elasticsearch 索引，标题+正文+附言+回复全命中。 */
async function sov2exSearch(query, count) {
  const started = Date.now();
  const kw = forumCleanQuery(query) || String(query || "").trim();
  if (!kw) throw new Error("缺少关键词");
  const url = `https://www.sov2ex.com/api/search?q=${encodeURIComponent(kw)}&size=${Math.min(count, 50)}&sort=sumup&order=0`;
  const text = await forumFetch(url);
  let j;
  try { j = JSON.parse(text.slice(text.indexOf("{"))); } catch { throw new Error("sov2ex 返回非 JSON（可能被限流）"); }
  const items = (j.hits || [])
    .map(h => ({
      title: h._source?.title || `V2EX #${h._id}`,
      url: `https://www.v2ex.com/t/${h._id}`,
      description: [
        String(h._source?.created || "").slice(0, 10),
        `${h._source?.replies ?? 0} 回复`,
        cleanSnippet(h._source?.content || "", 160),
      ].filter(Boolean).join(" · "),
    }))
    .filter(x => x.title && x.url);
  if (!items.length) throw new Error("sov2ex 无结果");
  return { text: normalizeResults(items), via: "sov2ex", ms: Date.now() - started, total: j.total };
}

/** linux.do：站内搜索锁登录，改用 Discourse 公开 JSON 翻页 + 本地关键词过滤（只匹配标题）。 */
async function linuxdoSearch(query, count, pages = 4) {
  const started = Date.now();
  const kw = forumCleanQuery(query) || String(query || "");
  if (!kw) throw new Error("缺少关键词");
  const pool = [];
  const seen = new Set();
  // 同时抓「最新」和「全站热门」两条时间线：只抓 latest 覆盖面太窄（每天几千帖，几页只够几小时）
  const urls = [];
  for (let p = 0; p < pages; p++) {
    urls.push(`https://r.jina.ai/https://linux.do/top.json?period=all&page=${p}`);
    urls.push(`https://r.jina.ai/https://linux.do/latest.json?page=${p}`);
  }
  const texts = await Promise.all(urls.map(u => cachedForumFetch(u).catch(e => { log("linux.do fetch failed", u, e.message); return ""; })));
  for (const t of texts) {
    if (!t) continue;
    let j;
    try { j = JSON.parse(t.slice(t.indexOf("{"))); } catch { continue; }
    for (const tp of j?.topic_list?.topics || []) {
      if (seen.has(tp.id)) continue;
      seen.add(tp.id);
      pool.push({
        title: String(tp.title || ""),
        url: `https://linux.do/t/topic/${tp.id}`,
        description: [String(tp.created_at || "").slice(0, 10), `${tp.reply_count ?? 0} 回复`, tp.category_id ? `分类 #${tp.category_id}` : "linux.do"].filter(Boolean).join(" · "),
      });
    }
  }
  const items = pickByTokens(pool, kw, count);
  if (!items.length) throw new Error(`linux.do 最近 ${pages} 页共 ${pool.length} 主题无标题匹配`);
  return { text: normalizeResults(items), via: "linux.do·latest", ms: Date.now() - started, scanned: pool.length };
}

/** NodeSeek：无公开搜索接口，抓列表页 ?page=N 后本地过滤（只匹配标题）。 */
async function nodeseekSearch(query, count, pages = 3) {
  const started = Date.now();
  const kw = forumCleanQuery(query) || String(query || "");
  if (!kw) throw new Error("缺少关键词");
  const pool = [];
  const seen = new Set();
  const re = /class="post-title"[\s\S]{0,200}?href="(\/post-\d+-\d+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (let p = 1; p <= pages; p++) {
    let html;
    try { html = await cachedForumFetch(`https://www.nodeseek.com/?page=${p}`); } catch (e) { log(`nodeseek page ${p} failed`, e.message); continue; }
    for (const m of html.matchAll(re)) {
      const url = m[1];
      const title = textOfHtml(m[2]);
      if (!title || title.length < 4 || seen.has(url)) continue;
      seen.add(url);
      pool.push({ title, url: `https://www.nodeseek.com${url}`, description: `列表第 ${p} 页 · 仅标题匹配` });
    }
  }
  const items = pickByTokens(pool, kw, count);
  if (!items.length) throw new Error(`NodeSeek 最近 ${pages} 页共 ${pool.length} 主题无标题匹配`);
  return { text: normalizeResults(items), via: "nodeseek·list", ms: Date.now() - started, scanned: pool.length };
}

/** 三家合并：按 query 里的站名分流，没写站名就三家一起搜。 */
async function forumSearch(query, count, opts = {}) {
  const started = Date.now();
  const targets = forumTargets(query);
  const pages = Math.min(Math.max(Number(opts.pages) || 4, 1), 10);
  const per = Math.max(Math.ceil(count / targets.length), 3);
  const settled = await Promise.all(targets.map(async key => {
    try {
      if (key === "v2ex") return { key, label: "V2EX · sov2ex 全文索引", ...(await sov2exSearch(query, per)) };
      if (key === "linuxdo") return { key, label: `linux.do · 匿名翻 ${pages} 页`, ...(await linuxdoSearch(query, per, pages)) };
      return { key, label: `NodeSeek · 列表翻 ${pages} 页`, ...(await nodeseekSearch(query, per, pages)) };
    } catch (e) {
      log(`forum ${key} failed`, e.message);
      return { key, label: key, error: e.message };
    }
  }));
  const ok = settled.filter(x => x.text);
  if (!ok.length) throw new Error(settled.map(x => `${x.label}: ${x.error}`).join(" | "));
  const text = ok.map(x => `【${x.label}】\n${x.text}`).join("\n\n");
  const failed = settled.filter(x => x.error);
  return {
    text,
    via: "forum",
    ms: Date.now() - started,
    errors: failed.map(x => `${x.label}: ${x.error}`),
    scanned: ok.reduce((n, x) => n + (x.scanned || 0), 0),
    total: ok.reduce((n, x) => n + (x.total || 0), 0) || undefined,
  };
}

function classify(query) {
  if (/(v2ex|linux\.?do|linuxdo|nodeseek|论坛|社区帖子)/i.test(query)) return "forum";
  if (/(github|仓库|repo|开源项目|源码|代码库)/i.test(query)) return "github";
  if (/(wikipedia|维基百科)/i.test(query)) return "wikipedia";
  if (/(arxiv|论文|paper|doi|research|学术|文献)/i.test(query)) return "papers";
  return "web";
}

async function xSearch(query, count, opts) {
  const load = async url => {
    const endpoint = 'https://publish.twitter.com/oembed?url=' + url.replace('https://x.com/', 'https://twitter.com/');
    const proxy = proxyCandidates()[0];
    const r = proxy ? await curlGet(endpoint, proxy, 6) : await fetch(endpoint, {signal:AbortSignal.timeout(6000)});
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const embed = await r.json();
    return embed;
  };
  const {items, ...result} = await searchX(query, count, opts, anySearch, tavilySearch, load);
  for (const item of items) item.description = textOfHtml(item.description);
  return {...result, text:normalizeResults(items)};
}

async function webSearch(args = {}) {
  const query = String(args.query || "").trim();
  if (!query) throw new Error("缺少 query 参数");
  const count = args.count===undefined?6:Number(args.count);
  if(!Number.isInteger(count)||count<1||count>10) throw new Error('count 必须为 1–10 整数');
  const source=args.source||'auto';
  const sources={x:xSearch,exa:exaSearch,tavily:tavilySearch,anysearch:anySearch,bing:bingSearch,github:githubSearch,wikipedia:wikipediaSearch,arxiv:arxivSearch,crossref:crossrefSearch,forum:forumSearch,sov2ex:sov2exSearch};
  if(source!=='auto' && source!=='web' && !Object.hasOwn(sources,source)) throw new Error('未知搜索源');
  if (source === 'x') {
    const {handles = [], days} = args;
    if (!Array.isArray(handles) || handles.length > 10 || !handles.every(h => typeof h === 'string' && /^@?[A-Za-z0-9_]{1,15}$/.test(h))) throw new Error('handles 需为最多 10 个 X 用户名');
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error('days 必须为 1–3650 整数');
  }
  const key = JSON.stringify([source,query,count,args.pages,args.handles,args.days]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL) return { ...hit.value, cached: true };
  const errors = [];
  const kind = source==='web'?'web':classify(query);
  const plans = sources[source]?[sources[source]]:kind === "forum" ? [forumSearch, exaSearch, bingSearch]
    : kind === "github" ? [githubSearch, anySearch, exaSearch, bingSearch]
    : kind === "wikipedia" ? [wikipediaSearch, anySearch, exaSearch, bingSearch]
    : kind === "papers" ? [arxivSearch, crossrefSearch, exaSearch, tavilySearch, anySearch, bingSearch]
    : [exaSearch, anySearch, bingSearch];
  let value;
  for (const fn of plans) {
    try { value = await fn(query, count, { pages: args.pages, handles: args.handles, days: args.days }); break; }
    catch (e) { errors.push(`${fn.name.replace("Search", "")}: ${e.message}`); log(`${fn.name} failed`, e.message); }
  }
  if (!value) throw new Error(errors.join(" | "));
  const result = { ...value, query, errors: [...errors, ...(Array.isArray(value.errors) ? value.errors : [])], kind };
  cache.set(key, { value: result, ts: Date.now() });
  return result;
}

const send = obj => process.stdout.write(JSON.stringify(obj) + "\n");
const TOOLS = [{ name: "web_search", description: "多源联网搜索：普通查询 Exa→Tavily→Anysearch→Bing；GitHub、Wikipedia、论文自动走专门免费源；V2EX / linux.do / NodeSeek 论坛查询免登录直搜（source=forum 或 sov2ex）。结果首行标注实际通路。", inputSchema: { type: "object", properties: { query: { type: "string" }, source: {type:"string",enum:["auto","web","exa","tavily","anysearch","bing","github","wikipedia","arxiv","crossref","forum","sov2ex","x"],description:"默认 auto；指定来源时仅调用该源，不静默降级。forum=三家论坛合并，sov2ex=仅 V2EX 全文。source=x 搜 X 原帖，可按 handles 和 days 筛选。"}, handles:{type:"array",items:{type:"string"},maxItems:10,description:"仅 X，作者用户名"}, days:{type:"integer",minimum:1,maximum:3650,description:"仅 X，最近 N 天"}, count: { type: "integer", minimum: 1, maximum: 10, default: 6 }, pages: { type: "integer", minimum: 1, maximum: 10, default: 3, description: "论坛翻页深度，仅 forum 源生效" } }, required: ["query"] } }];
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async line => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "unified-search", version: "2.2.0" }, instructions: "多源搜索：普通查询 Exa→Tavily→Anysearch→Bing；垂直查询自动路由 GitHub、Wikipedia、arXiv、Crossref；论坛（V2EX/linux.do/NodeSeek）免登录直搜。" } });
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
