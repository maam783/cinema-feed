import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseShowing, parseCinemas, parseMovie, versionOf, getAll } from '../src/cineamo.js';
import { emptyRegistry, remember, findFilm, siblingIds, assignCinemas } from '../src/ids.js';

const showing = (over) => ({
  name: 'Ein Film', state: 'scheduled', startDatetime: '2026-12-31T23:30:00Z', movieId: 7,
  language: 'deu', isOriginalLanguage: false, isSubtitled: false, ...over,
});

test('showings are read in Berlin time with language and format', () => {
  const { film, showtime } = parseShowing(showing({ name: 'Ein Film (OmU) 3D' }));
  assert.equal(film.title, 'Ein Film');
  assert.deepEqual(showtime, { date: '2027-01-01', time: '00:30', version: 'OmU', format: '3D' });
  assert.equal(versionOf(showing({ language: 'eng', isOriginalLanguage: true })), 'OV');
  assert.equal(versionOf(showing({ isOriginalLanguage: true })), 'DE', 'German original');
  assert.equal(parseShowing(showing({ state: 'cancelled' })), null);
});

test('cinemas are chosen by distance, not by city name', () => {
  const list = parseCinemas([
    { id: 1, name: 'Spandau', latitude: '52.53', longitude: '13.20', street: 'Weg 1', postalCode: '13597', city: 'Spandau' },
    { id: 2, name: 'Bautzen', latitude: '51.18', longitude: '14.42' },
    { id: 3, name: 'Zu', latitude: '52.52', longitude: '13.40', isActive: false },
  ]);
  assert.deepEqual(list.map((c) => [c.srcId, c.address, c.district]), [['1', 'Weg 1, 13597 Spandau', null]]);
});

test('movie details yield the metadata', () => {
  const m = parseMovie({ runtime: 75, releaseDate: '2026-11-12', posterPath: '/a.jpg', genres: [{ name: 'Comedy' }], credits: { crew: [{ job: 'Director', name: 'R S' }] } });
  assert.deepEqual([m.year, m.director, m.tmdbGenres, m.poster], [2026, 'R S', ['Komödie'], 'https://image.tmdb.org/t/p/w500/a.jpg']);
});

test('paging follows next links and fails as a whole', async () => {
  const pages = { a: { _embedded: { x: [1] }, _links: { next: { href: 'b' } } }, b: { _embedded: { x: [2] } } };
  assert.deepEqual(await getAll('a', 'x', async (p) => pages[p]), [1, 2]);
  assert.equal(await getAll('a', 'x', async (p) => (p === 'a' ? pages.a : null)), null);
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
  assert.equal(findFilm(r, { srcId: '1', title: 'Dune: Part Three 3D', runtime: 150 }), '316773');
  assert.equal(findFilm(r, { srcId: '2', title: 'Die große Reise', runtime: 100, year: 2026, director: 'Ann Autor' }), '100');
  assert.equal(findFilm(r, { srcId: '3', title: 'Dune: Part Three', runtime: 90 }), null, 'other runtime is another film');
  assert.equal(findFilm(r, { srcId: '4', title: 'Etwas Neues' }), null);
});

test('the source id wins once learned, and aliases survive updates', () => {
  const r = registry();
  remember(r, { films: [{ id: '316773', title: 'Dune 3', srcIds: ['412575'] }] }, { overwrite: true });
  assert.equal(findFilm(r, { srcId: '412575', title: 'Anders' }), '316773');
  assert.deepEqual(r.films['316773'].aliasIds, ['999']);
});

test('cinemas keep their id; unknown ones get a new one', () => {
  const ids = assignCinemas(registry(), [
    { srcId: '1', name: 'Zoo-Palast', address: 'Hardenberg Straße 29a, 10623 Berlin' },
    { srcId: '2', name: 'Cineplex Titania', address: 'Gutsmuthsstraße 27, 12163 Berlin', lat: 52.4641, lon: 13.3266 },
    { srcId: '3', name: 'UCI KINOWELT Berlin - East Side Gallery | Luxe', address: 'Mildred-Harnack-Straße 13, 10243 Berlin', lat: 52.506, lon: 13.4419 },
    { srcId: '4', name: 'Ganz Neu', address: 'Anderswo 1, 10115 Berlin' },
  ]);
  assert.deepEqual(['1', '2', '3', '4'].map((k) => ids.get(k)), ['30241', '30236', '30300', 'cm-c4']);
});

test('language and year notes do not break a match, duplicates become aliases', () => {
  const r = emptyRegistry();
  remember(r, { films: [{ id: '1', title: 'Vaterland' }, { id: '2', title: 'Vaterland (OmU)' }, { id: '3', title: 'Momo', year: 1986 }, { id: '4', title: 'Momo', year: 2025 }] });
  assert.equal(findFilm(r, { srcId: '9', title: 'Vaterland (2026)' }), '1');
  assert.deepEqual(siblingIds(r, '1'), ['2']);
  assert.deepEqual(siblingIds(r, '3'), []);
});

test('of two films with one title the fitting one wins', () => {
  const r = emptyRegistry();
  remember(r, { films: [{ id: '1', title: 'Vaterland', year: 1994 }, { id: '2', title: 'Vaterland (OmU)', year: 2026, runtime: 82 }] });
  assert.equal(findFilm(r, { srcId: '9', title: 'Vaterland', runtime: 81 }), '2');
});

test('a moved postcode or a compound name keeps the cinema id', () => {
  const r = emptyRegistry();
  remember(r, { cinemas: [
    { id: '30231', name: 'Rollberg Kinos', address: 'Rollbergstr. 70 12049 Berlin', lat: 52.4784, lon: 13.4261 },
    { id: '30211', name: 'BrotfabrikKINO', address: 'Prenzlauer Promenade 3 13086 Berlin', lat: 52.55263, lon: 13.43044 },
  ] });
  const ids = assignCinemas(r, [
    { srcId: '1', name: 'Yorck Rollberg', address: 'Rollbergstraße 70, 12053 Berlin', lat: 52.4785, lon: 13.4287 },
    { srcId: '2', name: 'Brotfabrik im Kunstzentrum', address: 'Caligariplatz 3, 13086 Berlin', lat: 52.5522, lon: 13.4305 },
  ]);
  assert.deepEqual([ids.get('1'), ids.get('2')], ['30231', '30211']);
});
