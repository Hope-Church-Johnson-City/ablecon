// Bugs found in the review before 1.25.1: reading Cameron's email and matching its songs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEmail, afterFromNote } from '../src/cameron.ts';
import { matchSong } from '../src/songmatch.ts';
const T = new Date('2026-11-24');
const dl = (folder: string) => ({ dir: '/x', song: folder.split('-')[0], artist: null, folder, key: 'E', sessions: ['/x/s.als'] });
const link = (artist: string, album: string, song: string) => ({ artist, album, song, url: '' });

test('headings written other ways are read; ones that cannot be are never passed over quietly', () => {
  for (const h of ['Sunday, Dec 13', 'Sunday, Dec. 13', 'Sunday, December 13 (Communion)', '*Sunday, December 13*', 'Sunday, December 13 @ 10am', 'Sunday 12/13', 'Sunday 12/13/26', 'Sunday, 13 December', 'Sunday, December 13th.', 'Sunday, December 13,', 'Sunday, December 13 at 10:30am', 'Sunday, December 13:', 'Sunday, December 13th:', 'December 13th:', 'Sunday December 13 -']) {
    const sv = parseEmail(`Sunday, December 6\n1. Slow (A)\n${h}\n1. Fast (B)\n`, T);
    assert.deepEqual(sv.map((s) => [s.name, s.songs.length, s.warnings.length]), [['Sunday 12 06 26', 1, 0], ['Sunday 13 26'.replace('13', '12 13'), 1, 0]], h);
  }
  const odd = parseEmail('Sunday, December 6\n1. Slow (A)\nSunday the 13th\n1. Fast (B)\n', T);
  assert.equal(odd.length, 1);
  assert.match(odd[0].warnings.join('|'), /couldn't read "Sunday the 13th" as a date.*numbers go from 1 to 1/);
  assert.match(parseEmail('Sunday the 6th\n1. Slow (A)\nSunday, December 13\n1. Fast (B)', T)[0].warnings[0], /Sunday the 6th/);
  assert.equal(parseEmail('December 24: Christmas Eve 4/5:30\n1. Slow (A)', T)[0].name, 'Christmas Eve 4-5-30 12 24 26');
});

test('a numbered line without a readable key warns, and its link never goes to the song before', () => {
  for (const line of ['2. Mid', '2. Mid (Key of C)', '2. Mid (C to D)', '2. Mid [C]']) {
    const sv = parseEmail(`Sunday, December 6\n1. Slow (G)\n${line}\nhttps://www.multitracks.com/songs/A/B/Mid/\n3. Fast (A)`, T)[0];
    assert.deepEqual(sv.songs.map((s) => [s.title, s.link]), [['Slow', null], ['Fast', null]], line);
    assert.ok(sv.warnings.some((w) => w.includes(line)), line);
  }
  for (const line of ['2. Mid (C) fade into next song', '2. Mid (C) (fade into next song)', '2.Mid (C), fade into next song']) {
    const sv = parseEmail(`Sunday, December 6\n1. Slow (G)\n${line}\n3. Fast (A)`, T)[0];
    assert.deepEqual([sv.songs[1].title, sv.songs[1].after, sv.warnings], ['Mid', 'flow', []], line);
  }
  assert.match(parseEmail('Sunday, December 6\n1. Slow (G)\n3. Fast (A)', T)[0].warnings[0], /from 1 to 3/);
});

test('a note saying not to is left for Jeremy', () => {
  for (const n of ["Don't fade into next song", 'Stop, do not go straight into the next song', 'don’t stop']) assert.deepEqual(afterFromNote(n), { after: 'stop', flag: n });
});

test('"no stop" and "no gap" ask for the songs to run together', () => {
  for (const n of ['no stop, go straight into next song', 'No gap, fade into next song', 'fade into next song, no stop', 'do not stop - run into next song']) assert.deepEqual(afterFromNote(n), { after: 'flow', flag: null }, n);
});

test('notes on lines of their own under a numbered song are read (the January 2027 email)', () => {
  const url = (s: string) => `https://www.multitracks.com/songs/A/B/${s}/`;
  const sv = parseEmail(`Jan 24
1. One (B)
Song as is.
${url('One')}
2. Two (B)
Song as is. Fade into next song.
${url('Two')}
3. Three (B), fade into next song
Cut one instrumental before Bridge 1.
Then do bridge 2
${url('Three')}
4. Four (B)
${url('Four')}
Go straight into the next song
5. Five (A)
Song as is. Infinite click at the end.
${url('Five')}

Thanks, see you Sunday!`, new Date('2027-01-01'))[0];
  assert.deepEqual([sv.name, sv.warnings], ['Sunday 01 24 27', []]);
  assert.deepEqual(sv.songs.map((s) => [s.title, s.after, s.flag, s.link?.song]), [
    ['One', 'stop', null, 'One'],
    ['Two', 'flow', null, 'Two'],
    ['Three', 'flow', 'Cut one instrumental before Bridge 1. Then do bridge 2', 'Three'],
    ['Four', 'flow', null, 'Four'],
    ['Five', 'stop', 'Infinite click at the end.', 'Five'],
  ]);
  assert.deepEqual(afterFromNote('Go straight into the next chorus.'), { after: 'stop', flag: 'Go straight into the next chorus.' }, 'about the song itself');
  assert.deepEqual(afterFromNote("Don't stop. Fade into next song."), { after: 'flow', flag: null });
});

test('a download that only looks like the song is never sure', () => {
  const m = (title: string, l: ReturnType<typeof link> | null, folder: string) => matchSong({ title, link: l }, [dl(folder)]).sure;
  assert.equal(m('Red River', link('X', 'Red River', 'Red River'), 'Blue Hill-Red River-E-70.00bpm'), false);
  assert.equal(m('Psalm 23', link('X', 'Psalms Vol 2', 'Psalm 23'), 'Psalm 46-Psalms Vol 2-E-70.00bpm'), false);
  assert.equal(m('Worthy', link('X', 'Big Album', 'Worthy'), 'Worthy Of More-Big Album-E-70.00bpm'), false);
  // The real ones still are, as MultiTracks names their folders.
  assert.equal(m('Emmanuel', link('Charity Gayle', 'Emmanuel', 'Emmanuel (feat. Ryan Kennedy)'), 'Emmanuel (feat. Ryan Kennedy)-Emmanuel-C-85.00bpm'), true);
  assert.equal(m('Joy to the World', link('Chris Tomlin', 'Good News Of Great Joy', 'Joy To The World (Unspeakable Joy)'), 'Joy To The World (Unspeakable Joy)-Good News Of Great Joy (Christmas Songs Of Worship)-D-128.00bpm'), true);
  assert.equal(m('O Come All Ye Faithful / All Hail King Jesus', link('G', 'O Come All Ye Faithful All Hail King Jesus', 'O Come All Ye Faithful All Hail King Jesus'), 'O Come All Ye Faithful - All Hail King Jesus-O Come All Ye Faithful - All Hail King Jesus-Gb-79.00bpm'), true);
  assert.equal(m('Living Hope', link('X', 'Living Hope', 'Living Hope 1'), 'Living Hope-Living Hope-D-72.00bpm'), true);
});
