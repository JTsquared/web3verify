const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const BlockchainService=require('../src/blockchain');
test('shared provider sends one balance call per wallet/contract, no chain-id polling, and only three HTTP attempts on 429',async()=>{
 process.env.RPC_MIN_INTERVAL_MS='250';let balance=15n,limited=false;const methods=[];
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const payload=JSON.parse(body);methods.push(payload.method);
  if(limited){res.writeHead(429);res.end('Too Many Requests');return;}
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({jsonrpc:'2.0',id:payload.id,result:'0x'+balance.toString(16).padStart(64,'0')}));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const url=`http://127.0.0.1:${server.address().port}`,a=new BlockchainService(url),b=new BlockchainService(url);
 const wallet='0x'+'1'.repeat(40),contract='0x'+'a'.repeat(40);
 try{
  assert.equal(a.provider,b.provider);
  const results=await Promise.all([a.checkERC721Balance(wallet,contract,'1'),b.checkERC721Balance(wallet,contract,'10'),a.checkERC721Balance(wallet,contract,'20')]);
  assert.deepEqual(results.map(r=>r.hasBalance),[true,true,false]);assert.deepEqual(methods,['eth_call']);
  balance=21n;assert.equal((await b.checkERC721Balance(wallet,contract,'20',{fresh:true})).hasBalance,true);assert.equal(methods.length,2);
  limited=true;await assert.rejects(a.checkERC721Balance('0x'+'2'.repeat(40),contract));assert.equal(methods.length,5);
  await assert.rejects(a.checkERC721Balance('0x'+'3'.repeat(40),contract));assert.equal(methods.length,5,'cooldown must suppress further HTTP requests');
 }finally{a.provider.destroy();await new Promise(resolve=>server.close(resolve));}
});
