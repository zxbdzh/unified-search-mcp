import test from 'node:test';
test('X: restrict by author/time, reject repost sites and deduplicate by ID',async()=>{
  const {filterPosts}=await import('../src/x.mjs');
  const url='https://x.com/thsottiaux/status/2134162240869916889';
  const items=[url+'?lang=en',url.replace('x.com','twitter.com'),url.replace('x.com','x.com.example'),url.replace('thsottiaux','dotey').replace('6889','6890'),'https://x.com/thsottiaux','https://x.com/thsottiaux/status/1886192184808149383'].map(url=>({url}));
  const posts=filterPosts(items,['@THSOTTIAUX'],7,Date.parse('2026-12-25T01:00Z'));
  assert.deepEqual(posts.map(p=>p.url),[url]);
  assert.match(posts[0].title,/2026-12-19/);
});
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
test('merge AnySearch result fields with Tavily, expose partial failure',async()=>{
  const {searchX}=await import('../src/x.mjs');
  const url='https://x.com/dotey/status/2094243627123744937';
  const any=async()=>({text:`### 1. Vibe Coding\n- **URL**: ${url}\n- snippet`,via:'anysearch'});
  const failed=async()=>{throw Error('unavailable')};
  const res=await searchX('模块',5,{handles:['dotey']},any,failed,async url=>({url,author_url:'https://x.com/dotey'}));
  assert.equal(res.items[0].url,url);
  assert.match(res.via,/anysearch/);
  assert.match(res.errors.join(),/tavily/);
  await assert.rejects(searchX('模块',5,{handles:['other']},any,failed),/无匹配/);
});
test('short windows request fresh candidates from providers before local filtering',async()=>{
  const {searchX}=await import('../src/x.mjs');
  const queries=[];
  const provider=async q=>{queries.push(q);return {items:[],text:''}};
  await assert.rejects(searchX('coding agents',5,{handles:['a','b'],days:7},provider,provider),/无匹配/);
  assert.equal(queries.length,2);
  for(const q of queries) assert.match(q,/site:x.com\/a\/status OR site:x.com\/b\/status\) coding agents after:\d{4}-\d{2}-\d{2}/);
});
test('reject mismatched authors and unverified posts, use embed text',async()=>{
  const {verifyPosts}=await import('../src/x.mjs');
  const base='https://x.com/thsottiaux/status/';
  const items=[{url:base+'2135558737138205067'}, {url:base+'2134162240869916889'}, {url:base+'2134413765903069224'}];
  const results=await verifyPosts(items,3,async url=>{
    if(url===items[2].url) throw Error('timeout');
    return {url,author_url:url===items[0].url?'https://x.com/rajanagarwal':'https://x.com/thsottiaux',html:'<blockquote><p>OK fine.</p></blockquote>'};
  });
  assert.deepEqual(results.map(x=>x.url),[items[1].url]);
  assert.equal(results[0].description,'OK fine.');
});
function rpc(method,args) {
  const input = JSON.stringify({jsonrpc:'2.0',id:1,method,params:{name:'web_search',arguments:args}})+'\n';
  return JSON.parse(execFileSync(process.execPath,['src/index.mjs'],{input,encoding:'utf8',stdio:['pipe','pipe','ignore']})).result;
}
test('MCP advertises x and validates filters before network',()=>{
  const props=rpc('tools/list').tools[0].inputSchema.properties;
  assert.ok(props.source.enum.includes('x'));
  for (const [key,value] of [['days',0],['handles',['a/b']],['handles','ab']]) {
    const result=rpc('tools/call',{query:'test',source:'x',[key]:value});
    assert.equal(result.isError,true);
    assert.match(result.content[0].text,new RegExp(key));
  }
});
