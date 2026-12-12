// watchdrop-scraper.new.js
// Logs in fresh on every run (no saved cookies), scrapes WatchDrop, and replaces
// watchdrop-latest.json ONLY if the new result looks sane. A failed/empty run
// leaves the existing data file untouched and exits with an error.
//
// Flags (all optional, used for testing):
//   --out=/some/dir      write output there instead of data/ (safe test mode)
//   --maxMinutes=9       self-imposed time budget (server cap per step is 10 min)
//   --minItems=200       refuse to publish fewer items than this
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2).reduce((a, x) => {
  const m = x.match(/^--([^=]+)(?:=(.*))?$/);
  if (m) a[m[1]] = m[2] === undefined ? true : m[2];
  return a;
}, {});

const DATA_DIR = path.join(__dirname, "..", "data");
const OUT_DIR = args.out ? path.resolve(args.out) : DATA_DIR;
const OUT_FILE = path.join(OUT_DIR, "watchdrop-latest.json");
const TMP_FILE = path.join(OUT_DIR, "watchdrop-latest.json.tmp");
const MAX_DAYS = 30;
const MIN_ITEMS = Number(args.minItems || 200);
const DEADLINE = Date.now() + Number(args.maxMinutes || 9) * 60 * 1000;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const GROUPS = [
  "BUY/SELL/TRADE",
  "US \uD83C\uDDFA\uD83C\uDDF8 Verified Dealers Only",
  "timecapsulecollection \u23F1\u2699\uFE0F",
];

// Credentials: environment first (IC_EMAIL / IC_PASSWORD), otherwise the same
// values the working InventoryConnect scraper already uses. Never printed.
function getCreds() {
  let email = process.env.IC_EMAIL;
  let password = process.env.IC_PASSWORD;
  if (!email || !password) {
    const src = fs.readFileSync(path.join(__dirname, "inventoryconnect-scraper.js"), "utf8");
    const e = src.match(/const\s+IC_EMAIL\s*=\s*"([^"]*)"/);
    const p = src.match(/const\s+IC_PASSWORD\s*=\s*"([^"]*)"/);
    email = email || (e && e[1]);
    password = password || (p && p[1]);
  }
  if (!email || !password) {
    throw new Error("No InventoryConnect credentials found (set IC_EMAIL/IC_PASSWORD, or keep them in inventoryconnect-scraper.js)");
  }
  return { email, password };
}

async function login(page, creds) {
  await page.goto("https://www.inventoryconnect.io/login", { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.fill('input[type="email"], input[name="email"], input[placeholder*="email" i]', creds.email);
  await page.waitForTimeout(500);
  await page.fill('input[type="password"], input[name="password"]', creds.password);
  await page.waitForTimeout(500);
  await page.click('button[type="submit"], button:has-text("Sign in"), button:has-text("Log in"), button:has-text("Login")');
  await page.waitForTimeout(3000);
  const url = page.url();
  const bodyText = await page.evaluate(() => document.body.innerText);
  const loggedIn = !url.includes("/login") && !bodyText.includes("Sign in") && !bodyText.includes("Invalid credentials");
  if (!loggedIn) throw new Error("Login failed - check credentials or the login page may have changed.");
}

function mapItem(item) {
  return {
    id: `wd-${item.id}`,
    source: "WatchDrop",
    sourceDetail: "inventoryconnect.io/watchdrop",
    brand: item.brand || null,
    model: item.model || null,
    ref: item.reference_number || null,
    title: [item.brand, item.model, item.reference_number].filter(Boolean).join(" "),
    price: item.price ? parseFloat(item.price) : null,
    url: `https://www.inventoryconnect.io/watchdrop/${item.id}`,
    imageUrl: item.photo_url ? `https://www.inventoryconnect.io${item.photo_url}` : null,
    condition: item.condition || null,
    dialColor: item.dial_color || null,
    seller: item.sender || null,
    groupName: item.group_name || null,
    postedMinutesAgo: item.posted_at ? Math.round((Date.now() - new Date(item.posted_at).getTime()) / 60000) : null,
    scrapedAt: new Date().toISOString(),
  };
}

// Returns "added" | "old" | "skip" for one raw API item.
function accept(item, items, seen, cutoff) {
  if (item.listing_type === "wtb" || item.listing_type === "ntq") return "skip";
  if (item.posted_at && new Date(item.posted_at).getTime() < cutoff) return "old";
  const id = `wd-${item.id}`;
  if (seen.has(id)) return "skip";
  seen.add(id);
  items.push(mapItem(item));
  return "added";
}

// Fast path: page through the JSON API 100 listings at a time.
async function apiPass(page, group, items, seen, cutoff) {
  let cursor = null, pages = 0, added = 0;
  while (Date.now() < DEADLINE) {
    const apiUrl = `/watchdrop/api/listings?limit=100&currency=USD&group=${encodeURIComponent(group)}` + (cursor ? `&before=${encodeURIComponent(cursor)}` : "");
    const result = await page.evaluate(async (u) => {
      try {
        const r = await fetch(u);
        const t = await r.text();
        return t.startsWith("{") ? JSON.parse(t) : null;
      } catch (e) { return null; }
    }, apiUrl);
    if (!result || !result.items || !result.items.length) break;
    pages++;
    let reachedOld = false;
    for (const it of result.items) {
      const r = accept(it, items, seen, cutoff);
      if (r === "added") added++;
      if (r === "old") reachedOld = true;
    }
    if (reachedOld || !result.nextCursor || String(result.nextCursor) === cursor) break;
    cursor = String(result.nextCursor);
    await page.waitForTimeout(250);
  }
  return { added, pages };
}

// Fallback: click "Load more" and capture the listing responses the page itself fetches.
async function loadMorePass(page, group, items, seen, cutoff) {
  let added = 0, hitCutoff = false, clicks = 0;
  const onResponse = async (res) => {
    if (!res.url().includes("/watchdrop/api/listings")) return;
    try {
      const body = await res.text();
      if (!body.startsWith("{")) return;
      const data = JSON.parse(body);
      for (const it of data.items || []) {
        const r = accept(it, items, seen, cutoff);
        if (r === "added") added++;
        if (r === "old") hitCutoff = true;
      }
    } catch (e) {}
  };
  page.on("response", onResponse);
  await page.goto(`https://www.inventoryconnect.io/watchdrop?f-cur=USD&f-group=${encodeURIComponent(group)}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(3000);
  while (clicks < 500 && !hitCutoff && Date.now() < DEADLINE) {
    const btn = await page.$('button:has-text("Load more")');
    if (!btn) break;
    await btn.click();
    await page.waitForTimeout(800 + Math.floor(Math.random() * 400));
    clicks++;
  }
  page.off("response", onResponse);
  return { added, clicks };
}

// Dealer Marketplace: separate pool of live dealer listings (source=marketplace).
// No age cutoff - these are current listings and there are only ~1,000 of them.
function mapMarketplaceItem(item) {
  const href = item.href && String(item.href).startsWith("/") ? item.href : `/marketplace/${item.id}?type=watch`;
  return {
    id: `wd-mp-${item.id}`,
    source: "WatchDrop",
    sourceDetail: "inventoryconnect.io/watchdrop (Dealer Marketplace)",
    brand: item.brand || null,
    model: item.model || null,
    ref: item.reference_number || null,
    year: item.year || null,
    title: [item.brand, item.model, item.reference_number].filter(Boolean).join(" "),
    price: item.price ? parseFloat(item.price) : null,
    url: `https://www.inventoryconnect.io${href}`,
    imageUrl: item.photo_url ? (String(item.photo_url).startsWith("http") ? item.photo_url : `https://www.inventoryconnect.io${item.photo_url}`) : null,
    condition: item.condition || null,
    dialColor: item.dial_color || null,
    seller: item.store_name || null,
    groupName: "Dealer Marketplace",
    postedMinutesAgo: item.posted_at ? Math.round((Date.now() - new Date(item.posted_at).getTime()) / 60000) : null,
    scrapedAt: new Date().toISOString(),
  };
}

async function marketplacePass(page, items, seen) {
  let cursor = null, pages = 0, added = 0;
  while (pages < 200 && Date.now() < DEADLINE) {
    const apiUrl = `/watchdrop/api/listings?limit=100&currency=USD&source=marketplace` + (cursor ? `&before=${encodeURIComponent(cursor)}` : "");
    const result = await page.evaluate(async (u) => {
      try {
        const r = await fetch(u);
        const t = await r.text();
        return t.startsWith("{") ? JSON.parse(t) : null;
      } catch (e) { return null; }
    }, apiUrl);
    if (!result || !result.items || !result.items.length) break;
    pages++;
    for (const it of result.items) {
      const id = `wd-mp-${it.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push(mapMarketplaceItem(it));
      added++;
    }
    if (!result.nextCursor || String(result.nextCursor) === cursor) break;
    cursor = String(result.nextCursor);
    await page.waitForTimeout(250);
  }
  return { added, pages };
}

async function main() {
  const creds = getCreds();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const cutoff = Date.now() - MAX_DAYS * 24 * 60 * 60 * 1000;
  const items = [];
  const seen = new Set();
  let budgetHit = false;

  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ userAgent: UA });
    const page = await ctx.newPage();
    await login(page, creds);
    console.log("[WatchDrop] Logged in.");
    await page.goto("https://www.inventoryconnect.io/watchdrop?f-cur=USD", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    const mp = await marketplacePass(page, items, seen);
    console.log(`[WatchDrop][Dealer Marketplace] API: ${mp.added} items in ${mp.pages} pages`);
    fs.writeFileSync(TMP_FILE, JSON.stringify(items)); // checkpoint to the temp file only
    console.log(`[WatchDrop] Total so far: ${items.length}`);

    for (const group of GROUPS) {
      if (Date.now() >= DEADLINE) { budgetHit = true; console.log("[WatchDrop] Time budget reached; skipping remaining groups."); break; }
      const label = group.slice(0, 22);
      const a = await apiPass(page, group, items, seen, cutoff);
      console.log(`[WatchDrop][${label}] API: ${a.added} items in ${a.pages} pages`);
      if (a.added === 0 && Date.now() < DEADLINE) {
        await page.goto("https://www.inventoryconnect.io/watchdrop?f-cur=USD", { waitUntil: "domcontentloaded", timeout: 30000 });
        const l = await loadMorePass(page, group, items, seen, cutoff);
        console.log(`[WatchDrop][${label}] Load More: ${l.added} items (${l.clicks} clicks)`);
      }
      if (Date.now() >= DEADLINE) budgetHit = true;
      fs.writeFileSync(TMP_FILE, JSON.stringify(items)); // checkpoint to the temp file only
      console.log(`[WatchDrop] Total so far: ${items.length}`);
    }
  } finally {
    await browser.close();
  }

  if (budgetHit) console.warn("[WatchDrop] WARNING: time budget reached - result may be partial.");
  if (items.length < MIN_ITEMS) {
    console.error(`[WatchDrop] FAILED: only ${items.length} items (minimum ${MIN_ITEMS}). Existing data file left untouched.`);
    process.exit(1);
  }
  fs.writeFileSync(TMP_FILE, JSON.stringify(items, null, 2));
  fs.renameSync(TMP_FILE, OUT_FILE);
  console.log(`[WatchDrop] Done. Wrote ${items.length} unique items to ${OUT_FILE}`);
}

main().catch((e) => {
  console.error("[WatchDrop] FAILED:", e.message, "- existing data file left untouched.");
  process.exit(1);
});
