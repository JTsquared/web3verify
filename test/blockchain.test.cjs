const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const policy=require('../src/rpc-policy');
const wallet='0x'+'1'.repeat(40),other='0x'+'2'.repeat(40),contract='0x'+'a'.repeat(40);
function setup(){
 let calls=0,indexCalls=0,balance=15n,error=null,indexError=null;
 const shared={key:'rpc',provider:{},cache:new policy.ReadCache()};
 const module={exports:{}};
 class Contract{async balanceOf(){calls++;if(error)throw error;return balance;}async userInfo(){calls++;if(error)throw error;return [balance];}}
 vm.runInNewContext(fs.readFileSync(require.resolve('../src/blockchain'),'utf8'),{module,console:{error(){},log(){}},process:{env:{}},require:name=>{
  if(name==='ethers')return {ethers:{Contract,getAddress:s=>s,formatUnits:String,parseUnits:BigInt}};
  if(name==='./rpc-policy')return {...policy,getSharedRpc:()=>shared};
  if(name==='./nft-holders')return {getHolderAddresses:async()=>{indexCalls++;if(indexError)throw indexError;return new Set([wallet]);}};
  throw Error(name);
 }});
 return {B:module.exports,calls:()=>calls,indexCalls:()=>indexCalls,setBalance:v=>balance=v,setError:v=>error=v,setIndexError:v=>indexError=v};
}
test('different service instances and role thresholds share one raw NFT balance',async()=>{
 const x=setup(),a=new x.B('rpc'),b=new x.B('rpc');
 assert.equal((await a.checkERC721Balance(wallet,contract,'1')).hasBalance,true);
 assert.equal((await b.checkERC721Balance(wallet.toUpperCase(),contract.toUpperCase(),'10')).hasBalance,true);
 assert.equal((await a.checkERC721Balance(wallet,contract,'20')).hasBalance,false);assert.equal(x.calls(),1);
 x.setBalance(21n);assert.equal((await a.checkERC721Balance(wallet,contract,'20',{fresh:true})).hasBalance,true);assert.equal(x.calls(),2);
});
test('complete holder prefilter avoids calls for nonholders; fresh confirmations bypass it',async()=>{
 const x=setup(),a=new x.B('rpc');
 await policy.withVerificationBatch(async()=>{
  assert.equal((await a.checkERC721Balance(other,contract,'1')).balance,'0');assert.equal(x.calls(),0);
  assert.equal((await a.checkERC721Balance(wallet,contract,'1')).balance,'15');assert.equal(x.calls(),1);
 });
 assert.equal((await a.checkERC721Balance(other,contract,'1',{fresh:true,useHolderList:true})).balance,'15');assert.equal(x.calls(),2);
});
test('indexer failures fall back to RPC, and RPC failures stay unknown instead of zero',async()=>{
 const x=setup(),a=new x.B('rpc');x.setIndexError(Error('Partial holder list'));
 assert.equal((await a.checkERC721Balance(other,contract,'1',{useHolderList:true})).balance,'15');
 x.setError(Error('RPC down'));
 await assert.rejects(a.checkERC721Balance(wallet,contract,'1',{useHolderList:true}));
 await assert.rejects(a.checkERC721Balance(wallet,contract,'1',{useHolderList:true}));assert.equal(x.calls(),3,'failed results cannot be cached as zero');
});
test('staking rate limits do not trigger extra fallback contract methods',async()=>{
 const x=setup(),a=new x.B('rpc');x.setError(Object.assign(Error('429'),{status:429}));
 await assert.rejects(a.getStakedBalance(wallet,contract));assert.equal(x.calls(),1);
});
