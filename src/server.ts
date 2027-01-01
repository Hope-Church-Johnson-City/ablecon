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
import { keyFile, ShepherdSync } from './shepherd.ts';
import { levelSessions } from './levels.ts';
import { setSavedSetFolders } from './arrange.ts';
import { configFile, loadConfig, prepSong, previewPrep, referencePath, saveConfig, waitingSongs } from './prepsongs.ts';
import { buildService, chooseVersions, planEmail, type BuildProgress } from './sundays.ts';
import { existsSync } from 'node:fs';
import { Assistant, claudeKeyFile } from './assistant.ts';
import { assistantTools } from './assistanttools.ts';
import type { PlannedService } from './sundays.ts';
import { LogShipper, lokiFile, type Log } from './logship.ts';
import { watchForLog } from './logevents.ts';

export interface ServerOptions {
  port?: number; // web UI port (default 8420)
  host?: string; // interface to listen on (default all, so phones can connect)
  livePort?: number; // Remote Script UDP port (default 11100)
  setlistPath: string;
  publicDir: string;
  waveformDir?: string; // where read audio is remembered (default: next to the setlist)
  log?: (msg: string) => void;
  shepherdUrl?: string; // Shepherd's address (default https://shepherd.hopejc.org; ABLECON_SHEPHERD_URL)
  claudeUrl?: string; // Claude's address (default https://api.anthropic.com; ABLECON_CLAUDE_URL)
  claudeKey?: string | null; // a key to use instead of the saved one (ABLECON_CLAUDE_KEY; testing)
  lokiUrl?: string | null; // a log server to use instead of the saved one (ABLECON_LOKI_URL; testing)
  shepherdKey?: string | null; // a key to use instead of the saved one (ABLECON_SHEPHERD_KEY; testing)
}

export interface RunningServer {
  port: number;
  urls: string[];
  controller: Controller;
  /** Tell every page that a newer Ablecon is available (null: none). */
  setUpdate(update: { version: string; url: string } | null): void;
  /** Write a line to the log that's sent to the log server (nothing, when there's none). */
  log: Log;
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

/**
 * Is this page open on the Mac Ablecon runs on? The assistant spends money and changes sets, so it isn't
 * offered to phones and other computers, nor to a web page from somewhere else open in this Mac's browser.
 */
export function onThisMac(req: http.IncomingMessage): boolean {
  const from = req.socket.remoteAddress ?? '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(from)) return false;
  const host = req.headers.host ?? '';
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false;
  return req.headers.origin === undefined || req.headers.origin === `http://${host}`;
}

/**
 * Does this request come from Ablecon's own page (or from something that isn't a web page, such as the
 * Stream Deck)? Any web site open in a browser on this network could otherwise play, stop or change Live.
 */
export function ownPage(req: http.IncomingMessage): boolean {
  return req.headers.origin === undefined || req.headers.origin === `http://${req.headers.host}`;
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
    case 'transition': return c.setTransition(id, cmd.transition);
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
      return c.applyShepherd(shepherd.match, true);
    case 'refresh': return c.refresh();
    case 'mute': return c.setMute(n(cmd.track), String(cmd.name ?? ''), Boolean(cmd.muted));
    case 'solo': return c.setSolo(n(cmd.track), String(cmd.name ?? ''), Boolean(cmd.soloed));
    case 'clearSolos': return c.clearSolos();
    case 'panic': return c.pressPanic();
    case 'separate': return c.separate(id, cmd.stop === true);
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
  const snapshot = () => ({ ...controller.snapshot(), appVersion: APP_VERSION, update, waveforms: waveforms.versions(), logServer: shipper.status });
  const shipper = new LogShipper({
    file: lokiFile(opts.setlistPath),
    envUrl: opts.lokiUrl ?? process.env.ABLECON_LOKI_URL ?? null,
    onStatus: () => broadcast({ type: 'state', state: snapshot() }),
  });
  const watch = watchForLog(shipper.log, live, controller);
  const waveforms = new Waveforms(
    live,
    new EnvelopeCache(opts.waveformDir ?? path.join(path.dirname(opts.setlistPath), 'ablecon-waveforms')),
    () => broadcast({ type: 'state', state: snapshot() }),
  );
  const shepherd = new ShepherdSync({
    keyFile: keyFile(opts.setlistPath),
    envKey: opts.shepherdKey ?? process.env.ABLECON_SHEPHERD_KEY ?? null,
    baseUrl: opts.shepherdUrl ?? process.env.ABLECON_SHEPHERD_URL ?? undefined,
    songs: () => controller.songs.map((s) => ({ id: s.id, name: s.name })),
    onMatch: (m) => controller.applyShepherd(m),
    onStatus: () => {
      broadcast({ type: 'state', state: snapshot() });
      watch.shepherd(shepherd.status);
    },
  });
  controller.shepherdStatus = () => shepherd.status;
  controller.on('songs', () => {
    void shepherd.rematch().catch(() => {});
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

  const server = http.createServer((req, res) => {
    // A request Ablecon can't make sense of gets an answer, and never reaches the rest of the app.
    answer(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Bad request');
    });
  });
  async function answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(`http://x${req.url ?? '/'}`);
    if (req.method !== 'GET' && req.method !== 'HEAD' && !ownPage(req)) {
      res.writeHead(403).end();
      return;
    }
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
  }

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
    req.setEncoding('utf8'); // a letter such as é may arrive in two pieces
    req.on('data', (d) => { if (data.length < 2_000_000) data += d; });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
  /** Only songs Ablecon listed as waiting can be prepped. */
  async function waitingConfig(dir: string) {
    const c = await loadConfig(prepConfigFile);
    if (!(await waitingSongs(c.root)).some((w) => w.dir === dir)) throw new Error('That song isn\'t waiting to be prepped (already prepped, or not in the MultiTracks folder)');
    return c;
  }
  async function previewSong(dir: string) {
    const c = await waitingConfig(dir);
    const p = await controller.withProgress(`Prepping "${path.basename(dir)}"`, (step) => previewPrep(c, dir, step));
    return { name: p.name, report: p.report };
  }
  async function runPrep(dir: string, name: string) {
    const c = await waitingConfig(dir);
    const r = await controller.withProgress(`Prepping and saving "${name}"`, (step) => prepSong(c, dir, name, step));
    log(`Prepped ${r.name}`);
    shipper.log('info', 'builder.prep', `Prepped ${r.name}`);
    return r;
  }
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
      if (route === '/api/prep/preview') return json(res, 200, await previewSong(dir));
      if (route === '/api/prep/run') return json(res, 200, await runPrep(dir, String(body.name ?? '')));
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      shipper.log('warn', 'builder.prep', `Prep songs: ${(err as Error).message}`);
      return json(res, 400, { error: (err as Error).message });
    }
  }

  // ---- Session Builder's Build Sundays (src/sundays.ts): one build at a time, in the background ----
  const builds = new Map<string, BuildProgress>();
  let building: string | null = null;
  function startBuild(services: PlannedService[], name: string, wanted?: Array<'stop' | 'flow'>): void {
    if (building) throw new Error(`Still building ${building}`);
    const sv = services.find((s) => s.name === name);
    if (!sv) throw new Error('That service isn\'t in the email');
    const after = wanted ?? sv.songs.map((s) => s.after);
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
    shipper.log('info', 'builder.build', `Building ${sv.name}`, { songs: sv.songs.length });
    void loadConfig(prepConfigFile).then((c) => buildService(c.root, sv, after, update))
      .then(() => { log(`Built ${sv.name}`); shipper.log('info', 'builder.build', `Built ${sv.name}`); })
      .catch((err) => { update({ state: 'failed', error: (err as Error).message }); shipper.log('error', 'builder.build', `Couldn't build ${sv.name}: ${(err as Error).message}`); })
      .finally(() => { building = null; controller.showProgress(null); });
  }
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
        const picks = Array.isArray(body.sessions) ? body.sessions.map((s) => (typeof s === 'string' ? s : null)) : [];
        const name = String(body.name ?? '');
        startBuild(services.map((s) => (s.name === name ? chooseVersions(s, picks) : s)), name, Array.isArray(body.after) ? body.after.map((a) => (a === 'flow' ? 'flow' : 'stop')) : undefined);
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

  // ---- the assistant (src/assistant.ts): the same work, asked for in words ----
  const drive = async () => {
    const c = await loadConfig(prepConfigFile);
    if (!existsSync(c.root)) throw new Error(`The MultiTracks folder isn't there (${c.root}). Is the drive plugged in?`);
    return c.root;
  };
  const watching = new Set<WebSocket>(); // pages on this Mac showing the chat
  let telling: NodeJS.Timeout | null = null;
  const tellAssistant = () => {
    if (telling) return;
    telling = setTimeout(() => {
      telling = null;
      const msg = JSON.stringify({ type: 'assistant', view: assistant.view() });
      for (const ws of watching) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
    }, 60);
  };
  const assistant = new Assistant({
    keyFile: claudeKeyFile(opts.setlistPath),
    envKey: opts.claudeKey ?? process.env.ABLECON_CLAUDE_KEY ?? null,
    baseUrl: opts.claudeUrl ?? process.env.ABLECON_CLAUDE_URL ?? undefined,
    tools: (userTexts) => assistantTools({
      controller, userTexts, previewPrep: previewSong, runPrep, startBuild,
      waitingSongs: async () => waitingSongs(await drive()),
      preppedSongs: async () => levelSessions(await drive()),
      planEmail: async (email) => planEmail(await drive(), email),
      builds: () => ({ building, builds: [...builds.values()] }),
    }),
    onChange: tellAssistant,
  });
  async function assistantCommand(ws: WebSocket, local: boolean, cmd: Command): Promise<void> {
    if (cmd.action === 'assistantWatch') {
      if (local) watching.add(ws);
      ws.send(JSON.stringify({ type: 'assistant', view: local ? assistant.view() : null }));
      return;
    }
    if (!local) throw new Error('The assistant only works on the Mac Ablecon runs on');
    switch (cmd.action) {
      case 'assistantSend': return assistant.send(String(cmd.text ?? ''));
      case 'assistantAnswer': return assistant.answer(Number(cmd.question), cmd.yes === true);
      case 'assistantStop': return assistant.stop();
      case 'assistantNew': return assistant.clear();
      case 'assistantKey': return assistant.setKey(typeof cmd.apiKey === 'string' ? cmd.apiKey : null);
      default: throw new Error(`unknown action "${cmd.action}"`);
    }
  }

  const wss = new WebSocketServer({ server, path: '/ws', verifyClient: ({ req }: { req: http.IncomingMessage }) => ownPage(req) });
  wss.on('error', () => {}); // the server's own errors, such as the port being in use: told by listen below
  const broadcast = (msg: unknown) => {
    const text = JSON.stringify(msg);
    for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(text);
  };
  controller.on('state', () => broadcast({ type: 'state', state: snapshot() }));
  controller.on('position', (position) => broadcast({ type: 'position', position }));
  controller.on('notice', (notice) => broadcast({ type: 'notice', notice }));

  /** Changes made on the page that nothing else tells the log about. */
  const logCommand = (cmd: Command) => {
    const what = { tempo: cmd.tempo, key: cmd.semitones, transition: cmd.transition, settings: JSON.stringify(cmd.settings ?? {}) }[cmd.action];
    if (what === undefined) return;
    const song = controller.songs.find((s) => s.id === cmd.songId)?.name;
    shipper.log('info', 'command', `${cmd.action}${song ? ` of "${song}"` : ''}: ${what ?? 'none'}`, { action: cmd.action, song });
  };

  wss.on('connection', (ws, req) => {
    const local = onThisMac(req);
    ws.on('close', () => watching.delete(ws));
    ws.on('error', () => {}); // a broken message closes that connection, nothing more
    if (controller.startWarning) ws.send(JSON.stringify({ type: 'notice', notice: { level: 'warn', text: controller.startWarning } }));
    ws.send(JSON.stringify({ type: 'state', state: snapshot() }));
    ws.on('message', async (data) => {
      let cmd: Command;
      try {
        cmd = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!cmd || typeof cmd !== 'object') return;
      try {
        if (String(cmd.action).startsWith('assistant')) await assistantCommand(ws, local, cmd);
        else if (cmd.action === 'logServer') {
          // Where the log goes is this Mac's own business: a phone can't send it somewhere else.
          if (!local) throw new Error('The log server is set on the Mac Ablecon runs on');
          await shipper.setAddress(typeof cmd.url === 'string' ? cmd.url : null);
        } else await dispatch(controller, cmd, shepherd);
        logCommand(cmd);
        ws.send(JSON.stringify({ type: 'result', id: cmd.id, ok: true }));
      } catch (err) {
        ws.send(JSON.stringify({ type: 'result', id: cmd.id, ok: false, error: (err as Error).message }));
        // Not the assistant's: what it says can hold parts of the chat.
        if (!String(cmd.action).startsWith('assistant')) shipper.log('warn', 'command.failed', `${String(cmd.action).slice(0, 40)}: ${(err as Error).message}`);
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
  await shipper.start().catch(() => {}); // only reads two small files; sending is in the background
  shipper.log('info', 'app.start', `Ablecon ${APP_VERSION} started`, { macos: (process as { getSystemVersion?: () => string }).getSystemVersion?.() ?? os.release(), chip: process.arch, app: process.versions.electron ? 'Mac app' : 'command line', port });
  if (controller.startWarning) shipper.log('warn', 'setlist', controller.startWarning);
  await live.start();
  await assistant.start();
  void shepherd.start().catch(() => {}); // problems show in Settings

  const running: RunningServer = {
    port,
    urls: lanUrls(port),
    controller,
    log: shipper.log,
    setUpdate: (next) => {
      update = next ? { version: next.version, url: next.url } : null;
      broadcast({ type: 'state', state: snapshot() });
    },
    close: async () => {
      shipper.log('info', 'app.stop', `Ablecon ${APP_VERSION} is quitting`, { playing: controller.position.playing });
      const sent = shipper.close();
      watch.stop();
      shepherd.stop();
      assistant.stop();
      live.stop();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await sent;
    },
  };
  return running;
}
