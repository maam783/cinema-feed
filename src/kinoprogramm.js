// Parse kinoprogramm.com: Berlin city list (cinemas + surroundings), cinema pages
// (showtimes with language), film pages (metadata) and the preview list.
// Replaces berlin.de/kino, which has refused automated requests since Dec 2026.
import * as cheerio from 'cheerio';
import { clean, parseGermanDate, sleep } from './util.js';

export const BASE = 'https://www.kinoprogramm.com';
// Honest client name: if the site does not want us, it should be able to say so.
const UA = 'CinemaPrivate/1.0';

const abs = (path) => (path ? new URL(path, BASE).href : null);
const num = (s) => { const n = parseFloat(s); return Number.isFinite(n) ? n : null; };
const idFrom = (href) => (String(href || '').match(/-(\d+)$/) || [])[1] || null;
const slugFrom = (href) => String(href || '').split('/').pop();

// ---- polite fetching -------------------------------------------------------
// One request at a time. The site answered 429 after 14 pages at 1.5 s spacing.
let gap = +(process.env.KP_GAP_MS || 8000);
let nextAt = 0;

export class BlockedError extends Error {}

export async function get(path, { tries = 4, timeoutMs = 45000 } = {}) {
  const url = abs(path);
  for (let attempt = 1; attempt <= tries; attempt++) {
    await sleep(Math.max(0, nextAt - Date.now()));
    let res;
    let body = null;
    try {
      res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'de-DE' }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) body = await res.text();
    } catch (err) {
      console.warn(`  fetch failed (${url}): ${err.message}`);
    }
    nextAt = Date.now() + gap;
    if (body !== null) return body;
    if (res?.status === 404 || res?.status === 410) return null;
    // A refusal is an answer: stop the whole run instead of working around it.
    if (res?.status === 403) throw new BlockedError(`403 for ${url}`);
    if (res?.status === 429) {
      const wait = Math.max(+(res.headers.get('retry-after') || 0), 90) * 1000;
      gap = Math.min(gap * 1.5, 30000);
      console.warn(`  429 → waiting ${wait / 1000}s, spacing now ${Math.round(gap / 1000)}s`);
      nextAt = Date.now() + wait;
    }
  }
  console.warn(`  give up ${url}`);
  return null;
}

// ---- parsers ---------------------------------------------------------------
/** City list → cinemas in Berlin plus the "Umkreis" block. */
export function parseCityList(html) {
  const $ = cheerio.load(html || '');
  const coords = new Map();
  $('[data-city-map-marker]').each((_, el) => {
    coords.set($(el).attr('data-url'), { lat: num($(el).attr('data-lat')), lon: num($(el).attr('data-lon')) });
  });
  const cinemas = [];
  $('[data-city-cinema], [data-city-radius-cinema]').each((_, el) => {
    const $el = $(el);
    const header = $el.children('header');
    const link = header.find('h2 a, h3 a').first();
    const path = link.attr('href');
    const id = idFrom(path);
    if (!id) return;
    const nearby = $el.is('[data-city-radius-cinema]');
    const address = clean(header.find('p').first().text().split('·')[0]) || null;
    const district = clean((header.find('p').first().text().split('·')[1] || ''));
    cinemas.push({
      kpId: id,
      path,
      name: clean(nearby ? `${link.text()} ${(address?.match(/\d{5}\s+(\S+)/) || [])[1] || ''}` : $el.attr('data-city-cinema-name') || link.text()),
      address,
      district: nearby ? 'Umland' : (/km$/.test(district) ? null : district || null),
      website: header.find('a[href^="http"]').filter((_, a) => clean($(a).text()) === 'Webseite').attr('href') || null,
      ...(coords.get(path) || { lat: null, lon: null }),
    });
  });
  return cinemas;
}

/** "deutschmxp-3d" → { version: 'DE', format: '3D' } */
export function parseVersion(token) {
  const t = String(token || '').toLowerCase();
  const version = /untertitel|omu/.test(t) ? 'OmU' : /^(original|ov)/.test(t) ? 'OV' : 'DE';
  return { version, format: /3d/.test(t) ? '3D' : '2D' };
}

/** One cinema page → films with their showtimes (about 14 days). */
export function parseCinemaPage(html) {
  const $ = cheerio.load(html || '');
  const films = [];
  $('[data-kino-week-film]').each((_, el) => {
    const $el = $(el);
    const href = $el.find('a[href*="/kino/"]').first().attr('href');
    const kpId = idFrom(href);
    const title = clean($el.find('a[href*="/kino/"]').not('.kino-week-poster').first().text());
    if (!kpId || !title) return;
    const details = clean($el.find('p').first().text());
    const showtimes = [];
    $el.find('[data-kino-week-day]').each((__, day) => {
      const date = $(day).attr('data-kino-week-day');
      $(day).find('[data-kino-week-version]').each((___, row) => {
        const v = parseVersion($(row).attr('data-kino-week-version'));
        $(row).find('.kino-week-time').each((____, t) => {
          const time = (clean($(t).text()).match(/\d{1,2}:\d{2}/) || [])[0];
          if (time) showtimes.push({ date, time: time.padStart(5, '0'), ...v });
        });
      });
    });
    films.push({
      kpId,
      slug: slugFrom(href),
      title,
      runtime: +(details.match(/(\d+)\s*Min/) || [])[1] || null,
      fsk: num((details.match(/FSK\s*(\d+)/) || [])[1]),
      poster: abs($el.find('.kino-week-poster img').attr('src')),
      showtimes,
    });
  });
  return films;
}

/** Film page → metadata, or null when the page is not a film page. */
export function parseFilmPage(html) {
  const $ = cheerio.load(html || '');
  const box = $('[data-film-summary]').first();
  const title = clean(box.find('h1').first().text());
  if (!title) return null;
  const chips = box.find('h1').nextAll('div').first().children('span').map((_, s) => clean($(s).text())).get();
  const detail = (label) =>
    clean(box.find('[data-film-details] dt').filter((_, dt) => clean($(dt).text()) === label).first().next('dd').text());
  const origin = chips.find((c) => c.includes('•')) || chips.find((c) => /^(19|20)\d\d$/.test(c)) || '';
  const [country, year] = origin.includes('•') ? origin.split('•').map(clean) : [null, origin];
  const synopsis = clean(box.find('[data-film-details]').nextAll('p').first().text()).replace(/\s*\(Quelle:[^)]*\)$/, '');
  const img = box.find('img').first().attr('src') || '';
  return {
    title,
    genre: clean(box.find('h1').prevAll('p').first().text()) || null,
    releaseDate: parseGermanDate(chips.find((c) => c.startsWith('Kinostart'))),
    runtime: +(chips.join(' ').match(/(\d+)\s*Min/) || [])[1] || null,
    fsk: num((chips.join(' ').match(/(?:Ab|FSK)\s*(\d+)/) || [])[1]),
    country: country || null,
    year: num(year),
    director: detail('Regie') || null,
    cast: detail('Darsteller').split(',').map(clean).filter(Boolean).slice(0, 12),
    synopsis: synopsis || null,
    poster: img && !img.includes('keinbild') ? abs(img) : null,
  };
}

/** Preview list → announced films with their start date. */
export function parsePreview(html) {
  const $ = cheerio.load(html || '');
  const out = [];
  $('[data-preview-film]').each((_, el) => {
    const $el = $(el);
    const href = $el.find('a[href^="/kinofilm/"]').first().attr('href');
    const kpId = idFrom(href);
    const releaseDate = parseGermanDate(($el.text().match(/Kinostart:\s*([\d.]+)/) || [])[1]);
    if (kpId && releaseDate) out.push({ kpId, slug: slugFrom(href), title: clean($el.attr('data-title')), releaseDate });
  });
  return out;
}
