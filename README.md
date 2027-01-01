# Ablecon

Run an Ableton Live set like a setlist, from any phone, tablet or laptop on your network.

Ablecon reads the locators in your arrangement, turns them into songs and sections, and gives you a
control page with transport buttons, a reorderable setlist, section jump and loop buttons, the running
time of the set, a tempo and key for each song, and mute buttons for your tracks. Changing the setlist order never edits your Live set.

> **About the name:** "Ablecon" (said "ABLE-con") is one letter away from "Ableton", which is a
> trademark. That's fine for your own use, but pick a clearly different name before sharing or
> releasing this publicly.
>
> **Renamed from "Ablcon":** the Ablecon app carries over the old app's setlist (tempos, keys, order)
> and each device's look and panel settings the first time it runs. Its Remote Script is now called
> **Ablecon**: install it from the File menu, which moves the old "Ablcon" script to the Trash, then
> restart Live and choose **Ablecon** as the Control Surface. Delete the old Ablcon app from
> Applications.

It has three parts:

| Part | What it does |
| --- | --- |
| **Ablecon.app** (Mac) | Runs the Ablecon server, shows the control page in a window and serves it to other devices on the network. |
| **Remote Script** (`remote_script/Ablecon`) | A small Python script that runs inside Live and talks to the app over localhost (OSC over UDP). No Max for Live needed. |
| **Control page** (`public/`) | The web page you open on a phone, tablet or laptop. Updates live over a WebSocket. |

Requires Ableton Live 11 or 12 (Ablecon uses the arrangement-clip access added in Live 11) and macOS.

---

## Setup

### 1. Install the app

Download the newest installer from the church repo's
[Releases page](https://github.com/Hope-Church-Johnson-City/ablecon/releases) (you need to be signed in
to GitHub with access to the repo): `Ablecon-<version>-arm64.dmg` for an Apple Silicon Mac (M1 or
newer) or `Ablecon-<version>-x64.dmg` for an Intel Mac. Open it and drag **Ablecon** to
**Applications** (quit Ablecon first if you're updating). Each release's notes say what changed.

The app is not signed with an Apple Developer ID, so the first time macOS will refuse to open it.
Open it once anyway: try to open Ablecon, then go to **System Settings → Privacy & Security**, scroll
down and click **Open Anyway**. (On older macOS you can instead right-click the app and choose
**Open**.) When macOS asks whether Ablecon may accept incoming network connections, click **Allow**, or
phones and tablets won't be able to reach it.

### 2. Install the Remote Script

On first launch Ablecon offers to install it for you. You can also run **File → Install Remote Script
in Ableton Live…** at any time (for example after updating Ablecon).

To install it by hand instead, copy the `remote_script/Ablecon` folder (in the app it's in
`Ablecon.app/Contents/Resources/remote_script/Ablecon`) to:

```
~/Music/Ableton/User Library/Remote Scripts/Ablecon
```

If your User Library is somewhere else, Live shows its location under **Settings → Library**. Create
the `Remote Scripts` folder if it isn't there.

### 3. Turn it on in Live

1. Restart Live.
2. Open **Settings** (called **Preferences** in Live 11) → **Link, Tempo & MIDI**.
3. In an empty **Control Surface** slot choose **Ablecon**. Leave its **Input** and **Output** set to **None**.

The dot at the top of the Ablecon page turns green and shows your Live version once they're connected.
If it doesn't, see [Troubleshooting](#troubleshooting).

### 4. Open it on other devices

Choose **File → Open on Other Devices…** in the app. It lists addresses like `http://192.168.1.20:8420`.
Open one in Safari or Chrome on any device on the same network. Tip: on an iPad or iPhone, use
**Share → Add to Home Screen** to get a full-screen button for it.

### 5. Updating

From 1.2.0 on, Ablecon updates itself. A few seconds after it opens, and every 6 hours while it runs,
it asks GitHub for the newest [release](https://github.com/Hope-Church-Johnson-City/ablecon/releases).
When there's a newer one:

- When it finds one at startup, it asks: **Update Now**, **Release Notes** or **Later**. The **Ablecon** menu
  then shows **Update to Ablecon x.y.z…** until it's installed (otherwise it shows **Check for Updates…**).
- The page's **Settings** on every device says a newer version is available.
- **Update Now** downloads the installer for this Mac (Apple Silicon or Intel), checks it against the
  release's `SHA256SUMS.txt`, and asks once more. **Install and Reopen** quits Ablecon, puts the new
  version in place of the old one and opens it again; phones and tablets reconnect by themselves.
- It never installs while Live is playing or a Next section jump is waiting: it says so, and you
  update once Live is stopped. Nothing installs without someone clicking.
- If the new version comes with a newer Remote Script, Ablecon offers to install it when it reopens;
  then restart Live (not during a service).
- The version before the update is kept: **Ablecon → Show Previous Version in Finder**. To go back,
  quit Ablecon, drag that **Ablecon** into **Applications** and replace the newer one.

Ablecon has to be in a folder it can write to (normally **Applications**, which admin users can), and
opened from there, not from the installer disk. If it can't update itself it says why and offers the
release page, where you can download the installer by hand. What happened during the last update is
logged, step by step, in `~/Library/Application Support/ablecon/update.log`.

Before 1.2.0 (1.1.0 and older), install the new version by hand once, as in step 1.

---

## Naming your locators

Ablecon builds songs from the arrangement locators (Live's "cue points"), and sections from either a
**Sections** track or more locators. It understands two layouts and picks one automatically.

### Plain layout (typical multitrack sets)

Used when no locator name starts with `*`. This is how most worship multitrack sets are already built:

| In the set | Meaning |
| --- | --- |
| A locator, e.g. `How Great Thou Art (F)` | A song starts here. A key in brackets at the end (`(G)`, `(Bb)`, `(Em)`…) is the key the song plays in (see [Key per song](#key-per-song)). |
| A locator named `STOP` (or `--`) | The current song ends here, and playback stops here (see [When a song ends](#when-a-song-ends)). Without one, a song ends where the next one starts and Live plays straight on into it. |
| A locator starting with `//` | Ignored. |
| Clips on a track named **Sections** | Each clip that starts inside a song becomes a section button, named after the clip (`Count Off`, `Intro`, `Verse 1`…). The clip's length doesn't matter: a section runs until the next one. |

```
Locators:     It Really Is Amazing Grace (G)          STOP  King Of Kings (C)        How Great Thou Art (F) …
Sections:     [Count Off][Intro][Verse 1][Chorus]…[Ending]  [Count Off][Intro][Verse 1]…[Outro][Count Off][Intro]…
Click / Guide / one group of stems per song
```

The Sections track can be a MIDI track with empty clips; Ablecon only reads the clip names and positions.
If your track has another name, set it in **Settings → Track whose clips mark the sections** (leave it empty
to turn this off).

### Marked layout

Used as soon as any locator name starts with `*`. Songs and sections are both locators:

| Locator name | Meaning |
| --- | --- |
| `*Song Title` | A song starts here (a space after the `*` is fine). A key in brackets works here too. |
| `--` or `STOP` | The current song ends here, and playback stops here. Without one, the song runs straight on into the next. |
| `// anything` | Ignored. |
| anything else | A section of the song it falls in (`Intro`, `Verse 1`, `Chorus`, `End`…). |

```
beat   0  // Pre-service loop        (ignored)
beat   8  *Morning Light (G)         song 1 starts, plays in G
beat   8  Intro                      section
beat  16  Verse 1                    section
beat 176  Outro                      section
beat 192  --                         song 1 ends
beat 200  *River Wide                song 2 starts
beat 200  Intro
beat 312  *Still Waters              song 2 ends, song 3 starts
beat 392  End                        just a section name
beat 408  --                         song 3 ends
```

A song with no section locators still gets its sections from the Sections track, if there is one.

### Details

- A section runs until the next section or the end of the song.
- The last song ends at its end marker, or at the end of the arrangement if it has none.
- In the marked layout, locators outside any song are ignored. The page lists them under
  **Locator notes** so you can spot typos. That list also warns about empty songs and repeated song names.
- Songs are matched by title, not case-sensitive and ignoring the key in brackets, so changing `(G)` to
  `(A)` in a locator keeps the song's tempo. Renaming a song makes it a new song. If the
  old name had a tempo or key, it stays in the setlist marked **Not in Live set** so you don't lose them;
  remove it in Edit mode once you're sure. If two songs have the same title, the second is told apart by
  its order.
- Ablecon notices changes to locators and to the Sections track's clips within about a second.
  **Settings → Re-read locators** forces it (needed if your sections track has a name other than
  "Sections", or if you're still using the Remote Script from an older Ablecon).

---

## Using it

- **The waveform** under the song's title shows the whole song: every stem mixed into one outline,
  over a coloured band for each section with its name (verse blue, pre-chorus yellow, chorus orange,
  bridge purple, instrumental or interlude green, tag or outro pink, intro and others grey), faint bar
  lines and a white playhead. The part already played is bright. Ablecon reads the audio files behind
  the song's clips (with macOS's own `afconvert`) and lines them up with the bars using Live's warp
  markers, so it matches the arrangement whatever the tempo. Click and guide tracks, the Sections
  track, and muted tracks and clips are left out, so it shows what the room hears. The first time a set
  is opened this takes a few seconds (about 7 for a four-song set); what was read is kept in an
  `ablecon-waveforms` folder next to the setlist file, and a file is only read again if it changes.
  Your audio files are only read, never changed. Until a song's waveform is ready (or if an audio file
  can't be read, for example one in iCloud that isn't downloaded) you see a plain line with the
  section bands. Tapping the waveform does nothing, so a stray tap can't move the song. Needs Remote
  Script 1.5.0 or newer.
- **Tap a song** to get it ready. If Live is stopped, the playhead moves to it and its tempo and key are
  set. If Live is playing, it becomes **Up next**: at the current song's end, Ablecon goes to it (stopping
  first if there's a STOP marker).
- **Play / Stop.** Play always starts from where the page says the playhead is ("Ready at …"), not
  from Live's insert marker. Stop while a song is queued gets that song ready (playhead, tempo, key).
  Pressing Stop while already stopped returns to the start of the current song. The space bar also
  starts and stops when the page has focus.
- **Next song** gets the following song in the setlist ready (or queues it while playing).
- **Oh CRAP!** (the red panic button under Play and Stop) gets you out of a song gracefully:
  - Pressed while a song plays: the song's stems fade out over 2 bars at its tempo (about 7 s at
    68 BPM). The stems are the faders of each group the song's audio is in (one group per song in a
    multitrack set), or a stem's own fader outside groups; click, guide and the Sections track are left
    alone. Then Live stops and the playhead goes to the start of the next section (after the last
    section: the next song's start). The button turns green: **▶ Resume: Chorus**.
  - Pressed again: that section plays straight away and the stems fade back in over 2 bars to the
    levels they had before (not just 0 dB).
  - Pressed during the fade-out: undo; it fades straight back up and the song keeps playing.
  - If Live is started another way while the song is faded out (Play, a Stream Deck button, Live's own
    space bar), the levels come back by themselves; if Live is stopped another way during the fade, the
    panic finishes as usual. Ablecon checks with Live before acting on a start, because Live's last
    "playing" report can arrive just after it stops.
  - Needs Remote Script 1.7.0 or newer (faders). The Stream Deck module has a ready-made **OH CRAP!**
    button (action "Oh CRAP! (panic)").
- **Sections:** with **Tap jumps**, a section button moves the playhead there and keeps playing.
  With **Tap loops**, it turns on Live's loop around that section (tap again, or **Loop off**, to stop
  looping). The looping section is highlighted blue.
- **Next section** (the Stream Deck's **NEXT ▸** key; the page's own button was removed in 1.10.0) goes
  to the next section of the current song. While Live is playing, it waits and jumps on the second bar
  line after the press (press halfway through bar 5 and it jumps when bar 7 would start), so the new
  section starts on a downbeat. The key counts down and the target section is highlighted on the page;
  press the key again to cancel. Stop, Play, or jumping somewhere else also cancels it. If the next section would start before then anyway, there
  is nothing to jump over and it says so. When Live is stopped it moves there straight away. The wait
  can be 1, 2 or 4 bars (**Settings**). Bars are counted from the start of the arrangement in the set's
  time signature, so time-signature changes inside the set can throw the count off. The timing runs
  inside Live (Remote Script 1.4.1 or newer): the jump happens on Live's last update before the bar
  line, into the matching point just before the new section, so its downbeat lands on time.
- Each song in the setlist shows its **key** and then its **tempo**. A tempo you set in Ablecon is
  highlighted; a grey one is the tempo at the song's locator in your Song Tempo automation. Live only
  reports the tempo at the playhead, so when Ablecon connects, when you edit locators, or when you open
  another set, it quickly moves the playhead to each song's locator (about a quarter of a second each),
  reads the tempo, and puts the playhead back. Nothing plays, and it waits if Live is playing. After
  changing tempo automation, **Settings → Re-read locators** reads the tempos again. (Press Play in Live
  during those few seconds and playback starts at whichever song was being read.)
- A song that's new to the set is listed where it is in Live (after the song before it); an order you
  made yourself stays.
- **Edit** shows the reorder arrows (↑ ↓), the tempo box and the key buttons for each song.
- **Tracks** gives every track an **M** (mute) and **S** (solo) button, laid out compactly:
  - Tracks outside any group (click, guide…) are at the top. The Sections track is left out, since muting
    it does nothing useful.
  - Each group folds up to one row with its own **M** and **S**: tap its name to open or close it. The row
    says how many tracks are in it and how many of those are muted or soloed.
  - The group for the song that's playing (or ready) opens by itself and is marked **This song**. Ablecon
    matches group names to song titles and forgives small spelling slips ("Kign Of Kings").
    Groups you open or close by hand stay that way on that device.
  - **M** turns red when a track is muted, **S** yellow when it's soloed. Solos add up (soloing a second
    track keeps the first soloed); **Clear solos** appears whenever anything is soloed. A track whose name
    is faded is silent only because another track is soloed.
  - Changes take effect immediately, even mid-song, and changes you make in Live show up on every device
    within a fraction of a second. Solo needs Remote Script 1.2.0 or newer (**File → Install Remote Script
    in Ableton Live…**, then restart Live). **Hide** folds the whole panel away on that device.
- **Levels** (the third switch at the top of the Tracks panel) gives every channel a volume fader: the
  tracks outside groups (click, guide…), each song's group (its fader is in the group's row), every
  track inside a group, and the master at the top.
  - Dragging moves the fader in Live straight away, also while playing; while you drag, the position
    goes to Live about 15 times a second, so Live and the reading follow your finger.
  - The reading is Live's own level, as a number with at most two decimals (Live's "-9.919 dB" shows
    as -9.92; "-inf" is silent). A level away from 0 dB is orange.
  - **Option-click** a fader, or double-click its reading, to put it back to 0 dB.
  - Faders moved in Live show up on every device; moving one on the page never piles up requests to
    Live (it reads the mixer once at a time while you drag).
  - Needs Remote Script 1.7.0 or newer.
- **Outputs** (the switch at the top of the Tracks panel, next to **Mute / Solo**) shows where each
  track's sound goes, Live's **Audio To**, and lets you change it:
  - Each track's picker offers the outputs of your audio interface (Out 1–8 one by one and in pairs, for
    a Dante 8x8, or whatever Live lists for your interface), **Main**, its own **Group** and **Sends
    Only**. Live also lists every other track as a destination; those aren't offered. Tracks with no
    audio output (a MIDI track with no instrument, like the Sections track) show "–".
  - **Master** at the top sets where the master goes, e.g. **Out 3/4**.
  - A track that's been moved away from its normal place (its group, or Main outside groups) shows in
    orange. Changes are heard straight away, like mutes, also while playing.
  - **Presets:** type a name and press **Save current** to keep the current outputs; pick one and press
    **Apply** to set them again. Presets go by track name, so a Bass moved to Out 5 means every track
    called Bass, in every song's group. Where tracks of the same name differ, one moved away from its
    normal place wins. Tracks a preset doesn't name are left alone, and "normal place" in a preset means
    each track's own group (or Main). Presets are kept in the setlist file and work in every Live set.
  - Needs Remote Script 1.6.0 or newer. Ableton doesn't let scripts change the audio output device
    itself (Live's Settings → Audio); to switch between e.g. Dante and headphones, set Live to an
    Aggregate Device made of both in Audio MIDI Setup and use outputs and presets to choose.
- **Set** in the top bar is the total running time of every song in the setlist. A song with its own
  tempo in the setlist is timed at that tempo. Otherwise Ablecon uses the tempo at the song's locator
  in the tempo automation (see above). Tempo changes in the middle of a song aren't
  taken into account.

**⌘,** opens **Settings** (in the Mac app, also **Ablecon → Settings…**).

### Looks

**Settings → Look** changes how the page looks on that device (each phone, tablet or laptop keeps its
own): **Ableton** (the default: the greys, orange, green, red and yellow of Live's dark theme, with
squarer corners), **Stage** (dark slate, amber, the original look), **Blackout** (pure black, bigger and brighter, for a
dark stage), **Daylight** (light, for bright rooms), **Sanctuary** (warm browns and gold, serif titles)
or **Compact** (Stage colours, tighter, fits more on a laptop). **Compare all looks side by side** opens
live previews of all six. A device where a look was already picked keeps it until you change it. Adding `?look=blackout` (etc.) to the address forces a look without saving it.

### When a song ends

Ablecon only ever stops at a `STOP` (or `--`) marker. Every other boundary is played straight through:

- **No STOP after a song:** Live keeps playing into the song that follows it in the arrangement, whatever
  the setlist order. As playback crosses into it, Ablecon sets that song's tempo (if you gave it one).
  Its stems are transposed ahead of time, while the song before is still playing, so the key is already
  right when it starts. Pitch devices on MIDI tracks are the exception: they affect every song, so they
  only change when a song is cued or started. If you queued a different song with **Next song** or by
  tapping it, playback jumps to that song at the boundary instead and keeps playing.
- **A STOP after a song:** what happens is set in **Settings → When a song ends**:
  - **Stop and get the next song ready** (default): Live stops at the STOP marker and the playhead moves
    to the next song in the setlist (or the one you queued), with its tempo and key applied.
  - **Go straight into the next song:** jumps to that song and keeps playing. Its tempo is set at the jump.
  - **Keep playing the arrangement:** Ablecon does nothing at STOP markers; Live plays on as normal.
- **A song's own ending:** press **Edit**. A button between two songs shows how the first goes into the second.
  Tap it and pick from the menu. **■ Stop** stops at the STOP and gets
  the next song ready; **→ AutoLink** goes straight into the next song in the setlist (or the one you queued), its
  first beat right where the STOP is. It's kept for that Live set, wins over the setting above, and
  AutoLink never changes the set itself. Live is asked for the jump up to 16 beats ahead, so it's on time; the next song's own tempo,
  if you gave it one, follows about a tenth of a second later. **Runs together** (the chain) starts the
  next song at this one's Ending in the Live set itself, exactly like **Join** in Session Builder; on two that run together,
  **Stop** puts a STOP and the Ending back, like **Separate**. Both ask first, need Live stopped and the set saved, and keep the set as it was in its
  Backup folder. The chain can only be picked for songs that are next to each other in Live. Looping a song's last section holds AutoLink back until the loop is off.

Under the transport buttons, **Up next** shows what follows the current song and how: "plays straight
on" or "after the STOP".

**Stopped part-way through a song that runs into the next:** the stems of a song that runs straight
into the next one ring on under the next song's start. If you stop in such a song (the band got lost)
and then start the next one, Ablecon mutes the stopped song's stems that would still be sounding there,
so only the next song is heard. A note says so. They come back on when Live stops, or when playback
moves on into another song. Only that song's own stem tracks are muted (never Guide, click or Sections,
never a track the song now playing also plays on, never one you muted yourself), and starting the same
song again mutes nothing. With Play pressed in Live itself rather than in Ablecon, the mute comes a
moment after the start, when Live reports it's playing. **Oh CRAP!** is left as it was: it never mutes
anything, and its own stop doesn't count.

Ablecon sees the playhead about ten times a second, so Live may play a fraction of a beat past a STOP
marker before it stops or jumps. Leave a little silence before each STOP.

### Tempo per song

Type a BPM in the song's tempo box. Leave it empty to use the set's own tempo (its Song Tempo
automation, if it has some). A song's tempo only applies to that song:

- When the song is cued while stopped, starts, or playback runs into it, Ablecon sets Live's tempo.
  It doesn't change the tempo while another song is still playing.
- If the set has tempo automation, Live treats this like moving the tempo by hand. It overrides the
  automation (everywhere, not just in that song) and lights its **Re-enable Automation** button.
- As soon as the playhead is in a song with no tempo of its own, whether you tap it, play straight into
  it, or move there in Live, Ablecon re-enables the automation. The rest of the set keeps its automated
  tempos.

Live doesn't let scripts edit the automation lane itself, so this is done by overriding and
re-enabling. Re-enabling brings back any other automation you overrode by hand too (a volume you rode,
for example), the same as clicking Live's Re-enable Automation button. This needs Remote Script 1.3.0
or newer; with an older one the page asks you to update it.

### Key per song

**The key in a song's marker is the key it plays in.** `Song (G)` means the song sounds in G in Live, with
whatever Transpose its clips have. Name each marker with the key the song is going to be in, as you do for
the practice tracks; Ablecon never works a key out from the audio. For a song that changes key, write both:
`Song (B-Db)` starts in B and ends in Db.

Use − / + to pick a key change, −12 to +12 semitones on the clips' Transpose. The number is where the song's
clips are in Live now, and − and + step from there. Until the change is in Live the page shows both keys,
e.g. **G → A**; stepping back to where the song was undoes it. A marker without a key shows **Key +2** instead.

When a key change goes into Live, the song's marker is renamed too: `Song (G)` becomes `Song (A)`. So the
set always says what key its songs are in, on whichever computer opens it. **Save the set in Live to keep
the change;** if you don't, both the clips and the marker are as they were next time. If a clip or the marker
can't be changed, the song is put back as it was. Renaming markers needs Remote Script 1.8.0; with an
older one Ablecon moves no keys and asks you to update it.

If you transpose a song in Live yourself, rename its marker as well.

When the song is cued or started, Ablecon:

- sets **Transpose** (`pitch_coarse`) on every **warped audio clip** that **starts inside the song**, on
  every track, moving each by the same number of semitones (clips you set apart stay apart);
- on MIDI tracks, sets the **Pitch** parameter of each **Pitch** MIDI effect (Live's built-in one, placed
  directly on the track, not inside a rack) to the same number;
- never touches the Sections track, or tracks whose name, or whose group's name, contains one of the
  words in **Settings → Never transpose tracks whose names contain**. The default is `[nokey], click, guide`,
  which covers tracks like "Click Foundations" and "Guide". Add `[nokey]` to any other track that should
  stay put (spoken word, cues), or edit the list.

To avoid audible glitches Ablecon never changes anything that is currently sounding:

- Live stopped: everything is applied right away.
- Live playing a different song: the cued song's audio clips change straight away (they aren't playing),
  but Pitch devices wait, because they affect the whole track, including what's playing now.
- Live playing inside that song: everything waits.

A clip belongs to the song it starts in. Stems often run a little past their song's end: such a clip is
transposed with its own song, and the next song leaves it alone. Ablecon doesn't warn about this.

Anything that has to wait is applied as soon as Live stops. The song shows a **Key waiting** tag until
then. **Apply** (in Edit mode) applies a song's key on demand, following the same rules.

The ⚠ on a song means there's something you should look at. **Press it** for a box that says what's wrong and how to
fix it (it doesn't cue the song). The same is listed under the song in Edit mode:

- audio clips that aren't warped (Live can't transpose them; turn on **Warp**). If none of the song's stems are
  warped, the song stays in its key. For Shepherd's key, Ablecon moves it by itself once they all are,
- a MIDI track with clips in the song but no Pitch device,
- a change Live refused (for example a track renamed since Ablecon read it; just apply again).

### Keys from Shepherd

Ablecon can take each song's key from **Shepherd**'s service plan, so the stems play in the key the
band rehearsed.

**To connect:** in Shepherd, **Settings → Connected apps** has a connection called **Ablecon** with
**services:read** access. Copy its key (`shp_…`) and, in Ablecon, open **Settings → Keys from Shepherd**.
Paste the key and press **Save key**. Ablecon checks the key with Shepherd before saving it.

- **Where the key is kept:** `shepherd.json` next to the setlist, on that Mac only (owner-only file),
  never in the setlist.
- **What the page shows of it:** only the first letters ("shp_ab12… (saved)").
- **Removing it:** **Forget the key**.

**What it does:**

- **Picks the plan.** Every minute (or right away with **Check Shepherd For Keys**, next to **Edit** above the
  setlist, shown once a key is saved) Ablecon reads Shepherd's plans from 3 days ago to 8 weeks
  ahead, with each song's key for that service. It picks the plan that shares the most songs with the
  open Live set (at least two, or the set's only song). On a tie it takes the nearest one, an upcoming
  plan before a past one.
- **Matches songs by title,** however they're written ("You've Already Won (Ab)" = "You’ve already won";
  "Promises" = "Promises (Live)").
- **Shows the plan in Settings,** with how many of its songs are in the set and which aren't.
- **Sets the keys by itself.** A song whose marker names another key than Shepherd's is moved by the
  difference, the shortest way (B → Bb is −1), and its marker is renamed. All the songs that differ are done
  at once, not only the cued one, and a note lists them ("First G → A"). Save the set in Live to keep it.
- **Only while Live is stopped.** If Live is playing, or Oh CRAP! has it stopped, it waits.
- **Never guesses.** A song whose marker has no key is left alone, with a ⚠; press it to see why. So
  is one that's major in one place and minor in the other, unless they're the same notes (Em = G) or the
  same root (A and Am, taken as a missing m).
- **Follows changes in Shepherd** within a minute, or right away with **Check Shepherd For Keys**.
- **Leaves changes you make in Ablecon alone.** A key you change with − / + stays until Shepherd's key for
  that song changes. That's remembered on that computer only: to
  have a different key everywhere, change it in Shepherd.
- **A key changed in Live itself** (clips and marker) is moved back to Shepherd's, so change it in Shepherd or
  with − / +.
- **Labels only the songs it just changed.** When Ablecon moves a song to Shepherd's key, the song gets a **Shepherd** label and
  **Now Playing** says "from Shepherd". The label is gone the next time the set is opened, once the song is in the right key. A
  song that was right already has no label.
- **If a song can't be changed,** it's put back as it was and a message says why. **Check Shepherd For Keys**
  tries again.
- **Keeps working if Shepherd can't be reached:** Settings says so, and the last plan read keeps being
  used.

### Session Builder: putting the set together

**Session Builder** (in the Mac app's menu bar: **Edit → Session Builder…**) lists the songs in the Live set in order, with
what's between each two: **STOP** (and how many beats of silence follow it), or "Runs straight into …".

| Button | Where | What it does |
|---|---|---|
| **Separate** | between two songs that run together | a STOP between them (below) |
| **Join** | at a STOP | the STOP goes; the next song starts where the song before's **Ending** section starts, with that song's stems ringing on underneath, as Build Sundays does it (a song without an Ending: where its music ends). From there the section names, click and guide are the next song's. **Separate** puts the Ending back as it was |
| **−1 bar / +1 bar** | at a STOP | 4 beats less or more silence before the next song |
| **↑ / ↓** | on a song | swaps it with the song before or after it |
| **Remove** | on a song | takes it out: its clips, locators and tempo go and the songs after it move up (its tracks stay, empty) |

Everything that belongs to a song goes with it: every clip that starts in it (on every track), its
locators, and every automation point in it, the tempo included. Each song keeps its own tempo wherever it
goes (Ablecon puts a tempo point at each song's start and end). Moved songs move by whole bars, so bar
lines stay where they were. A song that runs straight into another can't be moved or removed until it is
separated (its buttons are greyed out), and nothing is ever put on top of another clip on the same track.

Every change works like Separate: save the set in Live first (⌘S), Ablecon keeps the set as it was in its
Backup folder, and Live opens the changed set by itself.

#### Separate

**Separate** puts a STOP between the two songs, like Live's own Insert Silence across every track:

- the STOP goes where the first song's stems end (its tail rings out);
- the second song and everything after it move later by whole bars, leaving about 2 bars of gap after
  the STOP: every clip on every track (stems, Sections, click, guide), the locators, and every
  automation point, the tempo included (a tempo change inside a later song stays under its stems);
- a tempo change just before the second song's start stays where it is.

How it works, and the one thing to do first:

1. **Save the set in Live (⌘S).** Live doesn't let Ablecon move automation or insert time in the open
   set, so Ablecon changes the saved file. It finds the file by comparing every saved set on this Mac
   with what's open in Live: the same locators, the same clips in the same places, the same Transpose.
   A key change since the last save counts as not saved. If nothing matches exactly, for example
   because of changes not saved yet, it says so and changes nothing. If two saved copies are just alike, it
   asks you to save the set again, so it knows which one is open.
2. Ablecon copies the set into the project's **Backup** folder (named the way Live names its backups,
   e.g. `Sunday 12 06 26 [2026-11-30 181832].als`), writes the separated set, and asks Live to open it.
   Live opens it again by itself; nothing that wasn't saved survives, which is why step 1 matters.
3. Only while Live is stopped. If Live starts playing, or you save the set, while Ablecon is working, nothing is
   changed. If Live doesn't open the changed set by itself, Ablecon says so: open it yourself, and don't save
   the one that's still open.

Checked on a copy of Jeremy's Dec 6 set (He Who Is To Come / All Hail King Jesus): STOP at 1336, the
rest 20 beats later, the tempo lane moved with it, and Live reopened the set by itself.

### The assistant

The round button in the bottom right corner opens a chat with an assistant, answered by Claude. Ask in
your own words: "What's in this set?", "Prep the new songs", "Put Joy to the World in A", "Take the second
chorus out of Emmanuel", "Turn the BGVs down 3 dB in every song", or paste the set email and ask for the Sundays to be built.

- **It asks before every change.** The chat shows exactly what will be done, with **No** and **Yes, do it**.
  Nothing happens until **Yes**. Ablecon writes that description itself, and checks again after **Yes** that
  it's still the same change.
- **What it can do:** look at the open set and the MultiTracks drive; prep songs; build Sundays; change keys
  and tempos; move, remove, put back, join and separate songs; change the gaps; take out, repeat and put back
  sections; swap songs and swap them back; mute, solo, move faders (in dB) and change outputs, on tracks, groups
  or the master. It uses the same code as **Edit** and **Session Builder**, with the
  same checks and backups, and never saves over a session.
- **"Undo that"** puts the last change made from the chat back the way it was, and again for the one before it
  (it asks first, like any change). A song, section or swap change goes back to the exact copy of the set from
  before it, along with what Ablecon remembers about the set. If the set was saved in Live since, the card says
  that anything else changed after it goes too; the set as it was just before the undo is kept in the Backup
  folder either way. Undo is remembered until Ablecon quits, also after **New chat**. Preps and Sunday builds
  aren't undone: they only make new files.
- **What it can't do:** play or stop Live, use Oh CRAP!, change anything while Live plays, or touch files any
  other way.
- **Only on the Mac Ablecon runs on.** Phones and other computers don't get the button.
- **The chat isn't kept:** **New chat**, or quitting Ablecon, clears it.

**To set it up:** Settings (⌘,) → **Assistant**. It needs an Anthropic API key, made at platform.claude.com
(Settings → API keys). That account is separate from a Claude plan (Pro, Max or Team) and pays for what the
chat uses; a monthly spend limit can be set there. Ablecon checks the key, then keeps it in `claude.json` next
to the setlist, on that Mac only (owner-only file); the page only ever gets its last four characters.
**Forget the key** removes it. What you type, and what the assistant looks up to answer (song names,
sections, file names, a pasted email), goes to Anthropic; no audio does. The model is Claude Opus 5.6; if one of
Anthropic's safety checks stops an answer by mistake, another Claude model answers instead.

### Session Builder: the progress bar

Whatever Session Builder is doing shows on a progress bar: the job ("Swapping "Angels" for "Living
Hope""), the step it's on ("Finding the saved set", "Copying stems: 12 of 40", "Measuring the levels",
"Keeping the set as it was in its Backup folder", "Opening it in Live") and how far along it is. It's in
Session Builder and, while that's closed, over the page; it goes away when the job is done (or fails, with
the error as usual).

### Session Builder: putting a removed song back

A song taken out with **Remove** is remembered with the set: it stays listed at the bottom of **This
set**, crossed out, with **Put back** and **Forget**.

- **Put back** brings it back where it was, exactly as it was (its stems, Sections, click, guide,
  locators and tempo), from the set kept in the Backup folder when it was removed. The songs after it move
  down to make room; the empty tracks Remove left behind are filled again where they are.
- It goes back before the song that followed it; if it was the last song, after the song before it, the
  same distance after that song's STOP. If that song isn't in the set any more, Ablecon says so and
  changes nothing. **Forget** keeps it out and stops remembering it.
- Like the other remembered changes, it's kept on the Mac where you made it (the backup travels with the
  project folder).
- **Checked** on five of Jeremy's Sundays (in memory, nothing written): all 11 songs Remove can take out,
  taken out and put back, give the same audio on every track at every half beat, the same tempo and the
  same locators.

### Session Builder: Build Sundays

If copying the stems was cut short (Ablecon quit, the drive unplugged), the service shows **Finish copying**.

The **Build Sundays** tab builds the month's services from Cameron's set email, as `build_sunday.py` and
`copy_stems.py` in **Claude Tools** did.

1. **Paste the email** and press **Read the email**. Ablecon reads each service heading ("Sunday,
   December 6", "Thursday, December 24: Christmas Eve") and its numbered songs, `Title (Key)` with a note
   after a comma or full stop, each with its MultiTracks link on the next line.
   A heading without a weekday ("December 27th", "December 27th 5 songs") and songs without numbers work
   too. If a song seems to be missing (the count doesn't match, or a link has no `Title (Key)` line),
   Ablecon says so on the service and before building.
2. **What follows each song:** "fade into next song" / "go straight into next song" → it runs into the
   next song; "stop at the end of the song" or no note → a STOP. Notes on lines of their own under the
   song are read too; "Song as is" needs nothing. You can change it before building. A note
   Ablecon doesn't act on ("fade the tracks out early", "fade into a pad") is shown as **Do by hand**.
3. **The songs:** each song's prepped session is found from its link (artist, album and song name pick
   the right download when there are several); a song that isn't prepped yet, or isn't on the drive, is
   shown and the service can't be built until it is. When more than one prepped download fits, choose
   the version from the song's menu (or tell the assistant which); Ablecon never picks for you.
4. **Build** makes `Sessions & Temps/<name> Project/<name>.als` from `Hope Multitracks Temp.als`:
   - each song as a folded group (colour 14) of its stems, its Guide, click and Sections clips on the
     shared tracks, a locator `<Song> (<Key>)` at its start and its own tempo map;
   - a song that runs into the next: the next starts at its Ending marker (its stems play on underneath;
     its Guide, click and Sections stop there). Otherwise a STOP at its end and the next song 2 bars after
     the next bar line. After the last song its click carries on to its last click, then the final STOP;
   - the click sounds (from the newest finished Sunday, which also gives the group track's layout), a
     **Collect All**, and the stems copied into the project's MultiTracks folder (a few seconds to a few
     minutes; progress shows in the tab).
   - **Keys:** the stems stay in the key they were prepped in and the locators name that key; once
     the set is open, Ablecon moves each song to Shepherd's key (see **Keys from Shepherd**). The script transposed the stems.
   - It never builds over a session that's already there.
- **Checked:** for all four December services from Cameron's email, Ablecon found the same song folders
  they were built from and (with the script's transposing switched on) built exactly what the script
  built, stems to copy included. The tests compare it with a copy of the script
  (`test/fixtures/build_sunday.py`).

### Session Builder: levels (part of Prep songs)

Since 1.19.0 the levels are set when a song is prepped (they were a tab of their own before): **Prep…**
shows them with the rest, and **Prep and save** saves the song with them set. The rules are
`set_levels.py`'s, in **Claude Tools**:

- **Main's loudest point (sample peak) at −6 dB,** measured on the mix of the instrument tracks that are
  ON, with each track's fader and each clip's gain. Guide and Click Track are never measured or changed.
- Normally **one even clip-gain change on every instrument clip,** ON and OFF tracks alike. If one track
  alone causes 3 dB or more of the peak (taking it out drops the peak by 3 dB or more; a second or third
  one counts at 2 dB), it's a **loud part**: all the other instruments together go to −6.5 dB, and only
  the loud parts come down until the Main peaks at −6. Loud parts always leave at least two other tracks
  (since 1.22.1): with three ON, at most one is a loud part.
- A song with only one track ON (or the others silent) gets an even change. (The script called that one
  track a loud part and turned the other instruments up by about 230 dB.) Silent stems aren't turned up
  at all.
- If a track that's ON has a clip far shorter than the stems, or a stem is missing, the levels aren't set
  and the prep notes say why; the song is still prepped.
- Stems that aren't 16 or 24-bit WAVs (.m4a, .mp3) are decoded with macOS's `afconvert`.
- **Checked:** on 124 prepped songs on Jeremy's drive Ablecon gave the same answer as the script; on 3
  the script's answer was the +230 dB one above, and 12 it couldn't measure here (no ffmpeg); the tests
  compare it with a copy of the script (`test/fixtures/set_levels.py`) when numpy is installed.

### A song session on its own

A song session (one song, as **Prep songs** makes it) has locators for its sections (Count Off, Intro,
Verse 1, Chorus, … Ending), no STOP and no key in brackets. Ablecon shows it as one song, **Song session**,
with those sections, rather than a song per locator. It counts as a song session when there's no STOP or
`--`, no key in brackets, at least three locators, nearly all named like sections, and a verse, chorus or
bridge among them; anything else is read as before.

### Session Builder: swap a song

In the **This set** tab, **Swap** on a song changes it for another prepped song (a song changed after
the Sunday was built).

- **Swap** opens a list of the prepped song sessions on the MultiTracks drive; type in it to find one,
  then **Swap in**. Ablecon asks first.
- The old song's block comes out (from its locator to the next song's) with its group of stems, and the
  new song goes in where it was **exactly as Build Sundays puts a song in**: a group like the old one's,
  its stems (copied into the project's MultiTracks folder first, never over another file), its Guide,
  click and Sections clips on the shared tracks, its tempo map and its locator "Song (Key)".
- **A STOP stays a STOP** (the gap after it kept as it was, from the next bar line). **If the old song ran
  straight into the next**, the new one does too, from its Ending marker. The songs after it move to make
  room; after each STOP the next song keeps its gap from the bar line, so they stay on the bar lines.
- **Swap back:** Ablecon remembers the old song, and the new one shows "Swapped in for …" with **Swap
  back** (brings the old song back exactly as it was, from the set kept in the Backup folder when it was
  swapped) and **Forget**.
- Refused: a song already in the set, a set without a group track per song (not made by Build Sundays),
  a song whose tracks hold clips outside it, a new song with no Ending when the old one ran into the next.
- **Safety:** save the set in Live first (⌘S); only while Live is stopped; the stems are copied, then the
  new set is read back and checked (every song where it should be, one group for the new song, every
  clip's sound file there, no clips on top of each other); the set as it was is kept in its Backup folder.
- **Checked:** on six of Jeremy's Sunday sets (read in memory, nothing written), each song swapped for
  another and back again gives the same audio on every track at every half beat, the same tempo and the
  same locators (26 songs). On made-up sets, a swapped song comes out exactly as Build Sundays builds it.

### Session Builder: sections

In the **This set** tab, **Sections** on a song shows its sections (from the Sections track), each with
its length in bars.

- **Remove** takes that section out of the saved set: its part of every stem, the Sections, click and
  guide clips, its locator and its tempo go, and everything after it (the rest of the song, its STOP and
  every song after it) moves up to close the gap. A song's own locator and its STOP always stay.
- **Add again after…** picks where another copy of that section goes (after any of the song's sections).
  The copy plays the same part of the stems, Sections, click and guide, with the same tempo, and
  everything after it moves down to make room.
- **Remembered:** a section taken out stays in the list, crossed out. **Put back** brings it back where it
  was, exactly as it was, from the set kept in the Backup folder when it was taken out (it can't if the
  tracks have changed since, or that backup is gone). **Forget** keeps it out and stops remembering it.
  Ablecon keeps track of where it goes back when other sections of the song are taken out before it.
- **How the clips are cut:** a clip across a section's edge is cut there the way Live cuts a clip in the
  arrangement (checked against a session cut by hand in Live): the piece after the cut starts later in
  its audio. Only warped audio clips can be cut (stems are).
- **Safety:** save the set in Live first (⌘S); it only works on the saved set that matches what Live has
  open, and only while Live is stopped. The set as it was is kept in its Backup folder, the new one is
  written beside it and swapped in, and before that Ablecon reads it back and checks it: it reads,
  every track keeps its sound files, and every song's locator is where it should be. If not, nothing is
  changed.
- **Checked** on six of Jeremy's Sunday sets (read in memory, nothing written): all 532 sections taken
  out and put back, and added again and taken out again, give the same audio on every track at every half
  beat, the same tempo and the same locators.

### Session Builder: Prep songs

The **Prep songs** tab in **Session Builder** makes new MultiTracks downloads into song sessions the
Hope Church way: Ablecon's version of the `prep_session.py` script in **Claude Tools** on the MultiTracks
drive (its rules are in `HOPE MULTITRACKS WORKFLOW.md` there).

- **Where:** the MultiTracks folder (default `/Volumes/SanDisk Extreme/Hope Church MutiTracks`, changeable
  in the tab). A song is waiting when its download folder under `Songs` (the one holding `MultiTrack.als`)
  has no other session yet.
- **The reference:** every song is built from `All Hail King Jesus-E-4:4-74.als` (its tracks, devices,
  click sounds).
- **What it makes:**
  - the stems (not MultiTracks' Click Track), named, coloured, warped, ON or OFF by name: the band
    plays drums, bass, synth bass, AG, piano, electric piano, the keys group and the vocals, so those are
    OFF;
  - the **Sections** track: one clip per locator;
  - **Click Foundations** until the Ending marker: eighth notes with an accent every 2 beats at 82 BPM
    or slower, quarter notes at 85 or faster, eighths by dotted quarters in 6/8;
  - the tempo map (with warp markers at every change), the meter and the locators;
  - the click sounds, copied into the song's own Samples folder;
  - then a **Collect All**, as Live's File → Collect All and Save does: every sound file the session uses
    from outside the song's folder (the click sounds in Click and Guide Samples, the click rack's blank
    freezes) is copied into the song's `Samples/Imported` (with its `.asd`) and the session uses the copy.
    Presets (`.adg`) aren't samples and stay as they are;
  - the song folder must be an Ableton project (it has an `Ableton Project Info` folder, as every
    MultiTracks download does): the session finds its stems relative to it. If it's missing, Ablecon
    adds the reference song's and says so (without it Live reports the media files missing).
- **Before saving** it shows all that, plus what to check: a track name it doesn't know that it turned
  ON, a stem shorter than the others, tempo changes. It suggests the name `<Song>-<Key>-<meter>-<bpm>.als`
  (`… Take Tempo.als` when the tempo changes), which you can change, and saves next to `MultiTrack.als`,
  never over an existing session.
- **What it won't do** (as the script didn't): meters other than 4/4 and 6/8 (6/8 with short bars of 3/8 is fine, unlike in the script), already
  warped stems with tempo changes, and `.m4a` stems (those were consolidated to WAV by hand). It says so,
  "needs a manual look".
- **Checked:** on every MultiTracks download on the drive, Ablecon built exactly what the script built
  (121 of 139; the script couldn't do the other 18 either). The tests compare it with a copy of the
  script (`test/fixtures/prep_session.py`).

### Session Builder from another Mac, and the church computer

- **Prep songs, Build Sundays and Swap** need only the MultiTracks drive: the reference song, the template
  and the newest finished Sunday are all on it, and nothing else (no Python, no scripts) is needed. If the
  drive has another name there, set **Prep songs → MultiTracks folder** once.
- **Each Sunday's project folder is self-contained:** every sound the set uses (stems, Guide, click sounds)
  is inside it (checked on the five Sundays from 11/29 to Christmas Eve), so copying the folder to the
  church computer's internal drive takes everything with it. Build Sundays, Swap and Collect All keep it
  that way.
- **Finding the saved set** for the changes in **This set**: Ablecon looks through the MultiTracks folder
  (Sessions & Temps and Songs) as well as Spotlight, so it works on a Mac that doesn't index the drive. On
  the church computer, where the Sundays are copied to the internal drive, Spotlight finds them (or Ablecon
  looks in Desktop, Music and Documents).
- **Kept on each Mac:** the Shepherd key, tempos, keys changed by hand, and the sections taken out and songs swapped
  (Put back and Swap back show on the Mac where you made the change; their backups are in the project's
  Backup folder and travel with it).

### One setlist per Live set

Each Live set gets its own setlist. Live doesn't tell a script which file is open, so Ablecon recognises
a set by its songs: when you open a set, it uses the saved setlist with mostly the same songs (so
renaming, adding or removing a song keeps your order). A set with mostly different songs, like next
Sunday's, starts a new setlist in arrangement order. The last 60 sets are remembered.

A song's **tempo and key belong to the song**, not the set: give King Of Kings a key once and it comes
along to every later set that has King Of Kings.

### Log server

Ablecon can send its log to a **Loki** log server (by Grafana), so a problem can be looked into afterwards.
It's off until it has an address.

**To turn it on:** on the Mac Ablecon runs on, open **Settings → Log server**, type the server's address
(like `192.168.1.20:3100`) and press **Save address**. The line below says **Connected** once Loki has taken
the first lines, or what's wrong. Loki usually listens on port 3100; port 3000 is usually Grafana, the web
page for looking at logs, which doesn't take them. The first time, macOS may ask whether Ablecon may find devices on your
local network: choose **Allow**.

- **Sent:** Ablecon starting and quitting, versions, Live connecting and disconnecting, the songs in the
  open set and the setlist's order, songs starting and stopping (with key, tempo and section), key, tempo, transition and
  settings changes, Shepherd's plan and problems, Session Builder's changes, Oh CRAP! being
  used, every message Ablecon shows, commands that failed, and errors with their stack traces.
- **Not sent:** position reports, faders and mutes; the assistant's chat; pasted emails (a built service's name and song
  count are); the Shepherd and Claude keys. Anything that looks like a key, a password or an email address
  is taken out of every line, and home folders become `~`. The Remote Script's own messages stay in
  Live's log, and updates and Companion setup in `update.log` and `companion.log` next to the setlist.
- **It never holds anything up.** Lines are sent in the background, a few seconds' worth at a time, and an
  answer is waited for at most 5 seconds. If the server is away, Ablecon tries again after 5 seconds, then less often (at
  most every 5 minutes), without messages. Up to 3000 lines (1 MB) wait; past that the oldest go,
  and the log says how many. Lines left when Ablecon quits are kept in `loki-unsent.json` and sent
  next time. A line over 64 KB or older than 29 days is left out (Loki's limits here are 256 KB and 30 days).
- **In Loki:** labels `job` and `service_name` (both `ablecon`), `host` (the Mac's name) and `level` (`info`, `warn`,
  `error`). Each line is JSON with `msg`, `event`, `version` and details, so for example `{job="ablecon"} | json | event="song.start"`
  or `{job="ablecon", level="error"}`.
- **Where the address is kept:** `loki.json` next to the setlist, on that Mac only. It isn't in the code,
  which is public. Only the Mac Ablecon runs on can change it, not phones. A server that needs a sign-in or a tenant ID isn't supported yet.

### Where the setlist is saved

- In the Mac app: `~/Library/Application Support/Ablecon/ablecon-setlist.json` (a copy, `.backup`, is kept next to
  it; if the file is ever damaged, it's put aside as `.damaged-…` and the copy is used)
  (**File → Show Setlist File in Finder**).
- When running from source with `npm start`: `ablecon-setlist.json` in the project folder, next to the
  server. Set `ABLECON_SETLIST=/path/to/file.json` to use another file, for example one per Live set.

It's plain JSON (each set's song order, each song's tempo and key, and the settings), safe to back up or
copy between machines. A file from before setlists were kept per set is converted the first time it's
used: songs from other sets that have no tempo or key are dropped.

---

## Stream Deck (Bitfocus Companion)

The `companion-module/` folder is a module for [Bitfocus Companion](https://bitfocus.io/companion)
(5.1 or newer) that controls Ablecon from a Stream Deck or any other Companion surface. It talks to
Ablecon the same way the page does, so Companion can run on the same Mac or another computer.

**Ready-made buttons** (Buttons → Presets → ablecon): Play/Stop, Play, Stop, Previous/Next song (shows
what's up next), Next section (counts down; press again to cancel; on the Stream Deck only since 1.10.0), Loop off, Clear solos; songs 1–12
with their names (green when playing or ready, orange when up next); sections 1–16 of the current
song (orange where the playhead is, blue when looping); displays for now playing, key and tempo, set
length and the Live connection; mute buttons for the click and guide tracks. They come without Companion's top
bar (the page and button number at the top of each key). For buttons made before module 1.1.0, set
**Settings → Buttons → Default decoration** in Companion to **Border (when pressed)**.

**Actions** for your own buttons: play, stop, play/stop, next/previous song, cue or play song number,
next section, cancel the jump, jump to or loop section number, loop off, mute or solo a track by name
(with an optional group name), clear solos, re-read locators. **Variables** such as
`$(ablecon:song_name)`, `section_name`, `up_next`, `remaining`, `song_key`, `song_tempo`,
`jump_countdown` and `song_1`…`song_24` can go in any button's text.

### Installing the module

The module is MIT licensed (`companion-module/LICENSE`), so it can be packaged as one file that any
Companion 5.1+ installs, with nothing else needed on that computer.

**On the Mac running Ablecon: nothing to do.** Ablecon carries the module and sets it up in Companion
on the same Mac by itself, as soon as both are running (at launch, then checked every minute):

- it imports the module into Companion if that version isn't there yet;
- it adds an `ablecon` connection to this Ablecon if there's none (also if one is deleted);
- it moves `ablecon` connections on an older version of the module to the one it carries, so a new
  Ablecon brings its module along the first time it starts, and turns them back on if they were turned
  off. Each connection's address and port are left as they are;
- with a new connection it also adds the **Stream Deck buttons**: a page called **Ablecon**, the
  15-key layout from Jeremy's Mac (below). On a new Companion, whose only page is blank, it becomes
  page 1; otherwise it's added as a new page at the end, so no page of yours is replaced. A Companion
  that already had an Ablecon connection keeps its own buttons: there, **File → Set Up Stream Deck
  (Companion)** offers to add the page when Companion has none called "Ablecon";
- once, it puts the **OH CRAP!** button in the bottom-right key of the Ablecon button page. That page
  is found by its Ablecon keys, whatever it's called (on a Companion set up from the kit it may be
  "PAGE"). The button goes in only if that key is empty and there's no OH CRAP! button anywhere yet.
  Ablecon remembers that it did this (`companion-state.json` next to the setlist), so if you remove
  the button it stays removed. A button page Ablecon adds itself always gets it.

```
   Song 1   Song 2   Song 3      Song 4         Song 5
   Song 6   Song 7   Song 8      Song 9         Song 10
   Play     Stop     Next song   Next section   OH CRAP!
```

It never changes anything while Live is playing (switching the module version restarts it in Companion
for a moment); it waits until Live stops. A connection using a developer copy of the module (see below)
is left alone, as is a newer module from a newer Ablecon. **File → Set Up Stream Deck (Companion)**
does it right away and says what it did; every change is written to
`~/Library/Application Support/ablecon/companion.log`. It finds Companion through the address in
Companion's launcher window (127.0.0.1:8000 unless changed there).

**From the package (any other computer, or by hand):**

1. Get the package. It's kept in this repo, always built from the current module:
   `companion-module/hopechurch-ablecon-<version>.tgz` (about 10 KB). Download it from the
   [companion-module folder on GitHub](https://github.com/Hope-Church-Johnson-City/ablecon/tree/main/companion-module)
   (open the `.tgz`, then **Download raw file**), or use the one in your copy of the project.
2. In Companion's page: **Modules → Import module package** and choose that `.tgz` file.
3. **Connections → Add Connection → Ablecon**. Keep address `127.0.0.1` and port `8420` if Ablecon runs
   on the same computer; otherwise use the address from Ablecon's **File → Open on Other Devices**.
4. For the buttons: **Import / Export → Import configuration** and choose
   `companion-module/ablecon-buttons.companionconfig` (the page above; download it from the same
   folder on GitHub), import it into an empty page and pick the Ablecon connection for it. A page from
   another Companion works the same way, after **Export configuration** there. In **Settings → Buttons**,
   set **Default decoration** to **Border (when pressed)** to keep the page/button number off the keys.

To update it later, import the newer package the same way.

The package is rebuilt on every commit: the pre-commit hook runs `npm run companion:package` and
stages the result, which replaces the package for the previous version. The build keeps the file
unchanged when the module is unchanged, and the checks fail if the package in git doesn't match the
module. To build it by hand: `npm run companion:package`.

**While developing (loads straight from this folder):**

1. Install the module's libraries once: `npm install` in the project (or inside `companion-module/`).
2. Make a folder for Companion modules, e.g. `~/Companion Modules`, and link the module into it:
   `ln -s ~/Projects/ablcon/companion-module ~/Companion\ Modules/ablecon`.
3. In Companion's launcher window, click the cog → **Advanced Settings** → **Developer** → **Select**
   that folder, and turn on **Enable Developer Modules**. Companion then reloads the module by itself
   whenever its files change.
4. Add the connection as in step 3 above.

## Troubleshooting

- **"Ablecon is damaged and can't be opened"** after downloading it: versions before 1.3.1 had an
  incomplete signature, which macOS reports this way for downloaded apps. Install 1.3.1 or newer, or
  clear the download mark once in Terminal: `xattr -cr /Applications/Ablecon.app`. From 1.3.1 on,
  macOS instead says it can't verify the app the first time; go to **System Settings → Privacy &
  Security** and click **Open Anyway**. (Ablecon is signed by itself, not by Apple, because that needs
  a paid Apple developer account.)
- **Dot stays red ("Live not found")**: check that Ablecon is chosen as a Control Surface in Live, and
  that you restarted Live after installing the script. Live writes the script's messages to its log
  (`~/Library/Preferences/Ableton/Live <version>/Log.txt`); search it for `Ablecon:`. A message like
  `could not open UDP port 11100` means another program is using that port.
- **"Port 8420 is already in use"**: another Ablecon is running (perhaps from Terminal). Quit it.
- **Phones can't connect**: they must be on the same network as the Mac, and macOS must allow incoming
  connections for Ablecon (**System Settings → Network → Firewall → Options**). Some guest Wi-Fi networks
  block devices from talking to each other.
- **A song is missing**: its locator name must start with `*`. Check **Locator notes** on the page.

Note that anyone who can open the page on your network can control Live. There is no password in v1;
use it on a network you trust.

---

## Making changes

The church repo, [Hope-Church-Johnson-City/ablecon](https://github.com/Hope-Church-Johnson-City/ablecon),
only changes through pull requests. Work in your own fork, on a branch:

```bash
gh repo fork Hope-Church-Johnson-City/ablecon --clone   # once
git switch -c my-change                                  # never commit on main
npm run check                                            # must pass (the commit hook runs it too)
git push -u origin my-change
gh pr create --repo Hope-Church-Johnson-City/ablecon --base main
```

The hooks in `.githooks/` (enabled by `npm install`) refuse commits on `main` and any direct push to
the church repo. GitHub enforces the same for everyone, admins included: `main` only changes through a
merged pull request (no direct pushes, force-pushes or deleting it), and no other branch can be created
in the church repo, so pull requests always come from a fork.

**Versions** follow [semantic versioning](https://semver.org) (MAJOR.MINOR.PATCH, in `package.json`):
bump PATCH for a bug fix, MINOR for a new feature that works with existing setlists, Remote Script and
Stream Deck setups, MAJOR for anything people must redo or reinstall, and add a line to
[CHANGELOG.md](CHANGELOG.md). `npm version <x.y.z> --no-git-tag-version` sets it. Which version a
computer runs is shown in **Ablecon → About Ablecon** and at the bottom of **Settings** on any device,
next to the Remote Script version.

### Releasing a new version

Installers are built on a Mac and published as a
[GitHub Release](https://github.com/Hope-Church-Johnson-City/ablecon/releases) of the church repo,
tagged `v<version>`. The `.dmg` files live on the Releases page, not in git.

1. **Bump the version in a pull request** like any other change: `npm version <x.y.z>
   --no-git-tag-version`, a new `## x.y.z` entry at the top of [CHANGELOG.md](CHANGELOG.md) (it becomes
   the release notes, so write it for the people installing it), commit on a branch, pull request, merge.
2. **Check out the merged main** with nothing uncommitted:

   ```bash
   git switch main && git pull
   ```

3. **Try it first** (builds everything, publishes nothing, and shows the release notes):

   ```bash
   npm run release -- --dry-run
   ```

4. **Publish:**

   ```bash
   npm run release
   ```

`npm run release` (`scripts/release.sh`) stops unless this checkout is exactly the church repo's
`main`, the version hasn't been released yet and CHANGELOG.md has an entry for it. Then it runs
`npm run check`, builds both installers with `npm run dist` and the Companion (Stream Deck) module
package with `npm run companion:package`, and creates the release with `gh`: GitHub tags that `main`
commit `v<version>` and attaches `Ablecon-<version>-arm64.dmg`, `Ablecon-<version>-x64.dmg`, the module
package `hopechurch-ablecon-<module version>.tgz` and `SHA256SUMS.txt` for all three
(`npm run release -- --assets` lists them). Every new version gets a release with both the app and the
module. The notes are the CHANGELOG entry plus install steps for both (`npm run release -- --notes`
prints them). Nothing is pushed: the release is made on a commit that's
already on `main` through a pull request. It needs the GitHub CLI signed in (`gh auth login`) with
write access to the church repo.

A release that went wrong is never replaced under the same version: fix it, bump PATCH and release
again. To take a bad one down, delete it on the Releases page and delete its tag on GitHub under
**Tags** (a `git push --delete` to the church repo is refused by the hook).

## Running from source

Needs Node.js 22.18 or newer (Node runs the TypeScript directly) and Python 3 for the tests.

```bash
npm install
```

```bash
npm start
```

starts the server only; open `http://localhost:8420`. To try everything without Ableton Live, run the
fake Live in a second terminal first. It runs the real Remote Script request handlers against a pretend
Live set with three songs laid out like a multitrack set (plain locators, `STOP` markers, a Sections
track, click, guide and a group of stems per song) and moves the playhead while "playing". Add
`-- --set marked` for the `*Song` layout instead:

```bash
npm run fake-live
```

Other commands:

| Command | What it does |
| --- | --- |
| `npm run app` | Builds and runs the Mac app in development. |
| `npm run dist` | Builds `release/Ablecon-<version>-arm64.dmg` and `-x64.dmg` (unsigned). |
| `npm run release` | Checks, builds and publishes the installers as a GitHub Release (see [Releasing a new version](#releasing-a-new-version)); `-- --dry-run` builds without publishing. |
| `npm run icon` | Redraws `build/icon.png`. |
| `npm run check` | Everything: type check, server tests, Remote Script tests and the page check. Commits are refused unless it passes (`.githooks/pre-commit`, enabled by `npm install`). |
| `npm run test:ui` | Just the page check: the real page in a hidden window against the fake Live, feature by feature. |

Environment variables: `ABLECON_PORT` (web page, default 8420), `ABLECON_LIVE_PORT` (Remote Script UDP
port, default 11100; the script itself always listens on 11100), `ABLECON_SETLIST` (setlist file, `npm start` only),
`ABLECON_LOKI_URL` (log server, instead of the saved address).

### Layout

```
app/main.js            Mac app (Electron): starts the server, window, menus, Remote Script installer
src/server.ts          HTTP + WebSocket server for the control page
src/controller.ts      Ties Live, the setlist and the rules together
src/locators.ts        Locator naming rule → songs and sections
src/setlist.ts         Setlist order, tempo, key, durations, JSON file
src/planning.ts        Tempo/key planning, what is safe to change while playing, end-of-song logic
src/liveClient.ts      Talks to the Remote Script (requests, chunked replies, position pushes)
src/osc.ts             OSC 1.0 message encoder/decoder
src/assistant.ts       The assistant: the chat with Claude (key, conversation, Yes/No before a change)
src/assistanttools.ts  What the assistant can look up and change
src/logship.ts         Sends the log to a Loki log server, with keys and private things taken out
src/logevents.ts       What is logged (only listens to Live and the controller)
src/waveform.ts        Song waveforms: reads stems (afconvert), lines them up with warp markers, mixes them
public/                Control page (plain HTML/CSS/JS, no build step)
remote_script/Ablecon/  The Remote Script that runs inside Live
remote_script/fake_live/  Fake Live set + UDP server for development and tests
test/                  Node tests (node:test), including a TypeScript fake Live
remote_script/tests/   Python tests for the Remote Script
```

### Protocol between the app and Live

OSC messages over UDP on 127.0.0.1. The script listens on port 11100 and replies to whoever asked.

| Direction | Address | Arguments |
| --- | --- | --- |
| app → Live | `/ablecon/req` | `id:int`, `method:string`, `args:JSON string` |
| Live → app | `/ablecon/res` | `id:int`, `part:int`, `parts:int`, `chunk:string` (joined chunks are `{"ok":true,"result":…}` or `{"ok":false,"error":…}`) |
| Live → app | `/ablecon/pos` | `beats:float`, `playing:int`, `tempo:float`, `loop:int`, `loopStart:float`, `loopLength:float` (sent when it changes) |
| Live → app | `/ablecon/changed` | `"cues"` when locators change, `"tracks"` when track names or mutes change |

Methods: `ping`, `state`, `cues`, `play`, `continue`, `stop`, `jump {beats}`, `tempo {bpm}`,
`loop {start, length, enabled}`, `tracks {start, end}`, `apply {ops}`, `mixer`,
`mute {track, trackName, muted}`, `solo {track, trackName, soloed}`, `clear_solos`, `play_from {beats}`,
`restore_tempo`, `jump_at {at, to}`, `cancel_jump`, `audio_clips {start, end}` (each audio clip's file,
start marker, warp markers and mute, for the waveform), `outputs` (the interface's outputs and what each
track's output can be set to), `set_output {track, trackName, type, channel}` (track -1 is the master), `set_volume {track, trackName,
value}` (Live's fader value 0..1, where 0.85 is 0 dB and 1 is +6 dB; track -1 is the master; `mixer`
reports each track's and the master's `volume` as `{value, text}`). Replies are split into chunks of
6000 ASCII characters to stay under macOS's 9216-byte UDP datagram limit.

### Tests

`npm run check` runs everything below, plus the page check (`scripts/ui-check.mjs`), which opens the real page in a hidden window against the fake Live and checks each feature: songs, keys and tempos from markers, sections, cueing, Play position, Up next, key and tempo editing, Next section, groups, mute and solo, looks, the waveform, phone layout and page errors. It runs:

- **OSC encoding**: known bytes, every argument type, malformed input (Node and Python).
- **Locator parsing**: both layouts, including the locators and Sections clips of a real worship set,
  `STOP` markers, keys in song names, ordering, comments, duplicates, warnings.
- **Keys**: reading `(G)`, `(Bb)`, `(Em)` from names, transposing and spelling them.
- **Setlist**: matching to Live, reordering, missing songs, tempo/key validation, durations, file round-trip.
- **One setlist per Live set**: recognising a set by its songs, separate orders for different sets,
  settings following a song between sets, converting the old shared setlist (tested with a real one).
- **Tempo and key planning**: `[nokey]` tags (including on groups), warped/unwarped clips, clips crossing
  song edges, Pitch devices and their range, what may change while playing, end-of-song detection.
- **Track outputs and presets**: reading outputs as Live 12 names them ("Main", groups by name),
  offering only useful outputs, routing a track and the master, never leaving a track half-changed,
  presets by track name across groups (a moved track wins; same-named tracks inside and outside groups
  keep their normal place), saving, applying and deleting them, older Remote Scripts.
- **Track mutes**: listing tracks, muting and unmuting, refusing a track that was renamed or moved,
  picking up mutes made in Live, and mutes not waiting behind a slow transport or key command.
- **Song ends**: stopping only at STOP markers, playing straight through other boundaries with the next
  song's tempo and stems ready, and jumping to a queued song instead.
- **Against a fake Live over real UDP**: request/response, chunked replies, timeouts, position pushes,
  cueing, queued songs while playing, stop at song end, section loops.
- **End to end with the real Remote Script handlers** running in Python against a fake Live set.
- **Waveform**: warp-marker timing (with markers from a real set), split stems that start partway into
  their file, unwarped and looped clips, mixing stems, leaving out click/guide/Sections and muted audio,
  reading WAV data, reading real files with `afconvert` and the saved copies, rebuilding only when stems
  change, and old Remote Scripts or unreadable audio. The page check plays the fake set's stems from
  generated audio (silent half, loud half) and checks the drawing follows it.
- **Log server** (against a stand-in Loki): the format and batches, the server away, slow, refusing or not
  Loki at all, the limits on waiting lines, their size and age, what's taken out, lines kept when quitting, what a service
  looks like in the log, and Play, Stop and quitting not waiting for a server that hangs.
- **Remote Script** (Python): request handling, track/clip/device reporting, applying changes, mutes, chunking.

---

## What has not been checked against a real Live

Most of Ablecon was tested against fakes that model the parts of Live's API it uses. Checked in a real
Live set so far: the Remote Script loads and connects, locators and the Sections track are read
correctly, the track list and mutes, and starting playback exactly at a song or section. Track outputs
were checked on a real Live 12 set (a Bass and the master moved and back, a preset moving every song's
Bass and a second one putting them back), on a Mac with a 2-output interface rather than Dante. The waveform
was built for all four songs of a real set (44 stems, .m4a and .wav) and looked right by eye, but not yet
watched against the playhead during real playback. Waveforms are rebuilt when locators change, when Live
reconnects or with **Settings → Re-read locators**; moving or editing stems alone doesn't trigger it.

How Ablecon starts playback, learned from testing in Live: moving the playhead while Live is stopped
changes only the display. Live's Play starts from its start marker, and "continue" starts where
playback last stopped. So Ablecon's Remote Script moves Live's start marker (`Song.start_time`) as
well. That also means Live's own space bar starts at the song you picked in Ablecon. With an older
Remote Script (before 1.1.0), Ablecon starts playback and then jumps, so a moment of the wrong audio can
be heard; the page asks you to update the script when that happens.

Still to check in Live 11 and 12:

- The assistant: tested against a stand-in Claude and the fake Live, not yet with the real Claude or a real set.
- Changing clip transpose and device parameters, and section loops (tempo and playhead changes work).
- How cleanly a **Next section** jump sounds in a real set (the timing logic is tested against the fakes).
- Setting `Clip.pitch_coarse`, and that the Pitch MIDI effect reports `class_name` `"MidiPitcher"` with a
  parameter named `"Pitch"`. (Reading locators, arrangement clips, `warping` and groups works.)
- Muting and soloing from Ablecon, `Track.muted_via_solo`, and that checking every track's mute state ten times a
  second costs nothing noticeable in a large set.
- How far past a song's end Live plays before Ablecon stops it, and whether that is audible.
- Running time for songs in time signatures other than x/4 (Ablecon assumes Live's beat counts match its BPM).
- The Mac app: it was built and launched on Apple Silicon and served the page against the fake Live.
  The Intel build was not launched, the **Install Remote Script** menu was not run (to avoid writing
  into a real Live library), and the unsigned-app and firewall prompts weren't walked through.

## Not in v1

Synced lyrics, redundant playback across two computers, Stream Deck support and OSC output to other
devices.
