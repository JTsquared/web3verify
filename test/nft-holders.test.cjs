const test=require('node:test');const assert=require('node:assert/strict');
const {HolderLists}=require('../src/nft-holders');
const contract='0x'+'a'.repeat(40),owner=i=>'0x'+i.toString(16).padStart(40,'0');
const row=i=>({chainId:'43114',address:owner(i),balance:'1'});
const immediate={run:task=>task()};const response=body=>({ok:true,json:async()=>body});
test('all pages are read and validated before the holder set is cached',async()=>{
 const urls=[];const lists=new HolderLists({queue:immediate,fetch:async url=>{
  urls.push(String(url));return response({items:urls.length===1?Array.from({length:100},(_,i)=>row(i+1)):[row(101),row(102)],count:102,countType:'exact',link:urls.length===1?{nextToken:'page2'}:{}});
 }});
 const [a,b]=await Promise.all([lists.get(contract),lists.get(contract)]);assert.equal(a.size,102);assert.equal(a,b);assert.equal(urls.length,2);
 assert.equal(new URL(urls[1]).searchParams.get('next'),'page2');assert.equal((await lists.get(contract)).size,102);assert.equal(urls.length,2);
});
test('partial, empty, approximate, duplicated and malformed holder lists are never treated as complete',async()=>{
 for(const body of [
  {items:[row(1)],count:2,countType:'exact',link:{}},
  {items:[],count:0,countType:'exact',link:{}},
  {items:[row(1)],count:1,countType:'approx',link:{}},
  {items:[row(1),row(1)],count:2,countType:'exact',link:{}},
  {items:[{...row(1),chainId:'1'}],count:1,countType:'exact',link:{}},
  {items:[row(1)],count:1,countType:'exact'},
 ]){
  let calls=0;const lists=new HolderLists({queue:immediate,fetch:async()=>{calls++;return response(body);}});
  await assert.rejects(lists.get(contract));await assert.rejects(lists.get(contract));assert.equal(calls,1,'failed indexer must not retry once for every wallet');
 }
});
test('repeated pagination and failed second pages fail closed',async()=>{
 let calls=0;const lists=new HolderLists({queue:immediate,fetch:async()=>{calls++;return response({items:[row(calls)],count:3,countType:'exact',link:{nextToken:'repeat'}});}});
 await assert.rejects(lists.get(contract));assert.equal(calls,2);
 const failed=new HolderLists({queue:immediate,fetch:async url=>url.searchParams.has('next')?{ok:false,status:503}:response({items:[row(1)],count:2,countType:'exact',link:{nextToken:'2'}})});
 await assert.rejects(failed.get(contract));
});
test('advertised 102 holders followed by an empty second page is rejected',async()=>{
 let page=0;const lists=new HolderLists({queue:immediate,fetch:async()=>response({items:page++===0?Array.from({length:100},(_,i)=>row(i+1)):[],count:102,countType:'exact',link:page===1?{nextToken:'next'}:{}})});
 await assert.rejects(lists.get(contract),/Missing holder page/);
});
