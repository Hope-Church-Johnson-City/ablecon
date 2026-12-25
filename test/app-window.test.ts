// The Mac app's window (app/main.js): no separate title bar. The traffic lights sit in the page's own
// top bar, which the page lays out for them when loaded with ?app=mac (checked in scripts/ui-check.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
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

test('⌘, opens Settings in the Mac app, as in any Mac app', async () => {
  const main = await readFile(path.join(root, 'app/main.js'), 'utf8');
  assert.match(main, /label: 'Settings…', accelerator: 'CmdOrCtrl\+,', click: \(\) => win\?\.webContents\.executeJavaScript\('window\.openSettings && window\.openSettings\(\)'\)/);
  const page = await readFile(path.join(root, 'public/app.js'), 'utf8');
  assert.match(page, /window\.openSettings = openSettings;/);
});

test('Session Builder opens from the Edit menu, which keeps the usual editing items', async () => {
  const main = await readFile(path.join(root, 'app/main.js'), 'utf8');
  const edit = /label: 'Edit',\n\s+submenu: \[([\s\S]*?)\n      \],/.exec(main)?.[1] ?? '';
  assert.match(edit, /label: 'Session Builder…', click: \(\) => win\?\.webContents\.executeJavaScript\('window\.openSessionBuilder && window\.openSessionBuilder\(\)'\)/);
  // Without these, ⌘C, ⌘V and the rest stop working in the app's text boxes.
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) assert.ok(edit.includes(`{ role: '${role}' }`), role);
  assert.match(await readFile(path.join(root, 'public/app.js'), 'utf8'), /window\.openSessionBuilder = openSessionBuilder;/);
  assert.doesNotMatch(await readFile(path.join(root, 'public/index.html'), 'utf8'), /id="builderBtn"/);
});
