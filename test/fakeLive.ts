// An in-process stand-in for the Remote Script: a UDP server that speaks the
// Ablecon protocol and keeps a tiny model of a Live set.

import dgram from 'node:dgram';
import { argValues, decodeMessage, encodeMessage, float, int, str } from '../src/osc.ts';
import type { Cue, KeyOp, TrackInfo } from '../src/types.ts';
import { EXPECTED_SCRIPT_VERSION } from '../src/controller.ts';

export interface FakeSet {
  cues: Cue[];
  songLength: number;
  tempo: number;
  playing: boolean;
  beats: number;
  loop: { enabled: boolean; start: number; length: number };
  tracks: TrackInfo[]; // clips listed with their full extent; filtered per request
}

export class FakeLive {
  set: FakeSet;
  calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  chunkSize = 6000;
  muted = new Set<number>(); // track indexes muted in the fake mixer
  scriptVersion = EXPECTED_SCRIPT_VERSION;
  soloed = new Set<number>();
  // Output routing ("Audio To"), like Live: an 8-output interface (Dante 8x8) as Ext. Out, whose
  // channels are listed as stereo pairs then single outputs. Tracks start on Master (or their
  // group); the master track always goes to Ext. Out. Index -1 is the master.
  static readonly EXT = 'Ext. Out';
  static readonly CHANNELS = ['1/2', '3/4', '5/6', '7/8', '1', '2', '3', '4', '5', '6', '7', '8'];
  // As Live 12 reports it: the master is "Main", a group's output is named after the group, other
  // tracks are offered too (to record one into another), and only Ext. Out has channel names.
  outputs = new Map<number, { type: string; channel: string }>([[-1, { type: FakeLive.EXT, channel: '1/2' }]]);
  // Volume faders, as Live has them: 0..1, 0.85 is 0 dB. Index -1 is the master. The dB text follows
  // what Live 12 showed on Jeremy's set: 1.0 +6.0, 0.85 0.0, 0.7 -6.0, 0.5 -14.0, 0 -inf.
  volumes = new Map<number, number>();
  volumeOf(index: number): { value: number; text: string } {
    const value = this.volumes.get(index) ?? 0.85;
    const db = value <= 0.0001 ? null : value >= 0.4 ? (value - 0.85) * 40 : -18 + 40 * Math.log10(value / 0.4);
    // Like Live: up to three decimals, at least one ("-9.919 dB", "0.041 dB", "-6.0 dB").
    let text = db === null ? '-inf' : db.toFixed(3).replace(/0+$/, '').replace(/\.$/, '.0');
    if (text === '-0.0') text = '0.0';
    return { value, text: `${text} dB` };
  }
  outputOf(index: number): { type: string; channel: string } {
    const t = this.set.tracks[index];
    return this.outputs.get(index) ?? { type: index >= 0 && t?.parents.length ? t.parents[0] : 'Main', channel: '' };
  }
  private outputTypes(index: number): string[] {
    if (index === -1) return [FakeLive.EXT];
    const t = this.set.tracks[index];
    const others = this.set.tracks.filter((x) => x.index !== index && !x.isGroup).map((x) => x.name);
    return [FakeLive.EXT, 'Main', ...(t?.parents.length ? [t.parents[0]] : []), ...others, 'Sends Only'];
  }
  // Like Live: "play" starts at the start marker and "continue" where playback last
  // stopped. Moving the playhead while stopped changes neither, unless the script
  // can move the start marker (Song.start_time), which Ablecon's script does on jump.
  startMarker = 0;
  stopPosition = 0;
  oldScript = false; // imitate an older Remote Script (no play_from, solo or restore_tempo)
  // Song Tempo automation as [beat, bpm] steps. Like Live, setting the tempo
  // overrides it everywhere until restore_tempo re-enables it.
  tempoMap: Array<[number, number]> = [];
  scheduled: { at: number; to: number } | null = null; // a jump_at waiting for its beat
  overridden = false;

  private automatedTempo(beats: number): number | null {
    let bpm: number | null = null;
    for (const [beat, value] of this.tempoMap) if (beat <= beats) bpm = value;
    return bpm;
  }

  /** While automation is active, the tempo follows it as the playhead moves. */
  private followAutomation(): void {
    if (this.overridden) return;
    const bpm = this.automatedTempo(this.set.beats);
    if (bpm !== null) this.set.tempo = bpm;
  }
  silent = false; // when true, requests are ignored (simulates Live not running)
  ignore = new Set<string>(); // methods to leave unanswered
  private socket = dgram.createSocket('udp4');
  private client: { address: string; port: number } | null = null;
  port = 0;

  constructor(set: FakeSet) {
    this.set = set;
  }

  async start(): Promise<number> {
    this.socket.on('message', (buf, rinfo) => this.onMessage(buf, rinfo));
    await new Promise<void>((resolve) => this.socket.bind(0, '127.0.0.1', resolve));
    this.port = this.socket.address().port;
    return this.port;
  }

  private closed = false;

  close(): void {
    this.closed = true;
    this.socket.close();
  }

  methods(): string[] {
    return this.calls.map((c) => c.method).filter((m) => m !== 'ping');
  }

  /** Imitate a position report that was on its way when Live stopped (see 'stop'). */
  lateReportAfterStop = false;
  /**
   * How long Live takes to set each clip's Transpose: the fake answers "apply" this many ms per op later,
   * and, like the Remote Script, one request at a time. (Christmas Eve's His Name Shall Be, cut into 282
   * clips by section changes, never got its key: one request for them all was over macOS's 9216-byte UDP
   * limit, and could take Live a while besides. Ablecon now sends key changes in batches.)
   */
  applyMsPerOp = 0;
  private busyUntil = 0;

  private sendPosition(p: { beats: number; playing: boolean; tempo: number; loop: { enabled: boolean; start: number; length: number } }): void {
    if (!this.client || this.closed) return;
    const msg = encodeMessage('/ablecon/pos', [float(p.beats), int(p.playing ? 1 : 0), float(p.tempo), int(p.loop.enabled ? 1 : 0), float(p.loop.start), float(p.loop.length)]);
    setTimeout(() => !this.closed && this.client && this.socket.send(msg, this.client.port, this.client.address), 2);
  }

  /** Send a position update the way the Remote Script does every tick. */
  pushPosition(): void {
    if (!this.client || this.closed) return;
    this.followAutomation();
    // Like the script: jump on the last tick before `at`, offset so the target lands on time.
    const sj = this.scheduled;
    if (sj && this.set.playing && this.set.beats >= sj.at - 0.2) {
      this.set.beats = sj.to - (sj.at - this.set.beats);
      this.scheduled = null;
    }
    const s = this.set;
    const msg = encodeMessage('/ablecon/pos', [float(s.beats), int(s.playing ? 1 : 0), float(s.tempo), int(s.loop.enabled ? 1 : 0), float(s.loop.start), float(s.loop.length)]);
    this.socket.send(msg, this.client.port, this.client.address);
  }

  /** Live reports position changes on its next tick. */
  private autoPush(): void {
    setTimeout(() => this.pushPosition(), 5);
  }

  pushChanged(what: string): void {
    if (!this.client || this.closed) return;
    this.socket.send(encodeMessage('/ablecon/changed', [str(what)]), this.client.port, this.client.address);
  }

  private onMessage(buf: Buffer, rinfo: dgram.RemoteInfo): void {
    if (this.silent) return;
    const msg = decodeMessage(buf);
    if (msg.address !== '/ablecon/req') return;
    this.client = { address: rinfo.address, port: rinfo.port };
    const [id, method, rawArgs] = argValues(msg) as [number, string, string];
    const args = JSON.parse(rawArgs || '{}') as Record<string, unknown>;
    if (this.ignore.has(method)) return;
    this.calls.push({ method, args });
    let body: unknown;
    try {
      body = { ok: true, result: this.handle(method, args) };
    } catch (err) {
      body = { ok: false, error: (err as Error).message };
    }
    const text = JSON.stringify(body);
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += this.chunkSize) chunks.push(text.slice(i, i + this.chunkSize));
    const send = () => {
      if (this.closed) return;
      chunks.forEach((chunk, part) => {
        this.socket.send(encodeMessage('/ablecon/res', [int(id), int(part), int(chunks.length), str(chunk)]), rinfo.port, rinfo.address);
      });
    };
    const cost = method === 'apply' && Array.isArray(args.ops) ? args.ops.length * this.applyMsPerOp : 0;
    if (!cost && this.busyUntil <= Date.now()) {
      send();
      return;
    }
    this.busyUntil = Math.max(Date.now(), this.busyUntil) + cost;
    setTimeout(send, this.busyUntil - Date.now());
  }

  private handle(method: string, args: Record<string, unknown>): unknown {
    const s = this.set;
    switch (method) {
      case 'ping': return { script: 'ablecon', version: this.scriptVersion, live: '12.0.0' };
      case 'state': return { beats: s.beats, playing: s.playing, tempo: s.tempo, loop: s.loop, automationOverridden: this.overridden };
      case 'cues': return { cues: s.cues, songLength: s.songLength };
      case 'play': s.beats = this.startMarker; s.playing = true; this.autoPush(); return true;
      case 'continue': s.beats = this.stopPosition; s.playing = true; this.autoPush(); return true;
      case 'stop': {
        this.scheduled = null;
        const was = { beats: s.beats, playing: s.playing };
        if (s.playing) this.stopPosition = s.beats;
        s.playing = false;
        // Real Live reports the position every tick: a report sent just before the stop can arrive
        // just after it, still saying "playing".
        if (this.lateReportAfterStop && was.playing) this.sendPosition({ ...s, ...was });
        this.autoPush();
        return true;
      }
      case 'jump':
        if (!s.playing && !this.oldScript) this.startMarker = Number(args.beats);
        s.beats = Number(args.beats);
        this.followAutomation();
        this.autoPush();
        return { startMarker: !s.playing && !this.oldScript };
      case 'audio_clips': {
        // Like the Remote Script: audio clips in a beat range, per track (groups have none), with
        // where their audio comes from. The fake's stems were "recorded" at 120 BPM.
        if (this.oldScript) throw new Error("unknown method 'audio_clips'");
        const start = Number(args.start);
        const end = Number(args.end);
        return { tracks: s.tracks.filter((t) => !t.isGroup).map((t) => ({
          index: t.index, name: t.name, parents: t.parents, muted: this.muted.has(t.index),
          clips: t.clips.filter((c) => c.isAudio && c.end > start && c.start < end).map((c) => ({
            name: c.name, start: c.start, end: c.end, file: `/Audio/${c.name}.wav`, warping: !!c.warping,
            startMarker: 0, endMarker: c.end - c.start, looping: false, loopStart: 0, loopEnd: c.end - c.start,
            gain: 0.4, muted: false, warpMarkers: [{ beat: 0, seconds: 0 }, { beat: c.end - c.start, seconds: (c.end - c.start) / 2 }],
          })),
        })).filter((t) => t.clips.length) };
      }
      case 'play_from':
        if (this.oldScript) throw new Error("unknown method 'play_from'");
        if (!s.playing) this.startMarker = Number(args.beats);
        s.beats = Number(args.beats);
        s.playing = true;
        this.autoPush();
        return { method: 'start_marker' };
      case 'tempo':
        s.tempo = Number(args.bpm);
        if (this.tempoMap.length) this.overridden = true;
        return true;
      case 'restore_tempo': {
        if (this.oldScript) throw new Error("unknown method 'restore_tempo'");
        const was = this.overridden;
        this.overridden = false;
        this.followAutomation();
        return { reenabled: was };
      }
      case 'loop':
        if (args.start !== undefined) s.loop = { ...s.loop, start: Number(args.start), length: Number(args.length) };
        s.loop.enabled = Boolean(args.enabled);
        this.autoPush();
        return true;
      case 'tracks': {
        const start = Number(args.start);
        const end = Number(args.end);
        return { tracks: s.tracks.map((t) => ({ ...t, clips: t.clips.filter((c) => c.end > start && c.start < end) })) };
      }
      case 'apply':
        return { results: (args.ops as KeyOp[]).map((op) => this.apply(op)) };
      case 'mixer':
        return { tracks: s.tracks.map((t) => ({
          index: t.index, name: t.name, parents: t.parents, isGroup: t.isGroup,
          muted: this.muted.has(t.index),
          ...(this.oldScript ? {} : { soloed: this.soloed.has(t.index) }),
          mutedViaSolo: this.soloed.size > 0 && !this.soloed.has(t.index),
          ...(this.oldScript ? {} : { output: this.outputOf(t.index), volume: this.volumeOf(t.index) }),
        })), ...(this.oldScript ? {} : { master: { output: this.outputOf(-1), volume: this.volumeOf(-1) } }) };
      case 'set_volume': {
        if (this.oldScript) throw new Error("unknown method 'set_volume'");
        const index = Number(args.track);
        if (index !== -1) {
          const t = s.tracks[index];
          if (!t || (args.trackName !== undefined && t.name !== args.trackName)) throw new Error('track was renamed or moved');
        }
        if (typeof args.value !== 'number') throw new Error("missing argument 'value'");
        this.volumes.set(index, Math.max(0, Math.min(1, args.value)));
        return { volume: this.volumeOf(index) };
      }
      case 'outputs':
        if (this.oldScript) throw new Error("unknown method 'outputs'");
        return { external: FakeLive.EXT, channels: FakeLive.CHANNELS, tracks: s.tracks.map((t) => ({ index: t.index, types: this.outputTypes(t.index) })) };
      case 'set_output': {
        if (this.oldScript) throw new Error("unknown method 'set_output'");
        const index = Number(args.track);
        if (index !== -1) {
          const t = s.tracks[index];
          if (!t || (args.trackName !== undefined && t.name !== args.trackName)) throw new Error('track was renamed or moved');
        }
        const type = String(args.type ?? '');
        if (!this.outputTypes(index).includes(type)) throw new Error(`output '${type}' isn't available in Live`);
        const channels = type === FakeLive.EXT ? FakeLive.CHANNELS : [''];
        const before = this.outputOf(index);
        let channel = before.type === type ? before.channel : channels[0];
        if (typeof args.channel === 'string' && args.channel) {
          if (!channels.includes(args.channel)) throw new Error(`output channel '${args.channel}' isn't available in Live`);
          channel = args.channel;
        }
        this.outputs.set(index, { type, channel });
        return { output: { type, channel } };
      }
      case 'solo': {
        if (this.oldScript) throw new Error("unknown method 'solo'");
        const t = s.tracks[Number(args.track)];
        if (!t || t.name !== args.trackName) throw new Error('track was renamed or moved');
        if (args.soloed) this.soloed.add(t.index);
        else this.soloed.delete(t.index);
        return { soloed: Boolean(args.soloed) };
      }
      case 'clear_solos': {
        if (this.oldScript) throw new Error("unknown method 'clear_solos'");
        const cleared = this.soloed.size;
        this.soloed.clear();
        return { cleared };
      }
      case 'mute': {
        const t = s.tracks[Number(args.track)];
        if (!t || t.name !== args.trackName) throw new Error('track was renamed or moved');
        if (args.muted) this.muted.add(t.index);
        else this.muted.delete(t.index);
        return { muted: Boolean(args.muted) };
      }
      case 'jump_at': {
        if (this.oldScript) throw new Error("unknown method 'jump_at'");
        const at = Number(args.at);
        const to = Number(args.to);
        if (!s.playing) { s.beats = to; this.scheduled = null; return { method: 'now' }; }
        if (at <= s.beats) throw new Error('that point has already been played');
        this.scheduled = { at, to };
        return { method: 'scheduled' };
      }
      case 'cancel_jump': {
        if (this.oldScript) throw new Error("unknown method 'cancel_jump'");
        const was = this.scheduled !== null;
        this.scheduled = null;
        return { cancelled: was };
      }
      case 'explode':
        throw new Error('boom');
      default:
        throw new Error(`unknown method '${method}'`);
    }
  }

  /** Imitate a Live that refuses to change a clip (its index on its track), or a script without markers (before 1.8.0). */
  failClip: number | null = null;
  noMarkers = false;

  private apply(op: KeyOp): { ok: boolean; error?: string } {
    if (op.kind === 'marker') {
      if (this.noMarkers) return { ok: false, error: "unknown op kind 'marker'" };
      const cue = this.set.cues.find((c) => Math.abs(c.time - op.time) < 1e-3 && c.name === op.name);
      if (!cue) return { ok: false, error: 'the marker was renamed or moved' };
      cue.name = op.to;
      setTimeout(() => this.pushChanged('cues'), 5); // like the script, which notices the new name
      return { ok: true };
    }
    const track = this.set.tracks[op.track];
    if (!track || track.name !== op.trackName) return { ok: false, error: 'track moved' };
    if (op.kind === 'clip') {
      const clip = track.clips.find((c) => c.index === op.clip);
      if (!clip) return { ok: false, error: 'no clip' };
      if (this.failClip === clip.index && op.pitch !== clip.pitch) return { ok: false, error: 'Live said no' };
      clip.pitch = op.pitch;
    } else {
      const param = track.pitchDevices.find((d) => d.index === op.device)?.params.find((p) => p.index === op.param);
      if (!param) return { ok: false, error: 'no param' };
      param.value = op.value;
    }
    return { ok: true };
  }
}

/** A small set: two songs, a tagged click track, stems and a synth. */
export function demoSet(): FakeSet {
  const pitch = () => [{ index: 0, name: 'Pitch', params: [{ index: 0, name: 'Device On', value: 1, min: 0, max: 1 }, { index: 1, name: 'Pitch', value: 0, min: -48, max: 48 }] }];
  return {
    cues: [
      { name: '*First', time: 0 },
      { name: 'Verse', time: 0 },
      { name: 'Chorus', time: 16 },
      { name: '--', time: 32 },
      { name: '*Second', time: 40 },
      { name: 'Verse', time: 40 },
      { name: 'Chorus', time: 56 },
    ],
    songLength: 72,
    tempo: 120,
    playing: false,
    beats: 0,
    loop: { enabled: false, start: 0, length: 4 },
    tracks: [
      { index: 0, name: 'Click [nokey]', parents: [], isMidi: false, isAudio: true, isGroup: false, pitchDevices: [],
        clips: [{ index: 0, name: 'click', start: 0, end: 72, isAudio: true, warping: true, pitch: 0 }] },
      { index: 1, name: 'Keys', parents: [], isMidi: false, isAudio: true, isGroup: false, pitchDevices: [],
        clips: [
          { index: 0, name: 'Keys 1', start: 0, end: 32, isAudio: true, warping: true, pitch: 0 },
          { index: 1, name: 'Keys 2', start: 40, end: 72, isAudio: true, warping: true, pitch: 0 },
        ] },
      { index: 2, name: 'Synth', parents: [], isMidi: true, isAudio: false, isGroup: false, pitchDevices: pitch(),
        clips: [{ index: 0, name: 'synth', start: 40, end: 72, isAudio: false, warping: null, pitch: null }] },
    ],
  };
}
