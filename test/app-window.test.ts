// The Mac app's window (app/main.js): no separate title bar. The traffic lights sit in the page's own
// top bar, which the page lays out for them when loaded with ?app=mac (checked in scripts/ui-check.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the app window hides its title bar and tells the page it is the Mac app', async () => {
  const main = await readFile(path.join(root, 'app/main.js'), 'utf8');
  assert.match(main, /titleBarStyle: 'hiddenInset'/);
  assert.match(main, /trafficLightPosition: \{ x: \d+, y: \d+ \}/);
  assert.match(main, /win\.loadURL\(`http:\/\/127\.0\.0\.1:\$\{server\.port\}\/\?app=mac`\)/, 'the window loads the page as the Mac app');
  assert.match(main, /enter-full-screen/, 'in full screen the room for the traffic lights is given back');
  assert.match(main, /shell\.openExternal\(`http:\/\/127\.0\.0\.1:\$\{server\.port\}\/`\)/, '"Open in Browser" stays a normal page');
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  assert.match(html, /get\('app'\) === 'mac'/, 'the page switches its top bar before it draws');
});

test("no question can freeze Ablecon: each one goes on its window, and an update asks about Live again after the click", async () => {
  const main = await readFile(path.join(root, 'app/main.js'), 'utf8');
  // Without a window, macOS stops the whole app (server included) until the box is clicked.
  assert.deepEqual([...main.matchAll(/dialog\.show(?:MessageBox|OpenDialog)\((?!showWindow\(\), )/g)], []);
  assert.equal([...main.matchAll(/dialog\.showErrorBox\(/g)].length, 1, 'only when Ablecon could not start at all');
  assert.match(main, /process\.on\('uncaughtException'/);
  assert.match(main, /if \(response !== 0\) \{[^}]*\}\s*\/\/[^\n]*\n\s*const lastBlocked = updater\.blockedReason/);
});

test('errors in the Mac app go to the log server, what has its own log file does not, and quitting never waits for it', async () => {
  const main = await readFile(path.join(root, 'app/main.js'), 'utf8');
  const logged: string[][] = [];
  const handlers: Record<string, (e: unknown) => void> = {};
  const cut = (from: string, to: string) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)));
  const ctx = vm.createContext({
    process: { on: (what: string, fn: (e: unknown) => void) => (handlers[what] = fn) }, console: { error() {}, log() {} }, path, app: { getPath: () => '/nowhere' },
    fs: { appendFile: async () => {} }, updateLog: () => '', companionLog: () => '', companionLogWrites: Promise.resolve(), server: null,
  });
  vm.runInContext(cut("process.on('uncaughtException'", 'if (!app.requestSingleInstanceLock') + cut('function logCompanion', 'const companionFiles') + cut('function logUpdate', 'async function checkForUpdates'), ctx);
  handlers.uncaughtException(new Error('before the server is up')); // must not throw
  ctx.server = { log: (level: string, event: string, msg: string, fields?: { stack?: string }) => logged.push([level, event, msg, fields?.stack ? 'stack' : '']) };
  handlers.uncaughtException(new Error('boom'));
  handlers.unhandledRejection('odd');
  vm.runInContext(`logUpdate('check failed: no network'); logUpdate('downloaded and checked x'); logCompanion("couldn't set up: x"); logCompanion('set up: module 1')`, ctx);
  // update.log and companion.log are collected by themselves on the tracks computer: sent from here, they'd be there twice.
  assert.deepEqual(logged, [['error', 'app.error', 'boom', 'stack'], ['error', 'app.error', 'odd', '']]);
  assert.match(main, /app\.on\('before-quit', \(\) => \{\n  if \(server\) server\.close\(\);\n\}\);/, 'not waited for, and quitting is never put off');
});

test('⌘, opens Settings in the Mac app, as in any Mac app', async () => {
  const main = await readFile(path.join(root, 'app/main.js'), 'utf8');
  assert.match(main, /label: 'Settings…', accelerator: 'CmdOrCtrl\+,', click: \(\) => win\?\.webContents\.executeJavaScript\('window\.openSettings && window\.openSettings\(\)'\)/);
  const page = await readFile(path.join(root, 'public/app.js'), 'utf8');
  assert.match(page, /window\.openSettings = openSettings;/);
});

test('Session Builder opens from the button above the setlist and from the Edit menu, which keeps the usual editing items', async () => {
  const main = await readFile(path.join(root, 'app/main.js'), 'utf8');
  const edit = /label: 'Edit',\n\s+submenu: \[([\s\S]*?)\n      \],/.exec(main)?.[1] ?? '';
  assert.match(edit, /label: 'Session Builder…', click: \(\) => win\?\.webContents\.executeJavaScript\('window\.openSessionBuilder && window\.openSessionBuilder\(\)'\)/);
  // Without these, ⌘C, ⌘V and the rest stop working in the app's text boxes.
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) assert.ok(edit.includes(`{ role: '${role}' }`), role);
  assert.match(await readFile(path.join(root, 'public/app.js'), 'utf8'), /window\.openSessionBuilder = openSessionBuilder;/);
  // (1.25.0 to 1.30.0 had only the menu; Jeremy asked for the button back where it was, first above the setlist.)
  assert.match(await readFile(path.join(root, 'public/index.html'), 'utf8'), /<div class="list-btns">\s*<button id="builderBtn"/);
});

/** Runs main.js's own update code with a stand-in for the Mac: what was asked, what was logged, did it quit. */
async function update(over: Record<string, unknown> = {}, response = 0) {
  const src = await readFile(path.join(root, 'app/main.js'), 'utf8');
  const cut = (from: string, to: string) => { const a = src.indexOf(from); const b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return src.slice(a, b); };
  const asked: string[] = [];
  const log: string[] = [];
  let quit = false;
  const nothing = async () => {};
  const ctx = vm.createContext({
    process: { arch: 'arm64', pid: 1 }, path, promisify: () => async () => ({ stdout: '9.9.9' }), execFile: null, fsConstants: {}, openSync: () => 1,
    fs: { rm: nothing, mkdir: nothing, access: nothing, writeFile: nothing }, spawn: () => ({ unref() {} }), shell: { openExternal() {} },
    app: { getVersion: () => '1.0.0', getPath: () => '/nowhere', isPackaged: true, quit: () => (quit = true) },
    dialog: { showMessageBox: async (_w: unknown, o: { message: string }) => { asked.push(o.message); return { response }; } }, showWindow: () => ({}),
    server: { controller: {}, setUpdate() {} }, buildMenu() {}, win: null, updating: false, availableUpdate: null, updateFeed: undefined, updateLog: () => '', logUpdate: (m: string) => log.push(m),
    updater: { checkForUpdate: async () => ({ version: '9.9.9', notes: '', url: 'u', dmgName: 'd' }), blockedReason: () => null, appBundleFromExe: () => '/Applications/Ablecon.app', downloadVerified: async () => '/nowhere/x.dmg', SWAP_SCRIPT: '', ...over },
  });
  vm.runInContext(cut('function ask(options)', '// ---- Remote Script install') + cut('async function checkForUpdates', '// ---- other devices'), ctx);
  await vm.runInContext('checkForUpdates({ offer: true })', ctx);
  return { asked, log, quit, updating: ctx.updating as boolean };
}

test('Update Now installs: it asks once more, then quits for the new version', async () => {
  const r = await update();
  assert.deepEqual(r.asked, ['Ablecon 9.9.9 is available', 'Install Ablecon 9.9.9 now?']);
  assert.ok(r.quit);
});

test("an update that can't be installed says so, and can be tried again", async () => {
  for (const over of [{ downloadVerified: async () => { throw new Error('no network'); } }, { blockedReason: () => 'Live is playing.' }]) {
    const r = await update(over);
    assert.deepEqual(r.asked, ['Ablecon 9.9.9 is available', "Ablecon 9.9.9 wasn't installed"]);
    assert.equal(r.quit, false);
    assert.equal(r.updating, false);
  }
});
