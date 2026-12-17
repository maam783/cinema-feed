import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCityList, parseCinemaPage, parseFilmPage, parsePreview, parseVersion } from '../src/kinoprogramm.js';
import { emptyRegistry, remember, findFilm, siblingIds, assignCinemas } from '../src/ids.js';

// Hand-written minimal markup mirroring the structure of the source pages.
const CITY = `
<span data-city-map-marker data-lat="52.51" data-lon="13.37" data-url="/kino/berlin/haus-1"></span>
<article data-city-cinema data-city-cinema-name="Haus Eins"><header>
  <h2><a href="/kino/berlin/haus-1">Haus Eins – Programm</a></h2><p>Teststraße 5, 10785 Berlin · Mitte · 1,0 km</p>
</header></article>
<article data-city-radius-cinema><header>
  <h3><a href="/kino/potsdam/kino-2">Kino Zwei</a></h3><p>Weg 1, 14482 Potsdam · 25,0 km</p>
  <p><a href="https://example.org">Webseite</a></p>
</header></article>`;

const CINEMA = `
<article data-kino-week-film>
  <a class="kino-week-poster" href="/kino/berlin/haus/ein-film-77"><img src="/media/p77.jpg"></a>
  <div><a href="/kino/berlin/haus/ein-film-77">Ein Film</a><p>FSK 12 · Laufzeit: 150 Min.</p></div>
  <section data-kino-week-day="2026-12-17">
    <div data-kino-week-version="deutschmxp-3d"><span class="kino-week-time">16:30</span></div>
    <div data-kino-week-version="original-mit-untertiteln"><span class="kino-week-time">9:45</span></div>
    <div data-kino-week-version="originalfassung"><span class="kino-week-time">20:30</span></div>
  </section>
</article>`;

const FILM = `<article data-film-summary><img src="/media/p77_630.jpg"><div>
  <p>Drama</p><h1>Ein Film</h1>
  <div><span>Kinostart 10.01.2027</span><span>150 Min.</span><span>Ab 6</span><span>Deutschland<span>•</span>1927</span></div>
  <dl data-film-details><div><dt>Regie</dt><dd>Fritz Lang</dd></div><div><dt>Darsteller</dt><dd>A B,C D</dd></div></dl>
  <p>Handlung. (Quelle: Verleih)</p></div></article>`;

test('city list yields Berlin and surrounding cinemas', () => {
  const [a, b] = parseCityList(CITY);
  assert.deepEqual([a.kpId, a.name, a.district, a.lat], ['1', 'Haus Eins', 'Mitte', 52.51]);
  assert.deepEqual([b.kpId, b.name, b.district, b.website], ['2', 'Kino Zwei Potsdam', 'Umland', 'https://example.org']);
});

test('cinema page yields showtimes with language and format', () => {
  const [f] = parseCinemaPage(CINEMA);
  assert.deepEqual([f.kpId, f.title, f.runtime, f.fsk], ['77', 'Ein Film', 150, 12]);
  assert.deepEqual(f.showtimes.map((s) => `${s.time} ${s.version} ${s.format}`), ['16:30 DE 3D', '09:45 OmU 2D', '20:30 OV 2D']);
  assert.deepEqual(parseVersion('hindi-omu'), { version: 'OmU', format: '2D' });
});

test('film page yields the metadata', () => {
  const f = parseFilmPage(FILM);
  assert.deepEqual(
    [f.title, f.genre, f.releaseDate, f.runtime, f.fsk, f.country, f.year, f.director, f.cast, f.synopsis],
    ['Ein Film', 'Drama', '2027-01-10', 150, 6, 'Deutschland', 1927, 'Fritz Lang', ['A B', 'C D'], 'Handlung.'],
  );
  assert.equal(parseFilmPage('<h1>404</h1>'), null);
});

test('preview list yields start dates', () => {
  const html = '<article data-preview-film data-title="Bald"><a href="/kinofilm/bald-9">Bald</a><p>Kinostart: 10.01.2027</p></article>';
  assert.deepEqual(parsePreview(html), [{ kpId: '9', slug: 'bald-9', title: 'Bald', releaseDate: '2027-01-10' }]);
});

const OLD = {
  films: [
    { id: '316773', title: 'Dune: Part Three', runtime: 150, year: 2026, director: 'Denis Villeneuve', aliasIds: ['999'] },
    { id: '100', title: 'Die Reise', runtime: 100, year: 2026, director: 'Ann Autor' },
  ],
  cinemas: [
    { id: '30241', name: 'Zoo Palast', address: null },
    { id: '30236', name: 'Cineplex Titania', address: 'Gutsmuthsstr. 27-28 12163 Berlin - Steglitz', lat: 52.4641, lon: 13.3266 },
    { id: '30300', name: 'UCI Luxe Mercedes Platz', address: 'Mildred-Harnack-Str. 13 10243 Berlin', lat: 52.506, lon: 13.442 },
  ],
};
const registry = () => { const r = emptyRegistry(); remember(r, OLD); return r; };

test('known films keep their id under the new source', () => {
  const r = registry();
  assert.equal(findFilm(r, { kpId: '1', title: 'Dune: Part Three 3D', runtime: 150 }), '316773');
  assert.equal(findFilm(r, { kpId: '2', title: 'Die große Reise', runtime: 100, year: 2026, director: 'Ann Autor' }), '100');
  assert.equal(findFilm(r, { kpId: '3', title: 'Dune: Part Three', runtime: 90 }), null, 'other runtime is another film');
  assert.equal(findFilm(r, { kpId: '4', title: 'Etwas Neues' }), null);
});

test('the source id wins once learned, and aliases survive updates', () => {
  const r = registry();
  remember(r, { films: [{ id: '316773', title: 'Dune 3', kpIds: ['412575'] }] }, { overwrite: true });
  assert.equal(findFilm(r, { kpId: '412575', title: 'Anders' }), '316773');
  assert.deepEqual(r.films['316773'].aliasIds, ['999']);
});

test('cinemas keep their id; unknown ones get a new one', () => {
  const ids = assignCinemas(registry(), [
    { kpId: '1', name: 'Zoo-Palast', address: 'Hardenberg Straße 29a, 10623 Berlin' },
    { kpId: '2', name: 'Cineplex Titania', address: 'Gutsmuthsstraße 27, 12163 Berlin', lat: 52.4641, lon: 13.3266 },
    { kpId: '3', name: 'UCI KINOWELT Berlin - East Side Gallery | Luxe', address: 'Mildred-Harnack-Straße 13, 10243 Berlin', lat: 52.506, lon: 13.4419 },
    { kpId: '4', name: 'Ganz Neu', address: 'Anderswo 1, 10115 Berlin' },
  ]);
  assert.deepEqual(['1', '2', '3', '4'].map((k) => ids.get(k)), ['30241', '30236', '30300', 'kp-c4']);
});

test('language and year notes do not break a match, duplicates become aliases', () => {
  const r = emptyRegistry();
  remember(r, { films: [{ id: '1', title: 'Vaterland' }, { id: '2', title: 'Vaterland (OmU)' }, { id: '3', title: 'Momo', year: 1986 }, { id: '4', title: 'Momo', year: 2025 }] });
  assert.equal(findFilm(r, { kpId: '9', title: 'Vaterland (2026)' }), '1');
  assert.deepEqual(siblingIds(r, '1'), ['2']);
  assert.deepEqual(siblingIds(r, '3'), []);
});

test('of two films with one title the fitting one wins', () => {
  const r = emptyRegistry();
  remember(r, { films: [{ id: '1', title: 'Vaterland', year: 1994 }, { id: '2', title: 'Vaterland (OmU)', year: 2026, runtime: 82 }] });
  assert.equal(findFilm(r, { kpId: '9', title: 'Vaterland', runtime: 81 }), '2');
});
