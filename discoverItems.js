// Finds skins that are not in the pool yet, using the market's own search, and shows what adding
// them would do. DRY RUN BY DEFAULT: nothing is written unless --write is passed.
//
//   node discoverItems.js [--top N] [--max-new-skins N] [--write]
//
// By default it looks at every in-band weapon skin the search returns and reads the listing page of
// every skin that is not in the pool and was not checked in the last 30 days (discoverChecked.json),
// most-listed first. --top and --max-new-skins only exist to shorten a run.
//
// Why this exists: the old `npm run pick-items` (the only thing that ever changed the pool's membership; see HISTORY.md)
// has been broken since 2026-11-25, when Steam retired /market/search/render. Steam's market page
// now loads results through GET /market/actions?q=Search&qp=[params] (the `x-valve-request-type:
// queryAction` header, same family as QueryMyBuyOrders in market.js). Verified 2026-12-14:
//   - one row per SKIN (all wears and StatTrak™ grouped), not one per wear; `cSellOrders` is the
//     skin's total listing count and `asset_description.market_hash_name` is one representative wear
//   - filters: { Type: ['CSGO_Type_Rifle', ...] } (OR across values; no `730_` or `tag_` prefix)
//   - price: { eCurrency, unMin, unMax } in paise; sort: 2 = listings, direction 0 = descending
//   - 100 rows per page; `sort`/`direction` are top-level numbers, not an object
// Steam has changed these endpoints without notice several times, so every response is validated
// and the script stops with a clear reason instead of guessing.
//
// Flow: search the most-listed in-band weapon skins -> keep the ones whose skin is not in
// items.json -> read each one's listing page (price and 24h volume for every wear, the same data
// the nightly price refresh uses, so no priceoverview calls) -> keep wears that clear the pool's
// price band and volume floor -> report where they would rank and what they would displace.
const fs = require('fs');
const { login } = require('./auth');
const { getSession, httpsRequest } = require('./market');
const { fetchListingPage, parseListingPage, skinFamily, MAX_CONSECUTIVE_UNREADABLE } = require('./listingScan');

const APPID = 730;
const EXPECTED_CURRENCY = '24'; // INR, as in listingScan.js
const INR_CURRENCY_ID = 24;
// These match the rules the old pick-items used (see HISTORY.md) and refreshItemPrices.js assumes. Keep in sync.
const MIN_PRICE_PAISE = 2500;
const MAX_PRICE_PAISE = 50000;
const MIN_VOLUME = 5;
const TARGET_COUNT = 1000;
const EXCLUDED_NAME_PATTERN = /^Souvenir /;
const WEAPON_TYPES = ['CSGO_Type_Pistol', 'CSGO_Type_SMG', 'CSGO_Type_Rifle', 'CSGO_Type_Shotgun', 'CSGO_Type_Machinegun', 'CSGO_Type_SniperRifle'];

const SEARCH_PAGE_SIZE = 100; // Steam's cap per page; larger counts are silently clamped to 100
const SEARCH_PAGE_DELAY_MS = 3000;
const LISTING_PAGE_DELAY_MS = 8000; // same pace as listingScan.js
const PAGE_JITTER = 0.2;
const SORT_BY_LISTINGS = 2;
const DIRECTION_DESCENDING = 0;
const RETRY_DELAYS_MS = [10000, 30000];
const TRANSIENT_NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE']);
const POOL_FILE = './items.json';
// Skins whose listing page was read but did not make it into the pool are remembered here, so a weekly
// run only fetches skins it has not seen lately. Only written together with items.json (--write).
const CHECKED_FILE = './discoverChecked.json';
const CHECKED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jittered = (ms) => Math.round(ms * (1 - PAGE_JITTER + Math.random() * 2 * PAGE_JITTER));
const rupees = (paise) => `₹${(paise / 100).toFixed(2)}`;

function parseArgs(argv) {
	const number = (flag, fallback) => {
		const i = argv.indexOf(flag);
		if (i < 0) return fallback;
		const value = Number(argv[i + 1]);
		if (!Number.isInteger(value) || value <= 0) throw new Error(`${flag} needs a positive whole number`);
		return value;
	};
	// null means no limit.
	return { top: number('--top', null), maxNewSkins: number('--max-new-skins', null), write: argv.includes('--write') };
}

// One Search request. Returns { status, data } where data is the parsed `data` object or null.
async function fetchSearchPage(cookieString, start) {
	const params = {
		appid: APPID,
		filters: { Type: WEAPON_TYPES },
		price: { eCurrency: INR_CURRENCY_ID, unMin: MIN_PRICE_PAISE, unMax: MAX_PRICE_PAISE },
		accessoryFilters: {},
		start,
		count: SEARCH_PAGE_SIZE,
		sort: SORT_BY_LISTINGS,
		direction: DIRECTION_DESCENDING,
	};
	const { statusCode, body } = await httpsRequest({
		hostname: 'steamcommunity.com',
		path: `/market/actions?q=Search&qp=${encodeURIComponent(JSON.stringify([params]))}`,
		method: 'GET',
		headers: {
			'User-Agent': BROWSER_USER_AGENT,
			'Cookie': cookieString,
			'Accept': '*/*',
			'x-valve-request-type': 'queryAction',
			'Referer': 'https://steamcommunity.com/market/search?appid=730',
		},
	});
	let data = null;
	try {
		data = JSON.parse(body).data;
	} catch {
		// leave null: the caller reports it with the status code
	}
	return { status: statusCode, data };
}

// Fetches the most-listed in-band weapon skins, up to `top` rows (null = all of them). Returns { rows, total, stopped }.
// A row is { family, hashName, listings }: the skin, one wear's hash name to load its page with,
// and the skin's total listing count.
async function searchTopSkins(cookieString, top, { fetchPage = fetchSearchPage, wait = sleep, log = console.log } = {}) {
	top = top ?? Infinity;
	const rows = [];
	const seen = new Set();
	let total = null;
	for (let start = 0; rows.length < top; ) {
		if (start > 0) await wait(jittered(SEARCH_PAGE_DELAY_MS));
		let response;
		for (let attempt = 0; ; attempt++) {
			const delay = RETRY_DELAYS_MS[attempt];
			try {
				response = await fetchPage(cookieString, start);
			} catch (err) {
				if (!TRANSIENT_NETWORK_CODES.has(err.code) || delay === undefined) return { rows, total, stopped: `search request failed: ${err.code || err.message}` };
				log(`  search page at ${start}: ${err.code}; retrying in ${delay / 1000}s...`);
				await wait(delay);
				continue;
			}
			if (response.status >= 500 && delay !== undefined) {
				log(`  search page at ${start}: HTTP ${response.status}; retrying in ${delay / 1000}s...`);
				await wait(delay);
				continue;
			}
			break;
		}
		if (response.status === 429) return { rows, total, stopped: 'search rate-limited (HTTP 429) — do not retry immediately, wait hours' };
		const { data } = response;
		if (response.status !== 200 || !data || !Array.isArray(data.results)) {
			return { rows, total, stopped: `Search returned an unexpected response (HTTP ${response.status}, fields: ${data ? Object.keys(data).join(',') : 'none'}) — session expired or Steam changed the endpoint` };
		}
		if (total === null) total = data.total_count ?? null;
		if (data.results.length === 0) break;
		for (const result of data.results) {
			const desc = result.asset_description || {};
			const hashName = desc.market_hash_name;
			if (!hashName) continue;
			const family = skinFamily(desc.market_bucket_group_name || hashName);
			if (seen.has(family)) continue;
			seen.add(family);
			rows.push({ family, hashName, listings: result.cSellOrders });
		}
		start += data.results.length;
		if (total !== null && start >= total) break;
	}
	return { rows: rows.slice(0, top), total, stopped: null };
}

// Skins from the search that have no item in the pool yet and were not read within CHECKED_TTL_MS,
// in search order (most listed first).
function selectNewSkins(rows, pool, checked = {}, now = Date.now()) {
	const known = new Set(pool.map((item) => skinFamily(item.market_hash_name)));
	const recentlyChecked = (family) => now - Date.parse(checked[family]) < CHECKED_TTL_MS;
	return rows.filter((row) => !known.has(row.family) && !recentlyChecked(row.family));
}

// The remembered skins, as { family: ISO time }. A missing or unreadable file means "nothing checked yet".
function loadChecked(file = CHECKED_FILE, log = console.log) {
	if (!fs.existsSync(file)) return {};
	try {
		const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
	} catch {
		// fall through to the warning
	}
	log(`  ${file} could not be read; treating every skin as unchecked.`);
	return {};
}

// Adds `families` as checked at `now` and forgets entries older than the TTL.
function updateChecked(checked, families, now = Date.now()) {
	const next = {};
	for (const [family, at] of Object.entries(checked)) if (now - Date.parse(at) < CHECKED_TTL_MS) next[family] = at;
	for (const family of families) next[family] = new Date(now).toISOString();
	return next;
}

// Write-then-rename, so an interrupted run can't leave a half-written file behind.
function writeJson(file, value) {
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, '\t') + '\n');
	fs.renameSync(tmp, file);
}

// Every wear on a listing page that the pool would accept.
function qualifyWears(page, family) {
	const wears = [];
	for (const [name, price] of page.prices) {
		if (skinFamily(name) !== family) continue;
		const volume = page.volumes.get(name);
		if (EXCLUDED_NAME_PATTERN.test(name) || !(price >= MIN_PRICE_PAISE && price <= MAX_PRICE_PAISE) || !(volume >= MIN_VOLUME)) continue;
		wears.push({ name, market_hash_name: name, appid: APPID, quantity: 1, price_paise: price, volume });
	}
	return wears;
}

// True when a wear of this skin has an in-band price but no readable sales history. qualifyWears has to
// reject such a wear (its volume is unknown, not zero), so the skin must stay retryable instead of being
// remembered as checked.
function hasUnreadableVolume(page, family) {
	for (const [name, price] of page.prices) {
		if (skinFamily(name) !== family || EXCLUDED_NAME_PATTERN.test(name)) continue;
		if (price >= MIN_PRICE_PAISE && price <= MAX_PRICE_PAISE && page.volumes.get(name) === undefined) return true;
	}
	return false;
}

// Reads one skin's listing page, retrying 5xx, dropped connections and pages with no readable
// prices the same way listingScan.js does. Returns { page, stopped }.
async function loadSkin(cookieString, row, { fetchPage = fetchListingPage, wait = sleep, log = console.log } = {}) {
	let response;
	for (let attempt = 0; ; attempt++) {
		const delay = RETRY_DELAYS_MS[attempt];
		let problem = null;
		try {
			response = await fetchPage(cookieString, row.hashName);
			if (response.statusCode >= 500) problem = `HTTP ${response.statusCode}`;
			else if (response.statusCode === 200 && parseListingPage(response.body).prices.size === 0) problem = 'no readable prices';
		} catch (err) {
			if (!TRANSIENT_NETWORK_CODES.has(err.code) || delay === undefined) return { page: null, stopped: `request failed for ${row.family}: ${err.code || err.message}` };
			problem = err.code;
		}
		if (!problem || delay === undefined) break;
		log(`    ${row.family}: ${problem}; retrying in ${delay / 1000}s...`);
		await wait(delay);
	}
	if (response.statusCode === 429) return { page: null, stopped: 'rate-limited (HTTP 429) — do not retry immediately, wait hours' };
	if (response.statusCode !== 200) return { page: null, stopped: `listing page returned HTTP ${response.statusCode} for ${row.family}` };
	const page = parseListingPage(response.body);
	if (page.prices.size > 0 && page.currencies.join() !== EXPECTED_CURRENCY) {
		return { page: null, stopped: `listing page currency was ${page.currencies.join() || 'missing'}, expected ${EXPECTED_CURRENCY} (INR) — is the session logged in?` };
	}
	return { page, stopped: null };
}

// What the pool would look like with `additions` merged in and the whole thing re-ranked by
// volume (the order the old pick-items produced). Pure: nothing is written.
function previewPool(pool, additions) {
	const indexed = [...pool, ...additions].map((item, order) => ({ item, order }));
	indexed.sort((a, b) => (b.item.volume || 0) - (a.item.volume || 0) || a.order - b.order);
	const merged = indexed.map((entry) => entry.item).filter((item) => (item.volume || 0) >= MIN_VOLUME).slice(0, TARGET_COUNT);
	const names = new Set(merged.map((item) => item.market_hash_name));
	const addedNames = new Set(additions.map((item) => item.market_hash_name));
	const currentTop = new Set(pool.slice(0, 500).map((item) => item.market_hash_name));
	const newTop = new Set(merged.slice(0, 500).map((item) => item.market_hash_name));
	return {
		merged,
		added: additions.filter((item) => names.has(item.market_hash_name)).map((item) => ({ item, rank: merged.indexOf(item) + 1 })),
		dropped: pool.filter((item) => !names.has(item.market_hash_name)),
		top500Entering: [...newTop].filter((n) => !currentTop.has(n)).length,
		top500Leaving: [...currentTop].filter((n) => !newTop.has(n)).length,
		newInTop500: [...newTop].filter((n) => addedNames.has(n)).length,
	};
}

// Returns { stopped, additions, skinsChecked, verified, newSkins }. `verified` lists the skins whose page
// was read properly (including ones with no qualifying wear), so a run can remember them; a skin whose
// page stayed unreadable is not in it and is tried again next time. `additions` and `verified` are
// complete up to the point where the run stopped, if it did.
async function discover(args, pool, cookieString, { searchPage = fetchSearchPage, fetchPage = fetchListingPage, wait = sleep, log = console.log, checked: checkedSkins = {}, now = Date.now() } = {}) {
	log(`Searching Steam's market for the ${args.top ? `top ${args.top} ` : ''}in-band weapon skins by listing count...`);
	const search = await searchTopSkins(cookieString, args.top, { fetchPage: searchPage, wait, log });
	if (search.stopped) return { stopped: search.stopped, additions: [], skinsChecked: 0, verified: [], newSkins: [] };
	const notInPool = selectNewSkins(search.rows, pool, {}, now);
	const newSkins = selectNewSkins(search.rows, pool, checkedSkins, now);
	log(`  ${search.rows.length} skins returned (of ${search.total ?? '?'} matching); ${search.rows.length - notInPool.length} already in the pool, ${notInPool.length - newSkins.length} checked within ${CHECKED_TTL_MS / 86400000} days, ${newSkins.length} to check.`);

	const toCheck = args.maxNewSkins ? newSkins.slice(0, args.maxNewSkins) : newSkins;
	if (newSkins.length > toCheck.length) log(`  Checking the ${toCheck.length} most-listed new skins (--max-new-skins ${args.maxNewSkins}); ${newSkins.length - toCheck.length} left for a later run.`);
	if (toCheck.length) log(`  About ${Math.ceil((toCheck.length * (LISTING_PAGE_DELAY_MS / 1000 + 0.5)) / 60)} minute(s) at ${LISTING_PAGE_DELAY_MS / 1000}s per page.`);
	const additions = [];
	const verified = [];
	let checked = 0;
	let unreadableInARow = 0;
	for (const row of toCheck) {
		if (checked > 0) await wait(jittered(LISTING_PAGE_DELAY_MS));
		const { page, stopped } = await loadSkin(cookieString, row, { fetchPage, wait, log });
		if (stopped) return { stopped, additions, skinsChecked: checked, verified, newSkins };
		checked++;
		const readable = page.prices.size > 0;
		const volumeMissing = readable && hasUnreadableVolume(page, row.family);
		if (readable && !volumeMissing) verified.push(row.family);
		// A skin with an in-band wear whose sales history can't be read is left out entirely (not half
		// added): once any wear of a skin is in the pool the whole skin counts as known and would never be
		// read again, so the unreadable wear would never be retried. Left out, it is read again next run.
		const wears = volumeMissing ? [] : qualifyWears(page, row.family);
		additions.push(...wears);
		const detail = wears.length
			? ' — ' + wears.map((w) => `${w.name.replace(row.family, '').trim() || 'base'} ${rupees(w.price_paise)} vol ${w.volume}`).join(', ')
			: !readable
				? ' (page had no readable prices after retries)'
				: volumeMissing
					? ` (sales history unreadable for an in-band wear; skipping the whole skin until it can be read, ${qualifyWears(page, row.family).length} wear(s) would otherwise qualify)`
					: '';
		log(`  [${checked}/${toCheck.length}] ${row.family} (${row.listings} listed): ${wears.length} wear(s) qualify${detail}`);
		// Same rule as the nightly scan: pages that keep coming back empty mean Steam's page format changed,
		// and the rest of a long run would only burn retries. What was found so far is kept.
		unreadableInARow = readable ? 0 : unreadableInARow + 1;
		if (unreadableInARow >= MAX_CONSECUTIVE_UNREADABLE) {
			return { stopped: `${unreadableInARow} listing pages in a row had no readable prices — Steam's page format has probably changed`, additions, skinsChecked: checked, verified, newSkins };
		}
	}
	return { stopped: null, additions, skinsChecked: checked, verified, newSkins };
}

function report(pool, result, args, log = console.log) {
	const preview = previewPool(pool, result.additions);
	log(`\n${result.additions.length} wear(s) from ${result.skinsChecked} new skin(s) clear the price band and volume floor (${MIN_VOLUME}).`);
	if (preview.added.length) {
		log('Would add (rank by volume in the re-ranked pool):');
		for (const { item, rank } of preview.added.slice(0, 30)) log(`  #${rank}  ${item.name} — ${rupees(item.price_paise)}, volume ${item.volume}`);
		if (preview.added.length > 30) log(`  ...and ${preview.added.length - 30} more`);
	}
	const lowVolume = pool.filter((item) => (item.volume || 0) < MIN_VOLUME);
	log(`\nPool today: ${pool.length} items. After merging and re-ranking by volume: ${preview.merged.length} items.`);
	log(`  ${preview.dropped.length} current item(s) would drop out (${lowVolume.length} are below the volume floor of ${MIN_VOLUME} now).`);
	log(`  The top 500, which is what \`up\` orders from, would change by ${preview.top500Leaving} item(s) out and ${preview.top500Entering} in (${preview.newInTop500} of them new).`);
	log('  Note: today\'s pool order is the 2026-11-17 volume ranking; it has not been re-ranked since, so a re-rank moves items even without additions.');
	return preview;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const pool = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'));
	await login();
	const { cookieString } = getSession();
	const checked = loadChecked();
	const result = await discover(args, pool, cookieString, { checked });
	// What a stopped run found is still valid (each skin is read independently), so with --write it is
	// kept and the rest is picked up next time. A stopped run still exits 1 so the failure alert fires.
	if (result.stopped) console.error(`\nStopped early: ${result.stopped}`);
	const keepPartial = result.stopped && args.write;
	if (!result.stopped || result.additions.length) {
		const preview = report(pool, result, args);
		if (args.write) {
			writeJson(POOL_FILE, preview.merged.map(({ name, market_hash_name, appid, quantity, price_paise, volume }) => ({ name, market_hash_name, appid, quantity, price_paise, volume })));
			console.log(`\nWrote ${POOL_FILE}: ${preview.merged.length} items.`);
		}
	}
	if (args.write) {
		writeJson(CHECKED_FILE, updateChecked(checked, result.verified));
		console.log(`Remembered ${result.verified.length} checked skin(s) in ${CHECKED_FILE}${keepPartial ? ' (partial run; the rest will be read next time)' : ''}.`);
	} else if (!result.stopped) {
		console.log('\nDry run — items.json and ' + CHECKED_FILE + ' not written. Re-run with --write to apply this.');
	}
	if (result.stopped) process.exitCode = 1;
}

if (require.main === module) {
	// Exit non-zero on any uncaught error so n8n marks the run failed and sends the alert.
	main().catch((err) => {
		console.error(err);
		process.exitCode = 1;
	});
}

module.exports = { parseArgs, searchTopSkins, selectNewSkins, loadChecked, updateChecked, qualifyWears, hasUnreadableVolume, loadSkin, previewPool, discover };
