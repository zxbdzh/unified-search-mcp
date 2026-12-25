// 搜索引擎常忽略 site: 或返回转载页，只接受结果 URL 中的 X 状态页。
export function filterPosts(items, handles = [], days, now = Date.now()) {
  const allowed = new Set(handles.map(h => h.replace(/^@/, '').toLowerCase()));
  const seen = new Set(), posts = [];
  for (const item of items) {
    const match = /^https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/([a-z0-9_]{1,15})\/status\/(\d{15,20})\/?(?:[?#].*)?$/i.exec(item.url);
    if (!match) continue;
    const [, handle, id] = match;
    if (seen.has(id) || (allowed.size && !allowed.has(handle.toLowerCase()))) continue;
    // Snowflake 的高位是毫秒时间；这能排除过期链接，但不能证明帖子仍可访问。
    const ts = Number((BigInt(id) >> 22n) + 1288834974657n);
    if (ts > now || (days && ts < now - days * 86400000)) continue;
    seen.add(id);
    posts.push({via:item.via, url:`https://x.com/${handle}/status/${id}`, title:`@${handle} · ${new Date(ts).toISOString()} · ${item.via || 'X'}`,description:item.description || item.title});
  }
  return posts;
}

// X 会按 ID 重定向错误用户名，不能把搜索引擎给的 URL 当作作者证明。
export async function verifyPosts(items, count, load) {
  const verified = [];
  for (let i = 0; i < items.length && verified.length < count; i += 4) {
    const batch = await Promise.allSettled(items.slice(i, i+4).map(async item => {
      const embed = await load(item.url);
      const canonical = url => String(url).replace('https://twitter.com/', 'https://x.com/').toLowerCase();
      if (canonical(embed.url) !== canonical(item.url) || canonical(embed.author_url) !== canonical(item.url.split('/status/')[0])) return;
      const body = embed.html?.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1];
      return {...item, description:body?.replace(/<br\s*\/?>/gi,' ').replace(/<[^>]*>/g,'') || '（无文本摘要）'};
    }));
    for (const row of batch) if (row.status === 'fulfilled' && row.value) verified.push(row.value);
  }
  return verified.slice(0,count);
}

function anyItems(text) {
  return Array.from(text.matchAll(/^###\s+\d+\.\s*([^\r\n]*)\r?\n- \*\*URL\*\*:\s*(https?:\/\/\S+)(?:\r?\n- ([^\r\n]+))?/gm),
    ([, title, url, description]) => ({url, title, description, via:'anysearch'}));
}

export async function searchX(query, count, {handles = [], days}, any, tavily, load) {
  const start = Date.now();
  const sites = handles.map(h => `site:x.com/${h.replace(/^@/, '')}/status`);
  const scope = sites.length > 1 ? `(${sites.join(' OR ')})` : sites[0] || 'site:x.com';
  // 短时间窗先提示引擎召回新帖，最终仍按 ID 时间过滤。
  const after = days && days <= 30 ? ' after:' + new Date(start - days * 86400000).toISOString().slice(0,10) : '';
  const q = `${scope} ${query}${after}`;
  const [a, t] = await Promise.allSettled([any(q, 10), tavily(q, 10)]);
  const errors = [], pool = [];
  if (a.status === 'fulfilled') {
    const rows = anyItems(a.value.text);
    if (!rows.length) errors.push('anysearch: 无可解析结果');
    pool.push(...rows);
  } else errors.push('anysearch: 请求失败');
  if (t.status === 'fulfilled') pool.push(...t.value.items.map(row => ({...row, via:'tavily'})));
  else errors.push('tavily: 请求失败');
  const candidates = filterPosts(pool, handles, days);
  const items = await verifyPosts(candidates, count, load);
  if (candidates.length && !items.length) throw new Error('X 候选帖均未通过嵌入接口核验（作者不符或无法访问）');
  if (!items.length) throw new Error(['无匹配的 X 原帖链接', ...errors].join(' | '));
  const via = 'x/' + [...new Set(items.map(x => x.via))].join('+');
  return {items, via, ms:Date.now()-start, errors};
}
