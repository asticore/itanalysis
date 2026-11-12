# itanalysis

Price comparison dashboard. Cloudflare Worker + static assets + D1.

- Our feed vs **competitor websites** (lowest + median of the rest) and **wholesale competitor feeds** (separate table and columns).
- Upload CSV / XML / JSON daily (own feed or a wholesale competitor feed).
- Product match order: EAN, then MPN, then SKU. Own feed creates products; competitor feeds only attach to known products.
- Website price check button per product: tries the saved recipe for the domain, otherwise guesses common search URLs and reads JSON-LD / meta price. A working recipe is saved on the competitor and reused.
- Sitemap crawl only opens URLs that look like one of our products: a SKU/MPN/EAN in the URL, or brand + product type / model (e.g. `hp` + `mouse`). Each site's URL style is learned on Index (does it put brands / types in its URLs?) and the brand or type becomes required where the site uses it. Tag, category, brand and blog sitemaps are not downloaded.
- Redirects: when a page moves, the final URL is stored for the SKU (a redirect to the home page or another site counts as gone).
- Where the price sits on a site's pages (JSON-LD, `<meta product:price:amount>`, `itemprop="price"`, a `data-price` attribute or a CSS class) is saved on the competitor recipe as `priceSpot` and read first next time.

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
