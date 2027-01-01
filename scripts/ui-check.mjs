// Checks the real control page, feature by feature, in a hidden window
// against the fake Live (laid out like a worship multitrack set).
//
//   npm run test:ui        (builds first; part of `npm run check`)
//
// Every feature that has been added gets a check here, so a later change
// that breaks it is caught before it's committed. Exits 1 on any failure.

import { app, BrowserWindow } from 'electron';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import http from 'node:http';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLAUDE_TEST_KEY, startFakeClaude } from '../test/fake-claude.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const consoleErrors = [];
let fake = null;
let server = null;
let shepherd = null;
let claude = null;
let loki = null; // a stand-in for the log server: takes everything, counts the requests

/**
 * A stand-in for Shepherd's Integration API (/api/v1, Bearer key, scope services:read): one Sunday
 * plan, two days from now, with Morning Light in A (its locator says G) and River Wide in Bb.
 */
const SHEPHERD_TEST_KEY = 'shp_uicheck_test_key';
async function startFakeShepherd() {
  const starts = new Date(Date.now() + 2 * 86400_000).toISOString();
  const plan = {
    id: 'plan1', title: 'Living Water', service_type: { id: 'st', name: 'Sunday Morning' }, starts_at: starts, updated_at: starts,
    items: [['Morning Light', 'A'], ['River Wide', 'Bb'], ['Doxology', 'G']].map(([title, key]) => ({ kind: 'song', title, key, song: { title, key } })),
  };
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${SHEPHERD_TEST_KEY}`) return json(401, { error: 'Unauthorized' });
    if (url.pathname === '/api/v1/ping') return json(200, { ok: true, app: 'Ablecon', scopes: ['services:read'] });
    if (url.pathname === '/api/v1/services/plans') return json(200, { plans: [{ ...plan, items: undefined }] });
    if (url.pathname === '/api/v1/services/plans/plan1') return json(200, plan);
    return json(404, { error: 'Not found' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return srv;
}

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✔' : '✖'} ${name}${ok || !detail ? '' : `\n    ${detail}`}`);
}

async function freeUdpPort() {
  const s = dgram.createSocket('udp4');
  await new Promise((r) => s.bind(0, '127.0.0.1', r));
  const { port } = s.address();
  s.close();
  return port;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A mono 16-bit WAV: silent for the first half, then loud chords (I–V–vi–IV in a major key, or
 * i–VI–III–VII in a minor key, tonic as a MIDI note), so the waveform check can see the drawing
 * follow the audio.
 */
function halfLoudWav(seconds, tonic, minor = false, rate = 8000) {
  const t = tonic;
  const chords = minor
    ? [[t - 12, t, t + 3, t + 7], [t - 4, t + 8, t + 12, t + 15], [t - 9, t + 3, t + 7, t + 10], [t - 2, t + 10, t + 14, t + 17]]
    : [[t - 12, t, t + 4, t + 7], [t - 5, t + 7, t + 11, t + 14], [t - 3, t + 9, t + 12, t + 16], [t - 7, t + 5, t + 9, t + 12]];
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  const per = rate * 2; // two seconds a chord
  for (let i = n >> 1; i < n; i++) {
    const notes = chords[Math.floor((i - (n >> 1)) / per) % chords.length];
    let v = 0;
    for (const midi of notes) {
      const f = 440 * 2 ** ((midi - 69) / 12);
      v += Math.sin((2 * Math.PI * f * i) / rate) + 0.4 * Math.sin((4 * Math.PI * f * i) / rate);
    }
    buf.writeInt16LE(Math.round((v / (notes.length * 1.4)) * 30000), 44 + i * 2);
  }
  return buf;
}

async function main() {
  const livePort = await freeUdpPort();
  // The fake set's stems were "recorded" at 120 BPM: a song of B beats lasts B/2 seconds.
  const audioDir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-ui-audio-'));
  // Morning Light's stems are in A though its marker says (G): Ablecon must go by the marker.
  for (const [title, beats, tonic, minor] of [['Morning Light', 135, 69, false], ['River Wide', 123, 70, false], ['Still Waters', 132, 64, true]]) {
    await writeFile(path.join(audioDir, `${title}.wav`), halfLoudWav(beats / 2, tonic, minor));
  }
  fake = spawn('python3', [path.join(root, 'remote_script/fake_live/fake_live_server.py'), '--port', String(livePort), '--audio-dir', audioDir], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    fake.stdout.once('data', resolve);
    fake.once('error', reject);
  });

  const { startServer } = await import(pathToFileURL(path.join(root, 'dist/server.js')).href);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-ui-'));
  // Prep songs: a made-up MultiTracks folder with one new download waiting (its MultiTrack.als isn't a
  // real set, so the preview says so; building songs is tested in test/songprep.test.ts).
  const prepRoot = await mkdtemp(path.join(os.tmpdir(), 'ablecon-ui-prep-'));
  const newSong = path.join(prepRoot, 'Songs', 'New Song', 'Artist', 'New Song-Album-G-72.00bpm');
  await mkdir(newSong, { recursive: true });
  await writeFile(path.join(newSong, 'MultiTrack.als'), 'not a set');
  await writeFile(path.join(prepRoot, 'reference.als'), 'x');
  // Levels: a prepped song with one ON track whose stem peaks at 0.25 (-12.04 dB): +6.0 dB to reach -6.
  const oldSong = path.join(prepRoot, 'Songs', 'Old Song', 'Artist', 'Old Song-Album-C-70.00bpm');
  await mkdir(path.join(oldSong, 'MultiTracks'), { recursive: true });
  await writeFile(path.join(oldSong, 'MultiTrack.als'), 'not a set');
  const stem = Buffer.alloc(44 + 200);
  stem.write('RIFF', 0, 'latin1'); stem.writeUInt32LE(36 + 200, 4); stem.write('WAVEfmt ', 8, 'latin1');
  stem.writeUInt32LE(16, 16); stem.writeUInt16LE(1, 20); stem.writeUInt16LE(1, 22); stem.writeUInt32LE(44100, 24);
  stem.writeUInt32LE(88200, 28); stem.writeUInt16LE(2, 32); stem.writeUInt16LE(16, 34); stem.write('data', 36, 'latin1');
  stem.writeUInt32LE(200, 40); stem.writeInt16LE(8192, 44 + 20);
  await writeFile(path.join(oldSong, 'MultiTracks', 'Keys.wav'), stem);
  await writeFile(path.join(oldSong, 'Old Song-C-4:4-70.als'), gzipSync(`<?xml version="1.0" encoding="UTF-8"?>
<Ableton><LiveSet><Tracks><AudioTrack Id="1"><Name><EffectiveName Value="Keys" /></Name><DeviceChain><Mixer><Speaker><Manual Value="true" /></Speaker><Volume><Manual Value="1" /></Volume></Mixer>
<MainSequencer><Sample><ArrangerAutomation><Events><AudioClip Id="0" Time="0"><Disabled Value="false" /><SampleRef><FileRef><RelativePath Value="MultiTracks/Keys.wav" /></FileRef></SampleRef><SampleVolume Value="1" /></AudioClip></Events></ArrangerAutomation></Sample></MainSequencer></DeviceChain></AudioTrack></Tracks></LiveSet></Ableton>`));
  await writeFile(path.join(dir, 'songprep.json'), JSON.stringify({ root: prepRoot, reference: 'reference.als' }));
  shepherd = await startFakeShepherd();
  claude = await startFakeClaude();
  loki = http.createServer((req, res) => { req.resume(); req.on('end', () => { loki.asked = req.url; res.writeHead(204).end(); }); });
  await new Promise((r) => loki.listen(0, '127.0.0.1', r));
  server = await startServer({
    port: 0, host: '127.0.0.1', livePort, setlistPath: path.join(dir, 'setlist.json'), publicDir: path.join(root, 'public'), log: () => {},
    shepherdUrl: `http://127.0.0.1:${shepherd.address().port}`, shepherdKey: null,
    claudeUrl: claude.url, claudeKey: null, lokiUrl: null,
  });
  server.controller.scanSettleMs = 40;
  server.controller.panicFadeMs = 400; // PANIC's 2-bar fade, shortened for the checks
  // Session Builder's Separate edits the saved set on disk (tested in test/arrange.test.ts): here it
  // only records what it was asked.
  const separated = [];
  server.controller.separateSet = async (open, at) => {
    separated.push({ at, cues: open.cues.length });
    return { file: '/x.als', backup: '/Backup/x.als', report: { at, shift: 12, stopAt: at, clips: 1, locators: 1, automationPoints: 0, heldPoints: 0, tails: [] } };
  };
  // Swap edits the saved set too (tested in test/swapsong.test.ts): here it only records what it was
  // asked. The prepped song found on the made-up drive is named "River Wide" so its row shows Swap back.
  const swapped = [];
  server.controller.swapSet = async (open, songs, k, source) => {
    swapped.push({ k, source, songs: songs.map((x) => x.name) });
    return { file: '/x.als', backup: `/Backup/swap [${swapped.length}].als`, copied: 3 };
  };
  const realFind = server.controller.findSession;
  server.controller.findSession = async (file) => {
    const found = await realFind(file);
    return found && { ...found, song: 'River Wide' };
  };
  const sectioned = [];
  server.controller.sectionSet = async (open, edit, names, old) => {
    sectioned.push({ edit, names, old });
    return { file: '/x.als', backup: `/Backup/x [${sectioned.length}].als`, report: { edit, length: 0, clipsCut: 0, clipsAdded: 0, clipsRemoved: 0, locatorsAdded: [], locatorsRemoved: [], pointsAdded: 0 } };
  };
  const changed = [];
  server.controller.changeSet = async (open, songs, change, track, step) => {
    changed.push(change);
    // As the real one does: steps for the progress bar, and it takes a moment.
    step?.('Changing the set', 0.3);
    await new Promise((r) => setTimeout(r, 150));
    step?.('Opening it in Live', 0.9);
    await new Promise((r) => setTimeout(r, 150));
    return { backup: '/Backup/x [remove].als', report: { change, clipsMoved: 0, clipsRemoved: 0, locatorsRemoved: [], pointsAdded: 0, pointsRemoved: 0, starts: [] } };
  };
  const putBack = [];
  server.controller.putBackSet = async (open, songs, source) => {
    putBack.push(source);
    return { file: '/x.als', backup: '/Backup/x [put back].als' };
  };

  const win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { backgroundThrottling: false } });
  win.webContents.on('console-message', (event) => {
    const level = event.level ?? event.params?.level;
    const message = event.message ?? event.params?.message ?? '';
    if (level === 'error' || level === 3) consoleErrors.push(message);
  });
  await win.loadURL(`http://127.0.0.1:${server.port}/`);
  // Start as a device that has never been used: no saved look or panel settings.
  await win.webContents.executeJavaScript('localStorage.clear()');
  await win.loadURL(`http://127.0.0.1:${server.port}/`);

  // Runs `body` in the page (it can use the page's own state, position and send).
  const page = (body) => win.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out: ' + fn.toString()); await wait(25); } };
    // Tap like a person: the element gets focus, then the click (a plain
    // .click() from a script doesn't focus, which hid a real bug once).
    const tap = (el) => { if (!el) throw new Error('nothing to tap'); el.focus(); el.click(); };
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => [...document.querySelectorAll(s)];
    const rows = () => $$('#setlist .song');
    const rowTags = (i) => [...rows()[i].querySelectorAll('.tag')].map((t) => t.textContent);
    const chip = (name, group) => $$(group ? '.tgroup' : '#tracks > .chips .chip').map((g) => group ? (g.querySelector('.gname').textContent === group ? g : null) : g).filter(Boolean)
      .flatMap((g) => group ? [...g.querySelectorAll('.chip')] : [g]).find((c) => c.querySelector('.cname').textContent === name);
    ${body}
  })()`);

  const check = async (name, body) => {
    try {
      const detail = await page(body);
      record(name, detail === true, typeof detail === 'string' ? detail : JSON.stringify(detail));
    } catch (err) {
      record(name, false, String(err.message || err).split('\n')[0]);
    }
  };

  // ---- connection and setlist --------------------------------------------------
  await check('connects to Live and shows it', `
    await until(() => typeof state !== 'undefined' && state && state.connected && state.rows.length === 3);
    return $('#link').classList.contains('on') && $('#linkText').textContent === 'Live fake' || $('#linkText').textContent;`);

  await check('songs come from plain locators with STOP markers', `
    const names = rows().map((r) => r.querySelector('.name').textContent);
    return JSON.stringify(names) === JSON.stringify(['Morning Light', 'River Wide', 'Still Waters']) || names.join(', ');`);

  await check('each song shows its key from the locator name', `
    const keys = [0, 1, 2].map((i) => rowTags(i)[0]);
    return JSON.stringify(keys) === JSON.stringify(['G', 'Bb', 'Em']) || keys.join(', ');`);

  await check('each song shows its tempo, read at its marker without playing', `
    await until(() => state.rows.every((r) => r.seenTempo != null));
    await wait(100);
    const tempos = [0, 1, 2].map((i) => rowTags(i)[1]);
    const ok = JSON.stringify(tempos) === JSON.stringify(['72 BPM', '128 BPM', '68 BPM']);
    return ok && !position.playing && position.beats === 0 || JSON.stringify({ tempos, playing: position.playing, beats: position.beats });`);

  // 135 beats at 72 + 123 at 128 + 132 at 68 = 286.7 s
  await check('the set length uses each song’s tempo', `
    return $('#setLength').textContent === '4:47' || $('#setLength').textContent;`);

  await check('sections come from the Sections track', `
    const names = $$('#sections button').map((b) => b.textContent);
    return JSON.stringify(names) === JSON.stringify(['Count Off', 'Intro', 'Verse 1', 'Chorus', 'Bridge', 'Outro']) || names.join(', ');`);

  await check('Up next says a STOP comes after the song', `
    return /Up next: River Wide · after the STOP/.test($('#upNext').textContent) || $('#upNext').textContent;`);

  // ---- cueing, tempo and key ---------------------------------------------------------
  await check('tapping a song cues it (playhead, title)', `
    tap(rows()[1].querySelector('.main'));
    await until(() => position.beats === 140 && $('#nowTitle').textContent === 'River Wide');
    return true;`);

  await check('Up next says when a song plays straight into the next', `
    await until(() => /Still Waters · plays straight on/.test($('#upNext').textContent));
    return true;`);

  // (Since 1.17.1 there's no Off button: stepping back to 0 is how a key change is undone.)
  await check('key change shows the new key (Bb → B); stepping back to 0 undoes it; no Off button', `
    tap($('#editBtn'));
    await wait(50);
    const untouched = rows()[1].querySelector('.stepper output').textContent;
    tap(rows()[1].querySelector('[aria-label="Key up"]'));
    await until(() => rowTags(1)[0] === 'Bb → B');
    tap(rows()[1].querySelector('[aria-label="Key down"]'));
    await until(() => rowTags(1)[0] === 'Bb' && rows()[1].querySelector('.stepper output').textContent === '0 (Bb)');
    const offButton = [...rows()[1].querySelectorAll('.stepper button')].map((b) => b.textContent);
    return (untouched === '0 (Bb)' && JSON.stringify(offButton) === JSON.stringify(['−', '+', 'Apply'])) || [untouched, JSON.stringify(offButton)].join(' | ');`);

  // The window size where the bug showed up (setlist column about 430px wide).
  for (const [w, h] of [[1100, 900], [1280, 900], [375, 812]]) {
    win.setContentSize(w, h);
    await sleep(250);
    await check(`key − and + stay in place when tapped (${w}px window)`, `
      if (!$('#setlist').closest('.list').classList.contains('editing')) tap($('#editBtn'));
      await wait(50);
      const plus = () => rows()[0].querySelector('[aria-label="Key up"]');
      const minus = () => rows()[0].querySelector('[aria-label="Key down"]');
      // Position on the page (not the screen), so scrolling doesn't count as moving.
      const at = (el) => { const r = el.getBoundingClientRect(); return Math.round(r.left + scrollX) + ',' + Math.round(r.top + scrollY); };
      const where = [at(plus()) + ' / ' + at(minus())];
      for (const step of ['+', '+', '−', '−', '−']) {
        tap(step === '+' ? plus() : minus());
        await wait(250);
        where.push(at(plus()) + ' / ' + at(minus()));
      }
      // Back to 0 (there's no Off button since 1.17.1).
      tap(plus());
      await until(() => /^0( |$)/.test(rows()[0].querySelector('.stepper output').textContent));
      where.push(at(plus()) + ' / ' + at(minus()));
      // Nothing in the song's box may stick out of it (with the key on, Apply showing).
      tap(plus());
      await wait(250);
      const li = rows()[0].getBoundingClientRect();
      const out = [...rows()[0].querySelectorAll('button, input, output, .tag')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > li.right + 0.5 || r.left < li.left - 0.5); }).map((e) => e.textContent || e.tagName);
      tap(minus());
      await wait(250);
      tap($('#editBtn'));
      if (out.length) return 'sticking out of the song box: ' + out.join(', ');
      return new Set(where).size === 1 || 'buttons moved: ' + where.join('  →  ');`);
  }
  win.setContentSize(1280, 900);
  await sleep(250);

  await check('a tempo set in Ablecon is highlighted, and clearing it goes back to the marker tempo', `
    const input = rows()[1].querySelector('input[type=number]');
    input.value = '90'; input.dispatchEvent(new Event('change'));
    await until(() => rows()[1].querySelector('.tag.tempo.set')?.textContent === '90 BPM');
    rows()[1].querySelector('input[type=number]').value = '';
    rows()[1].querySelector('input[type=number]').dispatchEvent(new Event('change'));
    await until(() => !rows()[1].querySelector('.tag.tempo.set') && rowTags(1)[1] === '128 BPM');
    tap($('#editBtn'));
    return true;`);

  await check('Play starts at the cued song, not at the top of the set', `
    tap($('#playBtn'));
    await until(() => position.playing);
    await wait(150);
    const ok = position.beats >= 140 && position.beats < 150;
    tap($('#stopBtn'));
    await until(() => !position.playing);
    return ok || 'playhead at ' + position.beats;`);

  // ---- next section ---------------------------------------------------------------
  // (The page's own Next section button was removed in 1.10.0 at Jeremy's request; the Stream Deck's
  // NEXT ▸ key sends the same command, checked here.)
  await check('Next section (from the Stream Deck) waits for a bar line, highlights its section, and can be cancelled', `
    send('start', { songId: 'river wide', section: 1 });
    await until(() => position.playing && position.beats >= 148);
    send('nextSection');
    await until(() => state.pendingJump && state.pendingJump.name === 'Verse' && !!$('#sections button.target'));
    const target = $('#sections button.target')?.textContent;
    send('cancelJump');
    await until(() => !state.pendingJump && !$('#sections button.target'));
    tap($('#stopBtn'));
    await until(() => !position.playing);
    return target === 'Verse' || 'target was ' + target;`);

  // ---- tracks -----------------------------------------------------------------
  await check('tracks: click and guide on top, Sections hidden, current song’s group open', `
    tap(rows()[1].querySelector('.main'));
    await until(() => $('.tgroup.current .gname')?.textContent === 'Rivr Wide' && $('.tgroup.current .tgroup-body'));
    const top = $$('#tracks > .chips .cname').map((c) => c.textContent);
    const others = $$('.tgroup:not(.current)').every((g) => !g.querySelector('.tgroup-body'));
    return JSON.stringify(top) === JSON.stringify(['Click Foundations', 'Guide']) && others || JSON.stringify({ top, others });`);

  await check('M mutes and unmutes a track', `
    tap(chip('Drums', 'Rivr Wide').querySelector('.ms .m'));
    await until(() => chip('Drums', 'Rivr Wide').classList.contains('muted') && $('.tgroup.current .gsum').textContent.includes('1 muted'));
    tap(chip('Drums', 'Rivr Wide').querySelector('.ms .m'));
    await until(() => !chip('Drums', 'Rivr Wide').classList.contains('muted'));
    return true;`);

  await check('S solos a track, others fade, Clear solos clears', `
    tap(chip('AG', 'Rivr Wide').querySelector('.ms .s'));
    await until(() => chip('AG', 'Rivr Wide').classList.contains('soloed') && chip('Bass', 'Rivr Wide').classList.contains('solo-silent'));
    const shown = !$('#clearSolosBtn').classList.contains('hidden');
    tap($('#clearSolosBtn'));
    await until(() => !state.tracks.some((t) => t.soloed) && $('#clearSolosBtn').classList.contains('hidden'));
    return shown || 'Clear solos was not shown';`);

  // ---- the key in the marker ----------------------------------------------------------------------
  // The stems of Morning Light are really in A here, its marker says G: Ablecon goes by the marker
  // (since 1.24.0; it used to listen to the stems, which could be wrong).
  await check("a song's key is the one in its marker, never worked out from the audio", `
    if (position.playing) { send('stop'); await until(() => !position.playing); }
    if (editing) tap($('#editBtn')); // tapping a song in Edit mode doesn't select it
    tap(rows()[0].querySelector('.main'));
    await until(() => $('#nowTitle').textContent === 'Morning Light');
    const tag = rows()[0].querySelector('.tag.key').textContent;
    const now = $('#nowKey').textContent;
    // River Wide was the selected song before this check (the ones after rely on its group being open).
    tap(rows()[1].querySelector('.main'));
    await until(() => $('#nowTitle').textContent === 'River Wide');
    return (tag === 'G' && now === 'Key G') || 'tag ' + tag + ', now ' + now;`);

  // ---- track outputs (Dante 8x8) ---------------------------------------------------------------
  // Picks an output in a picker the way a person does: focus, choose, change.
  const pickOut = `
    const pickOut = async (sel, label) => {
      const o = [...sel.options].find((x) => x.textContent === label);
      if (!o) throw new Error('no option ' + label + ' in ' + sel.getAttribute('aria-label'));
      sel.focus(); sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const outOf = (name, group) => chip(name, group).querySelector('select.out');`;

  await check('Outputs swaps M and S for each track\'s output; Mute / Solo brings them back', `
    tap($('[data-tmode=out]'));
    await until(() => !$('#outputsBar').classList.contains('hidden'));
    const sel = chip('Bass', 'Rivr Wide').querySelector('select.out');
    const ms = chip('Bass', 'Rivr Wide').querySelector('.ms');
    const labels = sel ? [...sel.options].map((o) => o.textContent) : [];
    // As Live 12 names them: the track's group ("Rivr Wide") and "Main"; never the other tracks.
    // (shown as "Group", since a song title doesn't fit).
    const ok = sel && !ms && sel.selectedOptions[0].textContent === 'Group'
      && sel.selectedOptions[0].value.startsWith('Rivr Wide')
      && ['Out 1/2', 'Out 3/4', 'Out 1', 'Out 8', 'Group', 'Main', 'Sends Only'].every((l) => labels.includes(l))
      && !labels.includes('Drums') && !labels.includes('Morning Light') && labels.length === 15
      && $('#masterOut').selectedOptions[0]?.textContent === 'Out 1/2';
    tap($('[data-tmode=mix]'));
    await until(() => !!chip('Bass', 'Rivr Wide').querySelector('.ms .m') && $('#outputsBar').classList.contains('hidden'));
    return ok || 'picker ' + !!sel + ', M/S hidden ' + !ms + ', options ' + labels.join(',') + ', master ' + $('#masterOut').selectedOptions[0]?.textContent;`);

  await check('picking an output routes the track in Live and marks it as moved', `
    ${pickOut}
    tap($('[data-tmode=out]'));
    await until(() => !!outOf('Bass', 'Rivr Wide'));
    await pickOut(outOf('Bass', 'Rivr Wide'), 'Out 5');
    const bass = () => state.tracks.find((t) => t.name === 'Bass' && t.parents[0] === 'Rivr Wide');
    await until(() => bass().output.channel === '5' && outOf('Bass', 'Rivr Wide').classList.contains('moved'));
    await pickOut($('#masterOut'), 'Out 3/4');
    await until(() => state.masterOutput.channel === '3/4' && $('#masterOut').selectedOptions[0]?.textContent === 'Out 3/4');
    return outOf('Bass', 'Rivr Wide').selectedOptions[0].textContent === 'Out 5' || 'picker shows ' + outOf('Bass', 'Rivr Wide').selectedOptions[0].textContent;`);

  await check('a saved preset sets every track with that name (every song\'s Bass) and the master', `
    ${pickOut}
    // Only one song's Bass was moved (above): saving still means "Bass → 5".
    $('#presetName').value = 'No bass player';
    tap($('#presetSave'));
    await until(() => (state.outputPresets || []).some((p) => p.name === 'No bass player'));
    await pickOut($('#masterOut'), 'Out 1/2');
    await until(() => state.masterOutput.channel === '1/2');
    $('#presetSel').value = 'No bass player';
    tap($('#presetApply'));
    const basses = () => state.tracks.filter((t) => t.name === 'Bass');
    await until(() => basses().length === 3 && basses().every((t) => t.output.channel === '5') && state.masterOutput.channel === '3/4');
    const drums = state.tracks.filter((t) => t.name === 'Drums').every((t) => t.output.type === t.parents[0]);
    // Back to normal for the checks after this one.
    for (const t of basses()) send('setOutput', { track: t.index, name: t.name, type: t.parents[0], channel: null });
    send('setOutput', { track: -1, name: 'Master', type: 'Ext. Out', channel: '1/2' });
    await until(() => basses().every((t) => t.output.type === t.parents[0]) && state.masterOutput.channel === '1/2');
    return drums || 'a track the preset left alone was moved';`);

  // ---- looks and warnings ---------------------------------------------------------
  await check('the Ableton look is the default on a new device', `
    const bg = getComputedStyle(document.body).backgroundColor;
    return document.documentElement.dataset.look === 'live' && $('#look').value === 'live' && bg === 'rgb(30, 30, 30)' || JSON.stringify({ look: document.documentElement.dataset.look, select: $('#look').value, bg });`);

  await check('looks can be switched, including the original Stage, and back', `
    const sel = $('#look');
    sel.value = 'blackout'; sel.dispatchEvent(new Event('change'));
    const blackout = document.documentElement.dataset.look === 'blackout' && getComputedStyle(document.body).backgroundColor === 'rgb(0, 0, 0)';
    sel.value = 'stage'; sel.dispatchEvent(new Event('change'));
    const stage = !document.documentElement.dataset.look && getComputedStyle(document.body).backgroundColor === 'rgb(16, 20, 24)';
    sel.value = 'live'; sel.dispatchEvent(new Event('change'));
    const back = document.documentElement.dataset.look === 'live' && localStorage.getItem('ablecon.look') === 'live';
    return blackout && stage && back || JSON.stringify({ blackout, stage, back });`);

  const appVersion = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(root, 'package.json'), 'utf8')).version;
  await check('Settings shows the Ablecon and Remote Script versions', `
    const text = $('#version').textContent;
    return text === 'Ablecon ${appVersion} · Remote Script ' + state.scriptVersion && /^\\d+\\.\\d+\\.\\d+$/.test(state.scriptVersion) || text;`);

  await check('no outdated-Remote-Script warning with the current script', `
    return $('#scriptWarn').classList.contains('hidden') || $('#scriptWarn').textContent;`);

  await check('no update notice while Ablecon is up to date', `
    return $('#updateNote').classList.contains('hidden') || $('#updateNote').textContent;`);

  server.setUpdate({ version: '9.9.9', url: 'https://github.com/Hope-Church-Johnson-City/ablecon/releases/tag/v9.9.9' });
  await sleep(300);
  await check('Settings says when a newer Ablecon is available, and where to update it', `
    const note = $('#updateNote');
    return !note.classList.contains('hidden') && note.textContent.includes('Ablecon 9.9.9 is available') && note.textContent.includes('Update to Ablecon 9.9.9') || note.textContent;`);
  server.setUpdate(null);
  await sleep(300);
  await check('the update notice goes away once there is no newer version', `
    return $('#updateNote').classList.contains('hidden') || $('#updateNote').textContent;`);

  // ---- waveform ------------------------------------------------------------------
  // How much of the waveform is drawn in a column of the canvas, as a share of
  // the height below the section names (the bottom rows only ever show the band).
  const waveHeight = `
    const waveAt = (share) => {
      const c = $('#waveCanvas');
      const g = c.getContext('2d');
      const x = Math.round(c.width * share);
      const top = Math.ceil(18 * (window.devicePixelRatio || 1));
      const col = g.getImageData(x, 0, 1, c.height).data;
      const base = col.slice((c.height - 1) * 4, c.height * 4).join();
      let drawn = 0;
      for (let y = top; y < c.height - 1; y++) if (col.slice(y * 4, y * 4 + 4).join() !== base) drawn++;
      return drawn / (c.height - 1 - top);
    };`;

  await check('the now-playing waveform is drawn from the song’s audio (quiet half, then loud half)', `
    ${waveHeight}
    await until(() => $('#waveCanvas').dataset.wave === 'yes', 15000);
    const quiet = Math.max(waveAt(0.12), waveAt(0.3));
    const loud = Math.min(waveAt(0.62), waveAt(0.88));
    return (quiet < 0.1 && loud > 0.6) || 'quiet part ' + quiet.toFixed(2) + ', loud part ' + loud.toFixed(2);`);

  await check('the waveform shows section names and colours', `
    await until(() => $('#waveCanvas').dataset.wave === 'yes', 15000);
    const row = focusRow();
    const c = $('#waveCanvas');
    const g = c.getContext('2d');
    // A section's start line is drawn in its colour.
    const s = row.sections[2];
    const x = Math.round(((s.start - row.start) / (row.end - row.start)) * c.width) + 1;
    const [r, gr, b] = g.getImageData(x, c.height - 2, 1, 1).data;
    const want = sectionColour(s.name).match(/[0-9a-f]{2}/gi).map((h) => parseInt(h, 16));
    const near = Math.abs(r - want[0]) + Math.abs(gr - want[1]) + Math.abs(b - want[2]) < 60;
    return (row.sections.length > 2 && near) || 'start line of ' + s.name + ' is ' + [r, gr, b] + ', wanted ' + want;`);

  await check('the waveform lights up the part already played', `
    ${waveHeight}
    const row = focusRow();
    const c = $('#waveCanvas');
    const g = c.getContext('2d');
    const x = Math.round(c.width * 0.75);
    const y = Math.round(c.height * 0.6);
    const before = g.getImageData(x, y, 1, 1).data.join();
    drawWave(row, row.start + (row.end - row.start) * 0.9); // as if Live were 90% through
    const after = g.getImageData(x, y, 1, 1).data.join();
    renderPosition();
    return before !== after || 'the played part looks the same as the unplayed part';`);

  // ---- volume faders (Levels) -----------------------------------------------------------------
  const faderHelpers = `
    const faderOf = (name, group) => chip(name, group).querySelector('input[type=range]');
    const drag = async (range, values) => {
      range.focus();
      for (const v of values) { range.value = String(v); range.dispatchEvent(new Event('input', { bubbles: true })); await wait(20); }
      range.dispatchEvent(new Event('change', { bubbles: true }));
    };`;

  await check('Levels gives every channel a fader with its level in dB, and the master one at the top', `
    ${faderHelpers}
    tap($('[data-tmode=lvl]'));
    await until(() => !$('#levelsBar').classList.contains('hidden') && !!faderOf('Bass', 'Rivr Wide'));
    const ms = chip('Bass', 'Rivr Wide').querySelector('.ms');
    const bassIndex = state.tracks.find((t) => t.name === 'Bass' && t.parents[0] === 'Rivr Wide').index;
    const reading = $('[data-vol="' + bassIndex + '"]').textContent;
    const master = $('#masterLevel input[type=range]');
    return (!ms && reading === '0.0' && master && Math.abs(Number(master.value) - 0.85) < 0.001) || 'M/S hidden ' + !ms + ', reading ' + reading + ', master ' + (master && master.value);`);

  await check('dragging a fader moves it in Live, the reading follows; double-click puts it back to 0 dB', `
    ${faderHelpers}
    const bass = () => state.tracks.find((t) => t.name === 'Bass' && t.parents[0] === 'Rivr Wide');
    await drag(faderOf('Bass', 'Rivr Wide'), [0.8, 0.75, 0.7, 0.65]);
    await until(() => Math.abs(bass().volume.value - 0.65) < 0.001);
    await until(() => $('[data-vol="' + bass().index + '"]').textContent === dbText(bass().volume.text) && bass().volume.text !== '0.0 dB');
    const moved = $('[data-vol="' + bass().index + '"]');
    const marked = moved.classList.contains('off0');
    moved.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await until(() => Math.abs(bass().volume.value - 0.85) < 0.001 && $('[data-vol="' + bass().index + '"]').textContent === '0.0');
    return marked || "a level away from 0 dB is not marked";`);

  await check('while a fader is being dragged (not let go yet), Live and the dB reading already follow it', `
    ${faderHelpers}
    const keys = () => state.tracks.find((t) => t.name === 'Keys 1' && t.parents[0] === 'Rivr Wide');
    const range = faderOf('Keys 1', 'Rivr Wide');
    const reading = () => $('[data-vol="' + keys().index + '"]').textContent;
    range.focus();
    let midDrag = null;
    // A steady drag: a small step every 20 ms for 0.8 s, never pausing and never letting go.
    for (let i = 1; i <= 40; i++) {
      range.value = String(0.85 - i * 0.005);
      range.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(20);
      if (i === 30) midDrag = { reading: reading(), live: keys().volume.value };
    }
    range.dispatchEvent(new Event('change', { bubbles: true }));
    await until(() => Math.abs(keys().volume.value - 0.65) < 0.001);
    send('setVolume', { track: keys().index, name: 'Keys 1', value: 0.85 });
    await until(() => Math.abs(keys().volume.value - 0.85) < 0.001);
    return (midDrag.reading !== '0.0' && midDrag.live < 0.8) || 'mid-drag reading ' + midDrag.reading + ', Live at ' + midDrag.live;`);

  await check('Option-click a fader, or its reading, puts it back to 0 dB; a plain click doesn\'t', `
    ${faderHelpers}
    const keys = () => state.tracks.find((t) => t.name === 'Keys 1' && t.parents[0] === 'Rivr Wide');
    const at = (v) => until(() => Math.abs(keys().volume.value - v) < 0.001);
    const press = (target, altKey) => {
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, altKey }));
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, altKey }));
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey }));
    };
    send('setVolume', { track: keys().index, name: 'Keys 1', value: 0.6 });
    await at(0.6);
    await until(() => Math.abs(Number(faderOf('Keys 1', 'Rivr Wide').value) - 0.6) < 0.001);
    press(faderOf('Keys 1', 'Rivr Wide'), false);
    await wait(200);
    const plainKept = Math.abs(keys().volume.value - 0.6) < 0.001;
    press(faderOf('Keys 1', 'Rivr Wide'), true); // Option-click on the fader
    await at(0.85);
    const faderZero = Math.abs(Number(faderOf('Keys 1', 'Rivr Wide').value) - 0.85) < 0.001;
    send('setVolume', { track: keys().index, name: 'Keys 1', value: 0.6 });
    await at(0.6);
    press($('[data-vol="' + keys().index + '"]'), true); // Option-click on the reading
    await at(0.85);
    await until(() => $('[data-vol="' + keys().index + '"]').textContent === '0.0');
    return (plainKept && faderZero) || 'plain click kept the level ' + plainKept + ', fader shows 0 dB ' + faderZero;`);

  await check('levels show just the number with at most two decimals: Live\'s "-9.924 dB" reads "-9.92"', `
    ${faderHelpers}
    const keys = () => state.tracks.find((t) => t.name === 'Keys 1' && t.parents[0] === 'Rivr Wide');
    send('setVolume', { track: keys().index, name: 'Keys 1', value: 0.6019 });
    await until(() => keys().volume.text === '-9.924 dB');
    await until(() => $('[data-vol="' + keys().index + '"]').textContent === '-9.92');
    send('setVolume', { track: keys().index, name: 'Keys 1', value: 0.85 });
    await until(() => keys().volume.text === '0.0 dB' && $('[data-vol="' + keys().index + '"]').textContent === '0.0');
    return true;`);

  await check('the master fader moves Live\'s master; readings stay live while a fader is held', `
    ${faderHelpers}
    const master = $('#masterLevel input[type=range]');
    await drag(master, [0.8, 0.7]);
    await until(() => Math.abs(state.masterVolume.value - 0.7) < 0.001);
    // Hold another fader (focused): a change made elsewhere (in Live) still shows in its reading.
    faderOf('Keys 1', 'Rivr Wide').focus();
    const bass = state.tracks.find((t) => t.name === 'Bass' && t.parents[0] === 'Rivr Wide');
    send('setVolume', { track: bass.index, name: 'Bass', value: 0.5 });
    await until(() => $('[data-vol="' + bass.index + '"]').textContent !== '0.0');
    faderOf('Keys 1', 'Rivr Wide').blur();
    // Back to 0 dB for the checks after this one.
    send('setVolume', { track: bass.index, name: 'Bass', value: 0.85 });
    send('setVolume', { track: -1, name: 'Master', value: 0.85 });
    await until(() => Math.abs(state.masterVolume.value - 0.85) < 0.001);
    tap($('[data-tmode=out]')); // the phone check below covers the Outputs view
    return true;`);

  // ---- PANIC ----------------------------------------------------------------------------------
  await check('Oh CRAP! (PANIC) is only offered while playing', `
    if (position.playing) { send('stop'); await until(() => !position.playing); }
    return ($('#panicBtn').disabled && $('#panicBtn').textContent === 'Oh CRAP!') || 'button ' + $('#panicBtn').textContent + ' disabled ' + $('#panicBtn').disabled;`);

  await check('PANIC fades the song out, stops and readies the next section; pressed again it plays that section and fades back in', `
    const group = () => state.tracks.find((t) => t.isGroup && t.name === 'Rivr Wide');
    const click = () => state.tracks.find((t) => t.name === 'Click Foundations');
    const river = state.rows.find((r) => r.name === 'River Wide');
    send('start', { songId: river.songId }); // River Wide from the top (Count Off), playing
    await until(() => position.playing && !$('#panicBtn').disabled);
    tap($('#panicBtn'));
    await until(() => $('#panicBtn').textContent.startsWith('Fading out'));
    await until(() => state.panic.phase === 'stopped', 4000);
    const stopped = !position.playing || await until(() => !position.playing).then(() => true);
    const resumeText = $('#panicBtn').textContent;
    const silent = group().volume.value === 0;
    const clickKept = click().volume.value === 0.85;
    const green = $('#panicBtn').classList.contains('resume');
    // The Intro, at 148. Live's report that the playhead moved there can come a moment after the
    // "stopped" state, so wait for it (it must still be exactly 148).
    await until(() => position.beats === 148, 2000).catch(() => {});
    const readyAt = position.beats;
    tap($('#panicBtn'));
    await until(() => position.playing && state.panic.phase === 'idle' && Math.abs(group().volume.value - 0.85) < 0.001, 4000);
    await until(() => $('#panicBtn').textContent === 'Oh CRAP!');
    const fromIntro = readyAt === 148 && position.beats >= 148 && position.beats < 156;
    send('stop');
    await until(() => !position.playing);
    return (stopped && resumeText === '▶ Resume: Intro' && silent && clickKept && green && fromIntro)
      || ['stopped ' + stopped, 'button "' + resumeText + '"', 'song silent ' + silent, 'click kept ' + clickKept, 'green ' + green, 'ready at ' + readyAt, 'played from ' + position.beats].join(', ');`);

  await check('a key step goes from the key the song is in now, counting a Transpose made by hand in Live', `
    // Jeremy: a song in A on its locator, moved up 2 in Live, shows B; one step up must give C (+3), not A# (+1).
    const sent = [];
    const realSend = send;
    send = (action, args) => sent.push([action, args.semitones]);
    try {
      const press = (row, label) => tap(keyStepper(row).querySelector('[aria-label="' + label + '"]'));
      press({ songId: 'a', semitones: null, liveTranspose: 2, originalKey: 'B', playedKey: 'B' }, 'Key up');
      press({ songId: 'a', semitones: null, liveTranspose: 2, originalKey: 'B', playedKey: 'B' }, 'Key down');
      press({ songId: 'b', semitones: null, liveTranspose: null, originalKey: 'G', playedKey: 'G' }, 'Key up');
      press({ songId: 'c', semitones: -3, liveTranspose: null, originalKey: 'A', playedKey: 'F#' }, 'Key down');
    } finally {
      send = realSend;
    }
    return JSON.stringify(sent) === JSON.stringify([['key', 3], ['key', 1], ['key', 1], ['key', -4]]) || JSON.stringify(sent);`);
  await check('⌘, opens Settings', `
    const was = $('#settings').open;
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true }));
    await until(() => $('#settings').open);
    $('#settings').close();
    return !was || 'Settings was already open';`);

  // ---- keys from Shepherd ------------------------------------------------------------
  await check('Settings connects to Shepherd with a key; the songs in its plan get its keys; only the one it changed is tagged "Shepherd"', `
    await until(() => !position.playing);
    const hiddenBefore = $('#shepherdCheck').classList.contains('hidden');
    tap($('#settingsBtn'));
    const before = $('#shepherdStatus').textContent;
    $('#shepherdKey').value = 'shp_wrong';
    tap($('#shepherdSave'));
    await until(() => !!$('#toasts').textContent.match(/doesn't accept this key/));
    $('#shepherdKey').value = '${SHEPHERD_TEST_KEY}';
    tap($('#shepherdSave'));
    await until(() => state.shepherd && state.shepherd.state === 'ok' && rowTags(0)[0] === 'A');
    const status = $('#shepherdStatus').textContent;
    const placeholder = $('#shepherdKey').placeholder;
    $('#settings').close();
    // Since 1.24.0 nothing is asked: the song moves, and its marker in Live says the new key.
    await until(() => /Keys from Shepherd/.test($('#toasts').textContent)); // the note comes just after the key
    const noPopup = !document.querySelector('dialog[open]') && /Keys from Shepherd: Morning Light G → A\\. Save the set/.test($('#toasts').textContent);
    const tags0 = rowTags(0), tags1 = rowTags(1), tags2 = rowTags(2);
    const ok = before.startsWith('Not connected') && tags0[0] === 'A' && state.rows[0].originalKey === 'A' && state.rows[0].liveTranspose === 2 && tags0.includes('Shepherd') && tags1[0] === 'Bb' && !tags1.includes('Shepherd')
      && !tags2.some((t) => t.startsWith('Shepherd')) && /Sunday Morning: Living Water, .*: 2 of 3 songs are in this Live set\. Not in the set: Doxology\./.test(status)
      && placeholder === 'shp_uich… (saved)' && !JSON.stringify(state).includes('${SHEPHERD_TEST_KEY}');
    return (ok && hiddenBefore && noPopup) || [hiddenBefore, 'no popup ' + noPopup, $('#toasts').textContent, before, tags0.join('/'), tags1.join('/'), tags2.join('/'), status, placeholder].join(' | ');`);

  await check('"Check Shepherd For Keys" sits next to Edit above the setlist and asks Shepherd straight away', `
    const before = state.shepherd.checkedAt;
    await wait(20);
    const btn = $('#shepherdCheck');
    const beside = btn.parentElement === $('#editBtn').parentElement && btn.closest('.list-head') && !btn.closest('dialog');
    const shown = !btn.classList.contains('hidden') && btn.getBoundingClientRect().width > 0 && btn.textContent === 'Check Shepherd For Keys';
    tap(btn);
    await until(() => state.shepherd.checkedAt !== before);
    return (beside && shown && state.shepherd.state === 'ok') || 'beside Edit ' + !!beside + ', shown ' + shown + ', state ' + state.shepherd.state;`);

  await check('a key changed by hand after Shepherd\'s stays, without the Shepherd tag; a song it can\'t change gets a ⚠ and the reason', `
    const id = state.rows[0].songId;
    send('key', { songId: id, semitones: 3 });
    await until(() => state.rows[0].semitones === 3);
    const checked = state.shepherd.checkedAt;
    tap($('#shepherdCheck'));
    await until(() => state.shepherd.checkedAt !== checked);
    await wait(100);
    const tags = rowTags(0);
    const title = rows()[0].querySelector('.tag.key').title;
    const stuck = songItem({ ...state.rows[2], shepherdKey: { key: 'A', set: false, moved: false, why: 'no-marker-key', plan: 'Test' } }, 2);
    const warned = !!stuck.querySelector('.tag.warn') && !stuck.querySelector('.tag.shep') && /marker has no key/.test(stuck.querySelector('.warnlist').textContent);
    return (state.rows[0].semitones === 3 && tags[0] === 'A → Bb' && !tags.some((t) => t.startsWith('Shepherd')) && /semitones/.test(title) && warned) || tags.join('/') + ' | ' + title + ' | warned ' + warned;`);

  await check('the ⚠ on a song opens a box that says what is wrong and how to fix it, without cueing the song', `
    const real = state;
    const cued = state.cuedId;
    const names = ['Drums', 'Bass', 'Piano', 'Keys 1', 'Keys 2', 'Organ', 'Choir'];
    const key = { semitones: null, pending: false, stuck: true, error: null, unwarped: names,
      warnings: [...names.map((n) => '"' + n + '" on ' + n + ' is not warped and can\\'t be transposed. Turn on Warp for it.'), 'Nothing in this song can be transposed.'] };
    state = { ...real, rows: real.rows.map((r, i) => (i === 2 ? { ...r, key, shepherdKey: { key: 'A', set: false, moved: false, why: 'stuck', plan: 'Test' } } : r)) };
    render();
    const mark = rows()[2].querySelector('.tag.warn');
    tap(mark);
    const box = $('#caution');
    const text = $('#cautionBody').textContent;
    const seen = box.open && box.getBoundingClientRect().height > 100 && box.scrollWidth <= box.clientWidth;
    const good = $('#cautionTitle').textContent.includes(real.rows[2].name) && /Shepherd has this song in A/.test(text) && /Warp is off on 7 tracks/.test(text)
      && /and 2 more/.test(text) && /turn on Warp/.test(text) && !/can't be transposed/.test(text) && $('#cautionBody').querySelectorAll('li').length === 4;
    const listed = rows()[2].querySelectorAll('.warnlist li').length;
    state = real; // put right while the box is open
    render();
    const after = $('#cautionBody').textContent;
    tap(box.querySelector('button'));
    await wait(50);
    const ok = seen && good && listed === 2 && /any more/.test(after) && !box.open && !rows()[2].querySelector('.tag.warn.why') && state.cuedId === cued;
    return ok || [seen, good, listed, after, box.open, state.cuedId === cued, text].join(' | ');`);

  // ---- the log server ----------------------------------------------------------------
  const lokiAt = `127.0.0.1:${loki.address().port}`;
  await check('Settings → Log server: an address is saved and tried, a wrong one says so, and Stop sending turns it off', `
    $('#toasts').textContent = '';
    tap($('#settingsBtn'));
    const shown = $('#logSet').getBoundingClientRect().height > 0;
    const before = $('#logStatus').textContent;
    $('#logUrl').value = 'ftp://x';
    tap($('#logSave'));
    await until(() => /starts with http/.test($('#toasts').textContent));
    await until(() => $('#logStatus').textContent === before);
    $('#logUrl').value = '${lokiAt}';
    tap($('#logSave'));
    await until(() => state.logServer.state === 'ok');
    const on = $('#logStatus').textContent, url = $('#logUrl').value;
    const waiting = (renderLogServer({ ...state.logServer, state: 'waiting', message: 'Not there.' }), $('#logStatus').textContent);
    tap($('#logOff'));
    await until(() => state.logServer.state === 'off');
    const off = $('#logStatus').textContent, empty = $('#logUrl').value === '' && $('#logOff').disabled;
    $('#settings').close();
    return (shown && before.startsWith('Off') && on.startsWith('Connected') && url === 'http://${lokiAt}' && /^Not there\\. .*tries again/.test(waiting) && off === before && empty)
      || [shown, before, on, url, waiting, off, empty].join(' | ');`);
  record('the log went to Loki\'s push address', loki.asked === '/loki/api/v1/push', String(loki.asked));

  // ---- phone width -----------------------------------------------------------------
  // (The Tracks panel is left in Outputs here, so the phone check covers the pickers too.)
  win.setContentSize(375, 812);
  await sleep(300);
  await check('fits a phone screen (no sideways scrolling)', `
    await wait(100);
    const over = document.documentElement.scrollWidth - window.innerWidth;
    return over <= 1 || 'page is ' + over + 'px too wide';`);

  await check('the Levels view fits a phone screen', `
    tap($('[data-tmode=lvl]'));
    await until(() => !!document.querySelector('#tracks input[type=range]'));
    await wait(100);
    const over = document.documentElement.scrollWidth - window.innerWidth;
    tap($('[data-tmode=out]'));
    return over <= 1 || 'page is ' + over + 'px too wide';`);

  await check('the waveform fits a phone screen', `
    await wait(100);
    const box = $('#wave').getBoundingClientRect();
    const panel = $('.stage').getBoundingClientRect();
    const c = $('#waveCanvas');
    return (box.left >= panel.left && box.right <= panel.right && c.width >= Math.floor(box.width) - 1 && $('#waveCanvas').dataset.wave === 'yes') || 'waveform box ' + box.left + '–' + box.right + ' in panel ' + panel.left + '–' + panel.right + ', canvas ' + c.width;`);

  await check('songs in the setlist have no ▶ button (removed in 1.10.0); tapping a song still gets it ready', `
    const none = rows().every((r) => !r.querySelector('.main button')) && !$('.go-btn');
    // Each song box keeps the height it had with the button, and the key, tags, BPM and time move over
    // to where the button was (Jeremy asked for both): put the old button back and compare.
    const sizes = rows().map((r) => {
      const main = r.querySelector('.main');
      const sp = main.querySelector('.row-spacer');
      const height = Math.round(main.getBoundingClientRect().height);
      const timeEnds = Math.round(main.querySelector('.dur').getBoundingClientRect().right);
      sp.style.display = 'none';
      const b = document.createElement('button'); b.textContent = '▶'; b.style.padding = '6px 10px'; if (innerWidth <= 600) b.style.order = '2';
      sp.after(b);
      const old = { height: Math.round(main.getBoundingClientRect().height), buttonEnds: Math.round(b.getBoundingClientRect().right) };
      b.remove(); sp.style.display = '';
      return height === old.height && timeEnds === old.buttonEnds ? null : 'height ' + height + ' (was ' + old.height + '), time ends ' + timeEnds + ' (button ended ' + old.buttonEnds + ')';
    }).filter(Boolean);
    const invisible = rows().every((r) => getComputedStyle(r.querySelector('.row-spacer')).visibility === 'hidden');
    tap(rows()[0].querySelector('.main'));
    await until(() => state.cuedId === state.rows[0].songId && !position.playing);
    return (none && invisible && !sizes.length) || 'button ' + !none + ', spacer visible ' + !invisible + ', sizes ' + sizes.join(' | ');`);

  await check('Session Builder lists the songs in order, with Separate where two run together', `
    await until(() => !position.playing);
    // Since 1.25.0 it's opened from the Mac app's Edit menu; there's no button on the page.
    const noButton = ![...document.querySelectorAll('.list-btns button')].some((b) => b.textContent === 'Session Builder');
    window.openSessionBuilder();
    window.openSessionBuilder(); // chosen again while it's open: nothing happens
    await until(() => $('#builder').open && $$('#builderList li').length >= 5);
    const lines = $$('#builderList li').map((li) => li.textContent.replace(/\\s+/g, ' ').trim());
    // (Since 1.12.0 each line also has its buttons: ↑ ↓ Remove on songs, −1 bar +1 bar Join at a STOP;
    // since 1.16.0 songs also have Sections, since 1.17.0 Swap.)
    const expected = ['1Morning Light↑↓RemoveSectionsSwap', 'STOP · 5 beats before the next song−1 bar+1 barJoin', '2River Wide↑↓RemoveSectionsSwap',
      'Runs straight into “Still Waters”Separate', '3Still Waters↑↓RemoveSectionsSwap'];
    let asked = '';
    window.confirm = (text) => { asked = text; return true; };
    tap($('#builderList .between.joined button'));
    await until(() => !!$('#toasts').textContent.match(/Separated: STOP after "River Wide"/));
    $('#builder').close();
    return (noButton && JSON.stringify(lines) === JSON.stringify(expected) && /Save the set in Live first/.test(asked)) || [noButton, lines.join(' | '), asked.slice(0, 40)].join(' / ');`);
  record('Session Builder asked to separate Still Waters, at its start', separated.length === 1 && separated[0].at === 263, JSON.stringify(separated));

  await check('Session Builder: Join, gap, move and remove send their change; songs running into another can\'t be moved or removed', `
    window.openSessionBuilder();
    await until(() => $('#builder').open && $$('#builderList li').length >= 5);
    const li = $$('#builderList li');
    const enabled = (i) => [...li[i].querySelectorAll('button')].map((b) => b.textContent + (b.disabled ? '-' : '+')).join(' ');
    // Morning Light can go down only past a song that stands alone: River Wide runs into Still Waters.
    const states = [enabled(0), enabled(1), enabled(2), enabled(4)];
    const want = ['↑- ↓- Remove+ Sections+ Swap+', '−1 bar+ +1 bar+ Join+', '↑- ↓- Remove- Sections+ Swap+', '↑- ↓- Remove- Sections+ Swap+'];
    const asked = [];
    window.confirm = (text) => { asked.push(text); return true; };
    const press = async (i, label) => {
      const before = $('#toasts').textContent.length;
      tap([...$$('#builderList li')[i].querySelectorAll('button')].find((b) => b.textContent === label));
      await until(() => $('#toasts').textContent.length > before && /Done: /.test($('#toasts').textContent));
    };
    await press(1, '+1 bar');
    await press(1, '−1 bar');
    await press(1, 'Join');
    await press(0, 'Remove');
    $('#builder').close();
    const ok = JSON.stringify(states) === JSON.stringify(want) && asked.length === 4 && /Take “Morning Light” out of the set\?/.test(asked[3])
      && asked.every((a) => /Save the set in Live first/.test(a));
    return ok || [JSON.stringify(states), asked.length, (asked[3] || '').slice(0, 50)].join(' / ');`);
  await check('a song taken out with Remove is listed with Put back and Forget; Put back asks, then brings it back', `
    window.openSessionBuilder();
    await until(() => $('#builder').open && !!$('#builderList .bremoved'));
    const row = $('#builderList .bremoved').textContent;
    const asked = [];
    window.confirm = (text) => { asked.push(text); return true; };
    const before = $$('#toasts > *').length;
    tap([...$('#builderList .bremoved').querySelectorAll('button')].find((b) => b.textContent === 'Put back'));
    await until(() => $$('#toasts > *').length > before && /"Morning Light" is back in the set where it was/.test($('#toasts').textContent));
    await until(() => !$('#builderList .bremoved'));
    const open = $('#builder').open;
    $('#builder').close();
    const ok = row === 'Morning Light taken outPut backForget' && open && asked.length === 1 && /Put “Morning Light” back in the set, where it was\?/.test(asked[0]) && /Save the set in Live first/.test(asked[0]);
    return ok || [row, open, asked.length, (asked[0] || '').slice(0, 80)].join(' | ');`);
  record('Put back asked for Morning Light from the set as it was before Remove', putBack.length === 1 && putBack[0].backup === '/Backup/x [remove].als'
    && putBack[0].title === 'Morning Light' && putBack[0].index === 0, JSON.stringify(putBack));

  await check('Session Builder\'s Sections: take one out, put it back, add one again; each asks first', `
    window.openSessionBuilder();
    await until(() => $('#builder').open && $$('#builderList li.bsong').length >= 3);
    const song = $$('#builderList li.bsong')[0];
    const name = song.querySelector('.bname').textContent;
    tap([...song.querySelectorAll('button')].find((b) => b.textContent === 'Sections'));
    await until(() => $$('#builderList .bsections .bsec').length > 1);
    const names = $$('#builderList .bsections .bsec .sname').map((x) => x.textContent);
    const asked = [];
    window.confirm = (text) => { asked.push(text); return true; };
    const toastDone = async (act) => {
      const before = $$('#toasts > *').length;
      act();
      await until(() => $$('#toasts > *').length > before && /Done: /.test($('#toasts').textContent));
    };
    await toastDone(() => tap([...$$('#builderList .bsections .bsec')[0].querySelectorAll('button')].find((b) => b.textContent === 'Remove')));
    const staysOpen = $('#builder').open; // working on a song's sections doesn't close Session Builder
    await until(() => $$('#builderList .bsections .bsec.removed').length === 1);
    const removedRow = $('#builderList .bsections .bsec.removed').textContent;
    await toastDone(() => tap([...$('#builderList .bsections .bsec.removed').querySelectorAll('button')].find((b) => b.textContent === 'Put back')));
    await until(() => $$('#builderList .bsections .bsec.removed').length === 0);
    const sel = $$('#builderList .bsections .bsec')[1].querySelector('select');
    const options = [...sel.options].map((o) => o.textContent);
    await toastDone(() => { sel.value = '0'; sel.dispatchEvent(new Event('change')); });
    const stillOpen = staysOpen && $('#builder').open && $$('#builderList .bsections').length === 1;
    $('#builder').close();
    const ok = names.length > 1 && /^1\. /.test(names[0]) && /bars?$/.test(names[0]) && /taken out/.test(removedRow) && options[0] === 'Add again after…' && options.length === names.length + 1
      && asked.length === 3 && /Take “.*” \(.*\) out of “/.test(asked[0]) && /Ablecon remembers it/.test(asked[0]) && /Put “.*” back in “/.test(asked[1])
      && /Add another “.*” \(.*\) after “/.test(asked[2]) && asked.every((a) => /Save the set in Live first/.test(a)) && stillOpen;
    return ok || [name, JSON.stringify(names), removedRow, JSON.stringify(options), asked.length, stillOpen].join(' | ');`);
  record('Session Builder asked for those section changes', sectioned.length === 3 && sectioned[0].edit.do === 'remove' && sectioned[0].old === null
    && sectioned[1].edit.do === 'putBack' && sectioned[1].old === '/Backup/x [1].als' && sectioned[1].edit.at === sectioned[0].edit.from && sectioned[1].edit.from === sectioned[0].edit.from
    && sectioned[2].edit.do === 'repeat' && sectioned.every((x) => x.names.length >= 3), JSON.stringify(sectioned));

  await check('Session Builder\'s Swap: find a prepped song, swap it in (asks first), and the swapped-in song offers Swap back', `
    window.openSessionBuilder();
    await until(() => $('#builder').open && $$('#builderList li.bsong').length >= 3);
    const first = $$('#builderList li.bsong')[0];
    tap([...first.querySelectorAll('button')].find((b) => b.textContent === 'Swap'));
    await until(() => $$('#builderList .bswap .swaplist li').length === 1);
    const panel = $('#builderList .bswap');
    const status = panel.querySelector('.hint').textContent;
    const item = panel.querySelector('.swaplist li').textContent;
    const input = panel.querySelector('input');
    input.value = 'nothing like it';
    input.dispatchEvent(new Event('input'));
    const filtered = panel.querySelectorAll('.swaplist li').length === 0;
    input.value = 'old';
    input.dispatchEvent(new Event('input'));
    const asked = [];
    window.confirm = (text) => { asked.push(text); return true; };
    const before = $$('#toasts > *').length;
    tap([...panel.querySelectorAll('.swaplist button')].find((b) => b.textContent === 'Swap in'));
    await until(() => $$('#toasts > *').length > before && /Done: "River Wide" is in the set where "Morning Light" was/.test($('#toasts').textContent));
    await until(() => !!$('#builderList .bswapped'));
    const staysOpen = $('#builder').open;
    const line = $('#builderList .bswapped').textContent;
    const panelGone = !$('#builderList .bswap');
    const before2 = $$('#toasts > *').length;
    tap([...$('#builderList .bswapped').querySelectorAll('button')].find((b) => b.textContent === 'Swap back'));
    await until(() => $$('#toasts > *').length > before2 && /Done: "Morning Light" is back/.test($('#toasts').textContent));
    await until(() => !$('#builderList .bswapped'));
    $('#builder').close();
    const ok = /^1 of 1 prepped songs$/.test(status) && item === 'Old SongOld Song-C-4:4-70Swap in' && filtered && staysOpen && panelGone
      && /^Swapped in for “Morning Light”Swap backForget$/.test(line)
      && asked.length === 2 && /Swap “Morning Light” for “Old Song” \(Old Song-C-4:4-70\)\?/.test(asked[0]) && /Ablecon remembers “Morning Light”/.test(asked[0])
      && /Swap “River Wide” back for “Morning Light”\?/.test(asked[1]) && asked.every((a) => /Save the set in Live first/.test(a));
    return ok || [status, item, filtered, staysOpen, panelGone, line, asked.length, (asked[0] || '').slice(0, 80)].join(' | ');`);
  record('Session Builder asked for those swaps', swapped.length === 2 && swapped[0].k === 0 && /Old Song-C-4:4-70\.als$/.test(swapped[0].source.session)
    && swapped[0].source.title === 'River Wide' && swapped[1].k === 1 && swapped[1].source.backup === '/Backup/swap [1].als' && swapped[1].source.title === 'Morning Light',
    JSON.stringify(swapped));

  await check('Session Builder\'s Prep songs tab lists new MultiTracks downloads and says what\'s wrong with one', `
    window.openSessionBuilder();
    await until(() => $('#builder').open);
    tap($('[data-btab=prep]'));
    await until(() => /1 song waiting to be prepped/.test($('#prepStatus').textContent) && $$('#prepList .psong').length === 1);
    const setHidden = $('#builderSet').classList.contains('hidden');
    const item = $('#prepList .psong').textContent;
    const root = $('#prepRoot').value;
    tap($('#prepList .psong button'));
    await until(() => !$('#prepResult').classList.contains('hidden') && !/Building/.test($('#prepResult').textContent));
    const result = $('#prepResult').textContent;
    tap($('[data-btab=set]'));
    const back = !$('#builderSet').classList.contains('hidden') && $('#builderPrep').classList.contains('hidden');
    $('#builder').close();
    const ok = setHidden && back && /^New SongNew Song-Album-G-72\.00bpmPrep…$/.test(item) && /ablecon-ui-prep-/.test(root) && /^New SongSTOP: MultiTrack\\.als in New Song-Album-G-72\\.00bpm isn't a Live set Ablecon can read - needs a manual look$/.test(result);
    return ok || [setHidden, back, item, root, result].join(' | ');`);

  await check('Session Builder\'s Build Sundays tab reads the email: services, songs, keys, notes, and what isn\'t ready', `
    window.openSessionBuilder();
    await until(() => $('#builder').open);
    tap($('[data-btab=sundays]'));
    const shown = !$('#builderSundays').classList.contains('hidden') && $('#builderPrep').classList.contains('hidden') && $('#builderSet').classList.contains('hidden');
    $('#sundayEmail').value = [
      'Here are the sets.',
      'Sunday, December 6',
      '1. New Song (A), fade into next song',
      'https://www.multitracks.com/songs/Artist/Album/New-Song/',
      '2. Missing Song (B). Fade out early.',
      'https://www.multitracks.com/songs/Nobody/Nothing/Missing-Song/',
    ].join(String.fromCharCode(10));
    tap($('#sundayRead'));
    await until(() => $$('#sundayList .sunday').length === 1);
    const box = $('#sundayList .sunday');
    const text = box.textContent;
    const selects = [...box.querySelectorAll('select')].map((x) => x.value + (x.disabled ? '-' : '+'));
    const build = box.querySelector('h3 button');
    $('#builder').close();
    const ok = shown && text.includes('Sunday 12 06 ') && text.includes('1. New Song (A)') && text.includes("isn't prepped yet (Prep songs)")
      && text.includes('no MultiTracks download on the drive matches "Missing Song"') && text.includes('Do by hand: Fade out early.')
      && JSON.stringify(selects) === JSON.stringify(['flow+', 'stop-']) && build.disabled && build.textContent === 'Build';
    return ok || [shown, text, JSON.stringify(selects), build && build.disabled].join(' | ');`);

  // Two prepped downloads that fit the same link: only Jeremy can say which (Jesus Be The Name, January 24).
  for (const key of ['D', 'E']) {
    const twin = path.join(prepRoot, 'Songs', 'Twin Song', 'Artist', `Twin Song-Album-${key}-72.00bpm`);
    await mkdir(twin, { recursive: true });
    await writeFile(path.join(twin, 'MultiTrack.als'), 'not a set');
    await writeFile(path.join(twin, `Twin Song-${key}-4:4-72.als`), 'not a set');
  }
  await check('Build Sundays: a song with two versions has a menu to choose from, Build waits for it, and the choice is sent', `
    window.openSessionBuilder();
    await until(() => $('#builder').open);
    tap($('[data-btab=sundays]'));
    $('#sundayEmail').value = ['Sunday, December 13', '1. Twin Song (D)', 'Song as is. Fade into next song.', 'https://www.multitracks.com/songs/Artist/Album/Twin-Song/',
      '2. Old Song (C)', 'https://www.multitracks.com/songs/Artist/Album/Old-Song/'].join(String.fromCharCode(10));
    tap($('#sundayRead'));
    await until(() => /12 13/.test($('#sundayList').textContent));
    const box = $('#sundayList .sunday');
    const build = box.querySelector('h3 button');
    const menus = [...box.querySelectorAll('select.version')];
    const names = menus[0] && [...menus[0].options].map((o) => o.textContent);
    const bad = box.querySelector('.ssong .bad');
    const before = menus.length === 1 && build.disabled && !bad.classList.contains('hidden') && box.querySelector('select').value === 'flow';
    const fits = menus[0].getBoundingClientRect().right <= box.getBoundingClientRect().right;
    const choose = (v) => { menus[0].value = v; menus[0].dispatchEvent(new Event('change')); };
    choose(menus[0].options[2].value);
    const after = !build.disabled && bad.classList.contains('hidden');
    choose('');
    const again = build.disabled && !bad.classList.contains('hidden');
    choose(menus[0].options[2].value);
    const real = window.fetch, ask = window.confirm;
    let sent = null;
    window.confirm = () => true;
    window.fetch = (url, o) => { if (!/sundays.build/.test(url)) return real(url, o); sent = JSON.parse(o.body); return Promise.resolve(new Response(JSON.stringify({ error: 'only a check' }), { status: 400 })); };
    tap(build);
    await until(() => /only a check/.test(box.textContent));
    window.fetch = real; window.confirm = ask;
    $('#builder').close();
    const ok = before && after && again && fits && names.length === 3 && /^Choose which/.test(names[0]) && names.includes('Twin Song-Album-D-72.00bpm') && names.includes('Twin Song-Album-E-72.00bpm')
      && sent.sessions.length === 2 && sent.sessions[0] === menus[0].options[2].value && sent.sessions[1] === null && sent.after[0] === 'flow';
    return ok || [before, after, again, fits, JSON.stringify(names), JSON.stringify(sent)].join(' | ');`);

  await check('Build Sundays reads an email without weekdays or song numbers, and warns when a song seems to be missing', `
    window.openSessionBuilder();
    await until(() => $('#builder').open);
    tap($('[data-btab=sundays]'));
    $('#sundayEmail').value = ['December 27th, 2026 2 songs', '', 'New Song (A)', 'https://www.multitracks.com/songs/Artist/Album/New-Song/', '', 'No Key Here', 'https://www.multitracks.com/songs/Artist/Album/No-Key-Here/'].join(String.fromCharCode(10));
    tap($('#sundayRead'));
    await until(() => /12 27 26/.test($('#sundayList').textContent));
    const text = $('#sundayList .sunday').textContent;
    $('#builder').close();
    return (text.includes('Sunday 12 27 26') && text.includes('1. New Song (A)') && text.includes('The email says 2 songs, but Ablecon found 1.') && text.includes('link to "No Key Here"')) || text;`);

  // (Until 1.19.0 Levels was a tab of its own; Jeremy: it's part of Prep songs. Setting levels on a real
  // prep is tested in test/songprep.test.ts.)
  await check('Levels are part of Prep songs: no Levels tab, and a prep report shows what the levels are set to', `
    window.openSessionBuilder();
    await until(() => $('#builder').open);
    const tabs = $$('[data-btab]').map((b) => b.textContent);
    const plan = { measured: ['Keys', 'Pad'], peak: -12.04, loud: [], gains: { Keys: 6, Pad: 6, Drums: 6 }, final: -6.04 };
    const shown = el('div', {}, ...levelsReport(plan, 'Levels set (Main at −6 dB):')).textContent;
    const loud = el('div', {}, ...levelsReport({ measured: ['Loop', 'Keys'], peak: -0.9, loud: ['Loop'], gains: { Loop: -5.1, Keys: 13.5 }, final: -6.01 }, 'L')).textContent;
    const none = levelsReport(null, 'x').length;
    $('#builder').close();
    const ok = JSON.stringify(tabs) === JSON.stringify(['This set', 'Prep songs', 'Build Sundays']) && !$('#builderLevels')
      && shown === "Levels set (Main at −6 dB):Main's loudest point now: −12.0 dB (measured on 2 tracks that are ON)Change: +6.0 dB on all 3 instrument tracksLoudest point after: −6.0 dB"
      && loud.includes('Loud part: Loop → −5.1 dB; every other instrument +13.5 dB') && none === 0;
    return ok || [JSON.stringify(tabs), shown, loud, none].join(' | ');`);

  record('Session Builder asked for those changes, for the right songs', JSON.stringify(changed) === JSON.stringify([
    { do: 'gap', song: 1, beats: 4 }, { do: 'gap', song: 1, beats: -4 }, { do: 'join', song: 1 }, { do: 'remove', song: 0 },
  ]), JSON.stringify(changed));

  await check('Session Builder\'s progress bar: the job, its step and how far along; over the page while Session Builder is closed; gone at the end', `
    renderProgress({ title: 'Swapping "A" for "B"', step: 'Copying stems for "B": 3 of 12', fraction: 0.31 });
    const float = $('#workProgress');
    const shown = !float.classList.contains('hidden') && float.textContent === 'Swapping "A" for "B"Copying stems for "B": 3 of 12' && Math.abs(float.querySelector('progress').value - 0.31) < 1e-6;
    window.openSessionBuilder();
    await until(() => $('#builder').open);
    renderProgress({ title: 'Swapping "A" for "B"', step: 'Copying stems for "B": 3 of 12', fraction: 0.31 });
    const inside = !$('#builderProgress').classList.contains('hidden') && float.classList.contains('behind');
    $('#builder').close();
    await until(() => !float.classList.contains('behind'));
    renderProgress(null);
    const gone = float.classList.contains('hidden') && $('#builderProgress').classList.contains('hidden');
    // A real job: a bar longer gap (its stand-in reports two steps and takes a moment).
    window.confirm = () => true;
    window.openSessionBuilder();
    await until(() => $('#builder').open && $$('#builderList li').length >= 5);
    tap($$('#builderList li.between button').find((b) => b.textContent === '+1 bar'));
    await until(() => !float.classList.contains('hidden') && /Changing the set|Opening it in Live/.test(float.textContent));
    const during = float.querySelector('.wp-title').textContent;
    await until(() => float.classList.contains('hidden'));
    if ($('#builder').open) $('#builder').close();
    const ok = shown && inside && gone && during === 'The gap before "River Wide" is a bar longer';
    return ok || [shown, inside, gone, during].join(' | ');`);


  // ---- the assistant (src/assistant.ts), answered by a stand-in Claude --------------------------
  claude.replies.push(
    { tools: [['get_set', {}]] }, { text: 'Three songs:\n1. **Morning Light**\n2. River Wide\n\n<b>not bold</b>' },
    { tools: [['change_tempo', { song: server.controller.songs[0].id, bpm: 93 }]] }, { text: 'Set to 93.' },
  );
  await check('the assistant: a corner button opens the chat; it asks for a key, saved in Settings', `
    await until(() => assistant);
    const shut = $('#ask').classList.contains('hidden') && !$('#askBtn').classList.contains('hidden');
    tap($('#askBtn'));
    const asks = /needs a Claude key/.test($('#askLog').textContent) && $('#askSend').disabled;
    tap($('#askLog button'));
    await until(() => $('#settings').open);
    $('#claudeKey').value = '${CLAUDE_TEST_KEY}';
    tap($('#claudeSave'));
    await until(() => /Ready/.test($('#claudeStatus').textContent));
    const hidden = $('#claudeKey').value === '' && !document.documentElement.innerHTML.includes('${CLAUDE_TEST_KEY}');
    $('#settings').close();
    return (shut && asks && hidden && !$('#askSend').disabled) || [shut, asks, hidden].join(' / ');`);
  await check('the assistant answers in the chat: lists and bold shown, never as HTML', `
    $('#askText').value = "What's in this set?";
    $('#askText').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await until(() => !assistant.busy && $('.ask-claude'));
    const said = $('.ask-claude');
    const ok = $('.ask-you').textContent === "What's in this set?" && said.querySelectorAll('.li').length === 2
      && [...said.querySelectorAll('b')].map((b) => b.textContent).join() === 'Morning Light' && /<b>not bold/.test(said.textContent) && $('#askText').value === '';
    return ok || said.innerHTML;`);
  await check('a long chat scrolls: no message is squashed, and the page behind never scrolls with it', `
    const real = assistant;
    const long = 'Take the second chorus out of Morning Light and then put it back again, please.';
    assistant = { ...real, items: Array.from({ length: 24 }, (_, i) => (i % 3 === 2
      ? { who: 'change', text: long, detail: long, state: 'done', id: 900 + i } : { who: i % 3 ? 'claude' : 'you', text: long })) };
    renderAssistant();
    const log = $('#askLog');
    const cut = [...log.children].filter((n) => n.scrollHeight > n.clientHeight + 2).length;
    const wheel = (target, deltaY) => { const e = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }); target.dispatchEvent(e); return e.defaultPrevented; };
    const inside = log.children[5];
    log.scrollTop = 200;
    const middle = [wheel(inside, 50), wheel(inside, -50)];
    log.scrollTop = 0;
    const top = [wheel(inside, -50), wheel(inside, 50)];
    log.scrollTop = log.scrollHeight;
    const end = [wheel(inside, 50), wheel(inside, -50)];
    const around = [wheel($('#ask h2'), 50), wheel($('#askText'), 50)];
    const kept = log.children[3];
    renderAssistant();
    const same = log.children[3] === kept;
    const scrolls = log.scrollHeight > log.clientHeight;
    assistant = real;
    renderAssistant();
    const got = JSON.stringify([cut, scrolls, middle, top, end, around, same]);
    return got === '[0,true,[false,false],[true,false],[true,false],[true,true],true]' || got;`);
  await check('the assistant asks before a change: nothing until Yes, and Space on the button never plays Live', `
    const id = state.rows.find((r) => r.name === 'Morning Light').songId;
    const was = rowById(id).tempo;
    $('#askText').value = 'Play Morning Light at 93';
    tap($('#askSend'));
    await until(() => $('.ask-change.asking'));
    const before = rowById(id).tempo === was && was !== 93 && $('#askBtn').classList.contains('waiting');
    const yes = $('.ask-change .yes');
    const space = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
    yes.dispatchEvent(space);
    const text = $('.ask-change').textContent;
    tap(yes);
    await until(() => !assistant.busy && $('.ask-change.done'));
    await until(() => rowById(id).tempo === 93);
    send('tempo', { songId: id, tempo: was });
    await until(() => rowById(id).tempo === was);
    const box = $('#ask').getBoundingClientRect();
    const fits = $('#ask').scrollWidth <= $('#ask').clientWidth && box.right <= innerWidth && box.bottom <= innerHeight;
    tap($('#askNew'));
    await until(() => !assistant.items.length);
    tap($('#askClose'));
    return (before && !space.defaultPrevented && !position.playing && /Play "Morning Light" at 93 BPM/.test(text) && fits && $('#ask').classList.contains('hidden')) || [before, space.defaultPrevented, position.playing, text, fits].join(' / ');`);

  // ---- found in the review before 1.25.1 ----------------------------------------------------
  await check('a button pressed while Live reports something keeps its click: nothing is redrawn under the finger', `
    const press = (n, type) => n.dispatchEvent(new PointerEvent(type, { bubbles: true, buttons: type === 'pointerdown' ? 1 : 0 }));
    const btn = $('#sections button');
    press(btn, 'pointerdown');
    render(); renderPosition();
    const kept = btn.isConnected;
    press(btn, 'pointerup');
    await until(() => !btn.isConnected); // drawn again once it's let go
    $('[data-tmode="lvl"]').click();
    const range = $('[data-vol-range="-1"]');
    press(range, 'pointerdown');
    range.focus();
    render();
    const fader = range.isConnected;
    press(range, 'pointerup');
    await until(() => document.activeElement !== range);
    $('[data-tmode="mix"]').click();
    return (kept && fader) || [kept, fader].join(' / ');`);
  await check('Space held down starts or stops Live once; in a dialog it never does', `
    const real = send; const sent = [];
    send = (a) => sent.push(a);
    const key = (repeat) => document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true, repeat }));
    try {
      key(false); key(true); key(true);
      openSettings();
      key(false);
    } finally { send = real; $('#settings').close(); }
    return sent.length === 1 || sent.join(', ');`);
  await check('Session Builder: buttons that can\'t be used stay off, Enter presses nothing, typing keeps its place, messages show on top', `
    openSessionBuilder();
    $('[data-btab="set"]').click();
    renderPosition();
    const up = $('#builderList .bsong .bbtns button');
    const off = up.disabled;
    const id = state.rows[0].songId;
    openSwaps.add(id);
    renderBuilder();
    const box = $('#builderList .bswap input');
    box.focus();
    render(); render();
    const focus = document.activeElement === box && box.isConnected;
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    box.dispatchEvent(enter);
    const open = $('#builder').open && enter.defaultPrevented;
    toast('On top');
    const t = $('#toasts').lastChild.getBoundingClientRect();
    const top = $('#toasts').matches(':popover-open') && t.height > 0 && t.bottom <= innerHeight && t.left >= 0 && t.right <= innerWidth;
    const still = getComputedStyle(document.documentElement).overflowY === 'hidden';
    openSwaps.delete(id);
    box.blur();
    $('#builder').close();
    return (off && focus && open && top && still && !openSwaps.size) || [off, focus, open, top, still].join(' / ');`);
  await check('the box for messages is never seen while it is empty, before or after showing over a dialog; a message sits at the bottom', `
    const box = $('#toasts');
    const kept = [...box.children];
    const seen = () => { const r = box.getBoundingClientRect(); const c = getComputedStyle(box); return [r.height, c.borderTopWidth, c.paddingTop, c.backgroundColor].join(' '); };
    const nothing = '0 0px 0px rgba(0, 0, 0, 0)';
    box.replaceChildren();
    if (box.matches(':popover-open')) box.hidePopover();
    const closed = seen();
    toast('Hello');
    const r = box.lastChild.getBoundingClientRect();
    const low = innerHeight - r.bottom;
    const middle = Math.abs((r.left + r.right) / 2 - document.documentElement.clientWidth / 2); // beside a scrollbar, if this Mac shows one (a mouse is plugged in)
    box.replaceChildren();
    box.showPopover();
    const shown = seen();
    box.hidePopover();
    box.append(...kept);
    return (closed === nothing && shown === nothing && Math.abs(low - 20) < 2 && middle < 2) || [closed, shown, low, middle].join(' / ');`);
  await check('Edit: between two songs, a button says how one goes into the next, with what it means; in every look it fits; not outside Edit', `
    const items = () => $$('#setlist .trans');
    const problems = [];
    if (editing) tap($('#editBtn'));
    if (items().length) problems.push('shown outside Edit');
    tap($('#editBtn'));
    if (items().length !== 2) problems.push('rows: ' + items().length);
    if (items()[0].textContent !== '■StopStops at the end and gets the next song ready.') problems.push(items()[0].textContent);
    const flow = items()[1].querySelector('button');
    if (flow.disabled || !flow.querySelector('svg') || !/Runs togetherThe next song starts at the end of this one/.test(items()[1].textContent)) problems.push('joined songs');
    const look = document.documentElement.dataset.look;
    for (const l of ['live', 'stage', 'blackout', 'daylight', 'sanctuary', 'compact']) {
      document.documentElement.dataset.look = l;
      const box = $('#setlist').getBoundingClientRect();
      for (const li of items()) {
        const btn = li.querySelector('button'), r = li.getBoundingClientRect(), b = btn.getBoundingClientRect();
        if (r.top < li.previousElementSibling.getBoundingClientRect().bottom - 0.5 || r.bottom > li.nextElementSibling.getBoundingClientRect().top + 0.5) problems.push(l + ': over a song');
        if ([...li.querySelectorAll('*')].some((x) => x.getBoundingClientRect().right > box.right + 0.5)) problems.push(l + ': outside the list');
        if (btn.querySelector('.tname').getBoundingClientRect().right > b.right) problems.push(l + ': name sticks out');
      }
    }
    if (look) document.documentElement.dataset.look = look; else delete document.documentElement.dataset.look;
    tap($('#editBtn'));
    return problems.length === 0 || problems.join(' / ');`);
  await check('a tap on that button opens a menu; nothing changes until one is picked; a tap elsewhere only closes it', `
    const badge = (i) => $$('#setlist .trans')[i].querySelector('button');
    const menu = () => $('.trans-menu');
    const problems = [];
    const cued = state.cuedId;
    if (!editing) tap($('#editBtn'));
    tap(badge(0));
    const m = menu().getBoundingClientRect(), b = badge(0).getBoundingClientRect();
    if (m.left < 0 || m.right > innerWidth || m.top < 0 || m.bottom > innerHeight || (m.top < b.bottom && m.bottom > b.top)) problems.push('badly placed');
    const names = () => [...menu().querySelectorAll('button')].map((x) => x.querySelector('span:nth-child(2)').firstChild.textContent + (x.getAttribute('aria-checked') === 'true' ? '*' : '')).join();
    if (names() !== 'Stop*,AutoLink,Runs together') problems.push('choices: ' + names());
    render(); // Live reports all the time: the menu stays
    if (!menu() || state.rows[0].transition !== 'stop') problems.push('closed or changed by itself');
    tap($$('#setlist .song')[2].querySelector('.main')); // elsewhere: closes, and chooses no song
    if (menu()) problems.push('still open');
    tap(badge(0));
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    if (menu()) problems.push('Escape');
    tap(badge(0));
    const colours = [...menu().querySelectorAll('button')].map((x) => getComputedStyle(x.children[1]).color);
    if (colours[0] !== colours[1]) problems.push('one choice looks switched off');
    tap(menu().querySelector('.to-link'));
    if (menu()) problems.push('open after a choice');
    await until(() => state.rows[0].transition === 'link' && $('#setlist .trans').classList.contains('to-link'));
    tap(badge(0));
    if (names() !== 'Stop,AutoLink*,Runs together') problems.push('tick: ' + names());
    tap(menu().querySelector('.to-stop'));
    await until(() => state.rows[0].transition === 'stop' && $('#setlist .trans').classList.contains('to-stop'));
    tap(badge(1)); // two that run together
    if (names() !== 'Stop,Runs together*') problems.push('joined songs: ' + names());
    tap(badge(1));
    tap(badge(0));
    tap(badge(0));
    if (menu()) problems.push('a second tap on the button');
    tap(badge(0));
    tap($('#editBtn'));
    if (menu() || $('#setlist .trans')) problems.push('open after Done');
    if (state.cuedId !== cued) problems.push('a song was chosen');
    return problems.length === 0 || problems.join(' / ');`);

  const asksBefore = { changed: changed.length, separated: separated.length };
  await check('Runs together (the chain) in that menu is Session Builder\'s Join, and Stop on two that run together is Separate; both ask first, and only for songs next to each other in Live', `
    await until(() => !position.playing);
    const badge = (i) => $$('#setlist .trans')[i].querySelector('button');
    const pick = (i, k) => { tap(badge(i)); tap($('.trans-menu .to-' + k)); };
    const problems = [];
    const asked = [];
    let answer = false;
    window.confirm = (text) => { asked.push(text); return answer; };
    if (!editing) tap($('#editBtn'));
    pick(0, 'flow'); // No: nothing is sent (checked below by what the server was asked)
    pick(1, 'stop');
    pick(1, 'flow'); // already so: doesn't even ask
    if (asked.length !== 2) problems.push('asked ' + asked.length);
    answer = true;
    pick(0, 'flow');
    await until(() => /"River Wide" now runs straight on from "Morning Light"/.test($('#toasts').textContent));
    const last = $('#toasts').lastElementChild;
    pick(1, 'stop');
    await until(() => $('#toasts').lastElementChild !== last && /Separated: STOP after "River Wide"/.test($('#toasts').lastElementChild.textContent));
    if (!/Let “River Wide” follow straight on/.test(asked[2]) || !/Separate “Still Waters” from “River Wide”/.test(asked[3]) || !asked.every((a) => /Save the set in Live first/.test(a))) problems.push(asked.join(' | '));
    // In another order than Live's: the chain can't be picked, and says why.
    const was = state.rows;
    state.rows = [was[0], was[2], was[1]];
    render();
    tap(badge(0));
    const chain = $('.trans-menu .to-flow');
    if (!chain.disabled || !/next to each other in Live/.test(chain.textContent)) problems.push('another order');
    tap(badge(0));
    state.rows = was;
    render();
    tap($('#editBtn'));
    return problems.length === 0 || problems.join(' / ');`);
  record('The setlist\'s menu asked for one Join (River Wide) and one Separate (Still Waters)', changed.length === asksBefore.changed + 1 && changed.at(-1).do === 'join' && changed.at(-1).song === 1
    && separated.length === asksBefore.separated + 1 && separated.at(-1).at === 263, JSON.stringify([changed.slice(asksBefore.changed), separated.slice(asksBefore.separated)]));
  await check('the prepped songs are looked for again after they couldn\'t be read', `
    const real = sessionsList;
    const row = state.rows[0];
    forgetSwapChoices();
    sessionsList = async () => { throw new Error('the drive isn\\'t there'); };
    try {
      const first = swapPanel(row);
      await until(() => /drive/.test(first.textContent));
      sessionsList = real;
      const second = swapPanel(row);
      await until(() => /prepped songs$/.test(second.querySelector('.hint').textContent));
      return second !== first || 'the same panel, still with the error';
    } finally { sessionsList = real; forgetSwapChoices(); }`);
  for (const width of [880, 1000, 1090]) {
    win.setContentSize(width, 900);
    await check(`song names stay readable in a window ${width} wide`, `
      await until(() => Math.abs(innerWidth - ${width}) < 3);
      const bad = rows().filter((r) => r.querySelector('.name').getBoundingClientRect().width < 120 || r.scrollWidth > r.clientWidth + 1);
      return bad.length === 0 || bad.map((r) => r.querySelector('.name').getBoundingClientRect().width + 'px').join(', ');`);
  }
  win.setContentSize(1280, 900);

  await check('the Sections area has no Next section button (removed in 1.10.0)', `
    return (!$('#nextSectionBtn') && !$$('.sections button, .stage button').some((b) => /^Next section/.test(b.textContent))) || 'a Next section button is still there';`);

  // ---- the Mac app's window: no separate title bar ------------------------------------------
  win.setContentSize(1280, 900);
  await check('in a browser or phone the top bar is the normal one', `
    const bar = getComputedStyle($('.topbar'));
    return (!document.documentElement.dataset.app && bar.paddingLeft === '16px' && bar.webkitAppRegion !== 'drag') || 'padding ' + bar.paddingLeft + ', region ' + bar.webkitAppRegion;`);
  await win.loadURL(`http://127.0.0.1:${server.port}/?app=mac`);
  await check('in the Mac app the top bar is the title bar: room for the traffic lights, drags the window, buttons still click', `
    await until(() => typeof state !== 'undefined' && state && state.connected);
    const bar = getComputedStyle($('.topbar'));
    const gear = getComputedStyle($('#settingsBtn'));
    const brand = $('.brand').getBoundingClientRect();
    const ok = document.documentElement.dataset.app === 'mac' && parseFloat(bar.paddingLeft) >= 80 && brand.left >= 80
      && $('.topbar').getBoundingClientRect().height <= 41 && $('#settingsBtn').getBoundingClientRect().height <= 34
      && bar.webkitAppRegion === 'drag' && gear.webkitAppRegion === 'no-drag';
    document.documentElement.classList.add('fullscreen'); // traffic lights hidden in full screen
    const full = getComputedStyle($('.topbar')).paddingLeft;
    document.documentElement.classList.remove('fullscreen');
    return (ok && full === '12px') || 'padding ' + bar.paddingLeft + ', brand at ' + brand.left + ', height ' + $('.topbar').getBoundingClientRect().height + ', region ' + bar.webkitAppRegion + '/' + gear.webkitAppRegion + ', full screen ' + full;`);

  record('no errors in the page', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
}

async function finish(code) {
  try {
    if (server) await server.close();
  } catch { /* closing anyway */ }
  if (fake) fake.kill();
  if (shepherd) shepherd.close();
  if (loki) loki.close();
  if (claude) claude.close();
  app.exit(code);
}

app.whenReady().then(async () => {
  try {
    await main();
  } catch (err) {
    record('UI check could not run', false, String(err && err.stack || err));
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  await finish(failed ? 1 : 0);
});
app.on('window-all-closed', () => {});
