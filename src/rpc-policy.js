const {AsyncLocalStorage}=require('node:async_hooks');
const {ethers}=require('ethers');
const context=new AsyncLocalStorage();
const stats={requests:0,retries:0,rateLimits:0,cacheHits:0,holderSkipped:0};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function isRateLimited(error){
  return error?.code==='RPC_RATE_LIMIT'||[429,-32005,-32029].includes(Number(error?.code))||error?.status===429||error?.response?.statusCode===429||
    /429|too many requests|rate.?limit|compute units|request limit/i.test(error?.message||'');
}
class RequestQueue{
  constructor({interval=1000,retries=2,cooldown=60000,wait=sleep,now=Date.now}={}){
    Object.assign(this,{interval,retries,cooldown,wait,now});this.tail=Promise.resolve();this.nextAt=0;this.blockedUntil=0;
  }
  run(task){
    const work=this.tail.then(async()=>{
      if(this.now()<this.blockedUntil){const error=new Error('RPC provider cooling down after rate limiting');error.code='RPC_RATE_LIMIT';throw error;}
      for(let attempt=0;;attempt++){
        await this.wait(Math.max(0,this.nextAt-this.now()));
        this.nextAt=this.now()+this.interval;
        try{return await task();}catch(error){
          if(!isRateLimited(error))throw error;
          const hint=error.retryAfter??error.response?.headers?.['retry-after'];
          const retryAfter=/^\d+$/.test(String(hint))?Number(hint)*1000:Math.max(0,Date.parse(hint)-this.now())||0;
          if(retryAfter>10000){this.blockedUntil=this.now()+Math.max(this.cooldown,retryAfter);throw error;}
          if(attempt>=this.retries){this.blockedUntil=this.now()+this.cooldown;throw error;}
          stats.retries++;this.nextAt=Math.max(this.nextAt,this.now()+Math.max(retryAfter,2000*2**attempt));
        }
      }
    });
    this.tail=work.catch(()=>{});return work;
  }
}
class ReadCache{
  constructor({ttl=300000,max=5000,now=Date.now}={}){Object.assign(this,{ttl,max,now});this.values=new Map();this.pending=new Map();}
  read(key,load,{fresh=false,ttl=this.ttl}={}){
    const scoped=context.getStore()?.reads;
    if(!fresh&&scoped?.has(key)){stats.cacheHits++;return scoped.get(key);}
    const saved=this.values.get(key);
    let result;
    if(this.pending.has(key)){stats.cacheHits++;result=this.pending.get(key);}
    else if(!fresh&&saved&&saved.expires>this.now()){stats.cacheHits++;result=Promise.resolve(saved.value);}
    else{
      result=Promise.resolve().then(load).then(value=>{
        this.values.delete(key);this.values.set(key,{value,expires:this.now()+ttl});
        while(this.values.size>this.max)this.values.delete(this.values.keys().next().value);
        return value;
      }).finally(()=>this.pending.delete(key));
      this.pending.set(key,result);
    }
    if(!fresh&&scoped)scoped.set(key,result);
    return result;
  }
}
const shared=new Map();
function getSharedRpc(url){
  const chainId=Number(process.env.RPC_CHAIN_ID||43114),key=`${chainId}:${url}`;
  if(shared.has(key))return shared.get(key);
  const queue=new RequestQueue({interval:Math.max(250,Number(process.env.RPC_MIN_INTERVAL_MS)||1000)});
  class LimitedProvider extends ethers.JsonRpcProvider{
    _send(payload){return queue.run(async()=>{
      stats.requests++;
      try{
        const replies=await super._send(payload);
        if(replies.some(reply=>reply.error&&([429,-32005,-32029].includes(Number(reply.error.code))||/too many requests|rate.?limit|compute units/i.test(reply.error.message||'')))){
          const error=new Error('RPC provider rate limit');error.code='RPC_RATE_LIMIT';throw error;
        }
        return replies;
      }catch(error){if(isRateLimited(error))stats.rateLimits++;throw error;}
    });}
  }
  const request=new ethers.FetchRequest(url);
  request.timeout=15000;
  // The shared queue owns bounded retry/backoff, rather than each ethers call.
  request.setThrottleParams({maxAttempts:1,slotInterval:1000});
  const provider=new LimitedProvider(request,chainId,{staticNetwork:true,batchMaxCount:1});
  const service={provider,cache:new ReadCache(),key};shared.set(key,service);return service;
}
function withVerificationBatch(work){return context.run({reads:new Map(),holders:new Map()},work);}
module.exports={RequestQueue,ReadCache,isRateLimited,getSharedRpc,withVerificationBatch,getBatchContext:()=>context.getStore(),getRpcStats:()=>({...stats}),recordHolderSkip:()=>stats.holderSkipped++};
