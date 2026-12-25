// What reaches the server from outside must never stop it during a service, and only Ablecon's own page
// (or something that isn't a web page, such as the Stream Deck) may control Live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { startServer } from '../src/server.ts';
import { ShepherdSync, saveKey } from '../src/shepherd.ts';
import { FakeLive, demoSet } from './fakeLive.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(port = 0, setlist?: string) {
  const fake = new FakeLive(demoSet());
  const livePort = await fake.start();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-safe-'));
  const setlistPath = path.join(dir, 'setlist.json');
  if (setlist !== undefined) await writeFile(setlistPath, setlist);
  const start = () => startServer({ port, host: '127.0.0.1', livePort, setlistPath, publicDir: dir, log: () => {}, shepherdKey: null, claudeKey: null });
  return { fake, dir, setlistPath, start };
}

/** Sends bytes as they are, and gives back what came. */
const raw = (port: number, parts: Array<string | Buffer>) => new Promise<string>((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  let got = '';
  s.on('data', (d) => { got += d; });
  s.on('close', () => resolve(got));
  s.on('error', () => resolve(got));
  void (async () => { for (const p of parts) { s.write(p); await wait(40); } await wait(150); s.destroy(); })();
});

test('broken requests and messages get an answer or a closed connection; the server goes on', async () => {
  const t = await setup();
  const server = await t.start();
  const stray: unknown[] = [];
  const note = (e: unknown) => stray.push(e);
  process.on('unhandledRejection', note);
  try {
    for (const p of ['/%E0%A4%A', '//', '/..%2f..%2fetc/passwd']) assert.match(await raw(server.port, [`GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`]), /^HTTP\/1\.1 (400|403|404)/, p);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise((r) => ws.once('open', r));
    for (const m of ['null', '5', '"x"', '{']) ws.send(m);
    // A text message that isn't text (invalid UTF-8), masked with zeros as a client's must be.
    (ws as unknown as { _socket: net.Socket })._socket.write(Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0xff, 0xff]));
    await new Promise((r) => ws.once('close', r));
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/api/state`)).status, 200);
    assert.deepEqual(stray, []);
  } finally {
    process.off('unhandledRejection', note);
    await server.close();
    t.fake.close();
  }
});

test('another web site open in a browser can neither control Live nor change settings', async () => {
  const t = await setup();
  const server = await t.start();
  const connect = (origin?: string) => new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { origin });
    ws.once('open', () => { ws.terminate(); resolve(true); });
    ws.once('error', () => resolve(false));
  });
  try {
    assert.equal(await connect('https://evil.example'), false);
    assert.equal(await connect('null'), false);
    assert.equal(await connect(`http://127.0.0.1:${server.port}`), true, 'the page itself');
    assert.equal(await connect(), true, 'the Stream Deck sends no Origin');
    const post = (origin: string) => new Promise<number>((resolve) => {
      http.request({ port: server.port, host: '127.0.0.1', path: '/api/prep/config', method: 'POST', headers: { origin } }, (r) => { r.resume(); resolve(r.statusCode!); }).end('{"root":"/x"}');
    });
    assert.equal(await post('https://evil.example'), 403);
    assert.equal(await post(`http://127.0.0.1:${server.port}`), 200);
  } finally { await server.close(); t.fake.close(); }
});

test('letters such as é that arrive in two pieces stay whole', async () => {
  const t = await setup();
  const server = await t.start();
  try {
    const body = Buffer.from(JSON.stringify({ root: '/x/Café' }));
    const cut = body.indexOf(0xc3) + 1;
    await raw(server.port, [`POST /api/prep/config HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n`, body.subarray(0, cut), body.subarray(cut)]);
    assert.equal(JSON.parse(await readFile(path.join(t.dir, 'songprep.json'), 'utf8')).root, '/x/Café');
  } finally { await server.close(); t.fake.close(); }
});

test('Ablecon already running: the second one says so', async () => {
  const taken = http.createServer();
  await new Promise<void>((r) => taken.listen(0, '127.0.0.1', () => r()));
  const t = await setup((taken.address() as net.AddressInfo).port);
  try {
    await assert.rejects(t.start(), { code: 'EADDRINUSE' });
  } finally { taken.close(); t.fake.close(); }
});

test('a damaged setlist file is put aside and said, and Ablecon opens', async () => {
  const t = await setup(0, '{"version": 2, "songs": {');
  const server = await t.start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const notice = await new Promise<string>((r) => ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'notice') r(m.notice.text); }));
    assert.match(notice, /setlist file was damaged/);
    ws.terminate();
    const [aside] = (await readdir(t.dir)).filter((f) => f.includes('damaged'));
    assert.equal(await readFile(path.join(t.dir, aside), 'utf8'), '{"version": 2, "songs": {');
  } finally { await server.close(); t.fake.close(); }
});

test('a new Shepherd key saved while the old one is still being checked is not called wrong', async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-shep-')), 'shepherd.json');
  await saveKey(file, 'shp_old');
  const fetchFn = (async (u: string, o: { headers: Record<string, string> }) => {
    const old = o.headers.Authorization.endsWith('old');
    if (String(u).endsWith('/ping')) return new Response(JSON.stringify({ ok: !old, scopes: ['services:read'] }), { status: old ? 401 : 200 });
    await wait(old ? 150 : 5);
    return new Response(JSON.stringify({ plans: [] }), { status: old ? 401 : 200 });
  }) as unknown as typeof fetch;
  const s = new ShepherdSync({ keyFile: file, fetchFn, songs: () => [], onMatch: () => {}, onStatus: () => {} } as never);
  void s.start();
  await wait(30);
  await s.setKey('shp_new');
  s.stop();
  assert.notEqual(s.status.state, 'error');
});
