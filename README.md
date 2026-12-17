# cinema-feed

Scrapes the Berlin cinema program (plus surrounding towns) from
[kinoprogramm.com](https://www.kinoprogramm.com), normalizes & de-duplicates it, computes a
relevance score, optionally enriches via Wikidata / TMDB / OMDb, and publishes a static
`feed.json` to GitHub Pages. Consumed by the private **Kino Berlin** iOS app.

- Feed: `https://maam783.github.io/cinema-feed/feed.json`
- Run locally: `npm ci && node src/index.js` (writes `site/feed.json`, updates `cache/`)
- Optional env: `TMDB_API_KEY`, `OMDB_API_KEY`, `KP_GAP_MS` (spacing between requests,
  default 8000), `PREV_FEED` (URL or file of the last published feed)

## Source rules
One request at a time. On `429` the run waits and slows down; on `403` it aborts and the
previous feed stays online. The source replaced berlin.de/kino in Dec 2026, which now
refuses automated requests.

## Stable ids
The app stores favorites and hidden cinemas by id. `cache/registry.json` remembers every
published film and cinema with its id (originally berlin.de's), so it must stay committed.
Films and cinemas new since the switch get `kp-…` ids.
