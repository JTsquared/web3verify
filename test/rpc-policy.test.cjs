const test=require('node:test');
const assert=require('node:assert/strict');
const {ReadCache,RequestQueue,withVerificationBatch}=require('../src/rpc-policy');
test('balance reads share in-flight work, expire, refresh explicitly, and never save failures',async()=>{
 let now=0,calls=0;const cache=new ReadCache({ttl:100,now:()=>now});
 const read=()=>cache.read('wallet',async()=>++calls);
 assert.deepEqual(await Promise.all([read(),read(),read()]),[1,1,1]);assert.equal(await read(),1);
 assert.equal(await cache.read('wallet',()=>++calls,{fresh:true}),2);
 now=101;assert.equal(await read(),3);
 let tries=0;await assert.rejects(cache.read('failed',()=>{tries++;throw Error('RPC down');}));
 assert.equal(await cache.read('failed',()=>{tries++;return 9;}),9);assert.equal(tries,2);
});
test('a daily batch reuses balances after global TTL expiry, without leaking across runs',async()=>{
 let now=0,calls=0;const cache=new ReadCache({ttl:100,now:()=>now});
 await withVerificationBatch(async()=>{
  assert.equal(await cache.read('a',()=>++calls),1);now=1000;
  assert.equal(await cache.read('a',()=>++calls),1);
 });
 assert.equal(await cache.read('a',()=>++calls),2);
});
test('one queue spaces concurrent requests and applies bounded retries plus shared cooldown',async()=>{
 let now=0;const times=[];const queue=new RequestQueue({now:()=>now,wait:async ms=>{now+=ms;},interval:1000});
 await Promise.all([0,1,2].map(()=>queue.run(()=>times.push(now))));assert.deepEqual(times,[0,1000,2000]);
 let calls=0;const limited=Object.assign(new Error('Too Many Requests'),{status:429});
 await assert.rejects(queue.run(()=>{calls++;throw limited;}));assert.equal(calls,3);
 await assert.rejects(queue.run(()=>{calls++;}));assert.equal(calls,3,'cooldown must block all callers');
 now+=60000;await queue.run(()=>calls++);assert.equal(calls,4);
});
test('long Retry-After does not hammer the provider or wait inside every wallet check',async()=>{
 let now=0,calls=0;const queue=new RequestQueue({now:()=>now,wait:async ms=>{now+=ms;}});
 await assert.rejects(queue.run(()=>{calls++;throw Object.assign(Error('429'),{status:429,retryAfter:'120'});}));
 assert.equal(calls,1);assert.equal(queue.blockedUntil,120000);
 now=61000;await assert.rejects(queue.run(()=>calls++));assert.equal(calls,1);
});
