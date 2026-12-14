const https = require('https');
const zlib = require('zlib');
const { getCookies } = require('./auth');

async function getPriceOverview(appid, market_hash_name) {
	const currency = process.env.CURRENCY || 1;
	const path = `/market/priceoverview/?appid=${appid}&market_hash_name=${encodeURIComponent(market_hash_name)}&currency=${currency}`;
	const { statusCode, body } = await httpsRequest({ hostname: 'steamcommunity.com', path, method: 'GET' });
	if (statusCode === 429) {
		throw new Error(`priceoverview rate-limited (HTTP 429) for ${market_hash_name} — do not retry immediately, wait hours`);
	}
	const data = JSON.parse(body);

	// Steam returns a literal "null" body (parses to JS null) when priceoverview is
	// rate-limited, rather than a proper error object. Valve's rate-limit ban here is
	// IP-based, lasts hours, and — critically — extends further if you keep hitting the
	// endpoint while still banned. So: fail fast, no in-process retry. A retry loop here
	// would just add more violations seconds after the last one and keep the ban alive.
	if (data === null) {
		throw new Error(`priceoverview rate-limited for ${market_hash_name} — do not retry immediately, wait hours`);
	}

	return data;
}

function getSession() {
	// Filter to steamcommunity.com cookies (or domain-less cookies, as returned for MobileApp-type sessions) and extract name=value
	const parsed = getCookies()
		.filter((c) => !c.includes('Domain=') || c.includes('Domain=steamcommunity.com'))
		.map((c) => c.split(';')[0].trim());
	const cookieString = parsed.join('; ');
	const sessionid = parsed
		.map((c) => [c.split('=')[0], c.substring(c.indexOf('=') + 1)])
		.find(([key]) => key === 'sessionid')?.[1];
	return { cookieString, sessionid };
}

const BROWSER_HEADERS = {
	'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
	'Accept': '*/*',
	'Accept-Language': 'en-US,en;q=0.9',
	'sec-ch-ua': '"Not/A)Brand";v="99", "Chromium";v="148", "Google Chrome";v="148"',
	'sec-ch-ua-mobile': '?0',
	'sec-ch-ua-platform': '"Windows"',
	'sec-fetch-dest': 'empty',
	'sec-fetch-mode': 'cors',
	'sec-fetch-site': 'same-origin',
};

async function createBuyOrder(_community, appid, market_hash_name, price, quantity) {
	const { cookieString, sessionid } = getSession();
	const currency = process.env.CURRENCY || 1;

	const buildBody = (confirmationId) =>
		new URLSearchParams({
			sessionid,
			currency: currency.toString(),
			appid: appid.toString(),
			market_hash_name,
			price_total: price.toString(),
			tradefee_tax: '0',
			quantity: quantity.toString(),
			confirmation: confirmationId,
		}).toString();

	const buildHeaders = (body) => ({
		...BROWSER_HEADERS,
		'Content-Type': 'application/x-www-form-urlencoded',
		'Cookie': cookieString,
		'Referer': `https://steamcommunity.com/market/listings/${appid}/${encodeURIComponent(market_hash_name)}`,
		'Origin': 'https://steamcommunity.com',
		'X-Requested-With': 'XMLHttpRequest',
		'Content-Length': Buffer.byteLength(body),
	});

	// Steam's own web client submits this same request repeatedly while a mobile
	// confirmation is pending (HTTP 406 / success:22 each time), but crucially echoes
	// the confirmation_id from the first response back in the "confirmation" field on
	// every retry — without that, Steam has no way to tell which pending confirmation
	// this poll is asking about, and never resolves it. Mirror that here.
	const POLL_INTERVAL_MS = 3000;
	const MAX_WAIT_MS = 2 * 60 * 1000;
	const deadline = Date.now() + MAX_WAIT_MS;

	let confirmationId = '0';
	let loggedPending = false;
	while (true) {
		const body = buildBody(confirmationId);
		const { result } = await submitBuyOrder(body, buildHeaders(body));

		if (result.success === 1) {
			console.log(`Buy order placed: ${market_hash_name} at ${price}`);
			return result;
		}

		if (result.success !== 22) {
			throw new Error(result.message || 'Buy order failed');
		}

		if (result.confirmation?.confirmation_id) {
			confirmationId = result.confirmation.confirmation_id;
		}

		if (!loggedPending) {
			console.log(`Buy order pending confirmation: ${market_hash_name} at ${price} — waiting for mobile confirmation...`);
			loggedPending = true;
		}

		if (Date.now() >= deadline) {
			throw new Error('Timed out waiting for mobile confirmation');
		}

		await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
	}
}

function httpsRequest(options, body) {
	return new Promise((resolve, reject) => {
		const req = https.request(options, (res) => {
			const encoding = res.headers['content-encoding'];
			const stream = encoding === 'gzip' ? res.pipe(zlib.createGunzip()) : res;

			let data = '';
			stream.on('data', (chunk) => (data += chunk));
			stream.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
		});
		req.on('error', reject);
		if (body) req.write(body);
		req.end();
	});
}

async function submitBuyOrder(body, headers) {
	const { statusCode, body: responseBody } = await httpsRequest(
		{ hostname: 'steamcommunity.com', path: '/market/createbuyorder/', method: 'POST', headers },
		body,
	);
	return { statusCode, result: JSON.parse(responseBody) };
}

// Lists every active buy order's id, item name, and currently-bid price straight from Steam
// — the live source of truth for what's active, independent of (and able to catch drift from)
// local tracking files like placedOrders.json/orderBids.json. Steam's market is now a React
// app whose pages load data through GET /market/actions?q=<Action>&qp=<JSON args>, sent with
// the `x-valve-request-type: queryAction` header; QueryMyBuyOrders(start, count, getAllData)
// replaced the old /market/mylistings JSON (now a 404). With getAllData=false it returns the
// total but an empty list, so it must be true. Pages are fetched until the reported total
// (or bMore=false in the older response shape) is reached, and a short count is an error.
const INR_CURRENCY_ID = 24;
// Page size rules have changed under us once: on 2026-12-04 Steam took count 50 only for the
// first page and 25 after it (anything else returned eResult 8); on 2026-12-09 it was the
// opposite, 50 anywhere and 25 rejected after the first page. Ask for 50 and, if Steam
// rejects it on a later page, drop to 25 and retry that page.
const BUY_ORDERS_PAGE_SIZE = 50;
const BUY_ORDERS_FALLBACK_PAGE_SIZE = 25;

async function getMyBuyOrders() {
	const { cookieString } = getSession();
	const orders = [];
	const seen = new Set();
	let fetched = 0;
	let count = BUY_ORDERS_PAGE_SIZE;

	for (;;) {
		const start = fetched;
		const qp = JSON.stringify([start, count, true]);
		const { statusCode, body } = await httpsRequest({
			hostname: 'steamcommunity.com',
			path: `/market/actions?q=QueryMyBuyOrders&qp=${encodeURIComponent(qp)}`,
			method: 'GET',
			headers: {
				...BROWSER_HEADERS,
				'Cookie': cookieString,
				'x-valve-request-type': 'queryAction',
				'Referer': 'https://steamcommunity.com/market/buyorders',
			},
		});
		let data;
		try {
			data = JSON.parse(body).data;
		} catch {
			throw new Error(`QueryMyBuyOrders returned a non-JSON response (HTTP ${statusCode}) — session expired or Steam changed the endpoint`);
		}
		// Steam changed this response's shape without notice (2026-12-09): it used to be
		// { rgBuyOrders, bMore, cTotalBuyOrders }, now { rgItems, cTotal } with no bMore.
		// Accept both so another rename doesn't take the nightly down again.
		if (data && data.eResult === 8 && start > 0 && count === BUY_ORDERS_PAGE_SIZE) {
			count = BUY_ORDERS_FALLBACK_PAGE_SIZE;
			continue;
		}
		const rows = data && (Array.isArray(data.rgItems) ? data.rgItems : data.rgBuyOrders);
		if (!data || data.eResult !== 1 || !Array.isArray(rows)) {
			throw new Error(
				`QueryMyBuyOrders failed (HTTP ${statusCode}, eResult ${data && data.eResult}, fields: ${data ? Object.keys(data).join(',') : 'none'})`,
			);
		}
		const total = data.cTotal ?? data.cTotalBuyOrders;

		for (const { order } of rows) {
			const id = String(order.buy_orderid);
			fetched++;
			if (seen.has(id) || order.wallet_currency !== INR_CURRENCY_ID) continue;
			seen.add(id);
			orders.push({ id, name: order.hash_name, bidPaise: order.price });
		}

		const done = rows.length === 0 || (data.bMore === undefined ? fetched >= total : !data.bMore);
		if (done) {
			// A truncated list would silently skip orders in the risk check / cancel-all, so fail loudly.
			if (Number.isFinite(total) && fetched < total) {
				throw new Error(`QueryMyBuyOrders returned ${fetched} of ${total} buy orders`);
			}
			return orders;
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
}

async function getMyBuyOrderIds() {
	return (await getMyBuyOrders()).map((o) => o.id);
}

// Cancelling is idempotent, so a transient failure (an Akamai edge HTTP 5xx like the 504s that
// failed two cancels and blocked the whole 2026-12-13 weekly down -> up-noprice run, or a dropped
// connection) is retried after these delays. Other non-200 responses still fail immediately.
const CANCEL_RETRY_DELAYS_MS = [5000, 15000];

async function cancelBuyOrder(buy_orderid) {
	const { cookieString, sessionid } = getSession();
	const body = new URLSearchParams({ sessionid, buy_orderid: buy_orderid.toString() }).toString();

	for (let attempt = 0; ; attempt++) {
		const delay = CANCEL_RETRY_DELAYS_MS[attempt];
		let response;
		try {
			response = await httpsRequest(
				{
					hostname: 'steamcommunity.com',
					path: '/market/cancelbuyorder/',
					method: 'POST',
					headers: {
						...BROWSER_HEADERS,
						'Content-Type': 'application/x-www-form-urlencoded',
						'Cookie': cookieString,
						'Referer': 'https://steamcommunity.com/market/',
						'Origin': 'https://steamcommunity.com',
						'X-Requested-With': 'XMLHttpRequest',
						'Content-Length': Buffer.byteLength(body),
					},
				},
				body,
			);
		} catch (err) {
			if (delay === undefined) throw err;
			await new Promise((resolve) => setTimeout(resolve, delay));
			continue;
		}

		if (response.statusCode >= 500 && delay !== undefined) {
			await new Promise((resolve) => setTimeout(resolve, delay));
			continue;
		}
		if (response.statusCode !== 200) {
			throw new Error(`Failed to cancel buy order ${buy_orderid} (HTTP ${response.statusCode}): ${response.body}`);
		}
		return;
	}
}

module.exports = { getPriceOverview, createBuyOrder, getMyBuyOrders, getMyBuyOrderIds, cancelBuyOrder, getSession, httpsRequest };
