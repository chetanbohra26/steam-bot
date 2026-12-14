# History of removed or replaced operations

Notes on what a dropped operation used to do and why it went, so the reasoning isn't lost. The code itself
is in git history; the commit to read is named for each entry.

## `npm run pick-items` (`selectPilotItems.js`), removed 2026-12-14

**What it did.** A full rebuild of `items.json`, the only operation that ever changed which items are in
the pool or how they are ranked. It ran in two stages:

- **Stage 1 (candidates).** Paged through Steam's market search (`/market/search/render`, sorted by listing
  count, descending), filtered server-side to the six weapon types (Pistol, SMG, Rifle, Shotgun,
  Machinegun, SniperRifle) and client-side to the price band and no Souvenir items. Steam returned 10 results
  per page, so it took about 260 requests at 2s each (~9 minutes) to collect up to 1,000 candidates.
  Listing count shows supply, not demand, so this was only a first-pass net.
- **Stage 2 (real demand).** One `priceoverview` call per candidate, paced at ~10s with +/-20% jitter, to get
  the 24h sales volume and a price. Candidates with volume below 5 were dropped, the rest were sorted by
  volume and the top 1,000 were written to `items.json`. The goal was fill probability, not payoff per fill.

**Rules it applied** (still the rules the pool follows; `discoverItems.js` and `refreshItemPrices.js` keep
them): price between 2,500 and 50,000 paise (INR 25 to 500), no `Souvenir ` items, volume of at least 5,
pool size of at most 1,000, StatTrak items kept.

**Caching, so a rate limit didn't force a restart.** `pickItemsCache.json` held the stage-1 candidate list
(reused for 4 days) and each resolved volume (re-fetched after 30 days; new candidates first, then stale
ones oldest-first). A hard cap of 150 `priceoverview` calls per run (`MAX_CALLS_PER_RUN`) left the rest
queued for the next run. A run cut short still wrote `items.json` if at least 950 candidates already
qualified. `--from-cache` rebuilt the pool from the cache with no market calls.

**Why it was slow and fragile.** Steam's IP rate limit is shared across all `steamcommunity.com` market
endpoints and limits roughly 585 `priceoverview` calls per window. It was banned at about that count on
2026-09-27, 2026-10-03 and 2026-10-11, and at 167 calls on 2026-11-17 on two separate runs, hence the cap and
the 10s pacing. A 2026-11-18 incident came after earlier stage-1 scans had used up the IP's budget.

**Why it was removed.**

- `/market/search/render` has returned 404 since 2026-11-25, so stage 1 no longer worked. The last
  successful full run was 2026-11-17, and the pool's membership and order have been static since.
- Its two jobs are now done by separate scripts: `discoverItems.js` finds new skins through Steam's new
  `Search` action (`/market/actions?q=Search`, one row per skin) and takes their price and volume from listing
  pages, and `refreshItemPrices.js` keeps prices and volumes current. Neither needs `priceoverview` calls.
- Stage 2's per-item `priceoverview` volume check was the part that hit the rate limit. Listing pages give
  price and 24h volume for every wear of a skin in one request.

**What changed in behavior, not just code.**

- New skins now enter in batches (`--max-new-skins`, default 25 per run) instead of one full rebuild.
- Existing pool items are not re-validated one by one; the nightly refresh updates their price and volume
  and the pool is re-ranked by volume when `discover --write` runs.
- `up` (without `--cached`) still uses `priceoverview` per item, so the rate-limit guidance in the README
  still applies to it.

**Where to find the old code.** `selectPilotItems.js` as of commit `599ba80`
(`git show 599ba80:selectPilotItems.js`).

## `npm run pick-items-priceonly` / `--price-only`, renamed 2026-12-14

The same script, with a flag, did the nightly price refresh. It is now `npm run refresh-item-prices`
(`refreshItemPrices.js`), with no flag, since refreshing prices is all it does. The old npm script name is
kept as an alias so the n8n nightly workflow keeps working until its command is updated; it can be dropped
after that.
