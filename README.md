# itanalysis

Price comparison dashboard. Cloudflare Worker + static assets + D1.

- Our feed vs **competitor websites** (lowest + median of the rest) and **wholesale competitor feeds** (separate table and columns).
- Upload CSV / XML / JSON daily (own feed or a wholesale competitor feed).
- Product match order: EAN, then MPN, then SKU. Own feed creates products; competitor feeds only attach to known products.
- Website price check button per product: tries the saved recipe for the domain, otherwise guesses common search URLs and reads JSON-LD / meta price. A working recipe is saved on the competitor and reused.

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
