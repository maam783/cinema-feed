// Orchestrator: discover -> parse -> cinemas -> enrich -> score -> assemble feed.json
import { mkdir, readFile, writeFile } from 'fs/promises';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { merge3DVariants, showtimeKey } from './berlin.js';
import { get, parseCityList, parseCinemaPage, parseFilmPage, parsePreview } from './kinoprogramm.js';
import { emptyRegistry, remember, findFilm, siblingIds, assignCinemas } from './ids.js';
import { enrichFilm } from './enrich.js';
import { computeRelevance, generateFacts, normalizeCountry, countryFilterOrder } from './relevance.js';
import { bookingUrl } from './cinemas.js';
import { geocodeAddress } from './geocode.js';
import { mapLimit } from './util.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dir, '..'); // repo root = scraper dir (contains src/, site/, cache/)
const SITE = process.env.SITE_DIR || resolve(ROOT, 'site');
const CACHE = process.env.CACHE_DIR || resolve(ROOT, 'cache');
const FEED_VERSION = 1;
const MIN_FILMS = 25; // plausibility gates
const MIN_CINEMAS = 40;
const PREVIEW_DAYS = 70;
const PREV_FEED = process.env.PREV_FEED || 'https://maam783.github.io/cinema-feed/feed.json';

const todayISO = () => new Date().toISOString().slice(0, 10);
const log = (...a) => console.log(...a);

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function readPreviousFeed() {
  if (!/^https?:/.test(PREV_FEED)) return readJson(PREV_FEED, null);
  try {
    const res = await fetch(PREV_FEED, { signal: AbortSignal.timeout(30000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// berlin.de posters sit behind the same bot protection, so never link them.
const usablePoster = (url) => (url && !url.includes('berlin.de') ? url : null);

function emptyFilm(id, meta, src) {
  return {
    id,
    title: meta.title || src.title,
    synopsis: meta.synopsis || null,
    poster: usablePoster(meta.poster) || src.poster || null,
    releaseDate: meta.releaseDate || src.releaseDate || null,
    genre: meta.genre || null,
    cast: meta.cast || [],
    director: meta.director || null,
    runtime: meta.runtime || src.runtime || null,
    fsk: meta.fsk ?? src.fsk ?? null,
    country: meta.country || null,
    year: meta.year || null,
    website: meta.website || null,
    showtimes: [],
  };
}

async function main() {
  const now = todayISO();
  log(`Cinema scraper — ${now}`);

  // 0) Known ids: the registry, seeded from the feed that is currently published.
  const registry = await readJson(resolve(CACHE, 'registry.json'), emptyRegistry());
  const previous = await readPreviousFeed();
  remember(registry, previous);
  log(`Registry: ${Object.keys(registry.films).length} films, ${Object.keys(registry.cinemas).length} cinemas.`);
  if (!Object.keys(registry.films).length) {
    console.error('No registry and no previous feed — aborting, favorites would lose their ids.');
    process.exit(1);
  }

  // 1) Cinemas, then one page per cinema for the showtimes.
  let houses = parseCityList(await get('/kino/berlin/'));
  if (houses.length < MIN_CINEMAS) {
    console.error(`Only ${houses.length} cinemas listed — aborting to keep previous feed.`);
    process.exit(1);
  }
  if (process.env.MAX_CINEMAS) houses = houses.slice(0, +process.env.MAX_CINEMAS);
  log(`Cinemas: ${houses.length}. Fetching their programmes…`);
  const listed = new Map(); // kpId -> source film with showtimes per kp cinema
  let cinemaFailures = 0;
  for (const h of houses) {
    const html = await get(h.path);
    if (!html) { cinemaFailures++; continue; }
    for (const f of parseCinemaPage(html)) {
      const entry = listed.get(f.kpId) || { ...f, showtimes: [] };
      entry.showtimes.push(...f.showtimes.map((s) => ({ ...s, kpCinema: h.kpId })));
      listed.set(f.kpId, entry);
    }
  }
  if (cinemaFailures > houses.length / 10) {
    console.error(`${cinemaFailures}/${houses.length} cinema pages failed — aborting to keep previous feed.`);
    process.exit(1);
  }

  // 2) Announced films (no showtimes yet) within the next weeks.
  const horizon = new Date(Date.parse(now) + PREVIEW_DAYS * 86400000).toISOString().slice(0, 10);
  for (const p of parsePreview(await get('/kinofilm/vorschau/'))) {
    if (p.releaseDate < now || p.releaseDate > horizon) continue;
    listed.set(p.kpId, { showtimes: [], ...listed.get(p.kpId), ...p });
  }

  // 3) Resolve ids; film pages only for films the registry does not know.
  const cinemaIdMap = assignCinemas(registry, houses);
  const byId = new Map();
  let fetched = 0;
  let filmFailures = 0;
  for (const src of listed.values()) {
    let id = findFilm(registry, src);
    let meta = id ? registry.films[id] : null;
    if (!id) {
      const page = parseFilmPage(await get(`/kinofilm/${src.slug}`));
      fetched++;
      if (!page) filmFailures++;
      id = (page && findFilm(registry, { ...page, kpId: src.kpId })) || `kp-${src.kpId}`;
      meta = registry.films[id] || page || src;
    }
    const film = byId.get(id) || {
      ...emptyFilm(id, meta, src),
      aliasIds: [...(registry.films[id]?.aliasIds || [])],
      kpIds: [...(registry.films[id]?.kpIds || [])],
    };
    if (!film.kpIds.includes(src.kpId)) film.kpIds.push(src.kpId);
    film.releaseDate = film.releaseDate || src.releaseDate || null;
    const seen = new Set(film.showtimes.map(showtimeKey));
    for (const { kpCinema, ...s } of src.showtimes) {
      const row = { cinemaId: cinemaIdMap.get(kpCinema), ...s };
      if (!seen.has(showtimeKey(row))) { seen.add(showtimeKey(row)); film.showtimes.push(row); }
    }
    byId.set(id, film);
  }
  log(`Films: ${byId.size} listed, ${fetched} film pages fetched (${filmFailures} failed).`);

  // Announced premieres the new source does not list stay in the feed, so that
  // favorites on them do not vanish before they start.
  let carried = 0;
  for (const [id, r] of Object.entries(registry.films)) {
    if (byId.has(id) || !(r.releaseDate > now && r.releaseDate <= horizon)) continue;
    if ([...byId.values()].some((f) => f.aliasIds.includes(id))) continue;
    byId.set(id, { ...emptyFilm(id, r, {}), aliasIds: r.aliasIds || [], kpIds: r.kpIds || [] });
    carried++;
  }
  if (carried) log(`  kept ${carried} announced film(s) from the registry.`);

  // Old duplicate listings that now are one film stay reachable as aliases.
  for (const film of byId.values()) {
    const siblings = siblingIds(registry, film.id).filter((other) => !byId.has(other));
    film.aliasIds = [...new Set([...film.aliasIds, ...siblings])];
  }

  const folded = merge3DVariants([...byId.values()]);
  const rawFilms = folded.films;
  if (folded.collapsed) log(`  folded ${folded.collapsed} 3D variant(s) into 2D titles.`);

  if (rawFilms.filter((f) => f.showtimes.length).length < MIN_FILMS) {
    console.error(`Fewer than ${MIN_FILMS} films with showtimes — aborting to keep previous feed.`);
    process.exit(1);
  }

  // 4) Cinema registry: keep published names/coordinates for known houses.
  const cinemaMap = new Map();
  for (const h of houses) {
    const id = cinemaIdMap.get(h.kpId);
    const old = registry.cinemas[id] || {};
    cinemaMap.set(id, {
      id,
      kpId: h.kpId,
      name: old.name || h.name,
      district: old.district || h.district,
      address: old.address || h.address,
      website: old.website || h.website,
      lat: old.lat ?? h.lat,
      lon: old.lon ?? h.lon,
    });
  }
  // The source has no coordinates for some surrounding towns; geocode those once
  // (sequential, rate-limited per Nominatim policy; the registry keeps the result).
  for (const c of cinemaMap.values()) {
    if (c.lat != null || !c.address) continue;
    const loc = await geocodeAddress(c.address);
    if (loc) Object.assign(c, loc);
  }
  const failed = cinemaFailures + filmFailures;

  // 5) Enrich (cached) + score + facts
  const enrichCache = await readJson(resolve(CACHE, 'enrich.json'), {});
  const tmdbKey = process.env.TMDB_API_KEY || '';
  const omdbKey = process.env.OMDB_API_KEY || '';

  // Bounded, prioritized enrichment: only cache-misses, top films by footprint first,
  // capped per run + time-boxed. The cache is committed back, so coverage grows over
  // runs and warm runs are instant. The feed always ships regardless of enrichment.
  const skipEnrich = process.env.SKIP_ENRICH === '1';
  const maxEnrich = +(process.env.MAX_ENRICH_PER_RUN || 50);
  const enrichBudgetMs = +(process.env.ENRICH_BUDGET_MS || 120000);
  const isCached = (id) => {
    const e = enrichCache[id];
    return e && e.ts && Date.now() - e.ts < 30 * 86400000;
  };
  if (!skipEnrich) {
    const targets = rawFilms
      .filter((f) => !isCached(f.id))
      .sort((a, b) => b.showtimes.length - a.showtimes.length)
      .slice(0, maxEnrich);
    log(`Enriching ${targets.length} films (cap ${maxEnrich}, budget ${enrichBudgetMs}ms)…`);
    const start = Date.now();
    let done = 0;
    await mapLimit(targets, 3, async (f) => {
      if (Date.now() - start > enrichBudgetMs) return; // budget spent → leave for next run
      await enrichFilm(f, { cache: enrichCache, tmdbKey, omdbKey }).catch(() => {});
      done++;
    });
    log(`Enriched ${done}/${targets.length} this run.`);
  }

  const weekAgo = new Date(Date.parse(now) - 6 * 86400000).toISOString().slice(0, 10);
  const films = rawFilms.map((f) => {
    const enr = enrichCache[f.id]?.data || {};
    const ci = normalizeCountry(f.country);
    const cinemaIds = [...new Set(f.showtimes.map((s) => s.cinemaId))];
    const film = {
      ...f,
      countryInfo: ci,
      countryCode: ci.code,
      countryFlag: ci.flag,
      country: ci.name,
      collection: enr.collection || null,
      budget: enr.budget || null,
      boxOffice: enr.boxOffice || null,
      basedOn: enr.basedOn || null,
      imdbId: enr.imdbId || null,
      popularity: enr.popularity ?? null,
      voteCount: enr.voteCount ?? null,
      tmdbGenres: enr.genres || null, // fallback genre classification when berlin.de has none
      ratings: enr.ratings || null,
      poster: enr.poster || f.poster, // prefer TMDB poster if present
      cinemaIds,
      cinemaCount: cinemaIds.length,
      showtimeCount: f.showtimes.length,
      isUpcoming: f.showtimes.length === 0 && f.releaseDate > now,
      isNew: f.releaseDate >= weekAgo && f.releaseDate <= now,
    };
    const { score } = computeRelevance(film, { now });
    film.relevance = score;
    film.facts = generateFacts(film);
    // Vorpremiere = upcoming showtimes dated BEFORE the official Filmstart (= preview
    // screenings you can already buy tickets for; this is where premieres happen).
    const previewDates = film.releaseDate
      ? [...new Set(f.showtimes.filter((s) => s.date >= now && s.date < film.releaseDate).map((s) => s.date))].sort()
      : [];
    film.previewDates = previewDates;
    film.isVorpremiere = previewDates.length > 0;
    film.isUpcoming = Boolean(film.isUpcoming);
    film.isNew = Boolean(film.isNew);
    delete film.countryInfo;
    return film;
  });

  films.sort((a, b) => b.relevance - a.relevance);

  // 6) Cinemas list with booking URLs (direct chain or null -> app builds film-specific search)
  const cinemas = [...cinemaMap.values()].map((c) => {
    const direct = bookingUrl(c.name, '', '');
    return {
      ...c,
      bookingUrl: direct.includes('google.com/search') ? null : direct,
    };
  });

  const totalShowtimes = films.reduce((n, f) => n + f.showtimeCount, 0);
  const feed = {
    meta: {
      version: FEED_VERSION,
      generatedAt: new Date().toISOString(),
      today: now,
      source: 'kinoprogramm.com',
      filmCount: films.length,
      cinemaCount: cinemas.length,
      showtimeCount: totalShowtimes,
      partial: failed > 0,
      enriched: !!(tmdbKey || omdbKey) ? 'tmdb/omdb+wikidata' : 'wikidata',
    },
    countries: countryFilterOrder(),
    cinemas,
    films,
  };

  // 7) Write outputs
  await mkdir(SITE, { recursive: true });
  await mkdir(CACHE, { recursive: true });
  await writeFile(resolve(SITE, 'feed.json'), JSON.stringify(feed));
  await writeFile(resolve(SITE, 'meta.json'), JSON.stringify(feed.meta, null, 2));
  await writeFile(resolve(CACHE, 'enrich.json'), JSON.stringify(enrichCache));
  remember(registry, feed, { overwrite: true });
  await writeFile(resolve(CACHE, 'registry.json'), JSON.stringify(registry));

  log(
    `Feed written: ${films.length} films, ${cinemas.length} cinemas, ${totalShowtimes} showtimes` +
      `${feed.meta.partial ? ' (partial)' : ''}.`
  );
  log(`Top 5 by relevance: ${films.slice(0, 5).map((f) => `${f.title}(${f.relevance})`).join(', ')}`);
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
