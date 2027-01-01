// Ablecon web UI. Plain JavaScript, no build step.
'use strict';

const $ = (sel) => document.querySelector(sel);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
};

let state = null;
let position = { beats: 0, playing: false, tempo: 120, loop: { enabled: false, start: 0, length: 0 } };
let socket = null;
let nextId = 1;
let editing = false;
let tapMode = 'jump';
let renderDeferred = false;
let tracksOpen = true;
try { tracksOpen = localStorage.getItem('ablecon.tracksOpen') !== 'no'; } catch { /* storage blocked */ }
let tracksMode = 'mix'; // 'mix': M and S buttons; 'out': output pickers; 'lvl': faders
const TRACK_MODES = ['mix', 'out', 'lvl'];
try { const m = localStorage.getItem('ablecon.tracksMode'); tracksMode = TRACK_MODES.includes(m) ? m : 'mix'; } catch { /* storage blocked */ }

// ---- formatting --------------------------------------------------------------

function clock(seconds) {
  if (!Number.isFinite(seconds)) return '–';
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
const keyText = (n) => (n > 0 ? `+${n}` : String(n));
const bpmText = (n) => `${Math.round(n * 100) / 100} BPM`;

/**
 * The song's tempo: one set in Ablecon (highlighted), the tempo Live plays it
 * at (learned the first time the playhead is at the song), or unknown yet.
 */
function tempoTag(row) {
  if (row.tempo !== null) return el('span', { class: 'tag tempo set', title: 'Tempo set in Ablecon' }, bpmText(row.tempo));
  if (row.seenTempo != null) return el('span', { class: 'tag tempo', title: 'Tempo from the Live set' }, bpmText(row.seenTempo));
  return el('span', { class: 'tag tempo unknown', title: 'Tap or play this song once and Ablecon will read its tempo from Live' }, '– BPM');
}

/** "G", "G → A", or "Key +2" when the song name has no key. */
function keyLabel(row) {
  const moved = row.semitones !== null && row.semitones !== 0;
  // The marker's key; with a change that isn't in Live yet, the key it's going to.
  if (row.originalKey) return row.playedKey !== row.originalKey ? `${row.originalKey} → ${row.playedKey}` : row.originalKey;
  return moved ? `Key ${keyText(row.semitones)}` : '';
}

// ---- connection ----------------------------------------------------------------

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${proto}://${location.host}/ws`);
  socket.onopen = () => send('assistantWatch');
  socket.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'state') {
      state = msg.state;
      position = state.position;
      render();
    } else if (msg.type === 'position') {
      const was = position.playing;
      position = msg.position;
      renderPosition();
    } else if (msg.type === 'assistant') {
      assistant = msg.view;
      renderAssistant();
    } else if (msg.type === 'notice') {
      toast(msg.notice.text, msg.notice.level);
    } else if (msg.type === 'result' && !msg.ok) {
      toast(msg.error, 'error');
    }
  };
  socket.onclose = () => {
    setLink(false, 'Server offline');
    setTimeout(connect, 1500);
  };
}

function send(action, extra = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    toast('Not connected to the Ablecon server.', 'error');
    return;
  }
  socket.send(JSON.stringify({ id: nextId++, action, ...extra }));
}

function setLink(on, text) {
  $('#link').classList.toggle('on', on);
  $('#link').classList.toggle('off', !on);
  $('#linkText').textContent = text;
}

function toast(text, level = 'info') {
  const t = el('div', { class: `toast ${level}` }, text);
  const box = $('#toasts');
  box.append(t);
  // Over an open dialog (Settings, Session Builder) too: the last thing shown on the top layer is on top.
  if (box.showPopover && document.querySelector('dialog[open]')) {
    if (box.matches(':popover-open')) box.hidePopover();
    box.showPopover();
  }
  setTimeout(() => t.remove(), level === 'error' ? 6000 : 3500);
}

// ---- derived data --------------------------------------------------------------

const playable = () => (state ? state.rows.filter((r) => !r.missing) : []);
const rowAt = (beats) => playable().find((r) => beats >= r.start && beats < r.end) || null;
const rowById = (id) => (state ? state.rows.find((r) => r.songId === id) : null) || null;

function nextAfter(id) {
  if (!state) return null;
  const i = state.rows.findIndex((r) => r.songId === id);
  return state.rows.slice(i + 1).find((r) => !r.missing) || null;
}

/** The song the sections panel shows: the one playing, else the cued one. */
function focusRow() {
  return rowAt(position.beats) || rowById(state && state.cuedId) || playable()[0] || null;
}

// ---- rendering -----------------------------------------------------------------

// While a finger or the mouse button is down nothing is rebuilt: a button swapped for a new one between
// press and release never gets its click, and a fader would be let go. Drawn again right after.
let pressed = false;
let renderHeld = false;
let pressTimer = null;
function letGo() {
  clearTimeout(pressTimer);
  pressed = false;
  if (renderHeld) { renderHeld = false; render(); }
}
const letGoIn = (ms) => { clearTimeout(pressTimer); pressTimer = setTimeout(letGo, ms); };
const PRESS_MAX_MS = 2000; // if the release is never reported
document.addEventListener('pointerdown', () => { pressed = true; letGoIn(PRESS_MAX_MS); }, true);
document.addEventListener('pointermove', (e) => { if (pressed) letGoIn(e.buttons ? PRESS_MAX_MS : 0); }, true);
document.addEventListener('input', () => { if (pressed) letGoIn(PRESS_MAX_MS); }, true); // a fader being dragged
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(type, () => {
    letGoIn(60); // the click comes just after
    // A fader pressed but not moved keeps the focus, and with it the whole panel waiting.
    if (document.activeElement && document.activeElement.matches('input[type="range"]')) { const f = document.activeElement; setTimeout(() => f.blur(), 0); }
  }, true);
}
document.addEventListener('click', () => { if (pressed) letGoIn(0); }, true);
window.addEventListener('blur', () => letGoIn(0));
/** Draws again in a moment (after the click that took the focus away). */
const renderSoon = () => setTimeout(() => { if (pressed) renderHeld = true; else render(); }, 0);

function render() {
  if (!state) return;
  if (pressed) {
    renderHeld = true;
    setLink(state.connected, state.connected ? `Live ${state.liveVersion || ''}`.trim() : 'Live not found');
    renderProgress(state.builderProgress);
    updateLevelReadings();
    renderPosition();
    return;
  }
  setLink(state.connected, state.connected ? `Live ${state.liveVersion || ''}`.trim() : 'Live not found');
  const warn = $('#scriptWarn');
  warn.classList.toggle('hidden', !(state.connected && state.scriptOutdated));
  if (state.scriptOutdated) {
    warn.textContent = `Live is running an older Ablecon Remote Script (${state.scriptVersion}). Some features won't work until you update it: on the Mac running Live, choose File → Install Remote Script in Ableton Live…, then restart Live.`;
  }
  $('#setLength').textContent = clock(state.totalSeconds);
  $('#version').textContent = `Ablecon ${state.appVersion || ''}` + (state.scriptVersion ? ` · Remote Script ${state.scriptVersion}` : '');
  const update = state.update;
  $('#updateNote').classList.toggle('hidden', !update);
  if (update) {
    $('#updateNote').textContent = `Ablecon ${update.version} is available. To install it, choose Ablecon → Update to Ablecon ${update.version}… on the Mac running Ablecon (while Live is stopped).`;
  }
  $('#endOfSong').value = state.settings.endOfSong;
  $('#jumpBars').value = String(state.settings.jumpBars ?? 2);
  if (document.activeElement !== $('#noKeyTag')) $('#noKeyTag').value = state.settings.noKeyTag;
  if (document.activeElement !== $('#sectionsTrack')) $('#sectionsTrack').value = state.settings.sectionsTrack;
  renderShepherd(state.shepherd);
  renderLogServer(state.logServer);
  if (cautionFor) renderCaution();
  renderProgress(state.builderProgress);
  renderBuilder();

  const active = document.activeElement;
  if (active && active.matches('input') && $('#setlist').contains(active)) {
    renderDeferred = true; // don't yank an input out from under someone typing
  } else {
    renderSetlist();
  }
  renderWarnings();
  renderTracks();
  renderSections();
  renderPosition();
}

function renderSetlist() {
  renderDeferred = false;
  const list = $('#setlist');
  list.replaceChildren();
  list.parentElement.classList.toggle('editing', editing);
  if (state.rows.length === 0) {
    list.append(el('li', { class: 'hint' }, state.connected ? 'No songs found. Name a locator like "*Song Title" to start one.' : 'Waiting for Live…'));
    return;
  }
  const last = state.rows.findLastIndex((r) => !r.missing);
  state.rows.forEach((row, i) => {
    list.append(songItem(row, i));
    if (editing && !row.missing && i < last) list.append(transitionItem(row));
  });
  placeTransMenu(); // still open while the list is drawn again
}

const TRANSITIONS = {
  stop: { icon: '■', name: 'Stop', text: 'Stops at the end and gets the next song ready.' },
  link: { icon: '→', name: 'AutoLink', text: 'Goes straight into the next song, with no gap.' },
  flow: { chain: true, name: 'Runs together', text: 'The next song starts at the end of this one in Live.' },
  continue: { icon: '→', name: 'Keeps playing', text: 'Live plays on past the STOP (Settings: When a song ends).' },
};
const CHAIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 8.5H8a3.5 3.5 0 0 0 0 7h2.5M13.5 8.5H16a3.5 3.5 0 0 1 0 7h-2.5M9 12h6"/></svg>';
function transitionIcon(t) {
  const icon = el('span', { class: 'ticon', 'aria-hidden': 'true' }, t.icon);
  if (t.chain) icon.innerHTML = CHAIN;
  return icon;
}

/** The song after this one in the Live set (the setlist can be in another order). */
const nextInLive = (row) => state.rows.filter((r) => !r.missing && r.start !== null && r.start > row.start).sort((a, b) => a.start - b.start)[0] || null;
const nextInList = (row) => state.rows.slice(state.rows.indexOf(row) + 1).find((r) => !r.missing) || null;

/** What can be picked after a song. Runs together and back are Session Builder's Join and Separate. */
function transitionChoices(row) {
  if (row.transition === 'flow') return [{ k: 'stop', text: 'Puts a STOP back between them in Live (Separate).' }, { k: 'flow' }];
  const next = nextInLive(row);
  const together = next && nextInList(row) === next;
  return [{ k: 'stop' }, { k: 'link' }, together
    ? { k: 'flow', text: 'Starts the next song at this one\u2019s Ending in Live (Join).' }
    : { k: 'flow', off: true, text: 'Only when the two are next to each other in Live. Move them in Session Builder first.' }];
}

function pickTransition(row, k) {
  if (k === 'flow') {
    if (row.transition !== 'flow') sessionChange(nextInLive(row), 'join');
  } else if (row.transition === 'flow') separateSong(nextInLive(row), true);
  else send('transition', { songId: row.songId, transition: k });
}

/**
 * Between two songs: how the first goes into the second, and what that means. A tap opens a menu to
 * choose. In Edit mode only, and as a button with its text (Jeremy, after trying round icons on the line).
 */
function transitionItem(row) {
  const t = TRANSITIONS[row.transition] || TRANSITIONS.stop;
  const stuck = row.transition === 'flow' && !nextInLive(row)?.joinedTo; // no song there to separate
  return el('li', { class: `trans to-${row.transition}`, 'data-after': row.songId },
    el('button', {
      type: 'button', class: 'small', disabled: stuck, 'aria-haspopup': stuck ? null : 'menu',
      'aria-label': `After ${row.name}: ${t.name}`,
      onclick: () => (transMenu && transMenu.songId === row.songId ? closeTransMenu() : openTransMenu(row)),
    }, transitionIcon(t), el('span', { class: 'tname' }, t.name)),
    el('span', { class: 'ttext' }, t.text));
}

let transMenu = null; // the open menu: { songId, box }
const transBadge = (songId) => [...document.querySelectorAll('#setlist .trans')].find((li) => li.dataset.after === songId)?.querySelector('button');

/** The menu under that button: Stop, AutoLink or Runs together, the present one ticked. Nothing changes until one is picked. */
function openTransMenu(row) {
  closeTransMenu();
  const box = el('div', { class: 'trans-menu', role: 'menu', 'aria-label': `After ${row.name}` },
    transitionChoices(row).map(({ k, off, text }) => el('button', {
      type: 'button', class: `to-${k}`, disabled: !!off, role: 'menuitemradio', 'aria-checked': String(row.transition === k),
      onclick: () => {
        closeTransMenu(true);
        pickTransition(state.rows.find((r) => r.songId === row.songId) || row, k);
      },
    }, transitionIcon(TRANSITIONS[k]), el('span', {}, TRANSITIONS[k].name, el('small', {}, text || TRANSITIONS[k].text)), el('span', { class: 'tick', 'aria-hidden': 'true' }, row.transition === k ? '✓' : ''))));
  document.body.append(box);
  transMenu = { songId: row.songId, box };
  placeTransMenu();
  (box.querySelector('[aria-checked="true"]') || box.querySelector('button'))?.focus({ preventScroll: true });
}

/** Under its button, or above it when there's no room; closed when the button is gone (Done, another set). */
function placeTransMenu() {
  if (!transMenu) return;
  const badge = transBadge(transMenu.songId);
  if (!badge) { closeTransMenu(); return; }
  const b = badge.getBoundingClientRect();
  const { box } = transMenu;
  const m = box.getBoundingClientRect();
  const top = b.bottom + 8 + m.height <= innerHeight - 8 ? b.bottom + 8 : Math.max(8, b.top - 8 - m.height);
  box.style.top = `${top}px`;
  box.style.left = `${Math.max(8, Math.min(b.left, innerWidth - m.width - 8))}px`;
}

function closeTransMenu(focusIcon = false) {
  if (!transMenu) return;
  const { songId, box } = transMenu;
  transMenu = null;
  box.remove();
  if (focusIcon) transBadge(songId)?.focus({ preventScroll: true });
}

// A tap anywhere else closes the menu. Play, Stop, Oh CRAP! and the rest still do their job with that same
// tap; only a song in the setlist isn't chosen by it.
document.addEventListener('click', (e) => {
  if (!transMenu || transMenu.box.contains(e.target) || e.target.closest?.('.trans button')) return;
  closeTransMenu();
  if (e.target.closest?.('#setlist .song')) { e.stopPropagation(); e.preventDefault(); }
}, true);
document.addEventListener('keydown', (e) => {
  if (!transMenu) return;
  if (e.key === 'Escape') { closeTransMenu(true); e.preventDefault(); return; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const all = [...transMenu.box.querySelectorAll('button:not(:disabled)')];
  if (!all.length) return;
  const i = all.indexOf(document.activeElement);
  all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length].focus();
  e.preventDefault();
}, true);
window.addEventListener('scroll', placeTransMenu, { passive: true });
window.addEventListener('resize', placeTransMenu);

/** What the Shepherd tag means for one song. */
function shepherdText(shep) {
  if (shep.set) return `Ablecon changed this song to Shepherd's key, ${shep.key} (${shep.plan}). Save the set in Live to keep it.`;
  const why = {
    'by-hand': 'You changed the key here, so it stays until Shepherd\u2019s key changes.',
    'no-marker-key': 'The song\u2019s marker has no key in it, so Ablecon can\u2019t tell how far to move it. Add the key it\u2019s in to the marker in Live, like "Song (G)".',
    'major-minor': 'One of the two is major and the other minor, so Ablecon can\u2019t tell how far to move it. Write the marker\u2019s key the way Shepherd does.',
    waiting: 'Ablecon changes it when Live stops.',
    stuck: 'Ablecon couldn\u2019t move it, so it\u2019s still in the key it was in.',
    failed: 'Ablecon couldn\u2019t change it. Check Shepherd For Keys tries again.',
  }[shep.why] || '';
  return `Shepherd has this song in ${shep.key} (${shep.plan}). ${why}`.trim();
}

/** What the ⚠ on a song is about: what's wrong, and the steps to put it right. */
function songProblems(row) {
  const out = [];
  if (row.missing) return out;
  const shep = row.shepherdKey, key = row.key;
  if (shep && ['no-marker-key', 'major-minor', 'stuck', 'failed'].includes(shep.why)) out.push({ what: shepherdText(shep), fix: [] });
  if (!key) return out;
  const off = key.unwarped || [];
  if (off.length) {
    const names = off.length > 6 ? `${off.slice(0, 5).join(', ')} and ${off.length - 5} more` : off.join(', ');
    out.push({
      what: `Warp is off on ${off.length === 1 ? 'one track' : `${off.length} tracks`} in this song (${names}). Live can\u2019t change the key of a clip that isn\u2019t warped.`,
      fix: [
        'Stop Live. In the Arrangement, select this song\u2019s clips on those tracks (click the first, Shift-click the last).',
        'In the clip\u2019s settings at the bottom of Live, turn on Warp and choose Complex.',
        shep && shep.why === 'stuck' ? 'Ablecon then changes the key by itself within a minute, or right away with Check Shepherd For Keys.'
          : 'In Ablecon, press Edit and set the song\u2019s key again, then Apply.',
        'Play some of the song to hear that it\u2019s right, then save the set in Live.',
      ],
    });
  }
  for (const w of key.warnings) if (!off.length || !/is not warped|^Nothing in this song/.test(w)) out.push({ what: w, fix: [] });
  if (key.error) out.push({ what: `Live didn\u2019t take the key change: ${key.error}`, fix: ['Press Edit, then Apply on this song to try again.'] });
  return out;
}

let cautionFor = null; // the song whose ⚠ box is open
function openCaution(songId) {
  cautionFor = songId;
  renderCaution();
  if (!$('#caution').open) $('#caution').showModal();
}
/** The box a ⚠ opens. It follows the song while it's open, and says so once it's put right. */
function renderCaution() {
  const row = state && state.rows.find((r) => r.songId === cautionFor);
  if (!row) return;
  const list = songProblems(row);
  $('#cautionTitle').textContent = list.length ? `⚠ ${row.name}` : row.name;
  $('#cautionBody').replaceChildren(...(list.length ? list.flatMap((p) => [
    el('p', {}, p.what),
    ...(p.fix.length ? [el('p', { class: 'hint' }, 'To fix it:'), el('ol', {}, p.fix.map((f) => el('li', {}, f)))] : []),
  ]) : [el('p', {}, 'Nothing\u2019s wrong with this song any more.')]));
}
$('#caution').addEventListener('close', () => { cautionFor = null; });

/** Settings → Log server: only on the Mac Ablecon runs on. */
function renderLogServer(s) {
  $('#logSet').classList.toggle('hidden', !s || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname));
  if (!s) return;
  if (document.activeElement !== $('#logUrl')) $('#logUrl').value = s.url || '';
  $('#logOff').disabled = s.state === 'off';
  $('#logStatus').textContent = {
    off: 'Off: nothing is sent.',
    trying: 'Trying the log server\u2026',
    ok: 'Connected: the log is being sent.',
    waiting: `${s.message || ''} Ablecon keeps the log and tries again by itself.`,
  }[s.state] || '';
}

/** The Shepherd part of Settings. */
function renderShepherd(s) {
  const status = $('#shepherdStatus');
  $('#shepherdForget').disabled = !s || !s.configured;
  $('#shepherdCheck').classList.toggle('hidden', !s || !s.configured);
  if (document.activeElement !== $('#shepherdKey')) {
    $('#shepherdKey').value = '';
    $('#shepherdKey').placeholder = s && s.keyHint ? `${s.keyHint} (saved)` : 'shp_…';
  }
  if (!s || s.state === 'off') { status.textContent = 'Not connected. Paste the key and press Save key.'; return; }
  if (s.state === 'checking') { status.textContent = 'Asking Shepherd…'; return; }
  if (s.state === 'error' || s.state === 'no-plan') { status.textContent = s.message || ''; return; }
  const p = s.plan;
  const when = new Date(p.startsAt).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const name = [p.serviceType, p.title].filter(Boolean).join(': ');
  let text = `${name}, ${when}: ${p.matched} of ${p.songs} songs are in this Live set.`;
  if (p.notInSet.length) text += ` Not in the set: ${p.notInSet.join(', ')}.`;
  if (s.waiting) text += ' Keys are set when Live stops.';
  status.textContent = text;
}

function songItem(row, i) {
  const tags = [];
  const keyTag = keyLabel(row);
  const shep = row.missing ? null : row.shepherdKey;
  const problems = songProblems(row); // a ⚠ that opens a box saying what's wrong, also listed in Edit mode
  const moved = row.semitones ? `${keyText(row.semitones)} semitones. ` : '';
  if (keyTag) tags.push(el('span', { class: 'tag key', title: moved ? `${moved}Set when the song is chosen, or with Apply.` : shep && !shep.set ? shepherdText(shep) : 'The key in the song\u2019s marker in Live' }, keyTag));
  // "Shepherd" only on a song that was just changed for Shepherd (Jeremy: not on one that's right already).
  if (shep && shep.moved) tags.push(el('span', { class: 'tag shep', title: shepherdText(shep) }, 'Shepherd'));
  if (!row.missing) tags.push(tempoTag(row));
  if (row.key && row.key.pending) tags.push(el('span', { class: 'tag pending', title: 'Finishes when Live stops' }, 'Key waiting'));
  if (problems.length) {
    tags.push(el('button', {
      type: 'button', class: 'tag warn why', title: 'What\u2019s wrong?', 'aria-label': `What\u2019s wrong with ${row.name}?`,
      onclick: (e) => { e.stopPropagation(); openCaution(row.songId); }, // never cues the song
    }, '⚠'));
  }
  if (row.missing) tags.push(el('span', { class: 'tag warn' }, 'Not in Live set'));

  const main = el('div', { class: 'main', onclick: () => !editing && !row.missing && send('cue', { songId: row.songId }) },
    el('span', { class: 'num' }, String(i + 1)),
    el('span', { class: 'name' }, row.name),
    el('span', { class: 'tags' }, tags),
    el('span', { class: 'dur' }, row.seconds === null ? '' : clock(row.seconds)),
    // Keeps the box the size it had with the old ▶ button (removed in 1.10.0): the same size, invisible.
    el('span', { class: 'row-spacer', 'aria-hidden': 'true' }, '▶'),
  );

  // Fixed rows, so no control ever moves when a value changes (a key change
  // used to push the Key controls onto a new line under the user's finger).
  const edit = el('div', { class: 'edit' },
    el('div', { class: 'edit-row' },
      el('button', { class: 'small', disabled: i === 0, 'aria-label': 'Move up', onclick: () => send('move', { from: i, to: i - 1 }) }, '↑'),
      el('button', { class: 'small', disabled: i === state.rows.length - 1, 'aria-label': 'Move down', onclick: () => send('move', { from: i, to: i + 1 }) }, '↓'),
      el('label', {}, 'Tempo',
        el('input', {
          type: 'number', inputmode: 'decimal', min: 20, max: 999, step: 'any', placeholder: 'as set',
          value: row.tempo ?? '',
          onchange: (e) => send('tempo', { songId: row.songId, tempo: e.target.value }),
          onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
          onblur: () => renderDeferred && renderSoon(),
        })),
      row.missing ? el('button', { class: 'small', onclick: () => send('remove', { songId: row.songId }) }, 'Remove') : null),
    row.missing ? null : el('div', { class: 'edit-row' }, keyStepper(row)),
    problems.length ? el('ul', { class: 'warnlist' }, problems.map((p) => el('li', {}, p.what))) : null,
  );

  const cls = ['song'];
  if (row.missing) cls.push('missing');
  if (state.cuedId === row.songId) cls.push('cued');
  return el('li', { class: cls.join(' '), 'data-id': row.songId }, main, edit);
}

/** Session Builder: the songs in set order, and a Separate button where two run together. */
/**
 * Session Builder's progress bar: what it's doing, the step, and how far along. Shown in Session Builder
 * and, while that's closed (a change closes it while Live opens the set again), over the page.
 */
function renderProgress(p) {
  for (const box of [$('#builderProgress'), $('#workProgress')]) {
    box.classList.toggle('hidden', !p);
    if (!p) continue;
    box.querySelector('.wp-title').textContent = p.title;
    box.querySelector('.wp-step').textContent = p.step;
    box.querySelector('progress').value = p.fraction;
  }
  $('#workProgress').classList.toggle('behind', !!p && $('#builder').open);
}

// The bar over the page shows while Session Builder is closed.
$('#builder').addEventListener('close', () => { if (state) renderProgress(state.builderProgress); });

const openSections = new Set(); // songs whose sections are shown in Session Builder
const openSwaps = new Set(); // songs whose Swap list is shown
const swapPanels = new Map(); // songId -> its Swap panel (kept, so typing in it survives redraws)
let swapChoices = null; // the prepped song sessions on the drive (from the Levels list)

/** The Swap panel under a song: find a prepped song and swap it in. */
function swapPanel(row) {
  let li = swapPanels.get(row.songId);
  if (li) return li;
  const input = el('input', { type: 'search', placeholder: 'Find a prepped song', autocomplete: 'off', spellcheck: 'false', 'aria-label': `Swap “${row.name}” for…` });
  const status = el('span', { class: 'hint' });
  const list = el('ol', { class: 'swaplist' });
  const show = () => {
    if (!swapChoices) return;
    const q = input.value.trim().toLowerCase();
    const shown = swapChoices.filter((s) => !q || `${s.song} ${s.name}`.toLowerCase().includes(q));
    status.textContent = `${shown.length} of ${swapChoices.length} prepped songs`;
    list.replaceChildren(...shown.slice(0, 40).map((s) => el('li', {},
      el('span', { class: 'sname' }, s.song, el('small', {}, s.name)),
      el('button', { type: 'button', class: 'small', onclick: () => swapSong(row, s) }, 'Swap in'))));
  };
  input.oninput = show;
  li = el('li', { class: 'bswap' }, input, status, list);
  swapPanels.set(row.songId, li);
  if (swapChoices) show();
  else {
    status.textContent = 'Finding the prepped songs…';
    // Not found (the drive not plugged in, say): looked for again the next time Swap is opened.
    sessionsList().then((r) => { swapChoices = r.sessions; show(); }).catch((e) => { status.textContent = e.message; swapPanels.delete(row.songId); });
  }
  return li;
}

/** The prepped songs may have changed (one prepped, another folder): Swap reads the list again. */
function forgetSwapChoices() {
  swapChoices = null;
  swapPanels.clear();
}

function swapSong(row, s) {
  if (position.playing) return toast('Stop Live first.', 'error');
  const ok = window.confirm(`Swap “${row.name}” for “${s.song}” (${s.name})?

“${row.name}” comes out (its group of stems too), and “${s.song}” goes in where it was, the way Build Sundays puts a song in: its stems copied into the project, its Guide, click, Sections and tempo, and ${row.stopAtEnd ? 'a STOP after it' : 'running straight into the next song from its Ending'}. The songs after it move to make room. Ablecon remembers “${row.name}”, so you can swap it back.

${SAVE_FIRST}`);
  if (!ok) return;
  openSwaps.delete(row.songId);
  swapPanels.delete(row.songId);
  send('songSwap', { songId: row.songId, session: s.file });
}

function swapBack(row, r) {
  if (position.playing) return toast('Stop Live first.', 'error');
  if (window.confirm(`Swap “${row.name}” back for “${r.oldName}”? “${r.oldName}” comes back exactly as it was, from the set kept in the Backup folder.\n\n${SAVE_FIRST}`)) {
    send('songSwapBack', { songId: row.songId });
  }
}

function forgetSwap(row, r) {
  if (window.confirm(`Keep “${row.name}” and stop remembering “${r.oldName}”? (The set from before is still in its Backup folder.)`)) {
    send('songSwapForget', { swap: r.id });
  }
}

let builderDeferred = false;
$('#builderList').addEventListener('focusout', () => { if (builderDeferred) renderSoon(); });
function renderBuilder() {
  const list = $('#builderList');
  if (!$('#builder').open || !state) return;
  // Not while typing in a song's Swap search or choosing in a list: it would lose the focus.
  const active = document.activeElement;
  if (active && active.matches('input, select') && list.contains(active)) { builderDeferred = true; return; }
  builderDeferred = false;
  const songs = state.rows.filter((r) => !r.missing && r.start !== null).sort((a, b) => a.start - b.start);
  const items = [];
  const last = songs.length - 1;
  // A song stands alone (can be moved or taken out) with a STOP before and after it.
  const alone = (i) => (i === 0 || !songs[i].joinedTo) && (i === last || !songs[i + 1].joinedTo);
  const btn = (label, title, onclick, disabled = false) =>
    el('button', { class: 'small', title, disabled: disabled || position.playing, 'data-off': disabled ? '1' : null, onclick }, label);
  songs.forEach((row, i) => {
    if (i > 0) {
      if (row.joinedTo) {
        items.push(el('li', { class: 'between joined' }, el('span', {}, `Runs straight into “${row.name}”`),
          el('span', { class: 'bbtns' }, btn('Separate', 'Put a STOP between them', () => separateSong(row)))));
      } else {
        const prev = songs[i - 1];
        const gap = Math.round((row.start - prev.end) * 100) / 100;
        items.push(el('li', { class: 'between' }, el('span', {}, `STOP · ${gap} beat${gap === 1 ? '' : 's'} before the next song`),
          el('span', { class: 'bbtns' },
            btn('−1 bar', 'A bar less silence before the next song', () => sessionChange(row, 'gapLess'), gap <= 0),
            btn('+1 bar', 'A bar more silence before the next song', () => sessionChange(row, 'gapMore')),
            btn('Join', `Let “${prev.name}” run straight into “${row.name}”`, () => sessionChange(row, 'join')))));
      }
    }
    const why = alone(i) ? '' : ' (runs into another song: separate it first)';
    items.push(el('li', { class: 'bsong' }, el('span', { class: 'num' }, String(i + 1)), el('span', { class: 'bname' }, row.name),
      el('span', { class: 'bbtns' },
        btn('↑', `Move one place earlier${why}`, () => sessionChange(row, 'up'), i === 0 || !alone(i) || !alone(i - 1)),
        btn('↓', `Move one place later${why}`, () => sessionChange(row, 'down'), i === last || !alone(i) || !alone(i + 1)),
        btn('Remove', `Take this song out of the set${why}`, () => sessionChange(row, 'remove'), !alone(i) || songs.length < 2),
        el('button', { type: 'button', class: `small ghost${openSections.has(row.songId) ? ' on' : ''}`, title: 'Take a section out, or add another copy of one',
          'aria-expanded': String(openSections.has(row.songId)),
          onclick: () => { if (openSections.has(row.songId)) openSections.delete(row.songId); else openSections.add(row.songId); renderBuilder(); } }, 'Sections'),
        el('button', { type: 'button', class: `small ghost${openSwaps.has(row.songId) ? ' on' : ''}`, title: 'Change this song for another prepped song',
          'aria-expanded': String(openSwaps.has(row.songId)),
          onclick: () => { if (openSwaps.has(row.songId)) openSwaps.delete(row.songId); else openSwaps.add(row.songId); renderBuilder(); } }, 'Swap'))));
    // (type="button": Session Builder stays open while you work on a song's sections)
    const sbtn = (label, title, onclick, disabled = false) =>
      el('button', { type: 'button', class: 'small', title, disabled: disabled || position.playing, 'data-off': disabled ? '1' : null, onclick }, label);
    if (row.swappedFrom) {
      const r = row.swappedFrom;
      items.push(el('li', { class: 'bswapped' },
        el('span', {}, `Swapped in for “${r.oldName}”`),
        el('span', { class: 'bbtns' },
          sbtn('Swap back', `Put “${r.oldName}” back, exactly as it was`, () => swapBack(row, r)),
          sbtn('Forget', `Keep “${row.name}” and stop remembering “${r.oldName}”`, () => forgetSwap(row, r)))));
    }
    if (openSwaps.has(row.songId)) items.push(swapPanel(row));
    if (openSections.has(row.songId)) items.push(el('li', { class: 'bsections' }, ...sectionRows(row, sbtn)));
  });
  if (!songs.length) items.push(el('li', { class: 'hint' }, 'No songs in the Live set.'));
  // Songs taken out with Remove: put back where they were (type="button": the dialog stays open).
  for (const r of state.removedSongs || []) {
    items.push(el('li', { class: 'bremoved' },
      el('span', { class: 'bname' }, el('s', {}, r.name), el('small', {}, ' taken out')),
      el('span', { class: 'bbtns' },
        el('button', { type: 'button', class: 'small', disabled: position.playing, title: `Put “${r.name}” back where it was`, onclick: () => putBackSong(r) }, 'Put back'),
        el('button', { type: 'button', class: 'small', title: `Keep “${r.name}” out and stop remembering it`, onclick: () => forgetSong(r) }, 'Forget'))));
  }
  list.replaceChildren(...items);
}

const bars = (beats) => {
  const b = Math.round((beats / 4) * 100) / 100;
  return `${b} bar${b === 1 ? '' : 's'}`;
};

/** A song's sections in Session Builder: take one out, add another copy, put back one taken out. */
function sectionRows(row, btn) {
  const label = (s, i) => `${i + 1}. ${s.name}`;
  const out = row.sections.map((s, i) => {
    const where = el('select', { 'aria-label': `Add another ${s.name} after…`, disabled: position.playing,
      onchange: () => { const v = where.value; where.value = ''; where.blur(); if (v !== '') repeatSection(row, i, Number(v)); } },
    el('option', { value: '' }, 'Add again after…'),
    ...row.sections.map((t, j) => el('option', { value: String(j) }, label(t, j))));
    return el('div', { class: 'bsec' },
      el('span', { class: 'sname' }, label(s, i), el('small', {}, bars(s.end - s.start))),
      el('span', { class: 'bbtns' }, btn('Remove', `Take ${s.name} out; everything after it moves up`, () => removeSection(row, i), row.sections.length < 2), where));
  });
  for (const r of row.removed || []) {
    out.push(el('div', { class: 'bsec removed' },
      el('span', { class: 'sname' }, el('s', {}, r.name), el('small', {}, `taken out · ${bars(r.to - r.from)}`)),
      el('span', { class: 'bbtns' },
        btn('Put back', `Put ${r.name} back where it was`, () => putBackSection(row, r)),
        btn('Forget', `Keep ${r.name} out and stop remembering it`, () => forgetSection(row, r)))));
  }
  if (!row.sections.length) out.push(el('div', { class: 'hint' }, 'This song has no sections.'));
  return out;
}

const SAVE_FIRST = 'Save the set in Live first (⌘S). Live opens it again afterwards; the set as it was is kept in its Backup folder.';

function removeSection(row, i) {
  const s = row.sections[i];
  if (position.playing) return toast('Stop Live first.', 'error');
  const ok = window.confirm(`Take “${s.name}” (${bars(s.end - s.start)}) out of “${row.name}”? Its part of the stems, Sections, click, guide and tempo goes, and everything after it moves up to close the gap. Ablecon remembers it, so you can put it back.

${SAVE_FIRST}`);
  if (ok) send('sectionRemove', { songId: row.songId, section: i });
}

function repeatSection(row, i, after) {
  const s = row.sections[i];
  const t = row.sections[after];
  if (position.playing) return toast('Stop Live first.', 'error');
  const ok = window.confirm(`Add another “${s.name}” (${bars(s.end - s.start)}) after “${t.name}” in “${row.name}”? It plays the same part of the stems, Sections, click, guide and tempo as “${s.name}”, and everything after it moves down to make room.

${SAVE_FIRST}`);
  if (ok) send('sectionRepeat', { songId: row.songId, section: i, after });
}

function putBackSection(row, r) {
  if (position.playing) return toast('Stop Live first.', 'error');
  const ok = window.confirm(`Put “${r.name}” back in “${row.name}”, where it was? It comes back exactly as it was, from the set kept in the Backup folder, and everything after it moves down.

${SAVE_FIRST}`);
  if (ok) send('sectionPutBack', { songId: row.songId, removed: r.id });
}

function forgetSection(row, r) {
  if (window.confirm(`Keep “${r.name}” out of “${row.name}” and stop remembering it? (The set from before is still in its Backup folder.)`)) {
    send('sectionForget', { songId: row.songId, removed: r.id });
  }
}

function putBackSong(r) {
  if (position.playing) return toast('Stop Live first.', 'error');
  if (window.confirm(`Put “${r.name}” back in the set, where it was? It comes back exactly as it was (its stems, Sections, click, guide, locators and tempo), from the set kept in the Backup folder, and the songs after it move down.\n\n${SAVE_FIRST}`)) {
    send('songPutBack', { removed: r.id });
  }
}

function forgetSong(r) {
  if (window.confirm(`Keep “${r.name}” out of the set and stop remembering it? (The set from before is still in its Backup folder.)`)) send('songForget', { removed: r.id });
}

/** Join, move, remove or a gap change, after saying what will happen. */
function sessionChange(row, what) {
  if (position.playing) {
    toast('Stop Live first.', 'error');
    return;
  }
  const words = {
    join: `Let “${row.name}” follow straight on from the song before it? The STOP between them goes, and “${row.name}” starts where that song's Ending starts, with its stems ringing on underneath (or, without an Ending, where its music ends). The Ending's section name, click and guide give way; they come back if you separate the two.`,
    up: `Move “${row.name}” one place earlier in the set?`,
    down: `Move “${row.name}” one place later in the set?`,
    remove: `Take “${row.name}” out of the set? Its clips, locators and tempo go, and the songs after it move up. Its tracks stay, empty. Ablecon remembers it, so you can put it back.`,
    gapMore: `Make the silence before “${row.name}” a bar longer?`,
    gapLess: `Make the silence before “${row.name}” a bar shorter?`,
  }[what];
  const ok = window.confirm(`${words}

Everything that belongs to each song (stems, Sections, click, guide, locators and tempo) goes with it. Save the set in Live first (⌘S). Live opens it again afterwards; the set as it was is kept in its Backup folder.`);
  if (ok) send('session', { songId: row.songId, what });
}

/** Separate a song from the one that runs into it, after saying what will happen. `stop`: the one before then ends with Stop, whatever was chosen for it earlier. */
function separateSong(row, stop = false) {
  if (position.playing) {
    toast('Stop Live first.', 'error');
    return;
  }
  const ok = window.confirm(`Separate “${row.name}” from “${row.joinedTo}”?

Ablecon adds a STOP after “${row.joinedTo}” and moves “${row.name}” and everything after it later in the set: stems, Sections, click, guide, locators and tempo.

Save the set in Live first (⌘S). Live opens it again afterwards; the set as it was is kept in its Backup folder.`);
  if (ok) send('separate', { songId: row.songId, stop });
}

function keyStepper(row) {
  const value = row.semitones;
  const set = (n) => send('key', { songId: row.songId, semitones: n });
  // A step goes from the key the song is in now: with no key change in Ablecon yet, that's the stems'
  // Transpose in Live (a song transposed there by hand plays in that key, and Ablecon shows it).
  const from = value ?? (row.liveTranspose || 0);
  return el('span', { class: 'stepper' },
    el('label', {}, 'Key'),
    // − value + stay together; Apply may go to the next line on a narrow screen.
    // No Off button (1.17.1, Jeremy): a song nobody changed shows where it is (0, or Live's own Transpose),
    // and stepping back to 0 turns it off once applied.
    el('span', { class: 'knob' },
      el('button', { class: 'small', disabled: from <= -12, onclick: () => set(from - 1), 'aria-label': 'Key down' }, '−'),
      el('output', {}, row.originalKey ? `${keyText(from)} (${row.playedKey})` : keyText(from)),
      el('button', { class: 'small', disabled: from >= 12, onclick: () => set(from + 1), 'aria-label': 'Key up' }, '+')),
    // Apply always takes its space (hidden while the key is off) so nothing shifts.
    el('button', { class: `small${value === null ? ' reserve' : ''}`, disabled: value === null, 'aria-hidden': value === null ? 'true' : null, onclick: () => send('applyKey', { songId: row.songId }) }, 'Apply'),
  );
}

function renderWarnings() {
  const box = $('#warnings');
  const list = state.warnings || [];
  box.classList.toggle('hidden', list.length === 0);
  box.replaceChildren(el('strong', {}, 'Locator notes'), el('ul', {}, list.map((w) => el('li', {}, w))));
}

// ---- tracks (mute panel) --------------------------------------------------------

// Groups the user opened or closed by hand on this device, by group name.
let groupChoice = {};
try { groupChoice = JSON.parse(localStorage.getItem('ablecon.groups') || '{}') || {}; } catch { /* storage blocked */ }
function rememberGroup(name, open) {
  groupChoice[name] = open;
  try { localStorage.setItem('ablecon.groups', JSON.stringify(groupChoice)); } catch { /* storage blocked */ }
}

/** Turn Live's flat track list into a tree, using each track's group depth. */
function trackTree(tracks) {
  const root = { track: null, children: [] };
  const stack = [root]; // stack[d] = the group that holds tracks at depth d
  for (const t of tracks) {
    const depth = Math.min(t.parents.length, stack.length - 1);
    stack.length = depth + 1;
    const node = { track: t, children: [] };
    stack[depth].children.push(node);
    if (t.isGroup) stack.push(node);
  }
  return root;
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Edit distance with swaps, so "Kign Of Kings" still matches "King Of Kings". */
function closeEnough(a, b) {
  a = norm(a); b = norm(b);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  if (Math.min(a.length, b.length) < 6) return false;
  const d = [];
  for (let i = 0; i <= a.length; i++) { d[i] = [i]; }
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length] <= 2;
}

/** Name of the group that holds the current (or cued) song's stems, if one matches its title. */
function currentGroupName() {
  const row = rowAt(position.beats) || focusRow();
  if (!row || !state) return null;
  const group = (state.tracks || []).find((t) => t.isGroup && closeEnough(t.name, row.name));
  return group ? group.name : null;
}

/** Small M (mute) and S (solo) buttons for one track or group. */
function msButtons(t) {
  return el('span', { class: 'ms' },
    el('button', {
      class: `m${t.muted ? ' on' : ''}`,
      'aria-pressed': String(t.muted),
      'aria-label': `${t.muted ? 'Unmute' : 'Mute'} ${t.name}`,
      title: `${t.muted ? 'Unmute' : 'Mute'} ${t.name}`,
      onclick: (e) => { e.stopPropagation(); send('mute', { track: t.index, name: t.name, muted: !t.muted }); },
    }, 'M'),
    el('button', {
      class: `s${t.soloed ? ' on' : ''}`,
      'aria-pressed': String(!!t.soloed),
      'aria-label': `${t.soloed ? 'Unsolo' : 'Solo'} ${t.name}`,
      title: `${t.soloed ? 'Unsolo' : 'Solo'} ${t.name}`,
      onclick: (e) => { e.stopPropagation(); send('solo', { track: t.index, name: t.name, soloed: !t.soloed }); },
    }, 'S'),
  );
}

// ---- track outputs ("Audio To" in Live) -------------------------------------------------------

const OUT_SEP = '\u0000';

/** "Out 5", "Out 3/4", or Live's own name ("Master", "Group", …). */
function outputLabel(o) {
  const ext = state.outputChoices && state.outputChoices.external;
  if (!o || !o.type) return '–';
  if (o.type === ext) return o.channel ? `Out ${o.channel}` : o.type;
  return o.type;
}

/** Where a track normally goes: its group, or the master outside groups. */
function isNormalOutput(t) {
  const type = t.output && t.output.type;
  if (!type) return true;
  return t.parents.length ? type === 'Group' || type === t.parents[0] : type === 'Main' || type === 'Master';
}

/** The outputs worth offering (see usefulTypes in src/outputs.ts): never every other track. */
function usefulTypes(t, types) {
  const ext = state.outputChoices.external;
  const offered = types || [];
  if (!ext || !offered.includes(ext)) return [];
  return offered.filter((x) => x === ext || x === 'Main' || x === 'Master' || x === 'Sends Only'
    || (t.parents.length > 0 && (x === 'Group' || x === t.parents[0])));
}

/** A picker for one track's output (index -1: the master). */
function outputPicker(t, index, name, types) {
  const choices = state.outputChoices;
  const ext = choices.external;
  const current = t.output || { type: null, channel: null };
  const sel = el('select', {
    class: `out${index !== -1 && !isNormalOutput(t) ? ' moved' : ''}`,
    'aria-label': `Output of ${name}`,
    title: `${name} → ${outputLabel(current)}`,
    onclick: (e) => e.stopPropagation(),
    onchange: (e) => {
      const [type, channel] = e.target.value.split(OUT_SEP);
      send('setOutput', { track: index, name, type, channel: channel || null });
      e.target.blur(); // let the panel show Live's answer
    },
  });
  const options = [];
  for (const type of types || []) {
    if (type === ext) for (const ch of choices.channels) options.push({ value: type + OUT_SEP + ch, label: `Out ${ch}` });
    // Live 12 names a group's output after the group (a song title): show it as "Group".
    else options.push({ value: type + OUT_SEP, label: t.parents.length && type === t.parents[0] ? 'Group' : type });
  }
  const now = current.type === ext ? current.type + OUT_SEP + (current.channel || '') : (current.type || '') + OUT_SEP;
  if (current.type && !options.some((o) => o.value === now)) options.unshift({ value: now, label: outputLabel(current) });
  for (const o of options) sel.append(el('option', { value: o.value }, o.label));
  sel.value = now;
  return sel;
}

// ---- volume faders ------------------------------------------------------------------------

const ZERO_DB = 0.85; // Live's fader value for 0 dB

/** Live's dB text as just the number, with at most two decimals: "-9.919 dB" → "-9.92",
 * "-6.0 dB" → "-6.0", "-inf dB" → "-inf". */
function dbText(text) {
  const t = (text || '').replace(/\s*dB$/, '');
  const m = /^(-?\d+)\.(\d+)$/.exec(t);
  if (!m || m[2].length <= 2) return t;
  return Number(`${m[1]}.${m[2]}`).toFixed(2);
}
// While a fader is dragged, its position goes to Live about 15 times a second (not only when it
// stops), so Live and the dB reading move along with it; the last position always gets sent.
const FADER_EVERY_MS = 60;
const faderSends = new Map(); // channel index -> { last: time sent, timer, value }

function sendVolume(index, name, value, now = false) {
  const s = faderSends.get(index) || { last: 0, timer: null, value };
  s.value = value;
  faderSends.set(index, s);
  const go = () => {
    clearTimeout(s.timer);
    s.timer = null;
    s.last = Date.now();
    send('setVolume', { track: index, name, value: s.value });
  };
  const wait = FADER_EVERY_MS - (Date.now() - s.last);
  if (now || wait <= 0) go();
  else if (!s.timer) s.timer = setTimeout(go, wait); // the latest position goes when the time's up
}

/** A fader for one channel (index -1: the master), with Live's dB reading next to it. */
function fader(index, name, volume) {
  if (!volume) return el('span', { class: 'no-out', title: `${name} has no fader` }, '–');
  // Back to 0 dB: double-click the reading, or Option-click the fader or the reading.
  const toZero = (e) => {
    e.preventDefault(); // an Option-click doesn't first drag the fader to where it landed
    e.stopPropagation();
    range.value = String(ZERO_DB);
    sendVolume(index, name, ZERO_DB, true);
  };
  const db = el('span', {
    class: `db${Math.abs(volume.value - ZERO_DB) > 0.002 ? ' off0' : ''}`, 'data-vol': String(index),
    title: 'Double-click or Option-click for 0 dB',
    ondblclick: toZero,
    onmousedown: (e) => { if (e.altKey) toZero(e); },
  }, dbText(volume.text));
  const range = el('input', {
    type: 'range', min: '0', max: '1', step: '0.001', value: String(volume.value),
    'aria-label': `Level of ${name}`, 'data-vol-range': String(index),
    title: 'Option-click for 0 dB',
    onpointerdown: (e) => { if (e.altKey) toZero(e); },
    onmousedown: (e) => { if (e.altKey) toZero(e); },
    onclick: (e) => { e.stopPropagation(); if (e.altKey) toZero(e); },
    oninput: (e) => sendVolume(index, name, Number(e.target.value)),
    onchange: (e) => { sendVolume(index, name, Number(e.target.value), true); e.target.blur(); },
  });
  return el('span', { class: 'fader' }, range, db);
}

/** While a fader is being dragged the panel isn't rebuilt; just update the dB readings. */
function updateLevelReadings() {
  const all = [...(state.tracks || []).map((t) => [t.index, t.volume]), [-1, state.masterVolume]];
  for (const [index, volume] of all) {
    if (!volume) continue;
    const db = document.querySelector(`[data-vol="${index}"]`);
    if (db) {
      db.textContent = dbText(volume.text);
      db.classList.toggle('off0', Math.abs(volume.value - ZERO_DB) > 0.002);
    }
    const range = document.querySelector(`[data-vol-range="${index}"]`);
    if (range && range !== document.activeElement) range.value = String(volume.value);
  }
}

/** The track's controls: M and S, its output picker, or its fader. */
function trackControls(t) {
  if (tracksMode === 'lvl' && t.volume !== undefined) return fader(t.index, t.name, t.volume);
  if (tracksMode === 'out' && state.outputChoices && t.output) {
    const types = usefulTypes(t, state.outputChoices.types[t.index]);
    if (!types.length) return el('span', { class: 'no-out', title: `${t.name} has no audio output to choose` }, '–');
    return outputPicker(t, t.index, t.name, types);
  }
  return msButtons(t);
}

/** The master's output, the presets, and the hint, for the Outputs view. */
function renderOutputsBar() {
  const out = tracksMode === 'out';
  const lvl = tracksMode === 'lvl';
  const hasFaders = (state.tracks || []).some((t) => t.volume !== undefined);
  $('#levelsBar').classList.toggle('hidden', !lvl || !hasFaders || !tracksOpen);
  $('#tracks').classList.toggle('levels', lvl);
  if (lvl) $('#masterLevel').replaceChildren(el('span', { class: 'olabel' }, 'Master'), fader(-1, 'Master', state.masterVolume));
  document.querySelectorAll('.tracks-mode button').forEach((b) => {
    const on = b.dataset.tmode === tracksMode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  const choices = state.outputChoices;
  const hint = $('#tracksHint');
  if (lvl) hint.textContent = hasFaders
    ? 'Drag a fader to set that channel’s level in Live; it’s heard straight away. Option-click a fader, or double-click its level, for 0 dB.'
    : 'Faders need the newer Remote Script: on the Mac running Live, choose File → Install Remote Script in Ableton Live…, then restart Live.';
  else if (!out) hint.innerHTML = '<b>M</b> mutes, <b>S</b> solos. Tap a group’s name to open or close it.';
  else if (!choices) hint.textContent = 'Changing outputs needs the newer Remote Script: on the Mac running Live, choose File → Install Remote Script in Ableton Live…, then restart Live.';
  else hint.textContent = 'Pick where each track goes. Changes are heard straight away. A preset sets every track with the same name at once (every Bass, in every song).';
  $('#outputsBar').classList.toggle('hidden', !out || !choices || !tracksOpen);
  $('#clearSolosBtn').classList.toggle('hidden', out || lvl || !(state.tracks || []).some((t) => t.soloed));
  if (!out || !choices) return;
  const masterRow = $('#masterOut');
  const picker = state.masterOutput ? outputPicker({ output: state.masterOutput, parents: [] }, -1, 'Master', [choices.external]) : null;
  const masterValue = picker ? picker.value : '';
  masterRow.replaceChildren(...(picker ? [...picker.children] : []));
  masterRow.value = masterValue;
  masterRow.disabled = !picker;
  const presets = state.outputPresets || [];
  const sel = $('#presetSel');
  const keep = sel.value;
  sel.replaceChildren(...(presets.length ? presets.map((p) => el('option', { value: p.name }, p.name)) : [el('option', { value: '' }, 'No presets yet')]));
  if (presets.some((p) => p.name === keep)) sel.value = keep;
  sel.disabled = !presets.length;
  $('#presetApply').disabled = !presets.length;
  $('#presetDelete').disabled = !presets.length;
}

/** One track: its name with M and S buttons (or, in Outputs, its output). */
function trackChip(t) {
  const cls = ['chip'];
  if (t.muted) cls.push('muted');
  if (t.soloed) cls.push('soloed');
  if (!t.muted && !t.soloed && t.mutedViaSolo) cls.push('solo-silent');
  return el('div', {
    class: cls.join(' '),
    title: !t.muted && !t.soloed && t.mutedViaSolo ? `${t.name} is silent because another track is soloed` : t.name,
  }, el('span', { class: 'cname' }, t.name), trackControls(t));
}

function countSoloed(node) {
  return node.children.reduce((n, c) => n + (c.track.soloed ? 1 : 0) + countSoloed(c), 0);
}

function countMuted(node) {
  return node.children.reduce((n, c) => n + (c.track.muted ? 1 : 0) + countMuted(c), 0);
}

let tracksRenderedFor = undefined;
let tracksDeferred = false;
function renderTracks() {
  // Don't rebuild a dropdown (or the preset name) out from under someone using it.
  const active = document.activeElement;
  if (active && active.matches('select, input') && $('.mixer').contains(active)) {
    tracksDeferred = true;
    updateLevelReadings();
    return;
  }
  tracksDeferred = false;
  renderOutputsBar();
  const box = $('#tracks');
  const tracks = state.tracks || [];
  $('#tracksBtn').textContent = tracksOpen ? 'Hide' : 'Show';
  $('#tracksBtn').setAttribute('aria-expanded', String(tracksOpen));
  box.classList.toggle('collapsed', !tracksOpen);
  $('.mixer').classList.toggle('collapsed', !tracksOpen);
  const current = currentGroupName();
  tracksRenderedFor = current;
  box.replaceChildren();
  if (tracks.length === 0) {
    box.append(el('p', { class: 'hint' }, state.connected ? 'This Live set has no tracks.' : 'Waiting for Live…'));
    return;
  }
  const sectionsName = norm(state.settings.sectionsTrack || '');
  const visible = (node) => !(sectionsName && !node.track.isGroup && norm(node.track.name) === sectionsName);

  const renderLevel = (nodes, container) => {
    const loose = nodes.filter((n) => !n.track.isGroup && visible(n));
    if (loose.length) container.append(el('div', { class: 'chips' }, loose.map((n) => trackChip(n.track))));
    for (const g of nodes.filter((n) => n.track.isGroup)) container.append(groupBlock(g));
  };

  const groupBlock = (node) => {
    const t = node.track;
    const isCurrent = t.name === current;
    const open = groupChoice[t.name] ?? isCurrent;
    const mutedInside = countMuted(node);
    const soloedInside = countSoloed(node);
    const summary = [`${node.children.length} track${node.children.length === 1 ? '' : 's'}`];
    if (mutedInside) summary.push(`${mutedInside} muted`);
    if (soloedInside) summary.push(`${soloedInside} soloed`);
    const block = el('div', { class: `tgroup${isCurrent ? ' current' : ''}${t.muted ? ' muted' : ''}` },
      el('div', { class: 'tgroup-head' },
        el('button', {
          class: 'expander', 'aria-expanded': String(open),
          onclick: () => { rememberGroup(t.name, !open); renderTracks(); },
        },
          el('span', { class: 'caret' }, open ? '▾' : '▸'),
          el('span', { class: 'gname' }, t.name),
          isCurrent ? el('span', { class: 'now' }, 'This song') : null,
          el('span', { class: 'gsum' }, summary.join(' · ')),
        ),
        trackControls(t),
      ),
    );
    if (open) {
      const body = el('div', { class: 'tgroup-body' });
      renderLevel(node.children, body);
      block.append(body);
    }
    return block;
  };

  renderLevel(trackTree(tracks).children, box);
}

/**
 * A "next section" jump waiting for its bar line (started from the Stream Deck): its section is
 * highlighted. (The page's own Next section button was removed in 1.10.0.)
 */
function renderPendingJump(focus) {
  const pj = state.pendingJump;
  document.querySelectorAll('#sections button').forEach((b) => {
    b.classList.toggle('target', !!pj && focus && pj.songId === focus.songId && Number(b.dataset.i) === pj.sectionIndex);
  });
}

let sectionsFor = null;
function renderSections() {
  const row = focusRow();
  sectionsFor = row ? row.songId : null;
  const box = $('#sections');
  box.replaceChildren();
  if (!row) return;
  if (row.sections.length === 0) {
    box.append(el('div', { class: 'empty' }, 'This song has no section locators.'));
    return;
  }
  row.sections.forEach((s, i) => {
    box.append(el('button', {
      'data-i': i,
      onclick: () => send(tapMode === 'loop' ? 'loop' : 'section', { songId: row.songId, section: i }),
    }, s.name));
  });
}

// ---- waveform -------------------------------------------------------------------
// The song's stems mixed into one outline (built by the server from the audio
// files), over bands for its sections. The part already played is bright.

const waves = new Map(); // songId -> { version, data } once fetched
const waveFetching = new Set();
let waveLayers = null; // the drawn song, cached until something changes

function sectionColour(name) {
  const n = name.toLowerCase();
  if (/pre[- ]?chorus|pre\b|lift|build/.test(n)) return '#e8c547';
  if (/chorus|refrain/.test(n)) return '#ff8a3d';
  if (/verse/.test(n)) return '#4f9dff';
  if (/bridge/.test(n)) return '#b383ff';
  if (/instrumental|inst\b|interlude|turn|solo|vamp|break/.test(n)) return '#3ccf8e';
  if (/tag|outro|ending|end\b/.test(n)) return '#ff6b8b';
  return '#9aa5b1'; // intro and anything else
}

function wantWave(row) {
  const version = state && state.waveforms ? state.waveforms[row.songId] : null;
  const have = waves.get(row.songId);
  if (!version || (have && have.version === version) || waveFetching.has(row.songId)) return;
  waveFetching.add(row.songId);
  fetch(`/api/waveform?song=${encodeURIComponent(row.songId)}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data) waves.set(row.songId, { version, data });
      waveLayers = null;
      renderPosition();
    })
    .catch(() => {})
    .finally(() => waveFetching.delete(row.songId));
}

/** Draw the song once (dim and bright copies) into off-screen canvases. */
function waveLayersFor(row, w, h, dpr) {
  const wave = waves.get(row.songId);
  const look = document.documentElement.dataset.look || '';
  const sig = [row.songId, row.start, row.end, wave ? wave.version : '', w, h, dpr, look, row.sections.map((s) => s.name + s.start).join('|'), state.barBeats].join(';');
  if (waveLayers && waveLayers.sig === sig) return waveLayers;
  const css = getComputedStyle(document.documentElement);
  const text = css.getPropertyValue('--text').trim() || '#fff';
  const span = row.end - row.start;
  const x = (beat) => ((beat - row.start) / span) * w;
  const make = (bright) => {
    const c = document.createElement('canvas');
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    const g = c.getContext('2d');
    g.scale(dpr, dpr);
    // Section bands
    const sections = row.sections.length ? row.sections : [{ name: '', start: row.start, end: row.end }];
    for (const s of sections) {
      g.globalAlpha = bright ? 0.22 : 0.12;
      g.fillStyle = sectionColour(s.name);
      g.fillRect(x(s.start), 0, x(s.end) - x(s.start), h);
    }
    // Bar lines (only when they are far enough apart to read)
    const bar = state.barBeats || 4;
    if ((bar / span) * w >= 5) {
      g.globalAlpha = 0.08;
      g.fillStyle = text;
      for (let b = row.start + bar; b < row.end; b += bar) g.fillRect(Math.round(x(b)), 0, 1, h);
    }
    // The waveform, mirrored about the middle, one column per pixel
    const top = 16; // room for the section names
    const mid = top + (h - top) / 2;
    const half = (h - top) / 2 - 2;
    if (wave) {
      const { peaks, perBeat, start } = wave.data;
      for (const s of sections) {
        g.fillStyle = sectionColour(s.name);
        g.globalAlpha = bright ? 0.95 : 0.4;
        const x0 = Math.max(0, Math.floor(x(s.start)));
        const x1 = Math.min(w, Math.ceil(x(s.end)));
        for (let px = x0; px < x1; px++) {
          const b0 = row.start + (px / w) * span;
          const b1 = row.start + ((px + 1) / w) * span;
          if (b1 <= s.start || b0 >= s.end) continue;
          let peak = 0;
          const i0 = Math.max(0, Math.floor((Math.max(b0, s.start) - start) * perBeat));
          const i1 = Math.min(peaks.length, Math.max(i0 + 1, Math.ceil((Math.min(b1, s.end) - start) * perBeat)));
          for (let i = i0; i < i1; i++) if (peaks[i] > peak) peak = peaks[i];
          const amp = Math.max(0.5, (peak / 255) * half);
          g.fillRect(px, mid - amp, 1, amp * 2);
        }
      }
    } else {
      g.globalAlpha = bright ? 0.9 : 0.35;
      g.fillStyle = text;
      g.fillRect(0, mid - 1, w, 2);
    }
    // Section starts and names
    g.globalAlpha = 1;
    g.font = '600 11px system-ui, -apple-system, sans-serif';
    g.textBaseline = 'top';
    for (const s of row.sections) {
      const sx = x(s.start);
      g.fillStyle = sectionColour(s.name);
      g.globalAlpha = 0.9;
      g.fillRect(Math.round(sx), 0, 2, h);
      const room = x(s.end) - sx - 6;
      if (room > 14) {
        g.globalAlpha = bright ? 1 : 0.75;
        g.fillStyle = text;
        let label = s.name;
        while (label.length > 1 && g.measureText(label).width > room) label = label.slice(0, -1);
        if (label !== s.name) label = label.slice(0, -1) + '…';
        g.fillText(label, sx + 5, 3);
      }
    }
    return c;
  };
  waveLayers = { sig, dim: make(false), bright: make(true) };
  return waveLayers;
}

function drawWave(row, beats) {
  const canvas = $('#waveCanvas');
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  canvas.dataset.song = row ? row.songId : '';
  canvas.dataset.wave = row && waves.has(row.songId) ? 'yes' : 'no';
  if (!row || w === 0 || h === 0) return;
  wantWave(row);
  const layers = waveLayersFor(row, w, h, dpr);
  g.drawImage(layers.dim, 0, 0);
  if (beats === null) return;
  const px = Math.max(0, Math.min(1, (beats - row.start) / (row.end - row.start))) * canvas.width;
  if (px > 0) g.drawImage(layers.bright, 0, 0, px, canvas.height, 0, 0, px, canvas.height);
  const css = getComputedStyle(document.documentElement);
  g.fillStyle = css.getPropertyValue('--text').trim() || '#fff';
  g.fillRect(Math.round(px - dpr), 0, Math.max(2, Math.round(2 * dpr)), canvas.height);
}

window.addEventListener('resize', () => renderPosition());

/** The Oh CRAP! (panic) button: what pressing it will do now. */
function renderPanic() {
  const btn = $('#panicBtn');
  const p = (state && state.panic) || { phase: 'idle', resume: null };
  btn.classList.toggle('fading', p.phase === 'fadingOut' || p.phase === 'fadingIn');
  btn.classList.toggle('resume', p.phase === 'stopped');
  const text = {
    idle: 'Oh CRAP!',
    fadingOut: 'Fading out… tap to undo',
    stopped: `▶ Resume${p.resume ? `: ${p.resume}` : ''}`,
    fadingIn: 'Fading in…',
  }[p.phase] || 'Oh CRAP!';
  if (btn.textContent !== text) btn.textContent = text;
  btn.disabled = p.phase === 'idle' && !position.playing;
  btn.dataset.phase = p.phase;
}

function renderPosition() {
  if (!state) return;
  document.querySelectorAll('#builderList button').forEach((b) => { b.disabled = position.playing || b.dataset.off === '1'; }); // only while stopped
  const here = rowAt(position.beats);
  const focus = focusRow();
  if ((focus ? focus.songId : null) !== sectionsFor || currentGroupName() !== tracksRenderedFor) {
    if (pressed) renderHeld = true;
    else { if ((focus ? focus.songId : null) !== sectionsFor) renderSections(); if (currentGroupName() !== tracksRenderedFor) renderTracks(); }
  }

  const playBtn = $('#playBtn');
  playBtn.classList.toggle('active', position.playing);
  renderPanic();

  if (focus) {
    const inside = here && here.songId === focus.songId;
    $('#nowLabel').textContent = inside ? (position.playing ? 'Playing' : 'Ready at') : 'Ready';
    $('#nowTitle').textContent = focus.name;
    const bpm = focus.tempo ?? position.tempo;
    const elapsedBeats = inside ? position.beats - focus.start : 0;
    const total = (focus.end - focus.start) * 60 / (inside ? position.tempo : bpm);
    const elapsed = elapsedBeats * 60 / (inside ? position.tempo : bpm);
    $('#elapsed').textContent = clock(elapsed);
    $('#remaining').textContent = '–' + clock(total - elapsed);
    drawWave(focus, inside ? position.beats : null);
    const secIdx = inside ? focus.sections.findIndex((s) => position.beats >= s.start && position.beats < s.end) : -1;
    $('#nowSection').textContent = secIdx >= 0 ? focus.sections[secIdx].name : '';
    $('#nowTempo').textContent = bpmText(position.tempo);
    const label = keyLabel(focus);
    $('#nowKey').textContent = label && focus.originalKey ? `Key ${label}` : label;
    if (focus.shepherdKey && focus.shepherdKey.moved && label) $('#nowKey').append(el('span', { class: 'keynote' }, ' · from Shepherd'));
    document.querySelectorAll('#sections button').forEach((b) => {
      const s = focus.sections[Number(b.dataset.i)];
      if (!s || sectionsFor !== focus.songId) return; // drawn again in a moment
      b.classList.toggle('here', Number(b.dataset.i) === secIdx);
      const looping = position.loop.enabled && Math.abs(position.loop.start - s.start) < 1e-3 && Math.abs(position.loop.length - (s.end - s.start)) < 1e-3;
      b.classList.toggle('looping', looping);
    });
  } else {
    $('#nowLabel').textContent = 'Not in a song';
    $('#nowTitle').textContent = '–';
    $('#nowSection').textContent = '';
    drawWave(null, null);
  }
  $('#loopOffBtn').classList.toggle('hidden', !position.loop.enabled);
  renderPendingJump(focus);

  document.querySelectorAll('#setlist .song').forEach((li) => li.classList.toggle('current', !!here && li.dataset.id === here.songId));

  let upNext = null;
  let how = '';
  if (here) {
    const flow = here.stopAtEnd ? null : playable().find((r) => Math.abs(r.start - here.end) < 1e-6) || null;
    if (state.cuedId && state.cuedId !== here.songId) {
      upNext = rowById(state.cuedId);
      how = flow && flow.songId === state.cuedId ? ' · plays straight on' : here.transition === 'link' ? ' · AutoLink, no gap' : here.stopAtEnd ? ' · after the STOP' : ' · jumps there at the end of this song';
    } else if (flow) {
      upNext = flow;
      how = ' · plays straight on';
    } else {
      upNext = nextAfter(here.songId);
      how = here.transition === 'link' ? ' · AutoLink, no gap' : here.stopAtEnd ? ' · after the STOP' : '';
    }
  }
  $('#upNext').replaceChildren(...(upNext ? ['Up next: ', el('strong', {}, upNext.name), how] : []));
  $('#nextBtn').disabled = !nextAfter((here || focus || {}).songId);
}

// ---- controls ------------------------------------------------------------------

$('#playBtn').onclick = () => send('play');
$('#stopBtn').onclick = () => send('stop');
$('#panicBtn').onclick = () => send('panic');
$('#nextBtn').onclick = () => {
  const base = rowAt(position.beats) || focusRow();
  const next = base && nextAfter(base.songId);
  if (next) send('cue', { songId: next.songId });
};
$('#loopOffBtn').onclick = () => send('loopOff');
$('#clearSolosBtn').onclick = () => send('clearSolos');
document.querySelectorAll('.tracks-mode button').forEach((b) => {
  b.onclick = () => {
    tracksMode = TRACK_MODES.includes(b.dataset.tmode) ? b.dataset.tmode : 'mix';
    try { localStorage.setItem('ablecon.tracksMode', tracksMode); } catch { /* storage blocked */ }
    if (!tracksOpen) {
      tracksOpen = true;
      try { localStorage.setItem('ablecon.tracksOpen', 'yes'); } catch { /* storage blocked */ }
    }
    renderTracks();
  };
});
$('.mixer').addEventListener('focusout', () => { if (tracksDeferred) renderSoon(); });
$('#masterOut').onchange = (e) => {
  const [type, channel] = e.target.value.split(OUT_SEP);
  send('setOutput', { track: -1, name: 'Master', type, channel: channel || null });
  e.target.blur();
};
$('#presetApply').onclick = () => { const name = $('#presetSel').value; if (name) send('applyOutputPreset', { name }); };
$('#presetDelete').onclick = () => {
  const name = $('#presetSel').value;
  if (name && confirm(`Delete the output preset "${name}"? Outputs in Live stay as they are.`)) send('deleteOutputPreset', { name });
};
const savePreset = () => {
  const input = $('#presetName');
  const name = input.value.trim();
  if (!name) { toast('Type a name for the preset first.', 'warn'); input.focus(); return; }
  send('saveOutputPreset', { name });
  input.value = '';
  input.blur();
  setTimeout(() => { $('#presetSel').value = name; }, 300);
};
$('#presetSave').onclick = savePreset;
$('#presetName').addEventListener('keydown', (e) => { if (e.key === 'Enter') savePreset(); });
$('#tracksBtn').onclick = () => {
  tracksOpen = !tracksOpen;
  try { localStorage.setItem('ablecon.tracksOpen', tracksOpen ? 'yes' : 'no'); } catch { /* storage blocked */ }
  renderTracks();
};
$('#editBtn').onclick = () => {
  editing = !editing;
  $('#editBtn').textContent = editing ? 'Done' : 'Edit';
  renderSetlist();
};
document.querySelectorAll('.sections-head .seg button').forEach((b) => {
  b.onclick = () => {
    tapMode = b.dataset.mode;
    document.querySelectorAll('.sections-head .seg button').forEach((o) => o.classList.toggle('on', o === b));
  };
});
/** Settings (⚙, ⌘, on the page, and Ablecon → Settings… in the Mac app). */
async function openSettings() {
  if ($('#settings').open) return;
  $('#settings').showModal();
  try {
    const urls = await (await fetch('/api/urls')).json();
    $('#urls').textContent = `Open on other devices: ${urls.join('  ·  ')}`;
  } catch { /* offline */ }
}
window.openSettings = openSettings;
$('#settingsBtn').onclick = openSettings;
function setLook(look) {
  if (look === 'stage') delete document.documentElement.dataset.look;
  else document.documentElement.dataset.look = look;
  try { localStorage.setItem('ablecon.look', look); } catch { /* storage blocked */ }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
}
$('#look').value = document.documentElement.dataset.look || 'stage';
$('#look').onchange = (e) => setLook(e.target.value);

$('#endOfSong').onchange = (e) => send('settings', { settings: { endOfSong: e.target.value } });
$('#jumpBars').onchange = (e) => send('settings', { settings: { jumpBars: Number(e.target.value) } });
$('#noKeyTag').onchange = (e) => send('settings', { settings: { noKeyTag: e.target.value } });
$('#sectionsTrack').onchange = (e) => send('settings', { settings: { sectionsTrack: e.target.value } });
$('#rescanBtn').onclick = () => send('refresh');
$('#logSave').onclick = () => {
  const url = $('#logUrl').value.trim();
  if (!url) return;
  $('#logUrl').blur();
  $('#logStatus').textContent = 'Trying the log server\u2026';
  send('logServer', { url });
};
$('#logOff').onclick = () => send('logServer', { url: null });
$('#shepherdSave').onclick = () => {
  const key = $('#shepherdKey').value.trim();
  if (!key) return;
  $('#shepherdStatus').textContent = 'Checking the key with Shepherd…';
  send('shepherdKey', { apiKey: key });
  $('#shepherdKey').value = '';
  $('#shepherdKey').blur();
};
/** Opened from the Mac app's menu: Edit → Session Builder… (app/main.js). */
function openSessionBuilder() {
  if ($('#builder').open) return;
  $('#builder').showModal();
  if (state) renderProgress(state.builderProgress);
  renderBuilder();
  if (!$('#builderPrep').classList.contains('hidden')) loadPrep();
}
window.openSessionBuilder = openSessionBuilder;
document.querySelectorAll('[data-btab]').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('[data-btab]').forEach((o) => o.classList.toggle('on', o === b));
    $('#builderSet').classList.toggle('hidden', b.dataset.btab !== 'set');
    $('#builderPrep').classList.toggle('hidden', b.dataset.btab !== 'prep');
    $('#builderSundays').classList.toggle('hidden', b.dataset.btab !== 'sundays');
    if (b.dataset.btab === 'prep') loadPrep();
  };
});

// ---- Session Builder: Prep songs (src/prepsongs.ts) ----

async function prepCall(route, body) {
  const r = await fetch(`/api/prep${route}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || 'something went wrong');
  return data;
}

async function loadPrep() {
  $('#prepStatus').textContent = 'Looking for new songs…';
  $('#prepList').replaceChildren();
  try {
    const p = await prepCall('');
    if (document.activeElement !== $('#prepRoot')) $('#prepRoot').value = p.root;
    if (!p.rootFound) { $('#prepStatus').textContent = 'That folder isn\'t there. Is the MultiTracks drive plugged in?'; return; }
    if (!p.referenceFound) { $('#prepStatus').textContent = `The reference song session isn't there (${p.reference}).`; return; }
    $('#prepStatus').textContent = p.waiting.length
      ? `${p.waiting.length} song${p.waiting.length === 1 ? '' : 's'} waiting to be prepped (a MultiTracks download with no session of yours yet).`
      : 'All songs are prepped. Put a new MultiTracks download in Songs and it shows up here.';
    $('#prepList').replaceChildren(...p.waiting.map((w) => el('li', { class: 'psong' },
      el('span', { class: 'pname' }, w.song, el('small', {}, w.folder)),
      el('button', { type: 'button', class: 'small', onclick: () => previewSong(w) }, 'Prep…'))));
  } catch (e) {
    $('#prepStatus').textContent = e.message;
  }
}

/** The levels part of a prep report: what's measured and changed, or nothing when they weren't set. */
function levelsReport(p, title) {
  return p ? [el('b', {}, title), el('div', { class: 'levels' }, ...levelLines(p))] : [];
}

function reportList(title, items, cls = '') {
  return items.length ? [el('b', {}, title), el('ul', { class: cls }, items.map((x) => el('li', {}, x)))] : [];
}

async function previewSong(w) {
  const box = $('#prepResult');
  box.classList.remove('hidden');
  box.replaceChildren(el('span', {}, `Building ${w.song}…`));
  try {
    const p = await prepCall('/preview', { dir: w.dir });
    const r = p.report;
    const name = el('input', { type: 'text', value: p.name, spellcheck: 'false', 'aria-label': 'Session name' });
    box.replaceChildren(
      el('h3', {}, w.song),
      el('span', {}, `${r.meter} · ${r.tempo} BPM${r.tempoChanges ? ` with ${r.tempoChanges} tempo change${r.tempoChanges === 1 ? '' : 's'}` : ''} · click: ${r.click}`),
      el('span', {}, `Sections: ${r.sections.join(', ') || 'none'}`),
      el('span', {}, `ON: ${r.on.join(', ')}`),
      el('span', {}, `OFF (the band plays these): ${r.off.join(', ') || 'none'}`),
      ...levelsReport(r.levels, 'Levels (set when you save, Main at −6 dB):'),
      ...reportList('Check:', r.check, 'check'),
      el('label', {}, 'Save as', name),
      el('div', { class: 'row-btns' },
        el('button', { type: 'button', class: 'ghost', onclick: () => box.classList.add('hidden') }, 'Cancel'),
        el('button', { type: 'button', onclick: () => saveSong(w, name.value) }, 'Prep and save')),
    );
  } catch (e) {
    box.replaceChildren(el('b', {}, w.song), el('span', {}, e.message));
  }
}

async function saveSong(w, name) {
  const box = $('#prepResult');
  try {
    const r = await prepCall('/run', { dir: w.dir, name });
    box.replaceChildren(
      el('h3', {}, `Saved: ${r.name}`),
      el('span', {}, `Next to MultiTrack.als in ${w.folder}. Collect All done: ${r.collected + r.samplesCopied ? `${r.collected + r.samplesCopied} sound file${r.collected + r.samplesCopied === 1 ? '' : 's'} copied into its Samples folder` : 'its Samples folder already had every sound'}, and the session uses only files inside the song's folder.`),
      el('span', {}, 'Open it in Ableton and have a look: the tracks that are ON and OFF, the Sections, and the click at the start and the Ending.'),
      ...levelsReport(r.levels, 'Levels set (Main at −6 dB):'),
      ...reportList('Check:', r.check, 'check'),
    );
    toast(`Prepped ${r.name}`);
    forgetSwapChoices();
    loadPrep();
  } catch (e) {
    toast(e.message, 'error');
  }
}

// ---- Prepped song sessions on the drive (Swap's list), and levels in Prep songs ----

async function sessionsList() {
  const r = await fetch('/api/sessions');
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || 'something went wrong');
  return data;
}

const dB = (x) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(1)} dB`;

function levelLines(p) {
  const gains = Object.entries(p.gains);
  const even = !p.loud.length;
  return [
    el('span', {}, `Main's loudest point now: ${dB(p.peak)} (measured on ${p.measured.length} track${p.measured.length === 1 ? '' : 's'} that ${p.measured.length === 1 ? 'is' : 'are'} ON)`),
    even
      ? el('span', {}, `Change: ${dB(gains[0]?.[1] ?? 0)} on ${gains.length === 1 ? 'the one instrument track' : `all ${gains.length} instrument tracks`}`)
      : el('span', {}, `Loud part${p.loud.length === 1 ? '' : 's'}: ${p.loud.join(', ')} → ${dB(p.gains[p.loud[0]])}; every other instrument ${dB(gains.find(([n]) => !p.loud.includes(n))?.[1] ?? 0)}`),
    el('span', {}, `Loudest point after: ${dB(p.final)}`),
  ];
}

// ---- Session Builder: Build Sundays (src/sundays.ts) ----

async function sundayCall(route, body) {
  const r = await fetch(`/api/sundays${route}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || 'something went wrong');
  return data;
}

let sundayEmailText = '';
let sundayTimer = null;

$('#sundayRead').onclick = async () => {
  sundayEmailText = $('#sundayEmail').value;
  const list = $('#sundayList');
  list.replaceChildren(el('span', { class: 'hint' }, 'Reading the email and finding the songs…'));
  try {
    const { services } = await sundayCall('/read', { email: sundayEmailText });
    list.replaceChildren(...services.map(serviceBox));
  } catch (e) {
    list.replaceChildren(el('span', { class: 'hint' }, e.message));
  }
};

function serviceBox(sv) {
  const selects = sv.songs.map((s, i) => el('select', { 'aria-label': `After ${s.title}`, disabled: i === sv.songs.length - 1 },
    el('option', { value: 'stop', selected: s.after === 'stop' }, 'then STOP'),
    el('option', { value: 'flow', selected: s.after === 'flow' }, 'runs into the next')));
  // A song that could be more than one download: Jeremy says which.
  const versions = sv.songs.map((s) => (s.problem && s.choices?.length && !sv.exists ? el('select', { class: 'version', 'aria-label': `Which ${s.title}` },
    el('option', { value: '' }, 'Choose which one to use…'),
    ...s.choices.map((c) => el('option', { value: c.session }, c.folder))) : null));
  const stuck = () => sv.songs.some((s, i) => s.problem && !versions[i]?.value);
  const status = el('span', { class: 'sstatus' });
  const btn = el('button', { type: 'button', class: 'small', disabled: sv.exists ? !sv.unfinished : stuck(), onclick: () => startBuild(sv, selects, versions, status, btn) },
    sv.unfinished ? 'Finish copying' : sv.exists ? 'Already built' : 'Build');
  versions.forEach((v) => {
    if (v) v.onchange = () => {
      btn.disabled = stuck();
      v.previousElementSibling.classList.toggle('hidden', !!v.value); // the problem, once it's solved
    };
  });
  return el('div', { class: 'sunday', 'data-name': sv.name },
    el('h3', {}, el('span', {}, `${sv.name}`), btn),
    ...(sv.warnings || []).map((w) => el('span', { class: 'bad' }, `${w}.`)),
    ...sv.songs.map((s, i) => el('div', { class: 'ssong' },
      el('span', {}, `${i + 1}. ${s.title} (${s.key})`), selects[i],
      el('small', {}, s.session
        ? `${s.sessionName}${s.sessionKey && s.sessionKey !== s.key ? ` · stems in ${s.sessionKey}, Shepherd sets ${s.key}` : ''}`
        : ''),
      s.problem ? el('span', { class: 'bad' }, s.problem) : null,
      versions[i],
      s.flag ? el('span', { class: 'flag' }, `Do by hand: ${s.flag}`) : null)),
    sv.unfinished ? el('span', { class: 'bad' }, `${sv.name} is built, but copying was cut short: ${sv.unfinished} stem${sv.unfinished === 1 ? ' isn’t' : 's aren’t'} in it yet. Finish copying before you use it.`)
      : sv.exists ? el('span', { class: 'hint' }, `${sv.name} is already in Sessions & Temps; Ablecon never builds over it.`) : null,
    status);
}

async function startBuild(sv, selects, versions, status, btn) {
  const warn = (sv.warnings || []).length ? `${sv.warnings.join('.\n')}.\n\nBuild it anyway?\n\n` : '';
  if (!window.confirm(sv.unfinished ? `Copy the ${sv.unfinished} missing stem${sv.unfinished === 1 ? '' : 's'} into ${sv.name}? The session itself isn’t changed.` : `${warn}Build ${sv.name} in Sessions & Temps and copy its stems in? It takes a few minutes; Ablecon keeps working meanwhile.`)) return;
  btn.disabled = true;
  try {
    await sundayCall('/build', { email: sundayEmailText, name: sv.name, after: selects.map((s) => s.value), sessions: versions.map((v) => v?.value || null) });
  } catch (e) {
    status.textContent = e.message;
    btn.disabled = false;
    return;
  }
  clearInterval(sundayTimer);
  sundayTimer = setInterval(async () => {
    try {
      const { builds } = await sundayCall('/progress');
      const p = builds[sv.name];
      if (!p) return;
      if (p.state === 'building') status.textContent = 'Building the session…';
      else if (p.state === 'copying') status.textContent = `Copying stems: ${p.copied} of ${p.total}`;
      else {
        clearInterval(sundayTimer);
        if (p.state === 'failed') {
          status.textContent = `Couldn't build it: ${p.error}`;
          btn.disabled = false;
        } else {
          status.replaceChildren(el('span', { class: 'done' }, `Built ${sv.name}: open it in Ableton and go through it. ${p.total} stems copied.`));
          btn.textContent = 'Built';
          toast(`Built ${sv.name}`);
        }
      }
    } catch { /* try again next second */ }
  }, 1000);
}

$('#prepRootSave').onclick = async () => {
  try {
    await prepCall('/config', { root: $('#prepRoot').value });
    forgetSwapChoices();
    loadPrep();
  } catch (e) {
    toast(e.message, 'error');
  }
};
$('#shepherdForget').onclick = () => send('shepherdKey', { apiKey: null });
$('#shepherdCheck').onclick = () => {
  $('#shepherdStatus').textContent = 'Asking Shepherd…';
  toast('Asking Shepherd for its keys…');
  send('shepherdRefresh');
};

// ---- the assistant (src/assistant.ts): only on the Mac Ablecon runs on ----

let assistant = null; // null: not offered on this device
const ASK_FIRST = ["What's in this set?", 'Are there new songs to prep?', 'How do I build a Sunday from the email?'];

/** Claude's plain paragraphs, "- " and "1. " lists and **bold**, as elements (never as HTML). */
function askText(text) {
  const bold = (line) => line.split(/\*\*(.+?)\*\*/).map((part, i) => (i % 2 ? el('b', {}, part) : part));
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const item = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
    out.push(item ? el('p', { class: 'li' }, el('span', { class: 'mark' }, item[1] ? `${item[1]}.` : '•'), el('span', {}, bold(item[2]))) : el('p', {}, bold(line)));
  }
  return out;
}

function askItem(item) {
  if (item.who === 'you') return el('div', { class: 'ask-you' }, item.text);
  if (item.who === 'claude') return el('div', { class: 'ask-claude' }, askText(item.text));
  if (item.who === 'error') return el('div', { class: 'ask-error' }, item.text);
  const said = { working: 'Working…', done: '✓ Done', no: 'Not done', failed: '⚠ Didn’t work' }[item.state];
  const answer = (yes) => () => send('assistantAnswer', { question: item.id, yes });
  return el('div', { class: `ask-change ${item.state}` },
    el('b', {}, item.text), el('p', { class: 'hint' }, item.detail || ''),
    item.state === 'asking'
      ? el('div', { class: 'ask-yn' }, el('button', { type: 'button', class: 'small ghost', onclick: answer(false) }, 'No'), el('button', { type: 'button', class: 'small yes', onclick: answer(true) }, 'Yes, do it'))
      : el('span', { class: 'ask-state' }, said));
}

function renderAssistant() {
  const a = assistant;
  $('#askBtn').classList.toggle('hidden', !a);
  $('#claudeSet').classList.toggle('hidden', !a);
  document.documentElement.classList.toggle('has-ask', !!a);
  if (!a) { openAsk(false); return; }
  $('#claudeForget').disabled = !a.configured;
  $('#claudeStatus').textContent = a.configured ? `Ready. Key saved: ${a.keyHint}` : 'No key yet. Paste one and press Save key.';
  const log = $('#askLog');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  const rows = a.items.map(askItem);
  if (!a.configured) {
    rows.push(el('div', { class: 'ask-hello' }, el('p', {}, 'The assistant needs a Claude key before it can answer.'), el('button', { type: 'button', class: 'small', onclick: openSettings }, 'Open Settings')));
  } else if (!a.items.length) {
    rows.push(el('div', { class: 'ask-hello' }, el('p', {}, 'Ask me to prep songs, build a Sunday, or change the set that’s open. I’ll always check with you before changing anything.'),
      ASK_FIRST.map((q) => el('button', { type: 'button', class: 'small ghost', onclick: () => send('assistantSend', { text: q }) }, q))));
  }
  if (a.activity) rows.push(el('div', { class: 'ask-doing' }, `${a.activity}…`));
  // Only what changed is drawn again, so a scroll or selection in the chat isn't interrupted.
  rows.forEach((row, i) => {
    const there = log.children[i];
    if (!there) log.append(row);
    else if (there.outerHTML !== row.outerHTML || row.querySelector('button')) there.replaceWith(row);
  });
  while (log.children.length > rows.length) log.lastChild.remove();
  if (atEnd) log.scrollTop = log.scrollHeight;
  $('#askSend').textContent = a.busy ? 'Stop' : 'Send';
  $('#askSend').disabled = !a.configured;
  // Closed with a change waiting for an answer: the button says so.
  $('#askBtn').classList.toggle('waiting', a.items.some((i) => i.state === 'asking'));
}

function openAsk(open) {
  $('#ask').classList.toggle('hidden', !open);
  $('#askBtn').setAttribute('aria-expanded', String(open));
  if (open) {
    $('#askLog').scrollTop = $('#askLog').scrollHeight;
    $('#askText').focus();
  }
}
$('#askBtn').onclick = () => openAsk($('#ask').classList.contains('hidden'));
$('#askClose').onclick = () => { openAsk(false); $('#askBtn').focus(); };
$('#askNew').onclick = () => { send('assistantNew'); $('#askText').focus(); };
$('#askForm').onsubmit = (e) => {
  e.preventDefault();
  if (!assistant) return;
  if (assistant.busy) { send('assistantStop'); return; }
  const text = $('#askText').value.trim();
  if (!text || !socket || socket.readyState !== WebSocket.OPEN) return;
  send('assistantSend', { text });
  $('#askText').value = '';
  $('#askLog').scrollTop = $('#askLog').scrollHeight;
};
$('#ask').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === ',') return;
  e.stopPropagation(); // Space on a button here presses it; it never plays or stops Live
  if (e.key === 'Escape') $('#askClose').click();
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target === $('#askText')) {
    e.preventDefault();
    if (assistant && !assistant.busy) $('#askForm').requestSubmit();
  }
});
// Scrolling over the chat never moves the page behind it: not at the chat's ends, nor over its header or typing box.
$('#ask').addEventListener('wheel', (e) => {
  if (e.ctrlKey) return; // pinch to zoom
  for (let n = e.target; n && n !== $('#ask'); n = n.parentElement) {
    const scrolls = n.scrollHeight > n.clientHeight && /auto|scroll/.test(getComputedStyle(n).overflowY);
    if (scrolls && (e.deltaY < 0 ? n.scrollTop > 0 : n.scrollTop + n.clientHeight < n.scrollHeight - 1)) return;
  }
  e.preventDefault();
}, { passive: false });
$('#claudeSave').onclick = () => {
  const apiKey = $('#claudeKey').value.trim();
  if (!apiKey) return;
  $('#claudeStatus').textContent = 'Checking the key with Claude…';
  send('assistantKey', { apiKey });
  $('#claudeKey').value = '';
};
$('#claudeForget').onclick = () => send('assistantKey', { apiKey: null });

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); openSettings(); return; }
  if (e.target.matches('input, select, textarea')) return;
  if (document.querySelector('dialog[open]')) return; // Space presses the dialog's own button
  if (e.code === 'Space') { e.preventDefault(); if (e.repeat) return; send(position.playing ? 'stop' : 'play'); }
});

// Enter in a dialog's text box: saves what was typed, and never presses the dialog's first button for you.
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || !e.target.matches('input')) return;
    e.preventDefault();
    const save = { shepherdKey: '#shepherdSave', claudeKey: '#claudeSave', prepRoot: '#prepRootSave', logUrl: '#logSave' }[e.target.id];
    if (save) $(save).click();
    else if (e.target.type !== 'search') e.target.blur();
  });
}

connect();
