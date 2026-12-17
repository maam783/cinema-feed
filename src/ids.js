// Stable ids. The app stores favorites (film ids) and hidden cinemas (cinema ids)
// on the device, and those are berlin.de ids. The registry remembers every film
// and cinema once published, so the same one keeps its id under a new source.
import { strip3DTitle } from './berlin.js';

// Language and year notes some listings append: "(OmU)", "(OmenglU)", "(1974)".
const NOTE = /\s*\((?:om[a-z]*u|o[vf]|(?:19|20)\d\d|extende[dt] version|wa\b[^)]*|best of cinema|[^)]*\bsubs?)\)/gi;

export const normTitle = (s) =>
  strip3DTitle(String(s || '').replace(NOTE, ''))
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/&/g, ' und ')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const FILM_FIELDS = ['title', 'synopsis', 'poster', 'releaseDate', 'genre', 'cast', 'director', 'runtime', 'fsk', 'country', 'year', 'website', 'tmdbId', 'tmdbGenres', 'imdbId', 'popularity'];
const CINEMA_FIELDS = ['name', 'district', 'address', 'website', 'lat', 'lon'];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));

export function emptyRegistry() {
  return { films: {}, cinemas: {} };
}

/** Add films/cinemas of a published feed; `overwrite` refreshes known entries. */
export function remember(registry, feed, { overwrite = false } = {}) {
  for (const f of feed?.films || []) {
    const old = registry.films[f.id];
    if (old && !overwrite) continue;
    registry.films[f.id] = {
      ...pick(f, FILM_FIELDS),
      aliasIds: [...new Set([...(old?.aliasIds || []), ...(f.aliasIds || [])])],
      srcIds: [...new Set([...(old?.srcIds || []), ...(f.srcIds || [])])],
    };
  }
  for (const c of feed?.cinemas || []) {
    const old = registry.cinemas[c.id];
    if (old && !overwrite) continue;
    registry.cinemas[c.id] = { ...pick(c, CINEMA_FIELDS), srcId: c.srcId || old?.srcId || null };
  }
}

const differs = (a, b, max) => a != null && b != null && Math.abs(a - b) > max;

/**
 * Feed id for a source film, or null. `film` is {srcId, title, runtime?, year?,
 * director?}; director/year allow a match across differing German titles.
 */
export function findFilm(registry, film) {
  const entries = Object.entries(registry.films);
  const known = entries.find(([, r]) => r.srcIds?.includes(film.srcId));
  if (known) return known[0];
  const title = normTitle(film.title);
  const fits = ([, r]) => !differs(r.runtime, film.runtime, 20) && !differs(r.year, film.year, 1);
  const same = entries.filter(([, r]) => normTitle(r.title) === title).filter(fits);
  // Several entries with one title: the one with this running time, then not the
  // 3D listing, then the newest (a remake runs far more often than its namesake).
  const rank = ([, r]) => [
    film.runtime && r.runtime && Math.abs(film.runtime - r.runtime) <= 3 ? 1 : 0,
    strip3DTitle(r.title) === r.title ? 1 : 0,
    r.year || 0,
  ];
  const better = (a, b) => {
    const [x, y] = [rank(a), rank(b)];
    const i = x.findIndex((v, k) => v !== y[k]);
    return i < 0 ? 0 : y[i] - x[i];
  };
  if (same.length) return same.sort(better)[0][0];
  if (!film.director) return null;
  const words = new Set(title.split(' ').filter((w) => w.length > 3));
  const near = entries.find(
    ([, r]) =>
      r.director && normTitle(r.director) === normTitle(film.director) &&
      !differs(r.runtime, film.runtime, 3) && !differs(r.year, film.year, 1) &&
      normTitle(r.title).split(' ').some((w) => words.has(w))
  );
  return near ? near[0] : null;
}

/**
 * Other ids under which the same film was published before ("Title" and
 * "Title (OmU)"), so that a favorite on either one still resolves.
 */
export function siblingIds(registry, id) {
  const self = registry.films[id];
  if (!self) return [];
  const title = normTitle(self.title);
  return Object.entries(registry.films)
    .filter(([other, r]) => other !== id && normTitle(r.title) === title)
    .filter(([, r]) => !differs(r.runtime, self.runtime, 20) && !differs(r.year, self.year, 1))
    .map(([other]) => other);
}

const GENERIC = new Set(['kino', 'kinos', 'berlin', 'filmtheater', 'kinowelt', 'am', 'an', 'der', 'die', 'in', 'im', 'den', 'yorck']);
const words = (s) => normTitle(s).split(' ').filter((w) => w && !GENERIC.has(w));
const zipOf = (a) => (String(a ?? '').match(/\b\d{5}\b/) || [])[0] || null;
const street = (a) => {
  const zip = zipOf(a);
  const m = String(a).match(/^\s*(.+?)\s*(\d+)/);
  return zip && m ? `${zip} ${normTitle(m[1]).replace(/ /g, '').slice(0, 6)} ${m[2]}` : null;
};
const metres = (a, b) =>
  a.lat == null || b.lat == null ? Infinity : Math.hypot((a.lat - b.lat) * 111000, (a.lon - b.lon) * 68000);

function cinemaScore(old, c) {
  const a = words(old.name);
  const b = words(c.name);
  const alike = (x) => b.some((y) => x === y || (Math.min(x.length, y.length) > 6 && (x.startsWith(y) || y.startsWith(x))));
  const shared = a.filter(alike).length / (new Set([...a, ...b]).size || 1);
  const joinedA = a.join('');
  const joinedB = b.join('');
  const sameName = joinedA && joinedA === joinedB;
  const sameStreet = old.address && street(old.address) && street(old.address) === street(c.address);
  const close = metres(old, c) < 250;
  const zipA = zipOf(old.address);
  const zipB = zipOf(c.address);
  // Two houses may share a name (Thalia in Berlin and in Potsdam).
  if (zipA && zipB && zipA !== zipB && !close) return 0;
  const similar = zipA && zipA === zipB && shared >= 0.5;
  if (!sameName && !sameStreet && !similar && !(close && shared > 0)) return 0;
  return (sameName ? 4 : 0) + (sameStreet ? 2 : 0) + (close ? 1 : 0) + shared;
}

/** Map source cinemas to known ids, best pairs first, each id used once. */
export function assignCinemas(registry, cinemas) {
  const out = new Map();
  const used = new Set();
  for (const c of cinemas) {
    const hit = Object.entries(registry.cinemas).find(([, r]) => r.srcId === c.srcId);
    if (hit) { out.set(c.srcId, hit[0]); used.add(hit[0]); }
  }
  const pairs = [];
  for (const c of cinemas) {
    if (out.has(c.srcId)) continue;
    for (const [id, old] of Object.entries(registry.cinemas)) {
      const score = cinemaScore(old, c);
      if (score > 0) pairs.push({ srcId: c.srcId, id, score });
    }
  }
  for (const p of pairs.sort((x, y) => y.score - x.score)) {
    if (out.has(p.srcId) || used.has(p.id)) continue;
    out.set(p.srcId, p.id);
    used.add(p.id);
  }
  for (const c of cinemas) if (!out.has(c.srcId)) out.set(c.srcId, `cm-c${c.srcId}`);
  return out;
}
