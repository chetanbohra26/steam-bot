// Refreshes the cached price and 24h sales volume of every item already in items.json, from Steam's
// market listing pages (listingScan.js): one request per skin, no search or priceoverview calls.
// Which items are in the pool, and their order, is left alone; discoverItems.js changes that.
// After a scan that wasn't stopped early it also cancels any active buy order whose price has
// fallen 20%+ below its reference (buyOrderRisk.js).
const { login } = require('./auth');
const { getSession } = require('./market');
const { scanListings } = require('./listingScan');
const { findRiskyOrders, cancelRiskyOrders } = require('./buyOrderRisk');
const fs = require('fs');
const allItems = require('./items.json');

// A run that leaves more than this share of the pool without a price counts as failed.
const MAX_UNPRICED_SHARE = 0.05;
const NOTABLE_PCT_CHANGE = 20; // flag price moves at least this big, e.g. the P90 | Neoqueen crash (~41% in days) that prompted this
const PLACED_ORDERS_FILE = './placedOrders.json';
const ORDER_ADJUSTMENTS_FILE = './buyOrderAdjustments.json';
const ORDER_BIDS_FILE = './orderBids.json'; // written by index.js: { name: { ref_price_paise, bid_paise, placedAt } }
const DISCOUNT_FACTOR = 0.60; // matches index.js — only used here to compute suggested buy-order prices for the adjustment report, not to place anything

function loadPlacedOrders() {
	if (!fs.existsSync(PLACED_ORDERS_FILE)) return new Set();
	try {
		return new Set(JSON.parse(fs.readFileSync(PLACED_ORDERS_FILE, 'utf8')));
	} catch {
		return new Set();
	}
}

function loadOrderBids() {
	if (!fs.existsSync(ORDER_BIDS_FILE)) return {};
	try {
		return JSON.parse(fs.readFileSync(ORDER_BIDS_FILE, 'utf8'));
	} catch {
		return {};
	}
}

// Updates items.json's cached price and volume for every pool item the scan priced; the rest are
// left unchanged rather than guessed at. Also writes buyOrderAdjustments.json: for every ACTIVE
// buy order (per placedOrders.json) whose price moved notably since the order was computed, lists
// the old vs. new reference price and the old vs. suggested-new buy-order price, so you can decide
// whether to cancel+replace that specific order — doesn't touch any order itself. The baseline is
// the reference price recorded when the order was placed (orderBids.json); orders without a record
// fall back to the pool's price from before this scan, which is only right until the pool's price
// gets refreshed.
function applyScanToPool(updates) {
	const poolPriceBefore = new Map(allItems.map((item) => [item.market_hash_name, item.price_paise]));
	const placedOrders = loadPlacedOrders();
	const orderBids = loadOrderBids();
	let priceChanges = 0;
	let volumeChanges = 0;
	const notableMoves = [];
	const orderAdjustments = [];

	for (const item of allItems) {
		const update = updates.get(item.market_hash_name);
		if (!update) continue;
		if (update.volume !== undefined && update.volume !== item.volume) {
			volumeChanges++;
			item.volume = update.volume;
		}
		const oldPrice = item.price_paise;
		const newPrice = update.price_paise;
		if (oldPrice !== newPrice) {
			priceChanges++;
			if (Number.isFinite(oldPrice) && oldPrice > 0) {
				const pctChange = ((newPrice - oldPrice) / oldPrice) * 100;
				if (Math.abs(pctChange) >= NOTABLE_PCT_CHANGE) {
					notableMoves.push({ name: item.name, oldPrice, newPrice, pctChange });
				}
			}
			item.price_paise = newPrice;
		}
	}

	let ordersWithoutRecord = 0;
	let ordersNotInScan = 0;
	for (const name of placedOrders) {
		const newPrice = updates.get(name)?.price_paise;
		if (newPrice === undefined) {
			ordersNotInScan++;
			continue;
		}
		const record = orderBids[name];
		const refPrice = record?.ref_price_paise ?? poolPriceBefore.get(name);
		if (!record) ordersWithoutRecord++;
		if (!Number.isFinite(refPrice) || refPrice <= 0) continue;
		const pctChange = ((newPrice - refPrice) / refPrice) * 100;
		if (Math.abs(pctChange) < NOTABLE_PCT_CHANGE) continue;
		const bid = record?.bid_paise ?? Math.floor(refPrice * DISCOUNT_FACTOR);
		orderAdjustments.push({
			market_hash_name: name,
			name: allItems.find((item) => item.market_hash_name === name)?.name ?? name,
			oldPrice_paise: refPrice,
			oldBuyOrderPrice_paise: bid,
			newPrice_paise: newPrice,
			suggestedBuyOrderPrice_paise: Math.floor(newPrice * DISCOUNT_FACTOR),
			bidShareOfNewPrice: Math.round((bid / newPrice) * 100),
			pctChange: Math.round(pctChange * 10) / 10,
			baseline: record ? 'recorded at placement' : 'pool price (no record)',
		});
	}

	fs.writeFileSync('./items.json', JSON.stringify(allItems, null, '\t') + '\n');
	console.log(
		`\nRefreshed ${updates.size}/${allItems.length} pool item(s) — ${priceChanges} price and ${volumeChanges} volume change(s).`,
	);

	if (notableMoves.length) {
		notableMoves.sort((a, b) => a.pctChange - b.pctChange);
		console.log(`${notableMoves.length} item(s) moved ${NOTABLE_PCT_CHANGE}%+ since last cached price:`);
		for (const m of notableMoves) {
			console.log(`  ${m.name}: ₹${(m.oldPrice / 100).toFixed(2)} -> ₹${(m.newPrice / 100).toFixed(2)} (${m.pctChange >= 0 ? '+' : ''}${m.pctChange.toFixed(1)}%)`);
		}
	}

	orderAdjustments.sort((a, b) => a.pctChange - b.pctChange);
	fs.writeFileSync(ORDER_ADJUSTMENTS_FILE, JSON.stringify(orderAdjustments, null, '\t') + '\n');
	if (orderAdjustments.length) {
		console.log(`\n${orderAdjustments.length} active buy order(s) worth reviewing (price moved ${NOTABLE_PCT_CHANGE}%+ since the order was placed) — see ${ORDER_ADJUSTMENTS_FILE}`);
	} else {
		console.log(`\nNo active buy orders moved ${NOTABLE_PCT_CHANGE}%+ — wrote empty ${ORDER_ADJUSTMENTS_FILE}.`);
	}
	if (ordersNotInScan) console.log(`${ordersNotInScan} active order(s) weren't in this scan, so their price couldn't be checked.`);
	if (ordersWithoutRecord) console.log(`${ordersWithoutRecord} active order(s) have no recorded placement price (${ORDER_BIDS_FILE}); the pool's earlier price was used as their baseline.`);
}

async function main() {
	await login();
	const { cookieString } = getSession();

	const { updates, unpriced, stopped } = await scanListings(allItems, cookieString);
	if (updates.size) applyScanToPool(updates);
	if (unpriced.length) {
		console.log(`\n${unpriced.length} pool item(s) got no price this run, left unchanged:`);
		for (const name of unpriced) console.log(`  ${name}`);
	}
	if (stopped) {
		console.error(`\nScan stopped early: ${stopped}.`);
		console.error(`${updates.size}/${allItems.length} pool item(s) were refreshed. Skipping the order risk check so nothing more is sent to Steam.`);
		process.exitCode = 1;
		return;
	}
	if (unpriced.length > allItems.length * MAX_UNPRICED_SHARE) {
		console.error(`\nMore than ${MAX_UNPRICED_SHARE * 100}% of the pool had no price — treating this run as failed.`);
		process.exitCode = 1;
	}

	// Fresh prices just landed above, so this is the right moment to catch orders
	// whose price has since dropped too far below their reference (see
	// buyOrderRisk.js) and cancel them outright — unlike buyOrderAdjustments.json
	// above, which only reports every 20%+ move (up or down) for manual review.
	// Only items priced in this scan are checked: a skin whose page was unreadable or skipped keeps its
	// old cached price, and cancelling an order over a drop that may since have reversed would act on stale
	// data. Orders for the other items are simply not checked tonight.
	const refreshed = allItems.filter((item) => updates.has(item.market_hash_name));
	const { risky, unmatched, totalOrders } = await findRiskyOrders(refreshed);
	const checkedOrders = totalOrders - unmatched.length;
	console.log(`\n${checkedOrders} of ${totalOrders} active buy order(s) checked for risk${unmatched.length ? `; ${unmatched.length} skipped because their item was not priced in this scan` : ''}.`);
	if (risky.length) {
		console.log(`${risky.length} order(s) dropped 20%+ below their reference price — cancelling:`);
		for (const r of risky) {
			console.log(`  ${r.name}: bid ₹${(r.bidPaise / 100).toFixed(2)} vs current ₹${(r.current / 100).toFixed(2)} (${r.pctChange.toFixed(1)}%)`);
		}
		await cancelRiskyOrders(risky);
	} else {
		console.log(unmatched.length ? 'None of the checked buy orders are at risk.' : 'No active buy orders are at risk.');
	}
}

// Exit non-zero on any uncaught error so n8n marks the run failed and sends the alert.
main().catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
