# cinema-feed

Builds the Berlin cinema feed (plus surrounding towns within 40 km) from
[Cineamo](https://www.cineamo.com)'s JSON API, computes a relevance score, optionally
enriches via Wikidata / TMDB / OMDb, and publishes a static `feed.json` to GitHub Pages.
Consumed by the private **Kino Berlin** iOS app.

- Feed: `https://maam783.github.io/cinema-feed/feed.json`
- Run locally: `npm ci && node src/index.js` (writes `site/feed.json`, updates `cache/`)
- Optional env: `TMDB_API_KEY`, `OMDB_API_KEY`, `API_GAP_MS` (spacing between requests,
  default 1200), `PREV_FEED` (URL or file of the last published feed)

## Source rules
One request at a time. On `403` the run aborts and the previous feed stays online. The API
is open but undocumented; berlin.de and kinoprogramm.com refused automated requests.

## Stable ids
The app stores favorites and hidden cinemas by id. `cache/registry.json` remembers every
published film and cinema with its id (originally berlin.de's), so it must stay committed.
Films and cinemas new since the switch get `kp-…` ids.
