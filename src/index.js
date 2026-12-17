// Orchestrator: discover -> parse -> cinemas -> enrich -> score -> assemble feed.json
import { mkdir, readFile, writeFile } from 'fs/promises';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { merge3DVariants, showtimeKey } from './berlin.js';
import { get, getAll, parseCinemas, parseShowing, parseMovie } from './cineamo.js';
import { emptyRegistry, remember, findFilm, siblingIds, assignCinemas, normTitle } from './ids.js';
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
const PROGRAMME_DAYS = 14;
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
    country: meta.country && meta.country !== 'Andere' ? meta.country : null,
    year: meta.year || null,
    website: meta.website || null,
    tmdbId: meta.tmdbId || null,
    sourceMeta: {
      tmdbGenres: meta.tmdbGenres || null,
      imdbId: meta.imdbId || null,
      popularity: meta.popularity ?? null,
    },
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

  const inDays = (n) => new Date(Date.parse(now) + n * 86400000).toISOString().slice(0, 10);
  const horizon = inDays(PREVIEW_DAYS);
  const programmeEnd = inDays(PROGRAMME_DAYS);

  // 1) Cinemas around Berlin, then the showings of each.
  const all = await getAll('/cinemas?countryCode=DE&per_page=100', 'cinemas');
  let houses = all ? parseCinemas(all) : [];
  if (houses.length < MIN_CINEMAS) {
    console.error(`Only ${houses.length} cinemas listed — aborting to keep previous feed.`);
    process.exit(1);
  }
  if (process.env.MAX_CINEMAS) houses = houses.slice(0, +process.env.MAX_CINEMAS);
  log(`Cinemas: ${houses.length}. Fetching their showings…`);
  const listed = new Map(); // source film id -> film with showtimes per source cinema
  const playing = new Set(); // source cinemas that have a programme
  let cinemaFailures = 0;
  for (const h of houses) {
    const showings = await getAll(`/showings?cinemaId=${h.srcId}&per_page=100`, 'showings');
    if (!showings) { cinemaFailures++; continue; }
    for (const parsed of showings.map(parseShowing)) {
      if (!parsed || parsed.showtime.date < now) continue;
      // Running films: the next two weeks. Presales: up to the premiere horizon.
      // Cineamo also lists single events a year ahead, which would swamp the app.
      const isPresale = parsed.film.releaseDate > now;
      if (parsed.showtime.date > (isPresale ? horizon : programmeEnd)) continue;
      const entry = listed.get(parsed.film.srcId) || { ...parsed.film, showtimes: [] };
      entry.showtimes.push({ ...parsed.showtime, srcCinema: h.srcId });
      listed.set(parsed.film.srcId, entry);
      playing.add(h.srcId);
    }
  }
  if (cinemaFailures > houses.length / 10) {
    console.error(`${cinemaFailures}/${houses.length} cinemas failed — aborting to keep previous feed.`);
    process.exit(1);
  }
  houses = houses.filter((h) => playing.has(h.srcId));
  // 2) Resolve ids; movie details only for films the registry does not know.
  const cinemaIdMap = assignCinemas(registry, houses);
  const byId = new Map();
  const newIds = new Map(); // title -> id, so two listings of a new film become one
  let fetched = 0;
  let filmFailures = 0;
  for (const src of listed.values()) {
    let id = findFilm(registry, src);
    let meta = id ? registry.films[id] : null;
    if (!id) {
      let details = {};
      if (src.movieId) {
        const movie = await get(`/movies/${src.movieId}`);
        fetched++;
        if (!movie) filmFailures++;
        details = parseMovie(movie);
      }
      const known = { ...details, ...Object.fromEntries(Object.entries(src).filter(([, v]) => v != null)) };
      known.poster = src.poster || details.poster || null;
      // Retry with director/year, then with the original title (events often use it).
      id = findFilm(registry, known)
        || (details.originalTitle && findFilm(registry, { ...known, title: details.originalTitle }))
        || newIds.get(normTitle(src.title))
        || `cm-${src.srcId}`;
      if (id.startsWith('cm-')) newIds.set(normTitle(src.title), id);
      meta = registry.films[id] || known;
    }
    const film = byId.get(id) || {
      ...emptyFilm(id, meta, src),
      aliasIds: [...(registry.films[id]?.aliasIds || [])],
      srcIds: [...(registry.films[id]?.srcIds || [])],
    };
    if (!film.srcIds.includes(src.srcId)) film.srcIds.push(src.srcId);
    // What a new film brings along for enrichment (exact TMDB lookup).
    film.tmdbId = film.tmdbId || meta.tmdbId || null;
    film.releaseDate = film.releaseDate || src.releaseDate || null;
    const seen = new Set(film.showtimes.map(showtimeKey));
    for (const { srcCinema, ...s } of src.showtimes) {
      const row = { cinemaId: cinemaIdMap.get(srcCinema), ...s };
      if (!seen.has(showtimeKey(row))) { seen.add(showtimeKey(row)); film.showtimes.push(row); }
    }
    byId.set(id, film);
  }
  log(`Films: ${byId.size} listed, ${fetched} movie details fetched (${filmFailures} failed).`);

  // Announced premieres the new source does not list stay in the feed, so that
  // favorites on them do not vanish before they start.
  let carried = 0;
  for (const [id, r] of Object.entries(registry.films)) {
    if (byId.has(id) || !(r.releaseDate > now && r.releaseDate <= horizon)) continue;
    if ([...byId.values()].some((f) => f.aliasIds.includes(id))) continue;
    byId.set(id, { ...emptyFilm(id, r, {}), aliasIds: r.aliasIds || [], srcIds: r.srcIds || [] });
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
    const id = cinemaIdMap.get(h.srcId);
    const old = registry.cinemas[id] || {};
    cinemaMap.set(id, {
      id,
      srcId: h.srcId,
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
  const maxEnrich = +(process.env.MAX_ENRICH_PER_RUN || 200);
  const enrichBudgetMs = +(process.env.ENRICH_BUDGET_MS || 600000);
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
    const ci = normalizeCountry(f.country || enr.country);
    const cinemaIds = [...new Set(f.showtimes.map((s) => s.cinemaId))];
    const fromSource = f.sourceMeta || {};
    const isNewSource = f.id.startsWith('cm-');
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
      imdbId: enr.imdbId || fromSource.imdbId || null,
      popularity: enr.popularity ?? fromSource.popularity ?? null,
      voteCount: enr.voteCount ?? null,
      tmdbGenres: enr.genres || fromSource.tmdbGenres || null, // used when there is no genre
      synopsis: (isNewSource && enr.synopsis) || f.synopsis,
      director: f.director || enr.director || null,
      cast: f.cast.length ? f.cast : enr.cast || [],
      runtime: f.runtime || enr.runtime || null,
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
    delete film.sourceMeta;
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
      source: 'cineamo.com',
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
