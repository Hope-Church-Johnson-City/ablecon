// HTTP + WebSocket server for the web UI. Used by both the command line
// entry (main.ts) and the Mac app (app/main.cjs).

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';
import { Controller } from './controller.ts';
import { LiveClient } from './liveClient.ts';
import { APP_VERSION } from './version.ts';
import { EnvelopeCache, Waveforms } from './waveform.ts';
import { KeyDetector } from './keydetect.ts';
import { keyFile, ShepherdSync } from './shepherd.ts';
import { levelSessions } from './levels.ts';
import { setSavedSetFolders } from './arrange.ts';
import { configFile, loadConfig, prepSong, previewPrep, referencePath, saveConfig, waitingSongs } from './prepsongs.ts';
import { buildService, planEmail, type BuildProgress } from './sundays.ts';
import { existsSync } from 'node:fs';

export interface ServerOptions {
  port?: number; // web UI port (default 8420)
  host?: string; // interface to listen on (default all, so phones can connect)
  livePort?: number; // Remote Script UDP port (default 11100)
  setlistPath: string;
  publicDir: string;
  waveformDir?: string; // where read audio is remembered (default: next to the setlist)
  log?: (msg: string) => void;
  shepherdUrl?: string; // Shepherd's address (default https://shepherd.hopejc.org; ABLECON_SHEPHERD_URL)
  shepherdKey?: string | null; // a key to use instead of the saved one (ABLECON_SHEPHERD_KEY; testing)
}

export interface RunningServer {
  port: number;
  urls: string[];
  controller: Controller;
  /** Tell every page that a newer Ablecon is available (null: none). */
  setUpdate(update: { version: string; url: string } | null): void;
  close(): Promise<void>;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

export function lanUrls(port: number): string[] {
  const urls: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const addr of list ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) urls.push(`http://${addr.address}:${port}`);
    }
  }
  return urls.length ? urls : [`http://localhost:${port}`];
}

type Command = { id?: number; action: string; [key: string]: unknown };

function mode(v: unknown): 'on' | 'off' | 'toggle' {
  return v === 'on' || v === 'off' ? v : 'toggle';
}

async function dispatch(c: Controller, cmd: Command, shepherd: ShepherdSync): Promise<void> {
  const id = String(cmd.songId ?? '');
  const n = (v: unknown) => Number(v);
  switch (cmd.action) {
    case 'play': return c.play();
    case 'stop': return c.stop();
    case 'cue': return c.cue(id);
    case 'start': return c.start(id, cmd.section === undefined ? undefined : n(cmd.section));
    case 'section': return c.jumpToSection(id, n(cmd.section));
    case 'loop': return c.toggleLoop(id, n(cmd.section));
    case 'loopOff': return c.loopOff();
    case 'nextSection': return c.nextSection();
    case 'cancelJump': return c.cancelJump();
    case 'move': return c.move(n(cmd.from), n(cmd.to));
    case 'reorder': return c.reorder((cmd.order as string[]) ?? []);
    case 'remove': return c.remove(id);
    case 'tempo': return c.setTempo(id, cmd.tempo);
    case 'key': return c.setKey(id, cmd.semitones);
    case 'applyKey': return c.applyKeyNow(id);
    case 'settings': return c.updateSettings((cmd.settings as object) ?? {});
    case 'shepherdKey': return shepherd.setKey(typeof cmd.apiKey === 'string' ? cmd.apiKey : null);
    case 'shepherdRefresh':
      await shepherd.refresh();
      return c.applyShepherd(shepherd.match, true); // asked for by hand: also about keys that were kept
    case 'shepherdAnswer': {
      const change = Array.isArray(cmd.change) ? (cmd.change as Array<{ songId?: unknown; semitones?: unknown }>) : [];
      return c.answerShepherd(change.map((x) => ({ songId: String(x?.songId), semitones: Number(x?.semitones) })), Array.isArray(cmd.keep) ? cmd.keep.map(String) : []);
    }
    case 'refresh': return c.refresh();
    case 'mute': return c.setMute(n(cmd.track), String(cmd.name ?? ''), Boolean(cmd.muted));
    case 'solo': return c.setSolo(n(cmd.track), String(cmd.name ?? ''), Boolean(cmd.soloed));
    case 'clearSolos': return c.clearSolos();
    case 'panic': return c.pressPanic();
    case 'separate': return c.separate(id);
    case 'session': return c.changeSession(id, String(cmd.what ?? '') as 'join');
    case 'sectionRemove': return c.changeSection(id, 'remove', n(cmd.section));
    case 'sectionRepeat': return c.changeSection(id, 'repeat', n(cmd.section), n(cmd.after));
    case 'sectionPutBack': return c.putBackSection(id, String(cmd.removed ?? ''));
    case 'sectionForget': return c.forgetSection(id, String(cmd.removed ?? ''));
    case 'songSwap': return c.swapSong(id, String(cmd.session ?? ''));
    case 'songSwapBack': return c.swapBack(id);
    case 'songSwapForget': return c.forgetSwap(String(cmd.swap ?? ''));
    case 'songPutBack': return c.putBackSong(String(cmd.removed ?? ''));
    case 'songForget': return c.forgetRemovedSong(String(cmd.removed ?? ''));
    case 'setVolume': return c.setVolume(n(cmd.track), String(cmd.name ?? ''), Number(cmd.value));
    case 'setOutput': return c.setOutput(n(cmd.track), String(cmd.name ?? ''), String(cmd.type ?? ''), typeof cmd.channel === 'string' && cmd.channel ? cmd.channel : null);
    case 'saveOutputPreset': await c.saveOutputPreset(String(cmd.name ?? '')); return;
    case 'applyOutputPreset': await c.applyOutputPreset(String(cmd.name ?? '')); return;
    case 'deleteOutputPreset': return c.deleteOutputPreset(String(cmd.name ?? ''));
    // Simple commands for button boxes (Stream Deck via Companion).
    case 'nextSong': return c.nextSong();
    case 'previousSong': return c.previousSong();
    case 'cueNumber': return c.cueNumber(n(cmd.number));
    case 'startNumber': return c.startNumber(n(cmd.number));
    case 'sectionNumber': return c.sectionNumber(n(cmd.number));
    case 'loopNumber': return c.loopNumber(n(cmd.number));
    case 'togglePlay': return c.togglePlay();
    case 'muteByName': return c.muteByName(String(cmd.name ?? ''), String(cmd.group ?? ''), mode(cmd.mode));
    case 'soloByName': return c.soloByName(String(cmd.name ?? ''), String(cmd.group ?? ''), mode(cmd.mode));
    default: throw new Error(`unknown action "${cmd.action}"`);
  }
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const live = new LiveClient({ port: opts.livePort ?? 11100 });
  const controller = new Controller(live, opts.setlistPath);
  await controller.init();
  let update: { version: string; url: string } | null = null;
  const snapshot = () => ({ ...controller.snapshot(), appVersion: APP_VERSION, update, waveforms: waveforms.versions() });
  const waveforms = new Waveforms(
    live,
    new EnvelopeCache(opts.waveformDir ?? path.join(path.dirname(opts.setlistPath), 'ablecon-waveforms')),
    () => broadcast({ type: 'state', state: snapshot() }),
  );
  const keys = new KeyDetector(
    live,
    path.join(opts.waveformDir ?? path.join(path.dirname(opts.setlistPath), 'ablecon-waveforms'), 'keys.json'),
    () => {
      broadcast({ type: 'state', state: snapshot() });
      // A key heard in the stems may change how far Shepherd's key is from the song's.
      if (controller.shepherdMatch) void controller.applyShepherd(controller.shepherdMatch).catch(() => {});
    },
    () => controller.position.playing,
  );
  controller.heardKey = (id) => keys.get(id);
  const shepherd = new ShepherdSync({
    keyFile: keyFile(opts.setlistPath),
    envKey: opts.shepherdKey ?? process.env.ABLECON_SHEPHERD_KEY ?? null,
    baseUrl: opts.shepherdUrl ?? process.env.ABLECON_SHEPHERD_URL ?? undefined,
    songs: () => controller.songs.map((s) => ({ id: s.id, name: s.name })),
    onMatch: (m) => controller.applyShepherd(m),
    onStatus: () => broadcast({ type: 'state', state: snapshot() }),
  });
  controller.shepherdStatus = () => shepherd.status;
  controller.on('songs', () => {
    void shepherd.rematch().catch(() => {});
    keys.update(controller.songs.map((s) => ({ id: s.id, start: s.start, end: s.end })), controller.file.settings.sectionsTrack);
    const tempoOf = (id: string) => {
      const e = controller.file.entries.find((x) => x.songId === id);
      return e?.tempo ?? e?.seenTempo ?? controller.position.tempo;
    };
    waveforms.update(
      controller.songs.map((s) => ({ id: s.id, start: s.start, end: s.end, bpm: tempoOf(s.id) })),
      controller.file.settings.sectionsTrack,
    );
  });
  const publicDir = path.resolve(opts.publicDir);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(snapshot()));
      return;
    }
    if (url.pathname === '/api/waveform') {
      const wave = waveforms.get(url.searchParams.get('song') ?? '');
      if (!wave) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('null');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ...wave, peaks: wave.peaks.map((p) => Math.round(p * 255)) }));
      return;
    }
    if (url.pathname === '/api/urls') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(lanUrls(running.port)));
      return;
    }
    if (url.pathname.startsWith('/api/prep')) {
      await prepApi(req, res, url.pathname);
      return;
    }
    if (url.pathname.startsWith('/api/sessions')) {
      await sessionsApi(req, res, url.pathname);
      return;
    }
    if (url.pathname.startsWith('/api/sundays')) {
      await sundaysApi(req, res, url.pathname);
      return;
    }
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(publicDir, rel);
    if (!file.startsWith(publicDir + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    }
  });

  // ---- Session Builder's Prep Songs (src/prepsongs.ts) ----
  const prepConfigFile = configFile(opts.setlistPath);
  // Swap only takes a prepped song session Ablecon lists on the MultiTracks drive.
  // Session Builder finds the saved set in the MultiTracks folder too (Spotlight may not index the drive).
  setSavedSetFolders(async () => {
    const c = await loadConfig(prepConfigFile);
    return [path.join(c.root, 'Sessions & Temps'), path.join(c.root, 'Songs')].filter((d) => existsSync(d));
  });
  controller.findSession = async (file) => {
    const c = await loadConfig(prepConfigFile);
    if (!existsSync(c.root)) return null;
    return (await levelSessions(c.root)).find((s) => s.file === file) ?? null;
  };
  const json = (res: http.ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  const readBody = (req: http.IncomingMessage) => new Promise<Record<string, unknown>>((resolve) => {
    let data = '';
    req.on('data', (d) => { if (data.length < 100_000) data += d; });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
  async function prepApi(req: http.IncomingMessage, res: http.ServerResponse, route: string) {
    try {
      const c = await loadConfig(prepConfigFile);
      if (route === '/api/prep' && req.method === 'GET') {
        const found = existsSync(c.root);
        return json(res, 200, {
          root: c.root, reference: c.reference, rootFound: found, referenceFound: existsSync(referencePath(c)),
          waiting: found ? await waitingSongs(c.root) : [],
        });
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'not allowed' });
      const body = await readBody(req);
      if (route === '/api/prep/config') {
        const root = String(body.root ?? '').trim();
        if (!root) return json(res, 400, { error: 'Give the MultiTracks folder' });
        await saveConfig(prepConfigFile, { root, reference: c.reference });
        return json(res, 200, { ok: true });
      }
      // Only songs Ablecon listed as waiting, in the MultiTracks folder.
      const dir = String(body.dir ?? '');
      const waiting = await waitingSongs(c.root);
      if (!waiting.some((w) => w.dir === dir)) return json(res, 400, { error: 'That song isn\'t waiting to be prepped (already prepped, or not in the MultiTracks folder)' });
      if (route === '/api/prep/preview') {
        const p = await controller.withProgress(`Prepping "${path.basename(dir)}"`, (step) => previewPrep(c, dir, step));
        return json(res, 200, { name: p.name, report: p.report });
      }
      if (route === '/api/prep/run') {
        const r = await controller.withProgress(`Prepping and saving "${String(body.name ?? '')}"`, (step) => prepSong(c, dir, String(body.name ?? ''), step));
        log(`Prepped ${r.name}`);
        return json(res, 200, r);
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  // ---- Session Builder's Build Sundays (src/sundays.ts): one build at a time, in the background ----
  const builds = new Map<string, BuildProgress>();
  let building: string | null = null;
  async function sundaysApi(req: http.IncomingMessage, res: http.ServerResponse, route: string) {
    try {
      const c = await loadConfig(prepConfigFile);
      if (route === '/api/sundays/progress' && req.method === 'GET') return json(res, 200, { building, builds: Object.fromEntries(builds) });
      if (req.method !== 'POST') return json(res, 405, { error: 'not allowed' });
      const body = await readBody(req);
      const email = String(body.email ?? '');
      if (!existsSync(c.root)) return json(res, 400, { error: `The MultiTracks folder isn't there (${c.root}). Is the drive plugged in?` });
      const services = await planEmail(c.root, email);
      if (route === '/api/sundays/read') {
        if (!services.length) return json(res, 400, { error: 'No services found: paste the whole email. Each service needs its date on a line of its own ("Sunday, December 6" or "December 27th 5 songs"), then its songs as "Title (Key)".' });
        return json(res, 200, { services });
      }
      if (route === '/api/sundays/build') {
        if (building) return json(res, 409, { error: `Still building ${building}` });
        const sv = services.find((s) => s.name === body.name);
        if (!sv) return json(res, 400, { error: 'That service isn\'t in the email' });
        const after = Array.isArray(body.after) ? body.after.map((a) => (a === 'flow' ? 'flow' : 'stop')) as Array<'stop' | 'flow'> : sv.songs.map((s) => s.after);
        building = sv.name;
        builds.set(sv.name, { name: sv.name, state: 'building', copied: 0, total: 0, error: null, report: [], file: null });
        const update = (p: Partial<BuildProgress>) => {
          const now = { ...builds.get(sv.name)!, ...p };
          builds.set(sv.name, now);
          // Session Builder's progress bar: building, then copying the stems.
          if (now.state === 'building') controller.showProgress({ title: `Building ${sv.name}`, step: 'Building the session', fraction: 0.05 });
          else if (now.state === 'copying') controller.showProgress({ title: `Building ${sv.name}`, step: `Copying stems: ${now.copied} of ${now.total}`, fraction: 0.1 + (0.9 * now.copied) / Math.max(1, now.total) });
        };
        update({});
        void buildService(c.root, sv, after, update)
          .then(() => log(`Built ${sv.name}`))
          .catch((err) => update({ state: 'failed', error: (err as Error).message }))
          .finally(() => { building = null; controller.showProgress(null); });
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  // ---- The prepped song sessions on the MultiTracks drive (Session Builder's Swap list) ----
  // (Levels were a tab of their own until 1.19.0; now Prep songs sets them.)
  async function sessionsApi(req: http.IncomingMessage, res: http.ServerResponse, route: string) {
    try {
      if (route !== '/api/sessions' || req.method !== 'GET') return json(res, 404, { error: 'not found' });
      const c = await loadConfig(prepConfigFile);
      if (!existsSync(c.root)) return json(res, 400, { error: `The MultiTracks folder isn't there (${c.root}). Is the drive plugged in?` });
      return json(res, 200, { sessions: await levelSessions(c.root) });
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  const wss = new WebSocketServer({ server, path: '/ws' });
  const broadcast = (msg: unknown) => {
    const text = JSON.stringify(msg);
    for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(text);
  };
  controller.on('state', () => broadcast({ type: 'state', state: snapshot() }));
  controller.on('position', (position) => broadcast({ type: 'position', position }));
  controller.on('notice', (notice) => broadcast({ type: 'notice', notice }));

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'state', state: snapshot() }));
    ws.on('message', async (data) => {
      let cmd: Command;
      try {
        cmd = JSON.parse(String(data));
      } catch {
        return;
      }
      try {
        await dispatch(controller, cmd, shepherd);
        ws.send(JSON.stringify({ type: 'result', id: cmd.id, ok: true }));
      } catch (err) {
        ws.send(JSON.stringify({ type: 'result', id: cmd.id, ok: false, error: (err as Error).message }));
      }
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 8420, opts.host ?? '0.0.0.0', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : opts.port ?? 8420);
    });
  });

  live.on('connection', (up) => log(up ? `Connected to Live ${live.liveVersion ?? ''}`.trim() : 'Waiting for Live (is the Ablecon control surface selected?)'));
  await live.start();
  void shepherd.start().catch(() => {}); // problems show in Settings

  const running: RunningServer = {
    port,
    urls: lanUrls(port),
    controller,
    setUpdate: (next) => {
      update = next ? { version: next.version, url: next.url } : null;
      broadcast({ type: 'state', state: snapshot() });
    },
    close: async () => {
      shepherd.stop();
      live.stop();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return running;
}
