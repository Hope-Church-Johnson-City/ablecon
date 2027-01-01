# Ablecon: rules for working on this project

Ablecon is a setlist and remote control for Ableton Live, used live at church services by Jeremy
(worship tech). A regression can stop a service, so **nothing that already works may break.**

## Git: fork, branch, pull request (from Brant, org owner)

**Never commit or push directly to the church repo** (`Hope-Church-Johnson-City/ablecon`, remote
`upstream`). All work goes through Jeremy's fork (`jpalacio146/ablecon`, remote `origin`):

1. Start from the latest church main: `git switch main && git pull` (main tracks `upstream/main`).
2. Make a branch for the change: `git switch -c <short-description>`. Never commit on `main`.
3. Commit there (the checks below must pass), then push the branch to the fork:
   `git push -u origin <branch>`.
4. Open a pull request from the fork into the church repo:
   `gh pr create --repo Hope-Church-Johnson-City/ablecon --base main --head jpalacio146:<branch>`.
5. Merge the pull request on GitHub:
   `gh pr merge <number> --repo Hope-Church-Johnson-City/ablecon --merge --delete-branch`.
6. Bring this Mac and the fork up to date: `git switch main && git pull && git push origin main`.

Enforced on this Mac: `.githooks/pre-commit` refuses commits on `main`/`master`;
`.githooks/pre-push` refuses any push to the church repo; and `upstream`'s push URL is disabled.
Don't work around these (no `--no-verify`, no re-enabling the push URL).

Enforced on GitHub for everyone, admins included (repository rulesets, set up by Brant 2026-11-09):
**"main: pull requests only"** (main changes only by a merged pull request; no force-push, no
deleting it) and **"No branches here: work in a fork"** (no branch other than main can be created in
the church repo, so every pull request comes from a fork). Releases still work: `npm run release`
only adds a tag. The church repo is public, so forks are public too.

**Always open a PR and merge whenever a new version is ready** (from Brant). A version is ready when
`npm run check` passes and Jeremy is happy with the change (if he asked to see it first, wait for his
OK). Then do steps 3–6 without asking: push the branch, open the pull request, merge it, and bring
this Mac and the fork up to date. Still never push or merge work that isn't finished or that fails
the checks.

## Versions: semantic versioning (from Brant)

Ablecon's version is `"version"` in `package.json` (shown in **About Ablecon** and at the bottom of the
page's Settings, and in the installer's name), written `MAJOR.MINOR.PATCH`. Every pull request that
changes what Jeremy installs bumps it, in the same pull request:

- **PATCH** (1.1.0 → 1.1.1): bug fixes only; nothing new to learn.
- **MINOR** (1.1.1 → 1.2.0): a new feature or changed behaviour that still works with existing setlist
  files, the installed Remote Script and the Stream Deck setup. Reset PATCH to 0.
- **MAJOR** (1.2.0 → 2.0.0): something that breaks what's there: a setlist file older versions can't
  read, a removed feature, Stream Deck buttons that must be redone, a Remote Script older apps can't use.
  Reset MINOR and PATCH to 0.

Keep `package-lock.json`'s version in step (`npm version <x.y.z> --no-git-tag-version` does both), and
add an entry at the top of `CHANGELOG.md` in plain words. Changes to only tests, docs or these rules
don't bump. The Remote Script (`SCRIPT_VERSION`) and the Companion module
(`companion-module/package.json` and `companion/manifest.json`, kept equal) have their own versions,
bumped by the same rules when they change. `test/version.test.ts` checks all of this.

## Every change

1. **`npm run check` must pass before anything is committed.** It runs the type check, the server
   tests (`test/`), the Remote Script tests (`remote_script/tests/`) and the page check
   (`scripts/ui-check.mjs`, the real page in a hidden window against the fake Live). The pre-commit
   hook in `.githooks/` enforces this. Never commit with `--no-verify` unless Jeremy explicitly asks.
2. **Every feature and every fix gets a test** in the layer it lives in:
   - server logic: `test/*.test.ts` (use `test/fakeLive.ts` for anything that talks to Live);
   - Remote Script: `remote_script/tests/test_remote_script.py` (fake Live in `remote_script/fake_live/`);
   - anything visible on the page: a check in `scripts/ui-check.mjs`.
   For a bug fix, confirm the new test fails without the fix (put the bug back, run, restore).
3. **Never weaken or delete an existing test or check to make a change pass.** If a test's
   expectation really should change, say so to Jeremy and explain why.
4. **Keep the fakes honest.** When real Live behaves differently from a fake, change the fake to match
   Live and add a test (e.g. Live's Play starts at the start marker, not the playhead).
5. **Remote Script changes:** bump `SCRIPT_VERSION` in `remote_script/Ablecon/handlers.py` and
   `EXPECTED_SCRIPT_VERSION` in `src/controller.ts` together (a test checks they match). Install the
   script to `~/Music/Ableton/User Library/Remote Scripts/Ablecon` and tell Jeremy to restart Live.
6. **Shipping:** releases are GitHub Releases of the church repo, made by `npm run release` on a Mac
   (README: "Releasing a new version"). Bump the version and add the CHANGELOG entry in a pull request;
   once it's merged, check out main, run `npm run release -- --dry-run`, then `npm run release`.
   **Every new version of Ablecon gets a release, without asking** (from Brant, 2026-11-13: "every
   time we have a new version, build and push the app and the Companion module, both in a new
   release"): the release holds both installers, the Companion module package
   (`companion-module/<id>-<version>.tgz`) and `SHA256SUMS.txt` for all three
   (`npm run release -- --assets` lists them). Never reuse a released version: bump PATCH instead. Publishing a release is
   the one thing that writes to the church repo directly, and only on a commit already merged to main.
   `npm run dist` alone builds `release/Ablecon-<version>-arm64.dmg` for local testing. Before telling
   Jeremy to install, check for stale installer disks in `/Volumes` and whether Ablecon is running
   (port 8420).
7. **Testing against Jeremy's real Live set** (when Ablecon isn't running and Live is stopped): use a
   copy of his setlist file (`~/Library/Application Support/Ablecon/ablecon-setlist.json`), run the dev
   server on port 8421, and put the playhead back afterwards. Say beforehand if anything will play.
8. Update the README when behaviour changes, and report honestly what was and wasn't verified.

## What already works (each item has tests; keep it working)

- Songs from locators: plain names (`Song (G)`) with `STOP`/`--` markers, or `*Song` style; keys read
  from names; sections from the **Sections** track's clips or from locators. 1.13.0: a song session (no
  STOP/`--`, no key in brackets, ≥3 locators, ≥75% section-like names incl. a verse/chorus/bridge;
  `isSongSession`) is one song "Song session" with the locators as sections (Jeremy saw playback jump to a
  cued "Chorus" when each section was read as a song).
- One setlist per Live set, recognised by its songs; a song new to it is listed after the song before it in
  the arrangement, never just at the end (1.22.3, `reconcile`); hand-made order stays; tempo/key belong to the song; songs missing from
  the set are only kept if they have a tempo or key; the old shared file converts on first use.
- Play starts exactly at the cued song (the setlist's per-song ▶ was removed in 1.10.0 at Jeremy's
  request; the `start` command stays for the Stream Deck) (start marker moved, `play_from`), Stop readies a queued song,
  Stop while stopped returns to the song's start.
- Song ends: stop only at STOP markers; otherwise play straight into the next song with its tempo set
  and stems pre-transposed; a queued song wins at the boundary.
- Tempo per song: overrides Live's tempo only for that song; automation re-enabled for other songs;
  tempos read at each marker while stopped (playhead restored); shown next to the key.
- Key per song (the marker's key, see below): warped audio clips that start in the song, Pitch devices on MIDI tracks; never the
  Sections track or tracks/groups named with `[nokey]`, `click`, `guide`; nothing sounding is changed.
- Next section: waits for the configured bar line (default 2), jumps on Live's last tick before it so
  the downbeat is on time; from the Stream Deck (the page's button was removed in 1.10.0 at Jeremy's
  request), the waiting section highlighted on the page. ⌘, (and Ablecon → Settings… in the Mac app)
  opens Settings.
- Tracks panel: groups fold, current song's group opens (fuzzy name match), Sections hidden, M and S
  buttons per track and group, Clear solos.
- Edit mode: controls never move when a value changes (Key on its own fixed line, fixed-width value,
  Apply space always reserved, fixed-shape title row); nothing sticks out of a song box. 1.18.0 (Jeremy):
  no Off button; untouched shows its value (0 or Live's Transpose, `liveTranspose`) and − / + step from it;
  a change becomes null once it's in Live (`applyKey`, 1.24.0).
- Stream Deck: the Companion module in `companion-module/` (Companion 5.1+, module API 2.2): presets,
  actions, feedbacks and variables, tested in `test/companion.test.mjs` with the real module class
  under a stand-in Companion; Ablecon's button commands (next/previous song, song/section number,
  play toggle, mute/solo by name). Loaded in Jeremy's Companion from `~/Companion Modules/ablecon`
  (a link to `companion-module/`). **The module's package is kept in the repo** (from Brant,
  2026-11-13: "always build it and store the tgz in the repo itself"):
  `companion-module/<id>-<version>.tgz`, current version only. The pre-commit hook rebuilds it with
  `npm run companion:package` (`scripts/companion-package.mjs`) and stages it; the packaging test in
  `test/companion.test.mjs` fails if the committed package doesn't match the module.
- Companion setup (`src/companion.ts`, `app/main.js`; from Brant, 2026-11-13: find Companion on the
  local system, configure the module, keep it configured, and upgrade it when a new Ablecon first
  starts): the installer carries `companion-module/*.tgz`; at launch and every minute Ablecon talks to
  Companion on this Mac over its tRPC WebSocket (`/trpc`, address from Companion's `config.json`),
  imports the module if that version is missing, adds an `ablecon` connection if there's none, moves
  older-version connections up and re-enables them. Never while Live plays; `dev` connections and
  newer versions untouched. Tested against a stand-in Companion in `test/companion-setup.test.ts`
  (calls and shapes taken from Companion 5.1.3's source; not yet tried against a real Companion).
  `ABLECON_COMPANION_URL` points at another Companion, `ABLECON_NO_COMPANION` turns it off.
- Stream Deck button page (from Brant, 2026-11-15: Ablecon sets up the button layout in Companion
  too): `companion-module/ablecon-buttons.companionconfig` is Jeremy's 15-key page (from the
  "Ablecon Stream Deck kit" sent around 2026-11-08), page renamed "Ablecon", kept as plain JSON and
  shipped in the installer. Added through Companion's own import calls (`importExport.prepareImport.*`,
  `importExport.importSinglePage`) only together with a new connection (blank page 1 on a fresh
  Companion, else a new page at the end), or from File → Set Up Stream Deck after asking; never when
  a page called "Ablecon" exists, never over a page with keys on it. Existing setups (Jeremy's Mac, the
  church tracks computer) keep their own buttons. The test checks the page uses only actions and
  feedbacks the module has. Same caveat: tested against the stand-in Companion only.
- Oh CRAP! on the Stream Deck page (1.9.0, for the church tracks computer): once, Ablecon places preset
  `panic` (`controls.importPreset`, mode reference) in row 2/column 4 of the page with the most
  Ablecon keys (read with `controls.watchControl`: presetRef or actions on an Ablecon connection),
  only if that key is empty and no Oh CRAP! key exists; remembered in `companion-state.json` in
  userData so a removed button stays removed; a page Ablecon just added always gets it; never while
  Live plays. Tested in `test/companion-setup.test.ts` against the stand-in.
- Waveform in the now panel: all stems mixed (not click/guide/Sections/muted), lined up by warp
  markers, section bands and names, bar lines, played part bright; built in the background with
  `afconvert`, cached in `ablecon-waveforms/` next to the setlist; plain line until ready.
- Track outputs (`src/outputs.ts`, Remote Script `outputs`/`set_output`, Tracks panel **Outputs**):
  each track's and the master's Audio To, only useful choices offered (interface outputs, Main, own
  group, Sends Only), names as Live 12 shows them ("Main", groups by group name, shown as "Group");
  output presets by track name in the setlist file (`outputPresets`), "normal place" = own group/Main,
  a moved track wins when saving. Checked on Jeremy's real Live 12 set.
- Mac app window: no separate title bar (`titleBarStyle: 'hiddenInset'`); the page, loaded with
  `?app=mac`, makes its top bar the title bar (40 px, room for the traffic lights, drags the window,
  buttons still click, normal padding in full screen). Browsers and phones unchanged.
- **The key in a song's marker is the key it plays in** (1.24.0; Jeremy: "I dont want any guessing … go by the
  keys i have in the markers of the session"; he names them so to bounce practice tracks). Never work a key
  out from audio or a recorded key (`keydetect.ts` was removed). Applying a key change (`applyKey`) moves each
  clip by the difference (`planKey(..., from)`, so clips set apart stay apart) and renames the marker in the
  same `apply` (`markerOp`, op kind `marker`, Remote Script 1.8.0): marker first, all put back if anything fails
  (`putKeyBack`). `semitones` is then only a change not in Live yet (null once applied; kept with `applied` for
  songs with Pitch devices), stored per set (`StoredSet.keys`), never carried to another set. `(B-Db)` = starts
  in B, ends in Db (`keyEnd`). `liveTranspose` (`src/planning.ts`) is where the clips are now, for − / +. Coming
  from ≤1.23.0: `migrateKeys` drops old changes; `checkMarkers` renames, every time a set is read and before Shepherd's keys (once
  per set until 1.27.0: closed without saving, the old marker came back and Here I Am To Worship moved twice), a marker still naming
  the recorded key when the clips are exactly where Ablecon put them; the old note is dropped when the song is seen at 0 in another key. Sections put back come back in the song's
  present key (`movedSince`). Tests: `test/shepherd.test.ts`, `test/keys.test.ts`, `test/sectionedit.test.ts`.
- Faders (Tracks panel **Levels**; Remote Script `set_volume`, `mixer` reports `volume {value, text}`):
  every channel, groups and the master; sent ~15 times a second while dragging (not only when let go);
  mixer reads coalesced; readings are Live's text as a number with ≤2 decimals and no "dB"; Option-click
  or double-click the reading for 0 dB (0.85). Fakes read like Live 12 (0.7 = -6.0, 0.5 = -14.0, up to
  three decimals). Checked on Jeremy's real Live 12 set.
- Oh CRAP! (panic; `src/panic.ts`, controller `pressPanic`, page `#panicBtn`, Companion action `panic`):
  idle → fadingOut (2 bars, the song's group faders / loose stems, never click/guide/Sections) → stop
  and cue the next section (`stopped`) → press: play it and fade back in to the saved levels. Press
  during fade-out = undo. Started another way while stopped = fade back in, but only after asking Live
  (`state`), since a late "playing" report arrives after a stop (the fake can send one:
  `lateReportAfterStop`). Ablecon's own Play also fades back in. Checked on Jeremy's set (picks each
  song's own group).
- Keys from Shepherd (`src/shepherd.ts`, ShepherdSync in `src/server.ts`, controller `applyShepherd`,
  Settings **Keys from Shepherd**; 1.10.0):
  - **Access:** Shepherd's Integration API (`https://shepherd.hopejc.org/api/v1`, Bearer `shp_…`
    connected-app key, scope `services:read`; guide at `/docs/integration-api.md`). The key is in
    `shepherd.json` next to the setlist (mode 600), checked with `/ping` before saving, and never sent to
    the page (first letters only). Never put a real key in the repo (it's public).
  - **Picking the plan:** plans from 3 days back to 8 weeks ahead, read every minute (and on Settings'
    **Check Shepherd now**, `shepherdRefresh`); a plan is read
    in full only when its `updated_at` changes. The plan sharing the most song titles with the set wins
    (at least 2); on a tie, the nearest one, upcoming first.
  - **Applies by itself (1.24.0, Jeremy: "check shepherd and apply any key changes automatically"; this
    replaced 1.23.0's popup):** `decideKey(marker, hand, shepherdKey)`; every differing song is moved from
    where it is (`newTranspose`: the octave nearest the recording), cued song last, others `clipsOnly`. Only
    while stopped and Oh CRAP! idle (`shepherdWaiting`). Nothing guessed: no key in the marker, or major
    against minor (not relative/same root) → left alone, a ⚠ says why. A failed song isn't retried every
    minute (`shepherdFailed`); **Check Shepherd now** retries.
  - **Shepherd tag** only on songs Ablecon moved for Shepherd since the set was opened (1.27.1, Jeremy): `shepherdMoved` in the
    controller's memory, cleared when Live connects, row `shepherdKey.moved`. Not on songs already right, and not remembered: a set
    opened with the right keys shows none. Couldn't be moved (`why`) → ⚠, which opens a box with the reason and the fix
    (`songProblems`/`openCaution`, 1.29.0, Jeremy: "Give me a dialog box of whats wrong"); a new kind of ⚠ needs its text there.
  - **Unwarped stems** (1.29.0; So Be It in the 1/3/27 set, all 24 with Warp off): `KeyStatus.stuck`/`unwarped`, `why` 'stuck'. Not
    announced, not taken as done, not retried until every stem is warped (`readTransposes`), or some would stay behind.
  - **Changes by hand:** `handKeys` per stored set (`{key, to}`): stays until Shepherd's key changes. Known on
    that Mac only; a key changed in Live itself is moved back to Shepherd's.
  - **Tests:** `test/shepherd.test.ts` (stand-in Shepherd) and two page checks. Checked read-only
    against the real Shepherd (Jeremy's key) and, 1.24.0, on a copy of his Christmas Eve set in real
    Live 12.4.17 (all 6 matched; two songs moved by a pretend plan and back, markers and clips identical).
- Session Builder (`src/alsedit.ts`, `src/arrange.ts`, controller `separate`, page `#builder`, opened
  by `window.openSessionBuilder` from the Mac app's Edit menu since 1.25.0; 1.11.0): Separate two songs that run together. Live's API can't move arrangement
  automation (tempo included) or insert time, so the **saved .als** is edited: every arrangement clip
  (not Session clips, grooves or clip envelopes), locator, track-level automation point and the
  transport playhead/loop at or after the song's start move later by whole bars (STOP after the first
  song's longest stem + 8 beats of gap); ramps across the split hold their value; a STOP locator is
  added; only numbers change in the file. The file is found by matching every recent .als (Spotlight,
  not Backup folders) against Live's cues, clips and clip Transpose (Ablecon's own key changes allowed);
  no exact match → nothing done, "save first". Backup in the project's `Backup/` with Live's naming,
  atomic write, then `open` reloads it in Live (checked: Live reloads by itself). Only while stopped.
  Tests: `test/alsedit.test.ts`, `test/arrange.test.ts`, page checks (stubbed `separateSet`). Tried end to
  end on a copy of Jeremy's Dec 6 set.
  1.12.0, Join / Move (↑↓) / Remove / gap ±1 bar (`src/relayout.ts`, `changeOpenSet`, controller
  `changeSession`, command `session`): the set is cut into one block per song (locator to next song's
  locator); each change is a new layout of the blocks; contents belong to the block they start in; each
  changing automation lane gets a point at every block's start and end (steps at a song's start shared
  out: first to the song before, last to the song), so a song keeps its tempo anywhere. Join puts the
  next song at the song before's music end (where its Sections, click and guide clips all end) and drops
  its STOP; Move/Remove
  only for songs with a STOP before and after; moves and removals by whole bars; refuses overlapping
  clips on a track; **each track's clips are written back in time order** (Live silently drops clips
  stored out of order: a Move lost 29 Sections/click/guide clips before this was fixed). Checked on Jeremy's Dec 6 set: Separate then Join gives back the original exactly
  (clips, locators, tempo at every half beat). Tests: `test/relayout.test.ts`, page checks.
- Sections (Session Builder This set tab, per song; `src/sectionedit.ts`, `sectionOpenSet` in
  `src/arrange.ts`, controller `changeSection`/`putBackSection`/`forgetSection`, commands `sectionRemove`/
  `sectionRepeat`/`sectionPutBack`/`sectionForget`; 1.16.0): a change is a list of pieces of the timeline
  laid end to end (remove [a,b) = up to a + from b; repeat = up to p + [a,b) + from p; put back = the
  same with [a,b) from the backup .als). Clips cut like Live ("Worthy … One Time Use"): Time=CurrentStart,
  unlooped LoopStart += trim and LoopEnd = LoopStart + length, looped StartRelative += trim; extra pieces
  get new Ids; untouched clips and locators keep their text exactly. Song locators/STOPs never copied or
  lost; a section added at its own song's start goes after the song's locator (`stayAt`). Automation gets
  a point at each piece's start/end. `checkResult` reads the new set back before writing. Removed
  sections are remembered per stored set (`StoredSet.removed`, `SetlistFile.removed`, rows' `removed`)
  with the backup path; `at` (song-relative) follows later removals. Round trips on 6 real Sundays: 532
  sections identical (one STOP 7e-6 beats off its section end comes back at the end). Tests:
  `test/sectionedit.test.ts`, `test/arrange.test.ts`, `test/store.test.ts`, page check. Section buttons are
  type="button" so the dialog stays open.
- Swap a song (Session Builder This set tab, per song; `src/swapsong.ts`, `swapOpenSet` in
  `src/arrange.ts`, controller `swapSong`/`swapBack`/`forgetSwap`, `findSession` set by the server from the
  Levels list, commands `songSwap`/`songSwapBack`/`songSwapForget`; 1.17.0): old block out with
  `relayoutXml` (place[k] = null); later songs: flow chains move by the length difference, after each STOP
  the next keeps its gap from `barCeil` (Build Sundays' rule, keeps hand-changed gaps); old group found by
  content (its stems start at the song's start; names are the email title, e.g. "Angels (Glory to God)");
  new song via `placeSong` (pulled out of `buildSunday`, which still matches build_sunday.py on all four
  December services) with the old group as gref; swap back copies the old group/tracks/shared clips/
  locators/tempo from the backup .als (ids renumbered, PointeeIds mapped). Stems copied first (names
  never over files in MultiTracks; `.stem_copies.json` appended), Collect All, `checkSwap` before writing.
  Swaps remembered per stored set (`swaps`, rows' `swappedFrom`). Tests: `test/swapsong.test.ts` (swap
  == building with that song; swap back == original), `test/arrange.test.ts`, `test/store.test.ts`, page
  check. Real sets: 26 swaps and back identical. Also fixed in 1.17.0: relayout's `lineStart` takes only the
  element when it doesn't start its line (sets Build Sundays wrote, before Live saves them).
- Put back a removed song (1.21.0; `insertXml` in `src/swapsong.ts`, `putBackOpenSet`, controller
  `putBackSong`/`forgetRemovedSong`, commands `songPutBack`/`songForget`, `removedSongs` per stored set and in
  the snapshot): Remove records the song and its neighbours' places in the backup; Put back moves the next
  song and everything after it later by the block length (relayout) and copies the block from the backup
  (`copyBlock`, shared with Swap back, as are `writeTempo`/`writeLocators`), filling the empty group Remove
  left; last song: after the song before, same distance from its STOP. `checkSwap` with k = -1. Tests:
  `test/swapsong.test.ts` (remove + put back == original, first/middle/last), `test/arrange.test.ts`,
  `test/store.test.ts`, page check. Real Sundays: 11/11 removable songs round-trip identically.
- Prep songs (Session Builder tab; `src/songprep.ts`, `src/prepsongs.ts`, `src/xmltree.ts`, server
  `/api/prep*`; 1.13.0): a line-for-line port of Jeremy's `prep_session.py` (Claude Tools on his
  MultiTracks drive; copy in `test/fixtures/prep_session.py`), writing numbers the way Python did
  (`pyRepr`, `pyG`, `pyRound`). **Must build exactly what the script builds**: on Jeremy's drive 121/139
  identical (the other 18 the script can't do either: other meters, .m4a stems; since 1.29.1 Ablecon does take 6/8 with 3/8, 9/8 or 12/8 bars); `test/songprep.test.ts`
  compares both on made-up songs. Waiting = download folder with MultiTrack.als and no other .als;
  config in `songprep.json` next to the setlist (MultiTracks root, reference song); copies the reference
  song's Samples (no overwrite); then `collectAll` (Jeremy: "it needs to do a collect all and save"): every
  outside audio file → `Samples/Imported` (+ .asd), RelativePathType 3; a song folder without `Ableton
  Project Info` gets the reference's (Live resolves the stems relative to the project; without it Jeremy saw
  "media files missing" on a test copy); saves with `wx` (never over a session); flags unknown ON track names and
  short stems. Next: building the month's Sundays from Cameron's email (build_sunday.py), **without its key
  changes** (Jeremy: Ablecon sets keys from Shepherd), then levels (set_levels.py).
- Build Sundays (Session Builder tab; `src/cameron.ts` reads the email, `src/songmatch.ts` finds sessions
  by MultiTracks link, `src/sundaybuild.ts` is a line-for-line port of `build_sunday.py` (copy in
  `test/fixtures/build_sunday.py`), `src/sundays.ts` plans/builds/copies stems, server `/api/sundays*`;
  1.14.0): **no key changes** by default (`transpose: false`; Jeremy: Ablecon sets keys from Shepherd), so
  locators name the session's own key; `transpose: true` must match the script exactly (all four December
  services identical, stems lists too; matcher 21/21 = the folders December was built from). Group
  reference = newest finished Sunday in Sessions & Temps with a group track; Collect All after; stems
  copied (resumable) in the background; never over an existing `<name>.als`. Copied tracks get the set's number of send
  knobs (`fitSends`, 1.29.2; also Swap and Put back): Live won't open a set where sends and return tracks differ. Email year: first date from
  two months ago on. 1.30.0: a song that isn't `sure` carries `choices`; Jeremy's pick (`sessions` from the page, `versions` from the assistant) goes
  through `chooseVersions`, never anything else; notes on lines between a numbered song and its link are read (`afterFromNote`, sentence by sentence). Two email layouts (1.22.2): weekday headings with numbered songs, or "December 27th 5
  songs" with unnumbered `Title (Key)` lines; a possibly missed song is a service `warnings` entry. Tests: `test/sunday.test.ts` (made-up drive in `test/multitracks-fixtures.ts`), page
  check.
- Levels (part of Prep songs since 1.19.0, Jeremy: "I shouldn't have to do these 2 steps separately";
  `previewPrep` measures with `planLevels`, `prepSong` saves with `applyLevels` before Collect All; failures
  go into the prep notes and the song is still prepped; the Levels tab is gone, `/api/sessions` lists the
  prepped songs for Swap; silence (Main below `SILENT`) is never turned up. `src/levels.ts` is a port of
  `set_levels.py` (copy in `test/fixtures/set_levels.py`); 1.15.0): Main peak -6 dB from ON instrument tracks
  (not Guide/Click Track), even change on all instrument clips, or loud parts (>=3 dB, then >=2 dB, up to
  3, always leaving >=2 other ON tracks: script fix of Dec 21, Forever and Ever Amen got Keys 1 +22.6 dB in
  1.22.0): others to -6.5, loud parts bisected down. Stems streamed in chunks (WAV 16/24-bit incl. extensible
  read directly, others via `afconvert` to 44.1 kHz float). **One change from the script:** a loud part
  needs something heard without it (`SILENT`), else one ON track got others +233 dB; and a clip under half the longest
  stem stops it with a message (the script cut everything to it: Fear Is Not My Future's 4 s Tempo take). Backup in the song's
  Backup folder, atomic write; only while stopped. Same answer as the script on 124/127 drive songs it could
  measure (numpy in a scratch venv); the 3 others are the +233 case. Tests: `test/levels.test.ts` (script comparison skipped without numpy),
  page check.
- A stopped song's stems don't ring into the next (`src/bleed.ts`, controller `noteStopped`/`muteBleed`/
  `unmuteBleed`; 1.20.0; Jeremy, Sunday 11/29): Live stopping (Ablecon's `markStopped` or Live's own report)
  remembers the song; when playback starts in another song (`startAt` before play_from, or Live's own Play
  in `onPosition`), the stopped song's tracks with a clip starting in it still sounding there are muted
  (`bleedTracks`: not click/guide/Sections, not already muted, not a track with other clips while the
  starting song plays); unmuted when Live stops or the playhead moves into another song. **Oh CRAP! is
  left out entirely** (Jeremy: "Dont touch Oh Crap cause it works"): its stop (`panicSelf`) records no song
  and its resume mutes nothing. Tests: `test/bleed.test.ts` (fake Live with a Pad ringing 8 beats into
  the next song), `test/panic.test.ts` (Oh CRAP! resuming into the next song mutes nothing).
- Any Mac (1.20.1; 1.25.0: `savedSets` always looks in Desktop/Documents/Music itself, because Spotlight silently leaves
  out folders macOS hasn't let this build of Ablecon read, and only a real look makes macOS ask; `denied` names
  them in the error): `savedSets` also walks the MultiTracks folder's Sessions & Temps and Songs
  (`setSavedSetFolders`, set by the server from the Prep config; Spotlight knew 132 of 347 drive sets here);
  `collectAll` uses the project's own copy (RelativePath inside the project) when an outside Path is missing
  instead of flagging it. Built Sundays are self-contained (every sound inside the project: checked 11/29 to
  12/24), which matters because Jeremy copies each Sunday's project to the church computer's internal drive.
- Key changes go to Live in batches of `APPLY_BATCH` (20) (1.21.1): one "apply" for a song cut into 282
  clips by section changes was over macOS's 9216-byte UDP limit (`MAX_REQUEST` in `src/liveClient.ts`
  refuses anything bigger at once); the fake's `applyMsPerOp` makes Live slow per Transpose. Test:
  `test/live.test.ts` (160 clips).
- Session Builder progress bar (1.22.0): `RewriteOptions.step(text, fraction)` from `rewriteOpenSet` and
  `swapOpenSet` (stems copied one by one), `previewPrep`/`prepSong`/`planLevels` (measuring), Build Sundays'
  progress; controller `withProgress`/`showProgress` (`builderProgress` in the snapshot, sent at most every
  150 ms); page `renderProgress` (`#builderProgress` in Session Builder, `#workProgress` over the page while
  it's closed). Tests: `test/arrange.test.ts`, `test/songprep.test.ts`, page check.
- Assistant (1.25.0; Jeremy: a chat in the corner like Shep in Shepherd; `src/assistant.ts`, `src/assistanttools.ts`,
  ws actions `assistant*`, page `#ask`): Claude (`claude-opus-5-6`, `@anthropic-ai/sdk`) with only Ablecon's own
  tools. A tool is either `read` or `propose`; a proposal's text is written by Ablecon, runs only after Yes, and is
  proposed again after Yes (different text = not done). Never while Live plays or Oh CRAP! is in use; no tools for
  playback, Oh CRAP! or files. Mutes, solos, faders (in dB) and outputs (`mute_tracks`, `solo_tracks`, `set_levels`,
  `set_outputs`; asked for by Jeremy) use the Tracks panel's own calls, on tracks named by "index:name".
  `undo_last` (asked for by Jeremy) undoes the chat's changes, last first, until Ablecon quits: every change of
  the saved set goes through the controller's `rewriteSet`, which notes the file, its backup, what was written
  and the setlist before (`lastSetChange`); `restoreSet` writes the backup back byte for byte (`restoreOpenSet`,
  keeping another backup) and restores removed/swaps/removedSongs/handKeys and the order. A new
  kind of set change must use `rewriteSet`; a new in-Live tool must be `undoable`. The conversation is only ever added to (thinking blocks are tied to it), and every
  tool call gets a result, also after Stop. Key in `claude.json` (mode 600), last 4 characters to the page; an API
  key, because Anthropic doesn't allow apps to sign in with a Claude plan. Only for pages on this Mac
  (`onThisMac`: address, Host and Origin). `ABLECON_CLAUDE_URL`/`ABLECON_CLAUDE_KEY` for testing. Tests:
  `test/assistant.test.ts` with `test/fake-claude.mjs`, three page checks. Not yet tried with the real Claude.
- Song transitions (1.26.0; Jeremy, from MultiTracks Playback: Stop and AutoLink first; Overlap and Crossfade would have to
  change the saved set, not built): `transitions` per stored set (`setTransition`, `endOfSongFor`: own choice, else Settings'
  `endOfSong`), command `transition`, row `transition` ('stop'/'link'/'flow'/'continue'), page `transitionItem`: a button with
  its text between the songs, in Edit mode only; a tap opens a menu (all Jeremy, who tried round icons on the line and in the standard window first). AutoLink asks
  the script for `jump_at` at the STOP up to `LINK_AHEAD` beats ahead (`wantedLink`/`syncLink`, kept right on every position:
  queue, order, loop, Next section, Oh CRAP!); `landing` keeps the moment before the next song's start from counting as another
  song (its STOP would stop playback). Jump missed or an old script → the old jump at the STOP. While Oh CRAP! fades out,
  AutoLink waits. 1.27.0 (Jeremy: "the same as how session builder puts the song on the end of the song before it"): the menu's
  **Runs together** (chain) is `sessionChange(next, 'join')`, and Stop on a joined pair is `separateSong(next, true)` (`separate(id, stop)`
  also sets the song before to 'stop'); only for songs next to each other in Live (`nextInLive`).
  Join starts the next song at the first one's Ending (Jeremy; as Build Sundays; `src/joinsong.ts`: `endingOf`, else `musicEnds`): Sections, click
  and guide are cut there, stems ring on. `joins` per stored set remembers the backup and beats, and Separate (`unjoinXml`) puts the Ending back
  exactly (12/27 and Christmas Eve sets: identical, also twice). Clips up to 1e-3 beats before a song are that song's. Tests: `test/joinsong.test.ts`. Tests: `test/transitions.test.ts`, page checks.
- The review before 1.25.1 (each with a test; keep):
  - Every change of the saved set is written by `replaceSet` (`src/arrange.ts`): re-reads the file and asks
    `playing()` just before the rename, `opened: false` instead of an error when Live didn't open it. Two saved
    copies just alike → refused unless one was saved in the last 10 minutes (`findSavedSet`).
  - relayout: a block made shorter (`cutShort`) ends with the value at its new end, and the last block, once others
    follow it, holds its last value to its end. Check automation as Live plays it (gliding between points), not as steps. Swap back / Put back carry
    glides and all shared automation (`blockPoints`, `carryAutomation`), and a glide into the song (`into`).
  - The page redraws nothing while a pointer is down (`pressed`, `renderHeld`, `renderSoon`): use `renderSoon`, never
    `setTimeout(render…)`. Session Builder buttons that can't be used carry `data-off`.
  - Server: pages of other origins refused (`ownPage`) for the socket and every non-GET. Setlist file: `.backup` next to
    it, a damaged one renamed `.damaged-<date>` (`src/store.ts`).
  - `scripts/ui-check.mjs` is syntax-checked before Electron runs it (a typo popped up a window on Jeremy's screen).
  - Known, left alone: Oh CRAP! pressed twice very fast can start its fade twice; a renamed Sections track isn't watched
    by the Remote Script; the script doesn't retry port 11100 if it's taken when Live starts.
- Log server (1.28.0; Brant: "ship all helpful logs to the Loki logging server"; `src/logship.ts`, `src/logevents.ts`, ws action
  `logServer`, Settings **Log server**): `POST /loki/api/v1/push`, labels only job/service_name (`ablecon`), host and level (from
  Brant), JSON lines with the version in them. Off without
  an address, which is in `loki.json` next to the setlist and **never in this public repo**; set only on this Mac (`onThisMac`).
  `log()` only adds to a list: never await sending, never show a message for it, never log its own failures. `logevents.ts` only
  listens to the controller's events (Oh CRAP! untouched). Every text goes through `redact`; never log the assistant's
  chat, pasted emails or keys. Quitting writes unsent lines to `loki-unsent.json` at once and isn't put off (`preventDefault` in
  `before-quit` would also stop a Mac from shutting down). Tests: `test/logship.test.ts`, `test/app-window.test.ts`, page check.
  Updates and Companion setup are **not** sent: the tracks computer already sends `update.log`, `companion.log` and Live's
  logs by itself, so they'd be there twice. Not yet tried with the real server.
- Section loops, six looks (per device; **Ableton** is the default), outdated Remote Script warning,
  phone layout.
- One-click updates (`src/update.ts`, `app/main.js`): newer GitHub release found at launch and every 6 h,
  installer checked against `SHA256SUMS.txt`, never installed while Live plays or a jump waits, old
  app kept in `previous-version`, failed swaps put the old app back, Settings shows the notice.
  `ABLECON_UPDATE_FEED` points the app at a test feed and installs without asking (testing only).

## Layout

`src/` server (TypeScript, run directly by Node), `public/` page, `app/main.js` Mac app (Electron),
`remote_script/Ablecon/` the script inside Live, `test/` and `remote_script/tests/` tests,
`scripts/ui-check.mjs` page check, `companion-module/` the Stream Deck (Companion) module. See README.md
for the full description.
