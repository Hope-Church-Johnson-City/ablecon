"""Tests for the Remote Script code that runs without Live.

    python3 -m unittest discover -s remote_script/tests
"""
import json
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "fake_live"))

from Ablecon import handlers  # noqa: E402
from Ablecon.osc import decode_message, encode_message  # noqa: E402
from Ablecon.protocol import CHUNK_CHARS, Dispatcher  # noqa: E402
from fake_song import Clip, CuePoint, Song, Track, demo_song, plain_song  # noqa: E402


def request(dispatcher, method, args=None, request_id=1):
    data = encode_message("/ablecon/req", [request_id, method, json.dumps(args or {})])
    datagrams = dispatcher.handle_datagram(data)
    chunks = {}
    total = None
    for d in datagrams:
        address, (rid, part, parts, chunk) = decode_message(d)
        assert address == "/ablecon/res" and rid == request_id
        chunks[part] = chunk
        total = parts
    assert len(chunks) == total
    return json.loads("".join(chunks[i] for i in range(total)))


class OscTests(unittest.TestCase):
    def test_round_trip(self):
        msg = encode_message("/a/b", [1, -2, 0.5, "héllo", True, False, ""])
        self.assertEqual(len(msg) % 4, 0)
        address, args = decode_message(msg)
        self.assertEqual(address, "/a/b")
        self.assertEqual(args, [1, -2, 0.5, "héllo", True, False, ""])

    def test_known_bytes(self):
        # "/x" padded to 4, ",i" padded to 4, then big-endian int 1.
        self.assertEqual(encode_message("/x", [1]), b"/x\x00\x00,i\x00\x00\x00\x00\x00\x01")

    def test_malformed(self):
        with self.assertRaises(ValueError):
            decode_message(b"/x\x00\x00,i\x00\x00\x00")
        with self.assertRaises(ValueError):
            decode_message(b"nope\x00\x00\x00\x00")


class DispatcherTests(unittest.TestCase):
    def setUp(self):
        self.song = demo_song()
        self.d = Dispatcher(self.song, "12.1.0")

    def test_ping(self):
        res = request(self.d, "ping")
        self.assertTrue(res["ok"])
        self.assertEqual(res["result"]["live"], "12.1.0")

    def test_unknown_method_and_bad_args(self):
        self.assertFalse(request(self.d, "explode")["ok"])
        self.assertIn("beats", request(self.d, "jump", {})["error"])

    def test_cues(self):
        res = request(self.d, "cues")["result"]
        self.assertEqual(res["cues"][1], {"name": "*Morning Light", "time": 8.0})
        self.assertEqual(res["songLength"], 408.0)

    def test_transport(self):
        request(self.d, "jump", {"beats": 200})
        request(self.d, "tempo", {"bpm": 72})
        self.assertEqual(self.song.current_song_time, 200)
        self.assertEqual(self.song.tempo, 72)
        request(self.d, "play")
        self.assertTrue(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 200, "jump while stopped moved the start marker")
        request(self.d, "stop")
        self.assertFalse(self.song.is_playing)
        self.assertFalse(request(self.d, "tempo", {"bpm": 5})["ok"])

    def test_play_from_uses_the_start_marker(self):
        self.song.current_song_time = 37.0
        self.song.stop_playing()
        res = request(self.d, "play_from", {"beats": 312})["result"]
        self.assertEqual(res, {"method": "start_marker"})
        self.assertTrue(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 312)
        res = request(self.d, "play_from", {"beats": 200})["result"]
        self.assertEqual(res, {"method": "jump"}, "already playing: just jump")
        self.assertEqual(self.song.current_song_time, 200)

    def test_play_from_without_start_time_jumps_once_playing(self):
        self.song.has_start_time = False
        self.song.is_playing = True
        self.song.current_song_time = 37.0
        self.song.stop_playing()  # Live would continue from 37
        res = request(self.d, "play_from", {"beats": 312})["result"]
        self.assertEqual(res, {"method": "jump_after_start"})
        self.assertEqual(self.song.current_song_time, 37, "Live starts where it stopped...")
        handlers.apply_pending_jump(self.song)  # ...and the next tick jumps
        self.assertEqual(self.song.current_song_time, 312)
        handlers.apply_pending_jump(self.song)
        self.assertEqual(self.song.current_song_time, 312, "only once")

    def test_jump_while_stopped_reports_start_marker(self):
        self.assertEqual(request(self.d, "jump", {"beats": 8})["result"], {"startMarker": True})
        self.song.has_start_time = False
        self.assertEqual(request(self.d, "jump", {"beats": 8})["result"], {"startMarker": False})

    def test_tempo_override_and_restore(self):
        song = plain_song()
        d = Dispatcher(song)
        song.current_song_time = 150  # River Wide: automation says 128
        self.assertEqual(request(d, "state")["result"]["tempo"], 128)
        self.assertFalse(request(d, "state")["result"]["automationOverridden"])
        request(d, "tempo", {"bpm": 90})
        self.assertEqual(song.tempo, 90)
        self.assertTrue(request(d, "state")["result"]["automationOverridden"])
        song.current_song_time = 300  # the override holds everywhere, as in Live
        self.assertEqual(song.tempo, 90)
        self.assertEqual(request(d, "restore_tempo")["result"], {"reenabled": True})
        self.assertEqual(song.tempo, 68, "automation is back")
        self.assertEqual(request(d, "restore_tempo")["result"], {"reenabled": False}, "nothing to do")

    def test_scheduled_jump_lands_on_time(self):
        song = demo_song()  # 120 BPM: 2 beats per second
        d = Dispatcher(song)
        song.is_playing = True
        song.current_song_time = 17.0
        self.assertEqual(request(d, "jump_at", {"at": 24, "to": 48})["result"], {"method": "scheduled"})
        tick = 0.1  # 0.2 beats per tick at 120 BPM
        jumped_at = None
        while song.current_song_time < 40:
            before = song.current_song_time
            if handlers.run_scheduled_jump(song, tick):
                jumped_at = before
                break
            song.current_song_time += 0.2
        self.assertIsNotNone(jumped_at)
        self.assertLess(jumped_at, 24, "jumps on the last tick before the bar line, never late")
        self.assertGreaterEqual(jumped_at, 24 - 0.2 - 1e-9, "but no more than one tick early")
        # The target is offset by the same amount, so it lands exactly on time.
        self.assertAlmostEqual(song.current_song_time, 48 - (24 - jumped_at))
        self.assertFalse(handlers.run_scheduled_jump(song, tick), "only once")

    def test_scheduled_jump_with_live_like_jitter(self):
        # Ticks as measured in Live 12 at 128 BPM: about 0.1 s apart, uneven.
        song = demo_song()
        song.tempo = 128.0
        d = Dispatcher(song)
        song.is_playing = True
        song.current_song_time = 14.072
        request(d, "jump_at", {"at": 16, "to": 40})
        for step in (0.238, 0.217, 0.195, 0.238, 0.195, 0.238, 0.217, 0.195, 0.238):
            if handlers.run_scheduled_jump(song, 0.1):
                break
            song.current_song_time += step
        self.assertLess(song.current_song_time, 40, "jumped into the lead-in, before Verse 1's downbeat")
        self.assertGreater(song.current_song_time, 39.7)

    def test_scheduled_jump_cancels(self):
        song = demo_song()
        d = Dispatcher(song)
        song.is_playing = True
        song.current_song_time = 17.0
        request(d, "jump_at", {"at": 24, "to": 48})
        song.current_song_time = 8.0  # the user moved the playhead back
        self.assertFalse(handlers.run_scheduled_jump(song, 0.1))
        song.current_song_time = 23.99
        self.assertFalse(handlers.run_scheduled_jump(song, 0.1), "cancelled, so nothing happens later")
        request(d, "jump_at", {"at": 32, "to": 48})
        self.assertEqual(request(d, "cancel_jump")["result"], {"cancelled": True})
        request(d, "jump_at", {"at": 32, "to": 48})
        song.is_playing = False
        self.assertFalse(handlers.run_scheduled_jump(song, 0.1), "stopping cancels it")

    def test_jump_at_while_stopped_moves_now(self):
        song = demo_song()
        d = Dispatcher(song)
        self.assertEqual(request(d, "jump_at", {"at": 24, "to": 48})["result"], {"method": "now"})
        self.assertEqual(song.current_song_time, 48)
        song.is_playing = True
        self.assertIn("already", request(d, "jump_at", {"at": 10, "to": 60})["error"])

    def test_loop(self):
        request(self.d, "loop", {"start": 48, "length": 32, "enabled": True})
        self.assertEqual((self.song.loop, self.song.loop_start, self.song.loop_length),
                         (True, 48, 32))
        request(self.d, "loop", {"enabled": False})
        self.assertFalse(self.song.loop)

    def test_tracks_lists_only_clips_in_range(self):
        res = request(self.d, "tracks", {"start": 200, "end": 312})["result"]["tracks"]
        names = [t["name"] for t in res]
        self.assertEqual(names[:3], ["Click [nokey]", "Guide [nokey]", "Stems"])
        keys = res[3]
        self.assertEqual(keys["parents"], ["Stems"])
        self.assertEqual([c["name"] for c in keys["clips"]], ["Keys RW"])
        self.assertEqual(keys["clips"][0]["index"], 1)
        pad = res[4]
        self.assertFalse(pad["clips"][0]["warping"])
        synth = res[5]
        self.assertTrue(synth["isMidi"])
        self.assertEqual(synth["clips"], [])
        self.assertEqual(synth["pitchDevices"][0]["params"][1]["name"], "Pitch")
        self.assertTrue(res[2]["isGroup"])

    def test_audio_clips_report_their_files_and_warp_markers(self):
        res = request(self.d, "audio_clips", {"start": 200, "end": 312})["result"]["tracks"]
        names = [t["name"] for t in res]
        # Audio clips only: no group, no MIDI track, nothing outside the range.
        self.assertEqual(names, ["Click [nokey]", "Guide [nokey]", "Keys", "Pad"])
        keys = res[2]
        self.assertEqual(keys["parents"], ["Stems"])
        self.assertFalse(keys["muted"])
        clip = keys["clips"][0]
        self.assertEqual(clip["name"], "Keys RW")
        self.assertEqual(clip["file"], "/Audio/Keys RW.wav")
        self.assertEqual((clip["start"], clip["end"], clip["startMarker"]), (200.0, 312.0, 0.0))
        self.assertTrue(clip["warping"])
        self.assertEqual(clip["warpMarkers"], [{"beat": 0.0, "seconds": 0.0}, {"beat": 112.0, "seconds": 56.0}])
        self.assertFalse(res[3]["clips"][0]["warping"])

    def test_audio_clips_report_mutes(self):
        self.song.tracks[3].mute = True
        self.song.tracks[4]._clips[1].muted = True
        res = request(self.d, "audio_clips", {"start": 200, "end": 312})["result"]["tracks"]
        self.assertTrue(res[2]["muted"])
        self.assertTrue(res[3]["clips"][0]["muted"])

    def test_apply_ops(self):
        ops = [
            {"kind": "clip", "track": 3, "trackName": "Keys", "clip": 1, "start": 200, "pitch": 2},
            {"kind": "param", "track": 5, "trackName": "Synth", "device": 0, "param": 1, "value": 2},
            {"kind": "clip", "track": 3, "trackName": "Renamed", "clip": 1, "pitch": 2},
            {"kind": "clip", "track": 5, "clip": 0, "pitch": 2},
        ]
        results = request(self.d, "apply", {"ops": ops})["result"]["results"]
        self.assertEqual([r["ok"] for r in results], [True, True, False, False])
        self.assertEqual(self.song.tracks[3].arrangement_clips[1].pitch_coarse, 2)
        self.assertEqual(self.song.tracks[5].devices[0].parameters[1].value, 2)
        self.assertEqual(self.song.tracks[3].arrangement_clips[0].pitch_coarse, 0)

    def test_apply_renames_a_marker(self):
        before = handlers.cue_signature(self.song)
        ops = [{"kind": "marker", "time": 8, "name": "*Morning Light (G)", "to": "*Morning Light (A)"},
               {"kind": "marker", "time": 8, "name": "*Morning Light (G)", "to": "x"},
               {"kind": "marker", "time": 8, "name": "*Morning Light (A)", "to": " "},
               {"kind": "marker", "name": "x", "to": "y"}]
        self.song.cue_points[1].name = "*Morning Light (G)"
        results = request(self.d, "apply", {"ops": ops})["result"]["results"]
        self.assertEqual([r["ok"] for r in results], [True, False, False, False])
        self.assertEqual(self.song.cue_points[1].name, "*Morning Light (A)")
        self.assertNotEqual(handlers.cue_signature(self.song), before)  # Ablecon is told

    def test_mixer_and_mute(self):
        tracks = request(self.d, "mixer")["result"]["tracks"]
        self.assertEqual(len(tracks), 6)
        self.assertEqual(tracks[3], {"index": 3, "name": "Keys", "parents": ["Stems"], "isGroup": False,
                                     "muted": False, "soloed": False, "mutedViaSolo": False,
                                     "output": {"type": "Stems", "channel": ""},
                                     "volume": {"value": 0.85, "text": "0.0 dB"}})
        before = handlers.mixer_signature(self.song)
        res = request(self.d, "mute", {"track": 3, "trackName": "Keys", "muted": True})
        self.assertEqual(res["result"], {"muted": True})
        self.assertTrue(self.song.tracks[3].mute)
        self.assertNotEqual(handlers.mixer_signature(self.song), before)
        request(self.d, "mute", {"track": 3, "trackName": "Keys", "muted": False})
        self.assertFalse(self.song.tracks[3].mute)
        self.assertIn("renamed", request(self.d, "mute", {"track": 3, "trackName": "Pad", "muted": True})["error"])
        self.assertIn("muted", request(self.d, "mute", {"track": 3})["error"])
        self.assertFalse(request(self.d, "mute", {"track": 99, "muted": True})["ok"])

    def test_set_volume_moves_a_fader_and_the_master(self):
        before = handlers.mixer_signature(self.song)
        res = request(self.d, "set_volume", {"track": 3, "trackName": "Keys", "value": 0.7})
        self.assertEqual(res["result"]["volume"]["value"], 0.7)
        self.assertEqual(self.song.tracks[3].mixer_device.volume.value, 0.7)
        self.assertNotEqual(handlers.mixer_signature(self.song), before, "Ablecon hears about it")
        res = request(self.d, "set_volume", {"track": 3, "trackName": "Keys", "value": 1.4})
        self.assertEqual(res["result"]["volume"]["value"], 1.0, "kept inside Live's range (+6 dB)")
        request(self.d, "set_volume", {"track": 3, "trackName": "Keys", "value": -1})
        self.assertEqual(self.song.tracks[3].mixer_device.volume.value, 0.0)
        res = request(self.d, "set_volume", {"track": -1, "value": 0.6})
        self.assertEqual(self.song.master_track.mixer_device.volume.value, 0.6)
        self.assertEqual(request(self.d, "mixer")["result"]["master"]["volume"]["value"], 0.6)
        self.assertIn("renamed", request(self.d, "set_volume", {"track": 3, "trackName": "Pad", "value": 0.5})["error"])
        self.assertIn("value", request(self.d, "set_volume", {"track": 3, "trackName": "Keys"})["error"])

    def test_fake_faders_read_like_live_12(self):
        # The readings Live 12 gave on Jeremy's set, so the fake shows the same text.
        param = self.song.tracks[3].mixer_device.volume
        for value, text in [(1.0, "6.0 dB"), (0.85, "0.0 dB"), (0.7, "-6.0 dB"), (0.5, "-14.0 dB"), (0.0, "-inf dB"),
                            (0.6019, "-9.924 dB"), (0.851, "0.04 dB")]:
            self.assertEqual(param.str_for_value(value), text)

    def test_mixer_reports_outputs(self):
        res = request(self.d, "mixer")["result"]
        self.assertEqual(res["tracks"][0]["output"], {"type": "Main", "channel": ""})  # Click (Live 12: "Main")
        self.assertEqual(res["master"], {"output": {"type": "Ext. Out", "channel": "1/2"},
                                         "volume": {"value": 0.85, "text": "0.0 dB"}})

    def test_outputs_lists_the_interface_outputs_and_each_tracks_choices(self):
        res = request(self.d, "outputs")["result"]
        self.assertEqual(res["external"], "Ext. Out")
        self.assertEqual(res["channels"], ["1/2", "3/4", "5/6", "7/8", "1", "2", "3", "4", "5", "6", "7", "8"])
        keys = res["tracks"][3]["types"]  # Keys, in the Stems group
        self.assertEqual(keys[:3], ["Ext. Out", "Main", "Stems"])
        self.assertEqual(keys[-1], "Sends Only")
        self.assertIn("Pad", keys, "Live also offers other tracks")
        self.assertNotIn("Keys", keys)
        self.assertIn("Ext. Out", res["tracks"][5]["types"], "a MIDI track with an instrument has audio out")
        # Reading the choices changes nothing.
        self.assertEqual(self.song.tracks[3].output_routing_type.display_name, "Stems")

    def test_set_output_routes_a_track_to_an_interface_output_and_back(self):
        before = handlers.mixer_signature(self.song)
        res = request(self.d, "set_output", {"track": 3, "trackName": "Keys", "type": "Ext. Out", "channel": "5"})
        self.assertEqual(res["result"], {"output": {"type": "Ext. Out", "channel": "5"}})
        self.assertEqual(self.song.tracks[3].output_routing_channel.display_name, "5")
        self.assertNotEqual(handlers.mixer_signature(self.song), before, "Ablecon hears about the change")
        res = request(self.d, "set_output", {"track": 3, "trackName": "Keys", "type": "Ext. Out", "channel": "3/4"})
        self.assertEqual(res["result"]["output"], {"type": "Ext. Out", "channel": "3/4"})
        res = request(self.d, "set_output", {"track": 3, "trackName": "Keys", "type": "Stems"})
        self.assertEqual(res["result"]["output"], {"type": "Stems", "channel": ""})

    def test_outputs_of_a_midi_track_without_instrument_are_midi_ports(self):
        d = Dispatcher(plain_song(), "12.4.16")
        sections = request(d, "outputs")["result"]["tracks"][0]  # the Sections MIDI track
        self.assertEqual(sections["types"], ["IAC Driver (Bus 1)", "No Output"])
        self.assertEqual(request(d, "mixer")["result"]["tracks"][0]["output"], {"type": "No Output", "channel": ""})

    def test_set_output_on_the_master(self):
        res = request(self.d, "set_output", {"track": -1, "type": "Ext. Out", "channel": "3/4"})
        self.assertEqual(res["result"]["output"], {"type": "Ext. Out", "channel": "3/4"})
        self.assertEqual(self.song.master_track.output_routing_channel.display_name, "3/4")

    def test_set_output_refuses_unknown_outputs_and_moved_tracks(self):
        self.assertIn("isn't available", request(self.d, "set_output", {"track": 3, "type": "Dante 9"})["error"])
        self.assertIn("isn't available", request(self.d, "set_output",
                                                  {"track": 3, "type": "Ext. Out", "channel": "9"})["error"])
        self.assertIn("renamed", request(self.d, "set_output",
                                         {"track": 3, "trackName": "Pad", "type": "Main"})["error"])
        self.assertIn("type", request(self.d, "set_output", {"track": 3})["error"])
        self.assertEqual(self.song.tracks[3].output_routing_type.display_name, "Stems", "nothing changed")

    def test_signature_follows_sections_clips(self):
        song = plain_song()
        before = handlers.cue_signature(song)
        song.tracks[0].arrangement_clips[1].name = "Intro 2"
        self.assertNotEqual(handlers.cue_signature(song), before)
        before = handlers.cue_signature(song)
        song.tracks[1].arrangement_clips[0].name = "renamed click"  # not the Sections track
        self.assertEqual(handlers.cue_signature(song), before)

    def test_plain_set_reports_sections_clips(self):
        d = Dispatcher(plain_song())
        tracks = request(d, "tracks", {"start": 0, "end": 1000})["result"]["tracks"]
        sections = tracks[0]
        self.assertEqual(sections["name"], "Sections")
        self.assertEqual([c["name"] for c in sections["clips"]][:3], ["Count Off", "Intro", "Verse 1"])

    def test_solo_and_clear(self):
        before = handlers.mixer_signature(self.song)
        res = request(self.d, "solo", {"track": 3, "trackName": "Keys", "soloed": True})
        self.assertEqual(res["result"], {"soloed": True})
        self.assertNotEqual(handlers.mixer_signature(self.song), before)
        tracks = {t["name"]: t for t in request(self.d, "mixer")["result"]["tracks"]}
        self.assertTrue(tracks["Keys"]["soloed"])
        self.assertTrue(tracks["Pad"]["mutedViaSolo"])
        self.assertFalse(tracks["Stems"]["mutedViaSolo"], "the group holding the soloed track stays audible")
        request(self.d, "solo", {"track": 5, "trackName": "Synth", "soloed": True})
        self.assertEqual(request(self.d, "clear_solos")["result"], {"cleared": 2})
        self.assertFalse(any(t.solo for t in self.song.tracks))
        self.assertIn("renamed", request(self.d, "solo", {"track": 3, "trackName": "Pad", "soloed": True})["error"])

    def test_large_reply_is_chunked(self):
        cues = [CuePoint("Section %d with a fairly long name" % i, i) for i in range(600)]
        d = Dispatcher(Song(cues, [Track("A", clips=[Clip("x", 0, 4)])]))
        data = encode_message("/ablecon/req", [7, "cues", "{}"])
        datagrams = d.handle_datagram(data)
        self.assertGreater(len(datagrams), 1)
        for dg in datagrams:
            self.assertLess(len(dg), 9216)
        res = request(d, "cues", request_id=7)
        self.assertEqual(len(res["result"]["cues"]), 600)
        self.assertGreater(len(json.dumps(res)), CHUNK_CHARS)

    def test_ignores_garbage(self):
        self.assertEqual(self.d.handle_datagram(b"garbage"), [])
        self.assertEqual(self.d.handle_datagram(encode_message("/other", [1])), [])


if __name__ == "__main__":
    unittest.main()
