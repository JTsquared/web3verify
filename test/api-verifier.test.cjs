const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const policy=require('../src/rpc-policy');
const contract='0x'+'a'.repeat(40),wallet='0x'+'1'.repeat(40);
const response=()=>({statusCode:200,headers:{},status(n){this.statusCode=n;return this;},set(k,v){this.headers[k]=v;},json(body){this.body=body;return this;}});
function api(){
 let calls=0,error=false;const module={exports:{}};
 const db={getAllBlazeRegistrations:async()=>[{blaze_username:'A',wallet_address:wallet,holds_nft:true,nft_count:3}]};
 class B{async checkERC721Balance(){calls++;if(error)throw Error('RPC failed');return {balance:'3'};}}
 vm.runInNewContext(fs.readFileSync(require.resolve('../src/blaze-api'),'utf8'),{module,Buffer,process:{env:{}},console:{error(){}},require:name=>{
  if(name==='./rpc-policy')return policy;if(name==='./database-mongo')return db;if(name==='./blockchain')return B;if(name==='crypto')return require('node:crypto');throw Error(name);
 }});
 return {...module.exports,calls:()=>calls,fail:()=>error=true};
}
test('custom holder results are cached/coalesced and public scans are rate-limited',async()=>{
 const a=api(),get=async()=>{const res=response();await a.getNftHolders({query:{contractAddress:contract},ip:'test'},res);return res;};
 const [x,y]=await Promise.all([get(),get()]);assert.equal(x.statusCode,200);assert.equal(y.body.holders[0].nftCount,3);assert.equal(a.calls(),1);
 for(let i=0;i<8;i++)assert.equal((await get()).statusCode,200);
 const limited=await get();assert.equal(limited.statusCode,429);assert.equal(limited.headers['Retry-After'],'60');assert.equal(a.calls(),1);
});
test('canonical Obeez badge lookups stay database-only and bypass scan rate limiting',async()=>{
 const a=api();for(let i=0;i<25;i++){const res=response();await a.getNftHolders({query:{contractAddress:'0x5e870b3d315f7a8d7089e8b829ed8c3d9cef06ef'},ip:'test'},res);assert.equal(res.statusCode,200);assert.equal(res.body.cached,true);}
 assert.equal(a.calls(),0);
});
test('failed holder scans return unknown rather than publishing partial holder lists',async()=>{
 const a=api();a.fail();const res=response();await a.getNftHolders({query:{contractAddress:contract},ip:'test'},res);
 assert.equal(res.statusCode,503);assert.equal(res.body.unknown,true);assert.equal(res.body.holders,undefined);
});
test('daily verification preserves saved NFT status on failure and avoids duplicate schedules',async()=>{
 const module={exports:{}},updates=[];let schedules=0,stops=0;
 const db={getAllUsers:async()=>[],getAllBlazeRegistrations:async()=>[{blaze_username:'A',wallet_address:wallet,holds_nft:true}],updateBlazeNftStatus:async(...args)=>updates.push(args)};
 vm.runInNewContext(fs.readFileSync(require.resolve('../src/verifier'),'utf8'),{module,process:{env:{}},setTimeout,clearTimeout,console:{log(){},error(){}},require:name=>{
  if(name==='node-cron')return {schedule(){schedules++;return {stop(){stops++;}};}};
  if(name==='./database-mongo')return db;if(name==='./blockchain')return class {};
  if(name==='./rpc-policy')return policy;
  if(name==='./blaze-api')return {getWalletObeezNftCount:async()=>{throw Error('RPC unavailable');}};
  throw Error(name);
 }});
 const verifier=new module.exports({},'rpc');verifier.sleep=async()=>{};
 verifier.start();verifier.start();assert.equal(schedules,1);
 await verifier.runVerification();assert.equal(updates.length,0);assert.equal(verifier.isRunning,false);
 verifier.stop();assert.equal(stops,1);verifier.start();assert.equal(schedules,2);verifier.stop();
});
test('Discord-only wallets still lose roles after successful zero checks; failures preserve roles',async()=>{
 const module={exports:{}},removed=[],checked=[];let fail=false;
 const db={getWallets:async()=>[{wallet_address:wallet}],logVerification:async()=>{}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../src/verifier'),'utf8'),{module,process:{env:{}},setTimeout,clearTimeout,console:{log(){},warn(){},error(){}},require:name=>{
  if(name==='node-cron')return {};if(name==='./database-mongo')return db;
  if(name==='./blockchain')return class {async verifyTokenRequirements(address){checked.push(address);if(fail)throw Error('429');return {hasBalance:false,balance:'0'};}};
  if(name==='./rpc-policy')return policy;throw Error(name);
 }});
 const verifier=new module.exports({},'rpc'),role={id:'holder'};
 const member={guild:{id:'guild',roles:{cache:new Map([['holder',role]])}},roles:{cache:new Set(['holder']),remove:async r=>removed.push(r)}};
 const user={discord_id:'discord-only',username:'Discord only'},config={role_id:'holder'};
 fail=true;const unknown=await verifier.checkAndUpdateRole(member,user,config);assert.equal(unknown.unknown,true);assert.equal(removed.length,0);
 fail=false;const result=await verifier.checkAndUpdateRole(member,user,config);assert.equal(result.removed,true);assert.equal(removed.length,1);assert.equal(checked.length,2);
});
