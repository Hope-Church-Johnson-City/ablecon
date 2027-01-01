# Changelog

Ablecon uses [semantic versioning](https://semver.org): MAJOR.MINOR.PATCH. A PATCH version only fixes
bugs, a MINOR version adds something that works with your existing setlist, Remote Script and Stream
Deck setup, and a MAJOR version changes something you'll need to redo or reinstall.

## 1.31.0

- **The Session Builder button is back above the setlist,** left of Check Shepherd For Keys. **Edit → Session Builder…** in the menu bar
  still works too.

## 1.30.0

- **Choose which version of a song to build.** When two prepped songs fit Cameron's link (like the two of Jesus Be The Name), Build
  Sundays shows a menu with both, and Build waits until you've chosen. In the chat, the version you name is now the one that's built;
  before, your answer never reached the build and the Sunday wasn't made.
- **Cameron's notes are read when they're on their own line under a numbered song.** "Fade into next song" there was missed, and the
  song got a STOP. Anything else in the note is shown as **Do by hand**; "Song as is" no longer is.
- **Prep songs keeps the original mix.** Every instrument track now gets the same change, so the Main's loudest point is at −6 dB and
  nothing moves against anything else. Before, a track much louder than the rest was turned down on its own and the others turned up.
  Songs you've already prepped stay as they are.

## 1.29.2

- **A Sunday built with certain songs opens again.** Some song sessions (like Trust In God) have return tracks, which the Sunday template
  doesn't. Ablecon copied their send knobs along, and Live said the set "is corrupt and cannot be loaded". Build Sundays, Swap and Put
  back now give each song's tracks the right number of send knobs.

## 1.29.1

- **Prep songs takes 6/8 songs with short 3/8 bars** (like Death Was Arrested). It used to stop with "6/8 song with meter changes". The
  bars stay as MultiTracks made them, and the click keeps its accents straight through.

## 1.29.0

- **Press the ⚠ on a song to see what's wrong and how to fix it.** It opens a box in plain words, and doesn't cue the song.
- **A song whose stems aren't warped is no longer said to have changed key.** Live can't change the key of a clip with Warp off, but
  Ablecon said the song had moved and showed the new number. Now it shows the key the song is really in, with a ⚠. Once
  Warp is on for all its stems, Ablecon moves it to Shepherd's key by itself.

## 1.28.0

- **Ablecon can send its log to a log server** (Grafana Loki), so a problem at a service can be looked into afterwards. It's off
  until you give it the server's address: **Settings → Log server**, on the Mac Ablecon runs on.
  - **Sent:** Ablecon starting and quitting, versions, Live connecting and disconnecting, the songs in the set and their order, songs
    starting and stopping, key and tempo changes, what Shepherd answered, Session Builder's changes, Oh CRAP! being used, warnings,
    and errors with their details. (Updates and Companion setup keep their own files, `update.log` and `companion.log`.)
  - **Never sent:** the Shepherd and Claude keys, the assistant's chat, pasted emails. Home folders are shortened to `~`.
  - It never holds up playing, starting or quitting. If the server can't be reached, the newest lines are kept and sent later.

## 1.27.1

- **The "Shepherd" label is only on songs that were just changed.** It used to stay on a song Ablecon had once moved to Shepherd's
  key, so a set that was right looked as if it had just been changed. Now it shows when a key is changed, and is gone the next
  time the set is opened with the song in the right key.

## 1.27.0

- **Runs together, in the menu between two songs** (press **Edit**): the chain starts the next song at this one's Ending in
  Live, the same as **Join** in Session Builder. On two songs that already run together, pick **Stop** to put a STOP back between
  them (**Separate**). It asks first, needs Live stopped and the set saved, and keeps the set as it was in its Backup folder.
- **Join now starts the next song at the beginning of the first song's Ending** (it was at the end of it), with the first song's
  stems ringing on underneath, the way Build Sundays does it. Separating the two puts the Ending back exactly: its section name,
  click, guide and tempo, and the same gap.
- **Fixed:** Join and Separate could refuse, or leave a clip behind, when a Guide clip started a tiny bit before its song.
- **Fixed: a song could be moved to Shepherd's key twice.** A set saved before 1.24.0 can have a marker that still names the old key
  while its stems are already moved. Ablecon put that right only once per set, so if Ableton was closed without saving, the old
  marker came back and the song was moved again (Here I Am To Worship ended up in Bb, marked B). Now it's checked every time a set
  is opened and before any key from Shepherd, and Ablecon says so when it corrects a marker.

## 1.26.0

- **Choose how each song goes into the next.** Press **Edit**: there's a button between each two songs. Tap it and pick from the menu: **■ Stop** stops at the end
  and gets the next song ready; **→ AutoLink** goes straight into the next song with no gap. It's remembered for each set
  and doesn't change the set in Live.
- **Settings → When a song ends → Go straight into the next song** now has no gap either.

## 1.25.1

- **Fixed: your messages in the assistant were cut off** once the chat got longer than the panel.
- **Fixed: scrolling in the assistant sometimes scrolled the page behind it.**

Then every part of Ablecon was gone through for bugs. Fixed:

- **Playing:** Play pressed right after tapping a section starts at that section. Opening another set after a stop
  no longer mutes stems in it. A song started from the gap before it always gets its own tempo. If Live stops answering while tempos are read, the playhead goes back where it was.
- **The page:** a tap is never lost because the page redrew at that moment; holding Space no longer starts and
  stops Live over and over, and Space in Settings or Session Builder never plays Live; song names stay readable in
  narrower windows; messages show on top of Settings and Session Builder; typing in Swap's search isn't interrupted,
  Enter there no longer presses another button, and its list is read again after a problem or a newly prepped song.
- **Changing the set:** nothing is written if the set was saved in Live, or Live started playing, while Ablecon was
  working. If two saved copies are just alike, Ablecon asks you to save instead of picking one. If Live doesn't open
  the changed set, Ablecon says so, and the change can still be undone.
- **Moving the last song up** (or the one before it down) no longer makes its tempo slide all through the song.
- **Join and a smaller gap** no longer turn the tempo step or a fade at a song's end into a slow glide. **Put back
  and Swap back** also bring back tempo glides, time signature changes and automation, and the song before keeps its
  tempo. Sections taken out side by side go back in the right order. Songs with **&** in the name keep their locator.
  A project copied from another computer can be changed there. A last song without a STOP isn't moved up.
- **Build Sundays:** more ways of writing the dates are read, and lines it can't read are pointed out. Stems whose
  names differ only in capitals no longer replace each other. A copy that was cut short shows **Finish copying**.
- **Prep songs:** a session is saved whole or not at all, never over another file.
- **The setlist file** is always written whole, with a copy kept next to it; a damaged file is put aside and the copy used.
- **Safety:** other web sites open in a browser can't reach Ablecon, and a broken request can't stop it.
- **The Mac app** always shows its questions on its window, checks again that Live is stopped after you press
  Install, and says when an update couldn't be downloaded.
- **Stream Deck:** its keys clear when Ablecon goes away (module 1.3.1), and a button page that couldn't be added is
  tried again.

## 1.25.0

- **An assistant, answered by Claude.** The round button in the bottom right corner opens a chat: ask it to prep
  songs, build Sundays from the pasted email, or change the open set (keys, tempos, songs, sections, swaps,
  mutes, solos, faders, outputs). It
  shows every change and waits for **Yes** first, can undo its changes ("undo that" brings back the exact set), does nothing while Live plays, and can't play, stop or use
  Oh CRAP!. It needs an Anthropic API key (Settings → Assistant), and only shows on the Mac Ablecon runs on.
- **Fixed: "couldn't find this set saved on this Mac" after installing a new version**, for sets on the Desktop or in
  Documents. macOS asks again for every new version whether Ablecon may look there; now it gets to ask (press
  **Allow**), and if a folder is shut, Ablecon says which one and where to turn it on.
- **Session Builder is now in the menu bar:** Edit → Session Builder…. The button above the setlist is gone, so
  it's only in the Mac app, not on phones or in a browser.

## 1.24.0

- **The key in a song's marker is the key it's in.** `Song (G)` means the song plays in G. Ablecon no longer
  listens to the stems to work out a key, so nothing is guessed.
- **Keys from Shepherd are applied by themselves.** If Shepherd has a song in another key than its marker,
  Ablecon moves the song by the difference as soon as Live is stopped, and says which songs it changed. The
  popup from 1.23.0 is gone.
- **The marker is renamed with every key change** (from Shepherd or with - and +), so the set itself always
  says what key each song is in, on any computer. **Save the set in Live to keep the change.**
- The **Shepherd** tag shows only on songs Ablecon changed to Shepherd's key, not on songs already in it.
- A song whose marker has no key isn't moved: it gets a ⚠, and Edit says to add the key.
- A marker with two keys, like `Joy to the World (B-Db)`, is read as a song that starts in B and ends in Db;
  both move together. (Before, the brackets were taken as part of the name.)
- A section you put back in Session Builder comes back in the key the song is in now.
- **Needs the new Remote Script (1.8.0) in Live, on each computer:** install it, then restart Live. With the
  older one Ablecon moves no keys and says so.

## 1.23.0

- Ablecon asks before it uses a key from Shepherd. A popup lists each song with the key it's in now, the
  key Shepherd has, and the key the stems were recorded in; only the songs you tick change. Songs you keep
  aren't asked about again unless Shepherd's key changes or you press **Check Shepherd For Keys**. The popup
  never shows while Live plays.
- A song you transposed in Live whose locator already names Shepherd's key starts unticked.
- A song already in Shepherd's key in Live isn't touched.
- Fix: a key Ablecon had once taken from Shepherd could change a song you had already transposed in Live,
  or another recording with the same name in another set. On Christmas Eve it would have moved What a
  Beautiful Name from Db to D. Keys nobody said yes to are now dropped, and Live's own transposes stay.
  Keys you set by hand in Ablecon stay as they were.

## 1.22.3

- Fix: a song that's new to a set (added, swapped, or its locator renamed) is listed where it is in the
  Live set, instead of at the bottom of the setlist. On Christmas Eve, Joy to the World opened the set but
  was listed 5th. An order you set by dragging stays as it is.

## 1.22.2

- Fix: Build Sundays said "No services found" for an email laid out differently from December's. It now
  also reads a service heading without a weekday, with or without a song count ("December 27th 5 songs"),
  songs without numbers ("The King Is In The Room (A)"), and in those emails a note on its own line under
  the song.
- When the email seems to have a song Ablecon didn't read (the count doesn't match, or a MultiTracks link
  has no "Title (Key)" line), it says so on the service and again before building.

## 1.22.1

- Fix: levels in Prep songs. With only three instrument tracks ON, two could be taken as "loud parts",
  leaving the third alone as "the others" and turning it (and every OFF track) up to reach −6.5 dB:
  Forever and Ever Amen got Keys 1 +22.6 dB against Organ and Strings +0.8. Loud parts now always leave
  at least two other tracks, as the set_levels.py script does since it was fixed for the same song.

## 1.22.0

- **A progress bar for Session Builder.** Everything Session Builder does now shows what it's doing, the
  step it's on and how far along it is: Separate, Join, Move, Remove, gaps, sections, Swap ("Copying
  stems for … 12 of 40"), Put back, Prep songs ("Measuring the levels") and Build Sundays ("Copying stems:
  30 of 101"). The bar is in Session Builder, and over the page when Session Builder is closed (a change
  closes it while Live opens the set again); it goes away when the job is done.

## 1.21.1

- Fix: selecting a song whose stems were cut into many clips by Session Builder's section changes said
  "Live did not answer "apply"" and its key wasn't changed (Christmas Eve's His Name Shall Be, 282 clips).
  Ablecon sent the key change for every clip in one message, too big for macOS to send; it now sends them
  in batches. A request that's ever too big now says so straight away instead of waiting.

## 1.21.0

- **Put back a song you removed.** A song taken out with **Remove** in Session Builder is now remembered:
  it stays listed at the bottom of **This set**, crossed out, with **Put back** and **Forget**. Put back
  brings it back where it was, exactly as it was (its stems, Sections, click, guide, locators and tempo),
  from the set kept in the Backup folder, and the songs after it move down to make room. Its tracks, left
  empty by Remove, are filled again where they are.
- It goes back before the song that followed it (or, if it was the last song, after the one before it,
  the same distance after its STOP). If that song isn't in the set any more, Ablecon says so and changes
  nothing.
- Checked on five of your Sundays (in memory only): every song Remove can take out (11 songs) taken out
  and put back gives the same set: the same audio on every track at every half beat, the same tempo and
  locators.

## 1.20.1

- Fix: Session Builder's changes to the open set (Separate, Join, Move, Remove, Sections, Swap) now find
  the saved set in your MultiTracks folder (Sessions & Temps and Songs) as well, not only through
  Spotlight. Spotlight knew only 132 of the 347 sets on the MultiTracks drive on Jeremy's Mac, and another
  Mac may not index the drive at all; then Ablecon said it couldn't find the set saved.
- Fix: Collect All (Prep songs, Build Sundays, Swap) no longer lists a sound as "not on the drive" when
  the file it names is somewhere this Mac doesn't have (another Mac's User Library) but the set's own copy
  is already inside the project. It uses that copy, as Live does.

## 1.20.0

- **A stopped song's stems no longer ring into the next song.** If you stop part-way through a song that
  runs straight into the next one, then start the next song, Ablecon mutes the stopped song's stems that
  would still be sounding there (their tails under the next song's start), so you only hear the next
  song. They come back on when Live stops, or when playback moves on into another song.
  - Works with Play in Ablecon, on the Stream Deck, and Play in Live itself (a moment later there, since
    Live tells Ablecon it started).
  - **Oh CRAP! is left exactly as it was:** it never mutes anything, and its own stop doesn't count.
  - Starting the same song again mutes nothing. Only that song's own stem tracks are muted: never Guide,
    click or Sections, never a track the next song plays on, and a track you muted yourself stays muted.

## 1.19.0

- **Levels are part of Prep songs.** Prep… shows the levels with everything else (the Main's loudest
  point now, the change, and where it ends up), and Prep and save saves the song with its levels
  already set: no second step. The **Levels** tab is gone.
- Same rules as before (Main at −6 dB from the instrument tracks that are ON, never Guide or click, loud
  parts brought down). If the levels can't be set (a stem missing, or nothing heard on the tracks that
  are ON), the song is still prepped, and the notes say so.
- New: silent stems are never "turned up". The script would have raised a silent song by some 230 dB.

## 1.18.0

- **No more Off button for keys.** A song whose key you haven't changed shows where it is (0, or the
  Transpose you set in Live), not "off". To undo a key change, step it back to 0: when the song is next
  cued (or you press Apply), its stems go back to their own key and Ablecon stops managing it, as Off
  did.
- Fix: the Key − and + buttons now step from the key the song is in at that moment. A song whose stems
  you had transposed in Live by hand (recorded in A, moved up 2 in Live, shown as B) went one step from
  A (A#) instead of from B (C). Now + gives C, and − gives Bb.

## 1.17.0

- **Swap** in **Session Builder** (This set tab): change a song in a Sunday set for another prepped song.
  - Find the new song in the list of prepped songs and press **Swap in**. The old song comes out, its
    group of stems too, and the new one goes in where it was, the way Build Sundays puts a song in: its
    stems copied into the project, its Guide, click, Sections, tempo and locator.
  - A STOP stays a STOP. If the old song ran straight into the next, the new one does too, from its
    Ending.
  - The songs after it move to make room, keeping their gaps and staying on the bar lines.
  - **Ablecon remembers the old song.** The new song shows "Swapped in for …" with **Swap back**,
    which brings the old one back exactly as it was, from the set kept in the Backup folder.
  - As with the other Session Builder changes: save in Live first, only while Live is stopped, the set as
    it was is kept in its Backup folder, and the new set is read back and checked before it's saved.
- Checked on your six Sunday sets (in memory only): every song swapped for another and swapped back gives
  the same set (the same audio on every track at every half beat, the same tempo and locators). On
  made-up sets, a swapped song comes out exactly as Build Sundays would have built it in that place.
- Fix: Join, Move, Remove and the section changes now also work on a Sunday that Build Sundays just
  made and Live hasn't saved yet (it writes several things to a line, which those changes took apart
  wrongly; the result didn't read back, so nothing was saved).

## 1.16.0

- **Sections** in **Session Builder** (This set tab): each song has a **Sections** button showing its
  sections.
  - **Remove** takes a section out of the saved set: its part of the stems, Sections, click, guide and
    tempo goes, and everything after it moves up to close the gap.
  - **Add again after…** puts another copy of a section the song already has after any section. It plays
    the same part of the stems, with its own tempo, and everything after it moves down.
  - **Ablecon remembers a section it took out.** It stays in the list, crossed out, with **Put back**
    (brings it back exactly as it was, from the set kept in the Backup folder) and **Forget**.
- Clips are cut at a section's edge the way Live cuts them. Before anything is written, Ablecon reads the
  changed set back and checks it (every sound file still there, every song where it should be); if
  anything is off, the set isn't touched. As with the other Session Builder changes: save in Live
  first, only while Live is stopped, and the set as it was is kept in its Backup folder.
- Checked on six of your Sunday sets, in memory only: every one of their 532 sections taken out and put
  back, and added again and taken out, gives back the same set (the same audio on every track at every
  half beat, the same tempo, the same locators).

## 1.15.0

- **Levels** (a new tab in **Session Builder**): pick a prepped song and Ablecon sets its levels the Hope
  Church way, as the set_levels.py script did: the Main's loudest point at −6 dB, measured on the
  instrument tracks that are ON (never Guide or click). Normally one even clip-gain change on every
  instrument clip, ON and OFF; if one track alone causes 3 dB or more of the peak, the others go to
  −6.5 dB together and only the loud parts come down. **Check** only measures; **Set levels** keeps the
  session as it was in its Backup folder. It gives the same answer as the script on 124 of the drive's prepped
  songs; the other 3 are songs where the script went wrong (next point), and 12 more the script couldn't
  measure without ffmpeg.
- One change from the script: a song with only one track ON (or the others silent) gets an even change.
  The script called that track a "loud part" and turned every other instrument clip up by about 230 dB
  (Another In The Fire, Shout To The Lord and Thank You Jesus For The Blood would have been).
- Another: if a track that's ON has a clip far shorter than the stems (Fear Is Not My Future has a
  4-second recording on a Tempo track), Ablecon says which one and changes nothing. The script measured
  only the first few seconds of every song like that.

## 1.14.0

- **Build Sundays** (a new tab in **Session Builder**): paste Cameron's set email and Ablecon builds each
  service in Sessions & Temps (`Sunday MM DD YY`, `Christmas Eve 12 24 26`), as the build_sunday.py
  script did: each song's prepped session found from its MultiTracks link, the songs in order with their
  stems in a group, "fade/go straight into next song" running into the next at its Ending, a STOP
  otherwise, the click carrying on after the last song, the click sounds and a Collect All, and the stems
  copied in. You can change what follows each song before building; notes it can't do ("fade the tracks
  out early") are shown to do by hand. One change from the script: the stems keep their own keys, and
  Ablecon sets the keys from Shepherd. It never builds over a session that's already there.
  It builds exactly what the script built: checked on all four December services.

## 1.13.0

- **Prep songs** (a new tab in **Session Builder**): new MultiTracks downloads on the MultiTracks drive
  are made into song sessions the Hope Church way, as the prep_session.py script did: the stems with the
  band's tracks off, coloured and warped, the Sections track, Click Foundations (eighths at 82 BPM or
  slower, quarters at 85 or faster, 6/8 by dotted quarters) until the Ending, the tempo map and the click
  sounds, then a **Collect All** (every sound file the session uses is copied into the song's own
  Samples/Imported, so nothing points outside the song's folder). Ablecon shows what it will make and what to check, suggests the name
  (`Song-Key-4:4-74.als`, "Take Tempo" when the tempo changes), and saves it next to MultiTrack.als, never
  over a session. Songs the script couldn't do (other meters, .m4a stems) are flagged for a manual look.
  It builds exactly what the script built: checked on every MultiTracks song on the drive.
- **A song session opened in Live** (one song on its own, with section locators like Count Off, Verse 1,
  Chorus … Ending and no STOP) is now one song with those sections in Ablecon. Before, Ablecon read every
  section as a song running into the next, so playback jumped to a cued "Chorus" at a section's end.

## 1.12.0

- **Session Builder does more.** Besides **Separate**:
  - **Join** (at a STOP): the STOP goes and the next song starts where the song before's music ends
    (its Sections, click and guide all finished), so its stems ring on into it, the way multitrack sets
    come.
  - **−1 bar / +1 bar** (at a STOP): less or more silence before the next song.
  - **↑ / ↓** on a song: move it one place earlier or later in the set.
  - **Remove** on a song: take it out of the set; the songs after it move up.
  Everything that belongs to a song (stems, Sections, click, guide, locators and its tempo) goes with it.
  A song that runs straight into another has to be separated before it can be moved or removed. As with
  Separate: save the set in Live first; Ablecon keeps the set as it was in its Backup folder, and Live
  opens the changed set by itself.

## 1.11.0

- **Session Builder** (above the setlist, next to **Edit**): the songs in the Live set in order, showing
  where each one stops and where two run straight into each other. **Separate** puts a STOP between two
  songs that run together: the second song and everything after it (stems, Sections, click, guide,
  locators and the tempo) move later in the set, after the first song's stems have finished, with a
  short gap. Save the set in Live first (⌘S). Ablecon changes the saved set, keeps the set as it was in
  its Backup folder, and Live opens it again by itself. Only while Live is stopped, and only when the
  saved set is exactly what's open in Live.

## 1.10.0

- **Keys from Shepherd.** Paste Shepherd's connected-app key in **Settings → Keys from Shepherd**.
  Ablecon then finds the service plan with your Live set's songs and sets each song to the key Shepherd
  has for that service. It only does this while Live is stopped, and the songs show a **Shepherd** tag.
  A key you change afterwards stays until Shepherd's key for that song changes. The key is kept only on
  that Mac. Ablecon checks Shepherd every minute; **Check Shepherd For Keys** (next to **Edit** above the setlist)
  checks right away.
- The **▶** button on each song in the setlist is gone. Tap a song to get it ready, then **Play**.
- **⌘,** opens Settings (in the Mac app, also **Ablecon → Settings…**).
- The **Next section** button is gone from the Sections area. Next section still works from the Stream
  Deck's **NEXT ▸** key, and the section it's waiting for is still highlighted on the page.

## 1.9.1

- **Key heard in the stems:** a song you transposed in Live yourself (the clips' Transpose) is now heard
  in the key it plays in. Stems recorded in A and brought down 3 in Live are F#, so a locator saying F#
  no longer shows as a conflict. When Ablecon has its own key change for the song, the key still counts
  from the recorded one, because Ablecon sets the clips' Transpose itself.
- A locator that names the key a song plays in after Ablecon's key change (Angels: recorded in A,
  −3 in Ablecon, locator F#) now agrees with the stems instead of showing a conflict.

## 1.9.0

- **Stream Deck:** after this update, Ablecon puts the **OH CRAP!** button on your Ablecon page in
  Companion by itself (the bottom-right key, which was empty), on any Mac where Ablecon and Companion
  both run, such as the tracks computer. It only uses that key if nothing is on it, does nothing if
  there's already an OH CRAP! button, does it only once (remove it and it stays removed), and never
  while Live is playing.

## 1.8.0

- **Oh CRAP!** (a panic button, red, under Play and Stop). Pressed while a song plays: the song's
  stems fade out over 2 bars (click and guide keep going), Live stops, and the next section is ready;
  the button turns green and says where it will resume. Pressed again: that section plays straight
  away and the stems fade back in over 2 bars to the levels they had. Pressed during the fade-out: it
  fades straight back up and the song keeps playing. If Live is started another way while the song is
  faded out, the levels come back by themselves.
- **Stream Deck:** a ready-made **OH CRAP!** button in the Ablecon presets (red; yellow while fading;
  green "RESUME" with the section), from Stream Deck module 1.3.0.

## 1.7.0

- **Faders.** In the Tracks panel, a new **Levels** view (next to **Mute / Solo** and **Outputs**) gives
  every channel a fader: each track, each song's group (in its header) and the master (at the top).
  Dragging moves the fader in Live straight away, also while playing, and the level (as Live shows
  it, e.g. -9.92) follows as you drag. A level away from 0 turns orange. **Option-click** a fader, or
  double-click its level, to put it back to 0 dB. Faders moved in Live show up on every device.
- Needs the new Remote Script (1.7.0): choose **File → Install Remote Script in Ableton Live…**, then
  restart Live. Ablecon reminds you if Live still has the old one; everything else keeps working until
  then.

## 1.6.0

- **Ablecon hears each song's key in its stems.** If the key in a locator name is wrong (or missing),
  Ablecon shows the key the stems are actually in. The key turns orange, and **Now Playing** adds
  "locator says G", so you can fix the locator. Key changes count from the key heard.
- When the stems don't make the key clear, Ablecon keeps your locator's key.
- It listens to the harmony stems (bass, guitars, piano, keys, pads, strings; not drums, loops,
  click, guide or vocals), only while Live is stopped, and remembers what it heard, so a set is only
  listened to once (again if a stem file is replaced). About 15 seconds for a five-song set.

## 1.5.1

- The Mac app no longer has a separate grey title bar: the window's red, yellow and green buttons sit in
  Ablecon's own top bar, which is also a little thinner. Drag the top bar to move the window, as before.
  Phones and browsers are unchanged.
- Fix: with no next section (for example while Live isn't connected), the Next section button showed
  the word "null".

## 1.5.0

- **Stream Deck buttons set themselves up.** When Ablecon sets up a new Companion connection, it also
  adds the button page from Jeremy's Mac as a page called **Ablecon**: songs 1–10, Play, Stop, Next
  song and Next section on a 15-key Stream Deck. On a new Companion it becomes page 1; otherwise it's a
  new page at the end, and no page of yours is replaced. A Companion that already has Ablecon keeps its
  own buttons; there, **File → Set Up Stream Deck (Companion)** offers to add the page.
- The page is also in the project as `companion-module/ablecon-buttons.companionconfig`, for importing
  by hand into a Companion on another computer.

## 1.4.0

- **Track outputs.** In the Tracks panel, switch **Mute / Solo** to **Outputs**: each track gets a
  picker for where its sound goes (Out 1–8 and pairs on your audio interface, Main, its group, or Sends
  Only), and the **Master** gets one at the top. Changes are heard straight away. A track moved away from
  its normal place shows in orange.
- **Output presets.** Set things up (for example Click → Out 1, Guide → Out 2, Master → Out 3/4, Bass →
  Out 5), type a name and press **Save current**; later pick it and press **Apply**. Presets go by track
  name, so "Bass → Out 5" moves the Bass in every song, and they work in every Live set.
- Needs the new Remote Script (1.6.0): choose **File → Install Remote Script in Ableton Live…**, then
  restart Live. Ablecon reminds you if Live still has the old one; everything else keeps working until
  then.

## 1.3.1

- Fix: on a Mac where Ablecon was downloaded from GitHub, macOS said **"Ablecon" is damaged and
  can't be opened**. Ablecon wasn't damaged: its built-in signature was incomplete, which macOS
  treats that way. The app is now signed properly, so the first time you open it macOS only asks once:
  go to **System Settings → Privacy & Security** and click **Open Anyway**.

## 1.3.0

- Ablecon sets up its Stream Deck module in Bitfocus Companion (5.1 or newer) on the same Mac by
  itself: it imports the module, adds the `ablecon` connection, and keeps both there. When a new
  Ablecon starts for the first time, it brings Companion's module up to its version too. Your buttons
  and the connection's address stay as they are, and nothing changes while Live is playing.
- **File → Set Up Stream Deck (Companion)** does it right away and says what it did.

## 1.2.1

- Each release now includes the Stream Deck module for Bitfocus Companion
  (`hopechurch-ablecon-1.2.0.tgz`). To install or update it, choose **Modules → Import module
  package** in Companion; your buttons stay as they are.
- The module is now MIT licensed, which is what lets Companion install it from that one file.
- Fix: Ablecon now only listens to Ableton Live's Remote Script. Before, a stray message from another
  program on the Mac could briefly show the wrong playhead position.

## 1.2.0

- Ablecon updates itself. It checks for a new version when it opens and every 6 hours, and offers to
  install it (**Update Now**). It downloads the right installer for the Mac, checks it, then quits and
  reopens as the new version. It never installs while Live is playing.
- **Ablecon → Check for Updates…** checks by hand; **Ablecon → Show Previous Version in Finder** shows the
  version before the last update, kept so you can go back.
- The page's Settings says when a newer Ablecon is available.
- After an update that comes with a newer Remote Script, Ablecon offers to install it.

## 1.1.0

- Versions now follow semantic versioning, listed here.
- The version of Ablecon (and of the Remote Script running in Live) is shown at the bottom of Settings,
  so you can check which version each computer has. It's also in **Ablecon → About Ablecon**.

## 1.0.0

Every installer built before versions were kept was called 1.0.0. The last of them had:

- Songs and sections from locators (plain names with STOP markers, or `*Song` style) and the Sections
  track; one setlist per Live set.
- Play, Stop, Next song, cueing and Up next; songs stop only at STOP markers and otherwise play
  straight into the next one.
- Tempo and key per song, read from the markers; tempo shown next to the key.
- Next section on a bar line, section loops.
- Tracks panel with mute and solo, folded by group.
- Six looks (Ableton is the default) and a phone layout.
- Stream Deck module for Bitfocus Companion.
- A waveform of the whole song (all stems) with coloured sections in the now panel.
