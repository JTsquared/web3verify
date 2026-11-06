const {RequestQueue,ReadCache,getBatchContext}=require('./rpc-policy');
const address=value=>{if(!/^0x[\da-f]{40}$/i.test(value))throw new Error('Invalid NFT holder address');return value.toLowerCase();};
class HolderLists{
  constructor({fetch=globalThis.fetch,queue=new RequestQueue({interval:1000,retries:1,cooldown:30000}),now=Date.now,chainId=Number(process.env.RPC_CHAIN_ID||43114)}={}){
    Object.assign(this,{fetch,queue,now,chainId});this.cache=new ReadCache({max:100,now});this.failedUntil=new Map();
  }
  get(contract){
    contract=address(contract);
    const key=`holders:${this.chainId}:${contract}`,batch=getBatchContext()?.holders;
    if(batch?.has(key))return batch.get(key);
    const promise=this.cache.read(key,async()=>{
      if(this.now()<(this.failedUntil.get(contract)||0))throw new Error('Holder indexer temporarily unavailable');
      try{return await this.load(contract);}catch(error){
        if(this.failedUntil.size>=100)this.failedUntil.delete(this.failedUntil.keys().next().value);
        this.failedUntil.set(contract,this.now()+30000);
        console.warn('[NFT holders] Complete list unavailable; using throttled balance checks.');throw error;
      }
    });
    if(batch)batch.set(key,promise);return promise;
  }
  async load(contract){
    const holders=new Set(),tokens=new Set();let next=null,total=null;
    for(let page=0;page<100;page++){
      const url=new URL(`https://api.routescan.io/v2/network/mainnet/evm/${this.chainId}/erc721/${contract}/holders`);
      url.searchParams.set('limit','100');url.searchParams.set('count','true');if(next)url.searchParams.set('next',next);
      const data=await this.queue.run(async()=>{
        const response=await this.fetch(url,{signal:AbortSignal.timeout(15000)});
        if(!response.ok){const error=new Error(`Holder indexer HTTP ${response.status}`);error.status=response.status;error.retryAfter=response.headers?.get?.('retry-after');throw error;}
        return response.json();
      });
      if(!Array.isArray(data.items)||data.countType!=='exact'||!Number.isSafeInteger(data.count)||data.count<1||!data.link||typeof data.link!=='object')throw new Error('Incomplete holder list');
      if(total!==null&&data.count!==total)throw new Error('Holder count changed during pagination');total=data.count;
      for(const item of data.items){
        if(String(item.chainId)!==String(this.chainId)||!/^\d+$/.test(String(item.balance))||BigInt(item.balance)<=0n)throw new Error('Invalid holder record');
        const owner=address(item.address);if(holders.has(owner))throw new Error('Duplicate holder across pages');holders.add(owner);
      }
      if(!data.link.next&&!data.link.nextToken){if(holders.size!==total)throw new Error('Missing holder page');return holders;}
      if(!data.items.length)throw new Error('Empty intermediate holder page');
      next=data.link.nextToken;
      if(!next&&typeof data.link.next==='string'){
        const link=new URL(data.link.next,url);
        if(link.origin!==url.origin||link.pathname!==url.pathname)throw new Error('Unexpected holder pagination URL');
        next=link.searchParams.get('next');
      }
      if(typeof next!=='string'||!next||next.length>16000||tokens.has(next))throw new Error('Invalid holder pagination token');tokens.add(next);
    }
    throw new Error('Holder pagination limit exceeded');
  }
}
const lists=new HolderLists();
module.exports={HolderLists,getHolderAddresses:contract=>lists.get(contract)};
