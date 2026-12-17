// Cineamo's JSON API: cinemas, showings (language, 3D) and movie metadata.
// Replaces the HTML sources, which refuse automated requests (Dec 2026).
import { clean, sleep } from './util.js';

const BASE = 'https://api.cineamo.com';
const UA = 'CinemaPrivate/1.0';
const GAP_MS = +(process.env.API_GAP_MS || 1200); // one request at a time
const CENTRE = { lat: 52.52, lon: 13.405 };
const RADIUS_KM = 40;
let nextAt = 0;

export class BlockedError extends Error {}

export async function get(path, { tries = 4 } = {}) {
  const url = new URL(path, BASE).href;
  for (let attempt = 1; attempt <= tries; attempt++) {
    await sleep(Math.max(0, nextAt - Date.now()));
    let res;
    try {
      res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      nextAt = Date.now() + GAP_MS;
      if (res.ok) return await res.json();
    } catch (err) {
      console.warn(`  fetch failed (${url}): ${err.message}`);
      nextAt = Date.now() + 5000;
      continue;
    }
    if (res.status === 404) return null;
    // A refusal is an answer: stop the run instead of working around it.
    if (res.status === 403 || res.status === 401) throw new BlockedError(`${res.status} for ${url}`);
    const wait = Math.max(+(res.headers.get('retry-after') || 0), res.status === 429 ? 60 : 5);
    console.warn(`  ${res.status} → waiting ${wait}s (${url})`);
    nextAt = Date.now() + wait * 1000;
  }
  return null;
}

/** All items of a paged collection, or null when any page is missing. */
export async function getAll(path, key, fetcher = get) {
  const items = [];
  for (let next = path; next; ) {
    const page = await fetcher(next);
    if (!page) return null;
    items.push(...(page._embedded?.[key] || []));
    next = page._links?.next?.href || null;
  }
  return items;
}

const km = (lat, lon) => Math.hypot((lat - CENTRE.lat) * 111, (lon - CENTRE.lon) * 68);

/** Active cinemas in and around Berlin. City names are inconsistent there
 *  ("Spandau", "Berlin-Neukölln"), so the choice is made by coordinates. */
export function parseCinemas(items) {
  return items
    .filter((c) => c.isActive !== false && c.latitude && km(+c.latitude, +c.longitude) <= RADIUS_KM)
    .map((c) => {
      const inBerlin = /^1[0-3]\d{3}$|^14[01]\d{2}$/.test(c.postalCode || '');
      return {
        srcId: String(c.id),
        name: clean(c.name),
        address: c.street && c.postalCode ? clean(`${c.street}, ${c.postalCode} ${c.city || ''}`) : null,
        district: inBerlin ? null : 'Umland',
        website: c.homepage || null,
        lat: +c.latitude,
        lon: +c.longitude,
      };
    });
}

const berlinTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

const TITLE_NOTE = /\s*[([](?:om[a-z]*u|o[vf]|originalfassung|3d|2d|wa\b[^)\]]*|best of cinema|[^)\]]*\bsubs?)[)\]]|\s+(?:om[a-z]*u|3d)$/gi;

export function versionOf(s) {
  const marked = `${s.name}`.toLowerCase();
  if (s.isSubtitled || /\bom[a-z]*u\b/.test(marked)) return 'OmU';
  if (/\bov\b|originalfassung/.test(marked)) return 'OV';
  return s.isOriginalLanguage && s.language && s.language !== 'deu' ? 'OV' : 'DE';
}

/** One showing → source film reference plus showtime row, or null. */
export function parseShowing(s) {
  if (s.state && s.state !== 'scheduled') return null;
  const title = clean(String(s.name || '').replace(TITLE_NOTE, ''));
  const start = new Date(s.startDatetime);
  if (!title || Number.isNaN(start.getTime())) return null;
  const content = s._embedded?.content || {};
  const [date, time] = berlinTime.format(start).split(' ');
  const age = s.ageRating ?? content.ageRating;
  return {
    film: {
      srcId: s.movieId ? String(s.movieId) : `c${s.contentId}`,
      movieId: s.movieId || null,
      title,
      runtime: content.duration || null,
      fsk: Number.isFinite(+age) && age !== null ? +age : null,
      releaseDate: content.premiereDate?.slice(0, 10) || null,
      synopsis: content.description || null,
      poster: content.posterImageUrl || null,
    },
    showtime: { date, time, version: versionOf(s), format: s.isThreeDimensional || /\b3d\b/i.test(s.name) ? '3D' : '2D' },
  };
}

const GENRES = {
  Action: 'Action', Adventure: 'Abenteuer', Animation: 'Animation', Comedy: 'Komödie', Crime: 'Krimi',
  Documentary: 'Dokumentarfilm', Drama: 'Drama', Family: 'Familie', Fantasy: 'Fantasy', History: 'Historie',
  Horror: 'Horror', Music: 'Musik', Mystery: 'Mystery', Romance: 'Liebesfilm', 'Science Fiction': 'Science Fiction',
  Thriller: 'Thriller', War: 'Kriegsfilm', Western: 'Western', 'TV Movie': 'TV-Film',
};
const regions = new Intl.DisplayNames(['de'], { type: 'region' });

/** /movies/{id} → metadata. Cineamo passes TMDB data through (English texts). */
export function parseMovie(m) {
  if (!m) return {};
  const code = m.productionCountries?.[0]?.iso31661 || m.productionCountries?.[0]?.iso_3166_1;
  const crew = m.credits?.crew || [];
  return {
    tmdbId: m.tmdbId || null,
    runtime: m.runtime || null,
    releaseDate: m.releaseDate || null,
    year: +String(m.releaseDate || '').slice(0, 4) || null,
    director: crew.filter((p) => p.job === 'Director').map((p) => p.name).join(', ') || null,
    cast: (m.credits?.cast || []).slice(0, 8).map((p) => p.name),
    country: code ? regions.of(code) : null,
    synopsis: m.overview || null,
    poster: m.posterPath ? `https://image.tmdb.org/t/p/w500${m.posterPath}` : null,
    tmdbGenres: (m.genres || []).map((g) => GENRES[g.name] || g.name),
    imdbId: m.imdbId || null,
    popularity: typeof m.popularity === 'number' ? m.popularity : null,
    originalTitle: m.originalTitle || null,
  };
}
