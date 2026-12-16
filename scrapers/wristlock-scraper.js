// Wristlock LLC - wristlock.net/current-inventory
// The inventory on that page is a WatchTrack store embedded in a Wix site, so this
// reads WatchTrack's own public JSON endpoint directly (no browser needed).
//
// Usage:  node scrapers/wristlock-scraper.js [--out=<dir>]
//   --out=<dir>   write to <dir> instead of the live data folder (for testing)
//
// Safety: only the public listing fields are kept (the endpoint also returns the
// dealer's private cost/commission/wholesale numbers - those are never copied).
// A failed or empty run leaves the existing data file untouched and exits with code 1.

const fs = require("fs");
const path = require("path");
const axios = require("axios");

const args = process.argv.slice(2).reduce((a, x) => {
  const m = x.match(/^--([^=]+)(?:=(.*))?$/);
  if (m) a[m[1]] = m[2] === undefined ? true : m[2];
  return a;
}, {});

const DATA_DIR = args.out ? path.resolve(args.out) : path.join(__dirname, "..", "data");
const OUT_FILE = path.join(DATA_DIR, "wristlock-latest.json");
const TMP_FILE = OUT_FILE + ".tmp";

const API_URL = "https://watchtrack.com/api/retrieveliveinventorydata";
const STORE_ID = "d804b752-7575-444a-aa66-84ffba7a4823";
const HANDLE = "mark-leeling-s-store";
const STORE_URL = `https://watchtrack.com/inventory/${HANDLE}`;
const MAX_PAGES = 40;

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Content-Type": "application/json",
  Origin: "https://watchtrack.com",
  Referer: STORE_URL,
};

function requestBody(page) {
  return {
    storeId: STORE_ID,
    page,
    filter: {
      useTransactionType: false, useTransactionStatus: false, useDate: false,
      balanceIsDue: false, useBalance: false, searchQuery: "", dateSort: 2,
      useEmployeeId: false, useClientType: false, storeStatus: 0, storeSort: 0, storeMinEvents: 0,
    },
    exportingCsv: false,
    token: "",
    handle: HANDLE,
  };
}

function mapItem(entry) {
  const l = (entry.item && entry.item.listing) || {};
  const w = l.watchDetails || {};
  const included = (l.includedItems || "").trim();
  const img = (entry.images && entry.images[0] && entry.images[0].url) || w.image || null;
  const price = Number(l.inventoryPrice) || Number(l.price) || null;
  const id = (entry.item && entry.item.id) || l.id;
  return {
    id: `wl-${id}`,
    source: "Wristlock",
    sourceDetail: "wristlock.net/current-inventory",
    brand: w.brand || null,
    model: w.model || null,
    ref: w.friendlyReferenceNumber || null,
    title: [w.brand, w.model, w.friendlyReferenceNumber].filter(Boolean).join(" "),
    price,
    url: STORE_URL,
    imageUrl: img,
    condition: (l.condition || "").trim() || null,
    includedItems: included || null,
    box: included ? (/box/i.test(included) ? "Yes" : "No") : null,
    papers: included ? (/papers?|card|warranty/i.test(included) ? "Yes" : "No") : null,
    year: w.year || null,
    postedMinutesAgo: null,
    scrapedAt: new Date().toISOString(),
  };
}

async function scrape() {
  console.log("[Wristlock] Starting scrape...");
  const items = [];
  const seen = new Set();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await axios.post(API_URL, requestBody(page), { headers: HEADERS, timeout: 30000 });
    const rows = (data && data.item1) || [];
    if (!rows.length) break;
    let added = 0;
    for (const entry of rows) {
      const it = mapItem(entry);
      if (it.id === "wl-undefined" || seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
      added++;
    }
    console.log(`[Wristlock] Page ${page}: ${rows.length} rows, ${added} new (total: ${items.length})`);
    if (added === 0) break; // repeated page - stop rather than loop
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!items.length) throw new Error("no listings returned - existing data file left untouched");
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TMP_FILE, JSON.stringify(items, null, 2));
  fs.renameSync(TMP_FILE, OUT_FILE);
  console.log(`[Wristlock] Done: ${items.length} items -> ${OUT_FILE}`);
  return items;
}

if (require.main === module) {
  scrape().catch((e) => {
    console.error("[Wristlock] FAILED:", e.message);
    process.exit(1);
  });
}
module.exports = { scrape, mapItem };
