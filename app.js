'use strict';

// Plays the album planner's demos on a phone. It reads the zip that Export makes
// in the planner, copies the songs into the phone's own storage, and needs no
// connection after that. Nothing is ever sent anywhere.

const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const fmt = t => { const n = Math.floor(t || 0); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`; };
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(Infinity).filter(k => k != null && k !== false));
  return el;
}

const PATHS = {
  play: '<path d="M5 3.2v9.6a.6.6 0 0 0 .92.5l7.4-4.8a.6.6 0 0 0 0-1L5.92 2.7A.6.6 0 0 0 5 3.2Z"/>',
  pause: '<path d="M4.500 3h2.400v10H4.500zM9.100 3h2.400v10H9.100z"/>',
  prev: '<path d="M3.300 3.500h1.400v9H3.300zM12.500 4v8L6.500 8z"/>',
  next: '<path d="M11.300 3.500h1.400v9h-1.400zM3.500 4v8l6-4z"/>',
};
function ic(name, size = 18) {
  const t = document.createElement('template');
  t.innerHTML = `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="currentColor" aria-hidden="true">${PATHS[name]}</svg>`;
  return t.content.firstChild;
}

let toastTimer = 0;
function toast(message, ms = 5000) {
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, ms);
}

/* ---------------------------------------------------------------- storage */

// audio and peaks are keyed by the planner's file fingerprint, meta holds the plan.
let handle = null;
function database() {
  handle ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('album-player', 1);
    req.onupgradeneeded = () => ['audio', 'peaks', 'meta'].forEach(s => req.result.createObjectStore(s));
    req.onsuccess = () => { req.result.onclose = () => { handle = null; }; resolve(req.result); };
    req.onerror = () => { handle = null; reject(req.error); };
  });
  return handle;
}
async function store(name, mode, fn, again = true) {
  try {
    const db = await database();
    return await new Promise((resolve, reject) => {
      const t = db.transaction(name, mode), req = fn(t.objectStore(name));
      t.oncomplete = () => resolve(req.result);
      t.onerror = t.onabort = () => reject(t.error || req.error);
    });
  } catch (err) {
    // iOS can drop the connection while the app is in the background: reopen once.
    if (!again || err?.name === 'QuotaExceededError') throw err;
    handle = null;
    return store(name, mode, fn, false);
  }
}
const get = (name, key) => store(name, 'readonly', s => s.get(key));
const put = (name, key, value) => store(name, 'readwrite', s => s.put(value, key));
const drop = (name, key) => store(name, 'readwrite', s => s.delete(key));
const keysOf = name => store(name, 'readonly', s => s.getAllKeys());

/* --------------------------------------------------------------- zip files */

/** List a zip without loading it: name -> where it sits in the file. */
async function openZip(file) {
  const tail = new DataView(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
  let e = tail.byteLength - 22;
  while (e >= 0 && tail.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) return null;
  const count = tail.getUint16(e + 10, true), size = tail.getUint32(e + 12, true), start = tail.getUint32(e + 16, true);
  const buf = await file.slice(start, start + size).arrayBuffer(), dir = new DataView(buf);
  const text = new TextDecoder(), entries = new Map();
  for (let i = 0, p = 0; i < count && dir.getUint32(p, true) === 0x02014b50; i++) {
    const n = dir.getUint16(p + 28, true);
    entries.set(text.decode(new Uint8Array(buf, p + 46, n)), {
      packed: dir.getUint16(p + 10, true) !== 0, size: dir.getUint32(p + 20, true), at: dir.getUint32(p + 42, true),
    });
    p += 46 + n + dir.getUint16(p + 30, true) + dir.getUint16(p + 32, true);
  }
  const read = async name => {
    const it = entries.get(name);
    if (!it) return null;
    const head = new DataView(await file.slice(it.at, it.at + 30).arrayBuffer());
    const from = it.at + 30 + head.getUint16(26, true) + head.getUint16(28, true);
    const part = file.slice(from, from + it.size);
    return it.packed ? new Response(part.stream().pipeThrough(new DecompressionStream('deflate-raw'))) : part;
  };
  return { has: name => entries.has(name), bytes: async name => (await read(name))?.arrayBuffer(), json: async name => { const r = await read(name); return r && JSON.parse(await r.text()); } };
}

/* -------------------------------------------------------------------- plan */

const TIERS = ['S', 'A-S', 'A', 'B-A', 'B'];
const SECTIONS = { album: 'Album', bench: 'Not on the album', collab: 'Collabs' };
let plan = null; // { at, songs: { id: song }, order: { album, bench, collab } }

/** Keep only what the player needs, in the order the planner shows it. */
function slim(state, at, zip) {
  const songs = {};
  for (const s of Object.values(state.songs)) {
    const versions = s.versions.filter(v => !v.missing && zip.has(`Album Planning App/${v.file}`))
      .map(v => ({ id: v.id, fp: v.fp, label: v.label, file: v.file, duration: v.duration }));
    if (versions.length) songs[s.id] = { id: s.id, base: s.base, title: s.title, tier: s.tier, collab: s.collab, active: s.active, versions };
  }
  const rank = s => (TIERS.indexOf(s.tier) + TIERS.length + 1) % (TIERS.length + 1) || TIERS.length + 1;
  const onAlbum = s => ['S', 'A-S', 'A'].includes(s.tier);
  const belongs = { album: onAlbum, bench: s => !onAlbum(s) && !s.collab, collab: s => s.collab };
  const order = {};
  for (const [sec, test] of Object.entries(belongs)) {
    const ids = Object.values(songs).filter(test).sort((a, b) => rank(a) - rank(b) || a.base.localeCompare(b.base, undefined, { numeric: true })).map(s => s.id);
    const kept = [...new Set(state.order?.[sec] || [])].filter(id => ids.includes(id));
    order[sec] = [...kept, ...ids.filter(id => !kept.includes(id))];
  }
  return { at, songs, order };
}

const nameOf = s => s.title || s.base;
const picks = JSON.parse(localStorage.getItem('picks') || '{}'); // song id -> version last played here
const pickOf = s => s.versions.find(v => v.id === picks[s.id]) || s.versions.find(v => v.id === s.active) || s.versions[0];

/* ----------------------------------------------------------------- loading */

let loading = false;
async function load(file) {
  if (!file || loading) return;
  loading = true;
  pause();
  try {
    if (!('DecompressionStream' in window)) throw new Error('This needs iOS 16.4 or later.');
    progress('Opening the file', 0, 1);
    navigator.storage?.persist?.().catch(() => {});
    const zip = await openZip(file);
    const state = await zip?.json('Album Planning App/app/data/planner.json');
    if (!state?.songs) throw new Error('That file is not an album save. Pick the zip that Export made.');
    const next = slim(state, (await zip.json('save.json'))?.at || null, zip);
    const versions = [...new Map(Object.values(next.songs).flatMap(s => s.versions).map(v => [v.fp, v])).values()];
    const have = new Set(await keysOf('audio')), drawn = new Set(await keysOf('peaks'));
    let done = 0;
    for (const v of versions) {
      progress(`Copying ${++done} of ${versions.length}`, done, versions.length);
      if (!have.has(v.fp)) await put('audio', v.fp, await zip.bytes(`Album Planning App/${v.file}`));
      if (!drawn.has(v.fp)) {
        const data = await zip.json(`Album Planning App/app/data/peaks/${v.fp}.json`);
        if (data) await put('peaks', v.fp, data);
      }
    }
    await put('meta', 'plan', next);
    plan = next;
    for (const id of Object.keys(picks)) delete picks[id]; // start from the planner's choices again
    localStorage.setItem('picks', '{}');
    const wanted = new Set(versions.map(v => v.fp));
    for (const name of ['audio', 'peaks']) for (const fp of await keysOf(name)) if (!wanted.has(fp)) await drop(name, fp);
    const song = plan.songs[P.song?.id], v = song?.versions.find(x => x.id === P.v.id);
    if (!v || v.fp !== P.v.fp) clearPlayer(); else Object.assign(P, { song, v, sec: plan.order[P.sec].includes(song.id) ? P.sec : Object.keys(SECTIONS).find(k => plan.order[k].includes(song.id)) });
    toast(`${plural(versions.length, 'version')} saved on this phone`);
  } catch (err) {
    console.warn(err);
    toast(err?.name === 'QuotaExceededError' ? 'There is not enough free space on this phone.'
      : err?.name === 'NotReadableError' ? 'The file could not be read. Let it finish downloading in Files, then try again.'
      : err?.message || 'That did not work. Try again.', 9000);
  }
  loading = false;
  render();
}

function progress(text, value, max) {
  const bar = $('progress');
  if (bar) { bar.value = value; bar.max = max; $('#step').textContent = text; return; }
  $('#dock').hidden = true;
  $('#page').replaceChildren(h('div', { class: 'card' }, h('h1', {}, 'Loading songs'), h('p', { id: 'step' }, text), h('progress', { max, value }), h('p', {}, 'Keep this open until it finishes.')));
}

/* ------------------------------------------------------------------ player */

// An <audio> tag, not decoded audio like the planner uses: it is what keeps
// playing on an iPhone once the screen locks.
const audio = new Audio();
audio.preload = 'auto';
const P = { song: null, v: null, sec: null, on: false, t: 0, src: null, jump: null, drag: null, peaks: null, turn: 0 };
const urls = new Map(); // fingerprint -> blob address, for what is playing and what may be next

async function ready(fp) {
  if (urls.has(fp)) return;
  const bytes = await get('audio', fp);
  if (!bytes) throw new Error('missing');
  if (!urls.has(fp)) urls.set(fp, URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' })));
}

/** Where we are, including a spot we are about to jump to. */
const position = () => P.drag ?? P.jump ?? (P.src && P.src === P.v?.fp ? audio.currentTime : P.t);
const lengthOf = () => P.v?.duration || (Number.isFinite(audio.duration) ? audio.duration : 0);

let unlocked = false;
/** iOS only lets a tap start sound, and reading a song takes longer than the tap lasts. */
function unlock() {
  if (unlocked) return;
  unlocked = true;
  audio.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAAAAAAA';
  audio.play().catch(() => {});
}

function play(song, v, sec, t = 0) {
  unlock();
  const turn = ++P.turn;
  if (t > (v.duration || Infinity) - 0.5) t = 0;
  if (P.v?.fp !== v.fp) P.peaks = null;
  Object.assign(P, { song, v, sec, t, on: true, src: null, jump: null, drag: null });
  picks[song.id] = v.id;
  localStorage.setItem('picks', JSON.stringify(picks));
  const go = () => {
    P.src = v.fp;
    P.jump = t > 0 ? t : null;
    audio.src = urls.get(v.fp);
    audio.play().catch(err => { if (turn === P.turn && err.name !== 'AbortError') { P.on = false; sync(); } });
    describe();
    around();
  };
  // Start inside the tap when possible. From the lock screen it is the only way.
  if (urls.has(v.fp)) go();
  else ready(v.fp).then(() => { if (turn === P.turn) go(); }, () => { if (turn === P.turn) { P.on = false; sync(); toast(`${v.file} is not on this phone. Load the songs again.`); } });
  showPeaks();
  sync();
}

/** Have the other versions and the songs either side in hand, and let go of the rest. */
async function around() {
  const near = [P.v, ...P.song.versions, ...[1, -1].map(step => plan.songs[neighbour(step)]).filter(Boolean).map(pickOf)].map(v => v.fp);
  for (const [fp, url] of urls) if (!near.includes(fp)) { URL.revokeObjectURL(url); urls.delete(fp); }
  for (const fp of near) await ready(fp).catch(() => {});
}
const neighbour = step => { const list = plan.order[P.sec], at = list.indexOf(P.song.id); return at < 0 ? null : list[at + step]; };

function pause() {
  if (P.src) P.t = position();
  P.turn++;
  P.on = false;
  audio.pause();
  sync();
  remember();
}
function resume() {
  if (!P.v) return;
  if (P.src !== P.v.fp) return play(P.song, P.v, P.sec, P.t);
  P.on = true;
  audio.play().catch(() => { P.on = false; sync(); });
  sync();
}
const toggle = () => (P.on ? pause() : resume());

function seek(t) {
  if (!P.v) return;
  t = clamp(t, 0, Math.max(0, lengthOf() - 0.25));
  P.t = t;
  if (P.src === P.v.fp) {
    P.jump = t;
    if (audio.readyState) audio.currentTime = t;
  }
  tellPosition();
  draw();
}

function skip(step) {
  if (!P.v) return;
  const id = neighbour(step);
  if (step < 0 && (position() > 3 || !id)) return seek(0);
  if (id) play(plan.songs[id], pickOf(plan.songs[id]), P.sec);
}
function tapSong(song, sec) {
  if (P.song?.id === song.id) { P.sec = sec; toggle(); } else play(song, pickOf(song), sec);
}
/** Same song: carry on from the same spot. Another song: start it. */
function tapVersion(song, v, sec) {
  if (P.v?.id === v.id) { if (!P.on) resume(); } else play(song, v, sec, P.song?.id === song.id ? position() : 0);
}

function clearPlayer() {
  audio.removeAttribute('src');
  audio.load();
  Object.assign(P, { song: null, v: null, sec: null, on: false, t: 0, src: null, jump: null, drag: null, peaks: null });
  localStorage.removeItem('last');
}
const remember = () => { if (P.v) localStorage.setItem('last', JSON.stringify({ song: P.song.id, v: P.v.id, sec: P.sec, t: position() })); };

audio.addEventListener('loadedmetadata', () => { if (P.src && P.jump != null) audio.currentTime = P.jump; tellPosition(); });
audio.addEventListener('seeked', () => { if (P.src) { P.jump = null; tellPosition(); draw(); } });
audio.addEventListener('playing', () => { if (P.src) { P.on = true; sync(); tellPosition(); } });
audio.addEventListener('pause', () => { // a call, headphones out, or the lock screen
  if (P.src && audio.paused && !audio.ended && P.on) { P.on = false; P.t = position(); sync(); remember(); }
});
audio.addEventListener('ended', () => {
  if (!P.src) return;
  if (neighbour(1)) return skip(1);
  P.on = false;
  seek(0);
  sync();
});
audio.addEventListener('error', () => {
  if (!P.src || !audio.error) return;
  P.on = false;
  P.src = null;
  sync();
  toast(`Couldn't play ${P.v.file}`);
});
document.addEventListener('visibilitychange', () => { if (document.hidden) remember(); else { sync(); draw(); } });

/* ------------------------------------------------------------- lock screen */

const media = navigator.mediaSession;
function describe() {
  if (!media) return;
  media.metadata = new MediaMetadata({
    title: nameOf(P.song), artist: P.song.versions.length > 1 ? P.v.label : SECTIONS[P.sec], album: SECTIONS[P.sec],
    artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
}
function tellPosition() {
  const duration = lengthOf();
  if (media?.setPositionState && duration) try { media.setPositionState({ duration, playbackRate: 1, position: clamp(position(), 0, duration) }); } catch { /* not worth stopping for */ }
}
if (media) for (const [action, fn] of Object.entries({
  play: resume, pause, previoustrack: () => skip(-1), nexttrack: () => skip(1), seekto: e => seek(e.seekTime),
})) try { media.setActionHandler(action, fn); } catch { /* older iOS */ }

/* ---------------------------------------------------------------- the page */

function titleEl(song) {
  const m = !song.title && song.base.match(/^(IMG_)(.+)$/);
  return h('span', { class: 'name' }, m ? [h('span', { class: 'prefix' }, m[1]), m[2]] : nameOf(song));
}
const versionsEl = (song, sec) => song.versions.length > 1 && h('div', { class: 'seg', role: 'group', 'aria-label': `Version of ${nameOf(song)}`, 'data-seg': song.id },
  song.versions.map(v => h('button', { 'data-v': v.id, onclick: () => tapVersion(song, v, sec) }, v.label)));

function row(song, sec, i) {
  const spot = sec === 'collab' ? plan.order.album.indexOf(song.id) + 1 : 0;
  const sub = spot ? `Track ${spot} on the album` : sec !== 'collab' && song.collab ? 'Collab' : '';
  return h('li', { class: `row t-${song.tier}`, 'data-song': song.id },
    h('button', { class: 'hit', onclick: () => tapSong(song, sec) },
      sec === 'album' && h('span', { class: 'num' }, i + 1), h('span', { class: 'face' }),
      h('span', { class: 'title' }, titleEl(song), sub && h('span', { class: 'sub' }, sub))),
    versionsEl(song, sec),
    h('span', { class: `badge t-${song.tier}` }, song.tier ? song.tier.replace('-', '/') : '–'));
}

function render() {
  const pick = () => $('#pick').click();
  if (!plan) {
    $('#dock').hidden = true;
    document.body.classList.remove('has-dock');
    // Safari and the Home Screen app keep separate storage, so install first.
    const inSafari = navigator.standalone === false;
    return $('#page').replaceChildren(inSafari
      ? h('div', { class: 'card' }, h('h1', {}, 'Add this to your Home Screen'),
        h('p', {}, 'The songs are kept inside the Home Screen app, so do this before loading them.'),
        h('ol', {}, h('li', {}, 'Tap the ', h('b', {}, 'Share'), ' button in Safari.'), h('li', {}, 'Choose ', h('b', {}, 'Add to Home Screen'), '. If it offers ', h('b', {}, 'Open as Web App'), ', leave that on.'), h('li', {}, 'Open ', h('b', {}, 'Album'), ' from the Home Screen.')))
      : h('div', { class: 'card' }, h('h1', {}, 'Load your songs'),
        h('ol', {}, h('li', {}, 'In the planner on your computer, press ', h('b', {}, 'Export'), '.'), h('li', {}, 'Get the zip from the ', h('b', {}, 'Album Saves'), ' folder onto this phone, for example through OneDrive.'), h('li', {}, 'Pick that zip here. After that it all works offline.')),
        h('button', { class: 'btn primary', onclick: pick }, 'Choose the zip')));
  }
  const saved = plan.at && new Date(plan.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  $('#page').replaceChildren(
    h('header', { class: 'head' }, h('div', {}, h('h1', {}, 'Album player'), saved && h('p', {}, `Exported ${saved}`)), h('button', { class: 'btn', onclick: pick }, 'Update')),
    ...Object.entries(SECTIONS).filter(([sec]) => plan.order[sec].length).map(([sec, title]) => h('section', { class: sec },
      h('h2', {}, title), h('ol', { class: 'list' }, plan.order[sec].map((id, i) => row(plan.songs[id], sec, i))))));
  sync();
}

function buildDock() {
  const wave = h('canvas', { id: 'wave', role: 'slider', tabindex: 0, 'aria-label': 'Position in the song', 'aria-valuemin': 0 });
  const at = e => { const r = wave.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * lengthOf(); };
  // Follow the finger, then jump when it lifts.
  wave.addEventListener('pointerdown', e => { if (e.button || !P.v) return; wave.setPointerCapture(e.pointerId); P.drag = at(e); draw(); });
  wave.addEventListener('pointermove', e => { if (P.drag != null) { P.drag = at(e); draw(); } });
  wave.addEventListener('pointerup', () => { if (P.drag != null) { const t = P.drag; P.drag = null; seek(t); } });
  wave.addEventListener('pointercancel', () => { P.drag = null; draw(); });
  wave.addEventListener('keydown', e => { const step = { ArrowLeft: -5, ArrowRight: 5 }[e.key]; if (step) { e.preventDefault(); seek(position() + step); } });
  $('#dock').append(h('div', { class: 'dock-in' },
    h('div', { class: 'title', id: 'now' }), wave,
    h('div', { class: 'keys' }, h('div', { id: 'now-versions' }),
      h('div', { class: 'move' },
        h('button', { class: 'key', 'aria-label': 'Previous song', onclick: () => skip(-1) }, ic('prev', 22)),
        h('button', { class: 'key big', id: 'toggle', onclick: toggle }),
        h('button', { class: 'key', 'aria-label': 'Next song', onclick: () => skip(1) }, ic('next', 22))),
      h('span', { class: 'time', id: 'time' }))));
}

/** Bring every button in line with what is playing. */
function sync() {
  if (!plan || loading) return;
  for (const el of $$('.row')) {
    const mine = el.dataset.song === P.song?.id, on = mine && P.on;
    el.classList.toggle('on', mine);
    el.querySelector('.face').replaceChildren(ic(on ? 'pause' : 'play'));
    el.querySelector('.hit').setAttribute('aria-label', `${on ? 'Pause' : 'Play'} ${nameOf(plan.songs[el.dataset.song])}`);
  }
  $('#dock').hidden = !P.v;
  document.body.classList.toggle('has-dock', !!P.v);
  if (P.v) {
    $('#now').replaceChildren(titleEl(P.song), h('span', { class: 'sub' }, P.v.file));
    if ($('#now-versions').dataset.key !== P.sec + P.song.id) {
      $('#now-versions').dataset.key = P.sec + P.song.id;
      $('#now-versions').replaceChildren(versionsEl(P.song, P.sec) || '');
    }
    $('#toggle').replaceChildren(ic(P.on ? 'pause' : 'play', 26));
    $('#toggle').setAttribute('aria-label', P.on ? 'Pause' : 'Play');
  }
  for (const seg of $$('[data-seg]')) {
    const now = pickOf(plan.songs[seg.dataset.seg]).id;
    for (const b of seg.children) b.setAttribute('aria-pressed', String(b.dataset.v === now));
  }
  draw();
  tick();
}

let ticking = false;
function tick() {
  if (ticking || !P.on) return;
  ticking = true;
  requestAnimationFrame(() => { ticking = false; if (P.on) { draw(); tick(); } });
}

/* ---------------------------------------------------------------- waveform */

const PEAK_RATE = 25; // the planner's measurements per second
async function showPeaks() {
  const fp = P.v.fp;
  if (P.peaks) return;
  const data = await get('peaks', fp).catch(() => null);
  if (!data || P.v?.fp !== fp) return;
  P.peaks = { ...data, top: Math.max(1, ...data.peak), topRms: Math.max(1, ...data.rms) };
  draw();
}

function draw() {
  const cv = $('#wave');
  if (!P.v || !cv || !cv.clientWidth) return;
  const W = cv.clientWidth, H = cv.clientHeight, dpr = window.devicePixelRatio || 1, dur = lengthOf() || 1, now = position();
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d'), mid = H / 2, room = H / 2 - 3, step = 3, data = P.peaks;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  for (let x = 0; x < W; x += step) {
    const a = Math.floor(x / W * dur * PEAK_RATE), b = Math.max(a + 1, Math.ceil((x + step) / W * dur * PEAK_RATE));
    let p = 0, r = 0;
    if (data) for (let i = a; i < b && i < data.peak.length; i++) { p = Math.max(p, data.peak[i]); r = Math.max(r, data.rms[i]); }
    const played = x / W * dur < now, hp = Math.max(0.5, data ? p / data.top * room : 0), hr = Math.min(hp, Math.max(0.5, data ? r / data.topRms * room * 0.86 : 0));
    g.fillStyle = played ? '#e8e8e6' : '#8b8f96';
    g.globalAlpha = played ? 0.3 : 0.25;
    g.fillRect(x, mid - hp, 2, hp * 2);
    g.globalAlpha = played ? 1 : 0.7;
    g.fillRect(x, mid - hr, 2, hr * 2);
  }
  g.globalAlpha = 1;
  g.fillStyle = '#fff';
  g.fillRect(clamp(now / dur * W - 1, 0, W - 2), 0, 2, H);
  const text = `${fmt(now)} / ${fmt(dur)}`;
  if ($('#time').textContent !== text) {
    $('#time').textContent = text;
    cv.setAttribute('aria-valuemax', Math.floor(dur));
    cv.setAttribute('aria-valuenow', Math.floor(now));
    cv.setAttribute('aria-valuetext', text);
  }
}
window.addEventListener('resize', draw);

/* ------------------------------------------------------------------- start */

$('#pick').addEventListener('change', e => { const file = e.target.files[0]; e.target.value = ''; load(file); });
navigator.serviceWorker?.register('sw.js').catch(err => console.warn(err));

(async () => {
  buildDock();
  plan = await get('meta', 'plan').catch(() => null) || null;
  const last = plan && JSON.parse(localStorage.getItem('last') || 'null');
  const song = last && plan.songs[last.song], v = song?.versions.find(x => x.id === last.v);
  if (v && plan.order[last.sec]?.includes(song.id)) {
    Object.assign(P, { song, v, sec: last.sec, t: last.t || 0 });
    showPeaks();
    around();
  }
  render();
})();
