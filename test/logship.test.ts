// The log sent to a Loki log server (src/logship.ts, src/logevents.ts), against a stand-in for Loki: what is
// sent and how, what never is, and that a server that is away, slow or wrong never holds up Ablecon or Live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { LogShipper, lokiAddress, redact, type LogShipperOptions } from '../src/logship.ts';
import { startServer } from '../src/server.ts';
import { APP_VERSION } from '../src/version.ts';
import { FakeLive, demoSet } from './fakeLive.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => unknown, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await wait(5);
  }
}

type Push = { streams: Array<{ stream: Record<string, string>; values: Array<[string, string]> }> };

/** Takes pushes the way Loki does: JSON, string timestamps in nanoseconds, 204; anything else is a 400. */
class FakeLoki {
  pushes: Push[] = [];
  requests: Array<{ method?: string; url?: string; type?: string }> = [];
  answer: number | 'never' = 204;
  headers: http.OutgoingHttpHeaders = {};
  private srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      this.requests.push({ method: req.method, url: req.url, type: req.headers['content-type'] });
      if (this.answer === 'never') return;
      if (this.answer !== 204) return void res.writeHead(this.answer, this.headers).end('no');
      const push = JSON.parse(body) as Push;
      const good = req.url === '/loki/api/v1/push' && push.streams.length && push.streams.every((s) => Object.keys(s.stream).length
        && s.values.length && s.values.every(([ts, line]) => typeof ts === 'string' && /^\d{19}$/.test(ts) && typeof line === 'string'));
      if (good) this.pushes.push(push);
      res.writeHead(good ? 204 : 400).end();
    });
  });
  port = 0;
  async start(port = 0): Promise<string> {
    await new Promise<void>((r) => this.srv.listen(port, '127.0.0.1', () => r()));
    this.srv.unref(); // a test that fails before close() says so, instead of hanging the whole run
    this.port = (this.srv.address() as AddressInfo).port;
    return `http://127.0.0.1:${this.port}`;
  }
  close(): void {
    this.srv.close();
    this.srv.closeAllConnections();
  }
  get lines(): Array<Record<string, unknown> & { msg: string; event: string; level: string }> {
    return this.pushes.flatMap((p) => p.streams.flatMap((s) => s.values.map(([, line]) => ({ ...JSON.parse(line), level: s.stream.level }))));
  }
  events(event: string) { return this.lines.filter((l) => l.event === event); }
}

const scratch = async () => path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-loki-')), 'loki.json');
async function shipper(url: string | null, opts: Partial<LogShipperOptions> = {}) {
  const file = opts.file ?? (await scratch());
  if (url) await writeFile(file, JSON.stringify({ url }));
  const s = new LogShipper({ flushMs: 20, timeoutMs: 200, retryMs: 20, maxRetryMs: 80, ...opts, file });
  await s.start();
  return { s, file, unsent: path.join(path.dirname(file), 'loki-unsent.json') };
}

test('lines go to Loki in batches, with few labels, in order', async () => {
  const loki = new FakeLoki();
  const { s } = await shipper(await loki.start());
  for (let i = 0; i < 600; i++) s.log(i === 5 ? 'error' : 'info', 'x', `line ${i}`, { n: i });
  await until(() => loki.lines.length === 600);
  assert.equal(loki.requests.length, 3, '600 lines, 250 at most in one request');
  assert.deepEqual(loki.requests[0], { method: 'POST', url: '/loki/api/v1/push', type: 'application/json' });
  const streams = loki.pushes[0].streams;
  assert.deepEqual(streams.map((x) => x.stream.level).sort(), ['error', 'info']);
  for (const x of streams) {
    assert.deepEqual(Object.keys(x.stream).sort(), ['host', 'job', 'level', 'service_name']);
    assert.equal(x.stream.job, 'ablecon');
    assert.equal(x.stream.service_name, 'ablecon');
    assert.equal(x.stream.host, os.hostname().split('.')[0]);
  }
  assert.ok(loki.lines.every((l) => l.version === APP_VERSION), 'the version is in the line, not a label');
  const all = loki.pushes.flatMap((p) => p.streams.flatMap((x) => x.values));
  assert.equal(new Set(all.map(([ts]) => ts)).size, 600, 'each line has its own time');
  const inOrder = [...all].sort((a, b) => (BigInt(a[0]) < BigInt(b[0]) ? -1 : 1)).map(([, line]) => JSON.parse(line).n);
  assert.deepEqual(inOrder, Array.from({ length: 600 }, (_, i) => i));
  assert.equal(s.status.state, 'ok');
  await s.close();
  loki.close();
});

test('no address: nothing is kept or sent', async () => {
  let asked = 0;
  const { s, unsent } = await shipper(null, { fetchFn: (async () => { asked++; return new Response(null, { status: 204 }); }) as typeof fetch });
  s.log('info', 'x', 'hello');
  await wait(60);
  await s.close();
  assert.equal(asked, 0);
  assert.equal(existsSync(unsent), false);
  assert.deepEqual(s.status, { url: null, state: 'off', message: null });
});

test('the server away: lines wait, tries get rarer, nothing is logged about it, and all arrive once it is back', async () => {
  const first = new FakeLoki();
  const url = await first.start();
  const { port } = first;
  first.close();
  let tries = 0;
  const { s } = await shipper(url, { maxRetryMs: 1000, fetchFn: ((...a: Parameters<typeof fetch>) => { tries++; return fetch(...a); }) as typeof fetch });
  s.log('info', 'x', 'one');
  s.log('warn', 'x', 'two');
  await wait(400);
  assert.ok(tries >= 3 && tries <= 6, `20, 40, 80, 160 ms apart: ${tries} tries`);
  assert.equal(s.status.state, 'waiting');
  assert.match(s.status.message ?? '', /no log server is running at this port/);
  const loki = new FakeLoki();
  await loki.start(port);
  await until(() => loki.lines.length > 0);
  await wait(60);
  assert.deepEqual(loki.lines.map((l) => l.msg).sort(), ['one', 'two'], 'only the two lines: failed sends log nothing');
  assert.equal(s.status.state, 'ok');
  await s.close();
  loki.close();
});

test('only so many lines wait: the oldest go, and how many is said afterwards', async () => {
  const loki = new FakeLoki();
  loki.answer = 503;
  const { s } = await shipper(await loki.start(), { maxLines: 50 });
  for (let i = 0; i < 200; i++) s.log('info', 'x', `line ${i}`);
  await until(() => s.status.state === 'waiting');
  loki.answer = 204;
  await until(() => loki.events('log.lost').length === 1);
  assert.deepEqual(loki.events('x').map((l) => l.msg), Array.from({ length: 50 }, (_, i) => `line ${150 + i}`));
  assert.equal(loki.events('log.lost')[0].lines, 150);
  // And by size.
  const big = await shipper('http://127.0.0.1:9', { maxBytes: 20_000 });
  for (let i = 0; i < 100; i++) big.s.log('info', 'x', `${i} ${'a'.repeat(3000)}`);
  await big.s.close();
  assert.ok((await readFile(big.unsent, 'utf8')).length < 25_000);
  await s.close();
  loki.close();
});

test('a line too big or too old for Loki is left out, and the others still go', async () => {
  const loki = new FakeLoki();
  const url = await loki.start();
  const file = await scratch();
  const day = 24 * 60 * 60_000;
  const kept = (ms: number, msg: string) => ({ ts: `${BigInt(Date.now() - ms) * 1_000_000n}`, level: 'info', line: JSON.stringify({ msg, event: 'x' }) });
  await writeFile(path.join(path.dirname(file), 'loki-unsent.json'), JSON.stringify([kept(31 * day, 'too old'), kept(28 * day, 'four weeks'), kept(day, 'é'.repeat(130_000)), kept(1000, 'just now')]));
  const { s } = await shipper(url, { file });
  // As much as a line can hold here, in letters of several bytes: many long fields.
  s.log('info', 'x', 'huge', Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, '→'.repeat(6000)])));
  s.log('info', 'x', 'after');
  await until(() => loki.events('log.lost').length === 1);
  assert.deepEqual(loki.events('x').map((l) => l.msg), ['four weeks', 'just now', 'after']);
  assert.equal(loki.events('log.lost')[0].lines, 3);
  for (const p of loki.pushes) for (const x of p.streams) for (const [, line] of x.values) assert.ok(Buffer.byteLength(line) < 256 * 1024);
  await s.close();
  loki.close();
});

test('lines Loki refuses for good are not sent again and again', async () => {
  const loki = new FakeLoki();
  loki.answer = 400;
  const { s } = await shipper(await loki.start());
  s.log('info', 'x', 'bad');
  await until(() => s.status.state === 'waiting');
  await wait(150);
  assert.equal(loki.requests.length, 1);
  await s.close();
  loki.close();
});

test('an address that is not Loki says what is wrong', async () => {
  const loki = new FakeLoki();
  const url = await loki.start();
  for (const [answer, headers, said] of [
    [302, { location: '/login' }, /may be Grafana/], [404, {}, /may be Grafana/], [200, { 'content-type': 'text/html' }, /doesn't take logs/],
    [401, {}, /sign-in or a tenant ID/], [500, {}, /answered 500/],
  ] as Array<[number, http.OutgoingHttpHeaders, RegExp]>) {
    loki.answer = answer;
    loki.headers = headers;
    const { s } = await shipper(url);
    s.log('info', 'x', 'hello');
    await until(() => s.status.state === 'waiting');
    assert.match(s.status.message ?? '', said, String(answer));
    await s.close();
  }
  loki.close();
});

test('the same problem over and over is one line, then a count', async () => {
  const loki = new FakeLoki();
  const { s } = await shipper(await loki.start());
  const now = Date.now;
  try {
    for (let i = 0; i < 1000; i++) s.log('error', 'app.error', 'tick failed');
    Date.now = () => now() + 31_000;
    s.log('error', 'app.error', 'tick failed');
  } finally { Date.now = now; }
  await until(() => loki.lines.length === 2);
  assert.deepEqual(loki.lines.map((l) => l.repeated), [undefined, 999]);
  await s.close();
  loki.close();
});

test('keys, sign-ins, email addresses and home folders are taken out', async () => {
  const made = (start: string) => start + 'Ab1'.repeat(8); // put together here, so nothing in the repo looks like a key
  const shp = made('shp_');
  const ant = made('sk-ant-api03-');
  const secret = made('x');
  for (const text of [`key ${shp} refused`, `{"apiKey":"${secret}"}`, `Authorization: Bearer ${secret}`, `bearer ${secret}`, `x-api-key: ${ant}`,
    `(${ant})`, `http://me:${secret}@host/x`, `https://host/x?token=${secret}&a=1`, `password = ${secret}`]) {
    const out = redact(text);
    for (const s of [shp, ant, secret]) assert.ok(!out.includes(s), out);
  }
  assert.equal(redact('from jo.smith+x@example.org: hi'), 'from [email]: hi');
  assert.equal(redact(`at run (file://${os.homedir()}/Projects/a.ts:3:1)`), 'at run (file://~/Projects/a.ts:3:1)');
  assert.equal(redact('/Users/someone/Desktop/Set.als'), '~/Desktop/Set.als');
  // Ordinary lines stay as they are.
  for (const text of ['Keys from Shepherd: Morning Light G → A. Save the set in Live to keep them.', 'Key of "Basic Hope": Bb → C', '/Volumes/MultiTracks/Songs/x.wav']) assert.equal(redact(text), text);
  assert.ok(redact('a'.repeat(100_000)).length < 6100);
  // In a sent line too: the text, and every field.
  const loki = new FakeLoki();
  const { s } = await shipper(await loki.start());
  s.log('error', 'x', `with ${shp}`, { stack: `Error: ${ant}\n    at ${os.homedir()}/a.ts` });
  await until(() => loki.lines.length === 1);
  const sent = JSON.stringify(loki.pushes);
  assert.ok(!sent.includes(shp) && !sent.includes(ant) && !sent.includes(os.homedir()));
  assert.match(String(loki.lines[0].stack), /\n {4}at ~\/a\.ts/, 'the stack trace stays readable');
  await s.close();
  loki.close();
});

test('quitting: what is waiting is sent; with the server away it is kept for next time, at once', async () => {
  const loki = new FakeLoki();
  const url = await loki.start();
  const a = await shipper(url, { flushMs: 60_000 });
  a.s.log('info', 'app.stop', 'quitting');
  await a.s.close();
  assert.deepEqual(loki.lines.map((l) => l.msg), ['quitting'], 'not after a minute: now');
  assert.equal(existsSync(a.unsent), false);

  loki.answer = 'never';
  const b = await shipper(url, { flushMs: 60_000, timeoutMs: 5000 });
  b.s.log('info', 'app.stop', 'quitting again');
  const from = Date.now();
  const closing = b.s.close(150);
  assert.ok(existsSync(b.unsent), 'on disk before close() returns: the Mac app doesn\'t wait for it');
  await closing;
  assert.ok(Date.now() - from < 400, 'a hanging server doesn\'t hold up quitting');
  loki.answer = 204;
  const c = await shipper(null, { file: b.file });
  await until(() => loki.lines.length === 2);
  assert.equal(loki.lines[1].msg, 'quitting again');
  await until(() => !existsSync(b.unsent)); // gone once Ablecon has the server's answer, just after the server has the lines
  await c.s.close();
  loki.close();
});

test('the address: written the way people do, kept in an owner-only file, forgotten when turned off', async () => {
  assert.equal(lokiAddress(' 192.168.1.20:3100 '), 'http://192.168.1.20:3100');
  assert.equal(lokiAddress('http://logs.local:3100/loki/api/v1/push'), 'http://logs.local:3100');
  assert.equal(lokiAddress('https://logs.example/base/'), 'https://logs.example/base');
  for (const bad of ['ftp://x', 'http://me:pw@x', 'a b', 'file:///etc/passwd']) assert.throws(() => lokiAddress(bad), bad);
  const loki = new FakeLoki();
  const url = await loki.start();
  const { s, file } = await shipper(null);
  await s.setAddress(url.replace('http://', ''));
  await until(() => s.status.state === 'ok');
  assert.equal(loki.lines[0].event, 'log.on');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { url });
  await s.setAddress(null);
  s.log('info', 'x', 'after');
  await wait(60);
  assert.equal(loki.lines.length, 1);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {});
  await s.close();
  loki.close();
});

// ---- the whole server, against the fake Live ----------------------------------------------------------

async function running(url: string) {
  const fake = new FakeLive(demoSet());
  const livePort = await fake.start();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-loki-srv-'));
  const server = await startServer({ port: 0, host: '127.0.0.1', livePort, setlistPath: path.join(dir, 'setlist.json'), publicDir: dir, log: () => {}, shepherdKey: null, claudeKey: null, lokiUrl: url });
  const c = server.controller;
  c.scanSettleMs = 5;
  await until(() => c.songs.length > 0 && fake.calls.some((x) => x.method === 'tracks'));
  await wait(150);
  return { fake, server, c, dir };
}

test('a service, as the log tells it: started, Live and its set, songs, a key, problems, quitting', async () => {
  const loki = new FakeLoki();
  const t = await running(await loki.start());
  const ws = new WebSocket(`ws://127.0.0.1:${t.server.port}/ws`);
  await new Promise((r) => ws.once('open', r));
  const ask = (cmd: object) => new Promise<{ ok: boolean }>((r) => {
    const id = Math.random();
    const on = (d: unknown) => { const m = JSON.parse(String(d)); if (m.type === 'result' && m.id === id) { ws.off('message', on); r(m); } };
    ws.on('message', on);
    ws.send(JSON.stringify({ id, ...cmd }));
  });
  const [one, two] = t.c.songs;
  await ask({ action: 'start', songId: one.id });
  for (let i = 0; i < 20; i++) { t.fake.set.beats += 0.1; t.fake.pushPosition(); await wait(5); }
  assert.equal((await ask({ action: 'cue', songId: 'no such song' })).ok, false);
  // The assistant's words stay out of the log, also when it fails.
  assert.equal((await ask({ action: 'assistantSend', text: 'my private words' })).ok, false);
  await ask({ action: 'setVolume', track: 0, name: 'x', value: 0.5 });
  await ask({ action: 'stop' });
  await wait(50);
  await ask({ action: 'tempo', songId: two.id, tempo: 99 });
  await ask({ action: 'move', from: 0, to: 1 });
  t.server.log('error', 'app.error', 'boom', { stack: 'Error: boom\n    at x' });
  ws.terminate();
  await t.server.close();

  const said = loki.lines.map((l) => l.event);
  assert.deepEqual(loki.events('app.start').map((l) => l.msg), [`Ablecon ${APP_VERSION} started`]);
  assert.equal(loki.events('live.connected').length, 1);
  assert.equal(loki.events('live.connected')[0].script, t.server.controller.snapshot().scriptVersion);
  assert.ok(String(loki.events('set.opened')[0].songs).includes(one.name));
  assert.ok(String(loki.events('set.opened')[0].order).startsWith(`${one.name}, ${two.name}`));
  assert.deepEqual(loki.events('setlist.order').map((l) => l.msg.startsWith(`Setlist order: ${two.name}, ${one.name}`)), [true], 'once, in the new order');
  assert.equal(loki.events('song.start').length, 1, 'one line for the song, not one for each report');
  assert.equal(loki.events('song.start')[0].song, one.name);
  assert.equal(loki.events('song.stop')[0].song, one.name);
  assert.ok(loki.events('command.failed').some((l) => l.level === 'warn' && /^cue: /.test(l.msg)));
  assert.match(loki.events('command').find((l) => l.action === 'tempo')!.msg, /99/);
  assert.match(String(loki.events('app.error')[0].stack), /at x/);
  assert.equal(said.filter((e) => e === 'app.stop').length, 1);
  assert.ok(said.length < 25, `helpful lines only: ${said.length}`);
  assert.doesNotMatch(JSON.stringify(loki.pushes), /private words|assistant/);
  t.fake.close();
  loki.close();
});

test('a key changed in Live, another set and Live going away are logged; a jump\'s landing moment is not a song', async () => {
  const loki = new FakeLoki();
  const t = await running(await loki.start());
  const [one, two] = t.c.songs;
  t.c.songs = t.c.songs.map((s) => (s.id === one.id ? { ...s, key: { pitch: 9, minor: false } } : s));
  t.c.emit('state');
  const at = (beats: number, playing = true) => t.c.emit('position', { ...t.c.position, beats, playing });
  at(one.start + 1);
  at(two.start + 1); // for a moment only
  at(one.start + 2);
  at(two.start + 1);
  await wait(550);
  at(two.start + 2);
  at(two.start + 3, false);
  t.c.emit('notice', { level: 'error', text: 'Something went wrong' });
  t.fake.silent = true;
  await until(() => !t.server.controller.snapshot().connected, 6000);
  await t.server.close();
  assert.match(loki.events('key.changed')[0].msg, new RegExp(`Key of "${one.name}": .+ → A$`));
  assert.deepEqual(loki.events('song.start').map((l) => l.song), [one.name, two.name]);
  assert.equal(loki.events('song.start')[1].from, one.name);
  assert.equal(loki.events('notice').find((l) => l.level === 'error')?.msg, 'Something went wrong');
  assert.equal(loki.events('live.disconnected').length, 1);
  t.fake.close();
  loki.close();
});

test('a log server that hangs never delays Play, Stop or quitting', async () => {
  const loki = new FakeLoki();
  loki.answer = 'never';
  const t = await running(await loki.start());
  await until(() => loki.requests.length > 0); // a request is hanging now
  const times: number[] = [];
  const timed = async (fn: () => Promise<unknown>) => { const from = performance.now(); await fn(); times.push(performance.now() - from); };
  for (let i = 0; i < 10; i++) {
    for (let n = 0; n < 200; n++) t.server.log('warn', 'x', `problem ${i} ${n}`, { stack: 'x'.repeat(2000) });
    await timed(() => t.c.start(t.c.songs[i % 2].id));
    assert.equal(t.fake.set.playing, true);
    await timed(() => t.c.stop());
    assert.equal(t.fake.set.playing, false);
  }
  assert.equal(loki.pushes.length, 0, 'the server never took anything');
  const worst = Math.max(...times);
  assert.ok(worst < 500, `slowest command: ${worst.toFixed(0)} ms (the log server's timeout is 5000)`);
  const from = Date.now();
  await t.server.close();
  assert.ok(Date.now() - from < 1500, 'and quitting doesn\'t wait for it');
  t.fake.close();
  loki.close();
});

test('only the Mac Ablecon runs on can say where the log goes, and no address is built in', async () => {
  const t = await running('');
  const ws = new WebSocket(`ws://127.0.0.1:${t.server.port}/ws`, { headers: { host: '192.168.1.5:8420' } });
  await new Promise((r) => ws.once('open', r));
  const answer = new Promise<{ ok: boolean; error: string }>((r) => ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'result') r(m); }));
  ws.send(JSON.stringify({ id: 1, action: 'logServer', url: 'http://127.0.0.1:9' }));
  assert.match((await answer).error, /on the Mac Ablecon runs on/);
  assert.equal(existsSync(path.join(t.dir, 'loki.json')), false);
  const state = await (await fetch(`http://127.0.0.1:${t.server.port}/api/state`)).json() as { logServer: { state: string } };
  assert.equal(state.logServer.state, 'off');
  ws.terminate();
  await t.server.close();
  t.fake.close();
});
