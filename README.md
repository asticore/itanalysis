# itanalysis

Price comparison dashboard. Cloudflare Worker + static assets + D1.

- Our feed vs **competitor websites** (lowest + median of the rest) and **wholesale competitor feeds** (separate table and columns).
- Upload CSV / XML / JSON daily (own feed or a wholesale competitor feed).
- Product match order: EAN, then MPN, then SKU. Own feed creates products; competitor feeds only attach to known products.
- Website price check button per product: tries the saved recipe for the domain, otherwise guesses common search URLs and reads JSON-LD / meta price. A working recipe is saved on the competitor and reused.
- Sitemap crawl only opens URLs that look like one of our products: a SKU/MPN/EAN in the URL, or brand + product type / model (e.g. `hp` + `mouse`). Each site's URL style is learned on Index (does it put brands / types in its URLs?) and the brand or type becomes required where the site uses it. Tag, category, brand and blog sitemaps are not downloaded.
- Pacing and blocks: every request to a site goes through one queue per site (`siteFetch`; `www.` or not is the same site), spaced by its robots.txt Crawl-delay or 2s+. A block pauses the site for as long as it asks, else 6h, doubled each time it blocks again (max 72h), and later requests are spaced further apart until it answers well again. robots.txt is read once a day.
- Bulk pulls stop using a site's own search when it has not led to any page for 5+ products in two weeks (12+ with no sitemap stored). A single Check still searches, and editing the recipe or Re-map starts the count again.
- Tests: `node --test --experimental-sqlite test/app.test.mjs` (fake database and websites, nothing is sent).
- Redirects: when a page moves, the final URL is stored for the SKU (a redirect to the home page or another site counts as gone).
- Where the price sits on a site's pages (JSON-LD, `<meta product:price:amount>`, `itemprop="price"`, a `data-price` attribute or a CSS class) is saved on the competitor recipe as `priceSpot` and read first next time.

- Nothing is fetched on a schedule: there is no cron trigger. Feeds, website prices and manufacturer pages are only fetched when someone presses a button.
- Nothing crawls on its own after a click either: every bulk button (website prices, manufacturer index, find brand websites, site crawl / refresh) runs one small, paced batch and then stops. Press it again for the next batch.
- A page is only saved as a product's page when it is a single product page: search results, categories, brand pages and "featured" / "specials" listings are refused (by URL and by page content), and the page must carry product signals (Product structured data, `og:type` product, or our identifier in the URL) plus our SKU / MPN / EAN.
- Bulk recipe / sitemap index / re-map: on the References > manufacturers and retail tabs, tick sites (or filter the list) and press **Work out recipe**, **Index sitemap** or **Re-map problem sites**. One press goes through every ticked or filtered site, one site at a time from the open tab (one request per site, a pause between sites), with a **Stop** button. Limits are per site only: the server paces each site (robots.txt crawl-delay, 2s minimum) and caps its requests and pages. Sites already done are skipped unless "Do again" is ticked; hand-set recipe values are kept. Manufacturer popups also have Index sitemap and View pages (pages stored in `manufacturer_site_pages`).
- Re-map (site popup, "Not working or not mapped? Re-map", or the bulk button): forgets what was learned automatically (`recipe.auto`; never values typed by hand, `recipe.manual`) and tries other ways, at most 14 paced requests: sitemap (your address first, then robots.txt and common locations, index children), category pages from the home page, a DuckDuckGo `site:` search, and every price location (your selector, JSON-LD, meta tags, microdata, data attributes, CSS class). The result lists which way worked and why the others failed. Optional manual inputs: sitemap address and price selector (`span.price`, `.price`, `[data-price]`, `meta:product:price:amount`, `jsonld`, `itemprop`, or `/regex with (group)/`).
- Import "Check for products first": when importing website addresses, tick the box before Preview and each domain's sitemap is read (one site at a time, paced, Stop button, `POST /api/import/check`, nothing saved). Only sites whose sitemap lists products are imported; the others show why and have an "Add anyway" tick.
- References page: tabs for manufacturers' websites (bulk import + bulk index), competitors / our feed (saved feeds, uploads, wholesale competitors) and retail website feeds (bulk import, sitemap index and crawl).

## Setup

```bash
npm i -g wrangler
wrangler d1 execute itanalysis --remote --file=schema.sql   # already applied once
wrangler deploy
```

Protect the Worker with Cloudflare Access (Zero Trust -> Access -> Applications -> add the Worker URL).

## Notes

- "Median of the rest" = median of all prices for that day excluding the lowest.
- Pages behind bot protection (Cloudflare challenge, JS-only rendering) cannot be read by a plain fetch; set a manual recipe or add a browser-rendering step later.

## Find a page with a search engine / category attributes

- **Find via search** (product page, Websites table): one search per button press, with a short pause, using DuckDuckGo's keyless HTML endpoint by default (queries like `"SKU" site:domain`). If DuckDuckGo rate-limits or shows a captcha you get a clear message and it is not retried. Optional fallbacks when it fails: Worker secret `BRAVE_SEARCH_KEY` or `GOOGLE_CSE_KEY` + `GOOGLE_CSE_CX`; last, the site's own search page. Requests identify us with the `CONTACT` var.
- **References > Categories**: starter categories with attributes (laptop, router, ...), editable. Values are stored in the product specs. "Pull specs" reads manufacturer pages in batches of 10 and only when pressed.
