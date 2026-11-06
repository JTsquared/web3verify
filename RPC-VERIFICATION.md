# RPC traffic and verification

Discord's scheduled verification still checks every Discord user and all of their linked wallets, independently of Blaze registrations. A role is removed only when every linked wallet was checked successfully and none meets its requirement. Failed requests are unknown, not zero, and preserve existing roles and saved Blaze NFT status.

All BlockchainService instances share one provider, a serial request queue (one transport request per second by default), five-minute successful balance caching, and in-flight deduplication. The full scheduled Discord + Blaze batch reuses wallet/contract reads across guilds and role thresholds. HTTP/JSON-RPC rate limits receive bounded retries and a shared cooldown. Failed balances are never cached as zero. The cron is started once; startup scans remain opt-in via VERIFY_ON_STARTUP=true.

ERC721 batch checks first try Routescan's whole-collection holder list, not a list restricted to Blaze wallets. Every page, address, chain and exact count must validate before absence can count as zero. Incomplete or unavailable lists fall back to throttled on-chain checks. Currently the Obeez endpoint has been observed advertising 102 holders but returning only 100 followed by an empty page; this is rejected, so that contract still uses wallet RPC checks until the indexer returns a complete list. Matching holders always have their actual count checked on-chain. Lists and successful balances expire after five minutes; batch results are reused for that verification run. Manual Blaze link/confirmation/count checks request fresh balances without the holder prefilter.

The canonical Blaze status and Obeez holder API remain database-only. Custom-contract holder scans share cached results for five minutes and permit ten requests per minute per IP. A failed scan returns 503/unknown instead of a partial list.

Configuration (optional):
- RPC_CHAIN_ID: 43114 (Avalanche C-Chain); static network avoids repeated chain-id calls. Must match RPC_URL.
- RPC_MIN_INTERVAL_MS: 1000; minimum 250. Increase to reduce RPC request rate further.
- NFT_HOLDERS_ENABLED=false: disable the indexed holder prefilter; throttling and balance caching remain enabled.
- VERIFY_ON_STARTUP=true: opt into a full scan after a restart; daily scheduled checks always remain active.

Verification runs log aggregate transport requests, retries, rate limits, cache hits and holder skips. These are process-wide counter differences during the run and may include concurrent API activity. Run `npm test` for queue, cache, real ethers transport, holder pagination, API and Discord role safety checks (no external RPC or Discord calls).
