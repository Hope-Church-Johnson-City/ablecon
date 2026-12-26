// Ablecon Mac app (Electron main process).
// Runs the Ablecon server inside the app, shows the control page in a window,
// and installs the Remote Script into Ableton Live's User Library.

import { app, BrowserWindow, clipboard, dialog, Menu, powerSaveBlocker, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants, existsSync, openSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ABLECON_PORT ?? 8420);
const DEFAULT_USER_LIBRARY = path.join(os.homedir(), 'Music', 'Ableton', 'User Library');

let server = null;
let win = null;
let updater = null; // dist/update.js
let availableUpdate = null; // a newer release, once found
let updating = false;
let companion = null; // dist/companion.js

const setlistPath = () => path.join(app.getPath('userData'), 'ablecon-setlist.json');
const bundledScript = () =>
  app.isPackaged ? path.join(process.resourcesPath, 'remote_script', 'Ablecon') : path.join(appRoot, 'remote_script', 'Ablecon');
const installedScript = (userLibrary = DEFAULT_USER_LIBRARY) => path.join(userLibrary, 'Remote Scripts', 'Ablecon');
// The app was called "Ablcon" before; its script folder and setlist are carried over.
const legacyScript = (userLibrary = DEFAULT_USER_LIBRARY) => path.join(userLibrary, 'Remote Scripts', 'Ablcon');
const legacySetlist = () => path.join(app.getPath('appData'), 'Ablcon', 'ablcon-setlist.json');

/** First run after the rename: copy the old setlist so tempos, keys and order are kept. */
async function migrateSetlist() {
  try {
    if (!existsSync(setlistPath()) && existsSync(legacySetlist())) {
      await fs.mkdir(path.dirname(setlistPath()), { recursive: true });
      await fs.copyFile(legacySetlist(), setlistPath());
    }
  } catch (err) {
    console.error('Could not carry over the old setlist:', err);
  }
}

// Something unexpected in one place must not stop the rest during a service (Electron would show a box
// that freezes everything until it's clicked). It's written down instead.
process.on('uncaughtException', (err) => {
  console.error(err);
  fs.appendFile(path.join(app.getPath('userData'), 'errors.log'), `${new Date().toISOString()} ${err?.stack ?? err}\n`).catch(() => {});
  server?.log('error', 'app.error', String(err?.message ?? err), { stack: err?.stack });
});
// As before, a promise nobody waited for stops nothing; now it's logged too.
process.on('unhandledRejection', (err) => {
  console.error(err);
  server?.log('error', 'app.error', String(err?.message ?? err), { stack: err?.stack });
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start);
}

async function start() {
  await migrateSetlist();
  // Keep timers and the network running when the window is hidden (App Nap
  // would otherwise slow the server down while you use Live).
  powerSaveBlocker.start('prevent-app-suspension');

  const { startServer } = await import(pathToFileURL(path.join(appRoot, 'dist', 'server.js')).href);
  updater = await import(pathToFileURL(path.join(appRoot, 'dist', 'update.js')).href);
  companion = await import(pathToFileURL(path.join(appRoot, 'dist', 'companion.js')).href);
  try {
    server = await startServer({
      port: PORT,
      setlistPath: setlistPath(),
      publicDir: path.join(appRoot, 'public'),
      log: (msg) => console.log(msg),
    });
  } catch (err) {
    const busy = err && err.code === 'EADDRINUSE';
    dialog.showErrorBox(
      'Ablecon could not start',
      busy ? `Port ${PORT} is already in use. Is Ablecon already running (perhaps from Terminal)?` : String(err && err.message ? err.message : err),
    );
    app.quit();
    return;
  }

  buildMenu();
  showWindow();
  if (!existsSync(installedScript()) && !process.env.ABLECON_NO_PROMPTS) offerScriptInstall();
  else if (existsSync(legacyScript()) && !process.env.ABLECON_NO_PROMPTS) offerScriptInstall();
  else if (!process.env.ABLECON_NO_PROMPTS) offerScriptUpdate();

  // Look for a newer release shortly after starting, then every 6 hours.
  setTimeout(() => checkForUpdates({ offer: true }), 5000);
  setInterval(() => checkForUpdates({ offer: false }), 6 * 60 * 60 * 1000);

  // Set up the Stream Deck module in Companion on this Mac, and keep it set up.
  if (!process.env.ABLECON_NO_COMPANION) {
    setTimeout(() => keepCompanionSetUp(), 3000);
    setInterval(() => keepCompanionSetUp(), 60 * 1000);
  }
}

function showWindow() {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return win;
  }
  win = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 380,
    minHeight: 500,
    title: 'Ablecon',
    backgroundColor: '#1e1e1e', // the default (Ableton) look's background
    // No separate title bar: the traffic lights sit in the page's top bar (see ?app=mac below),
    // centred in its 40 px.
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 13 },
    webPreferences: { backgroundThrottling: false, contextIsolation: true, sandbox: true },
  });
  win.loadURL(`http://127.0.0.1:${server.port}/?app=mac`);
  // In full screen the traffic lights are hidden, so the top bar doesn't need room for them.
  const fullscreen = (on) => win?.webContents.executeJavaScript(`document.documentElement.classList.toggle('fullscreen', ${on})`).catch(() => {});
  win.on('enter-full-screen', () => fullscreen(true));
  win.on('leave-full-screen', () => fullscreen(false));
  // Links that leave the app open in the default browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('render-process-gone', (_e, details) => server?.log('error', 'page.gone', `Ablecon's window stopped: ${details.reason}`, { code: details.exitCode }));
  win.on('unresponsive', () => server?.log('warn', 'page.stuck', "Ablecon's window isn't responding"));
  win.on('closed', () => (win = null));
  return win;
}

/**
 * Every question goes on Ablecon's own window. On its own, a macOS message box stops the whole app until it's
 * clicked: phones, the Stream Deck, section jumps and song ends would all stop with it.
 */
function ask(options) {
  return dialog.showMessageBox(showWindow(), options);
}

// ---- Remote Script install --------------------------------------------------

async function offerScriptInstall() {
  const { response } = await ask({
    type: 'question',
    message: 'Install the Ablecon Remote Script into Ableton Live?',
    detail: 'Ablecon talks to Live through a small script that lives in your Live User Library. You can do this later from the File menu.',
    buttons: ['Install', 'Not now'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) installScript();
}

async function chooseUserLibrary() {
  if (existsSync(DEFAULT_USER_LIBRARY)) return DEFAULT_USER_LIBRARY;
  const { canceled, filePaths } = await dialog.showOpenDialog(showWindow(), {
    title: 'Choose your Live User Library folder',
    message: 'Live’s User Library was not in ~/Music/Ableton. Choose the folder called “User Library” (Live shows its location in Settings → Library).',
    properties: ['openDirectory'],
  });
  return canceled ? null : filePaths[0];
}

async function installScript() {
  try {
    const userLibrary = await chooseUserLibrary();
    if (!userLibrary) return;
    const target = installedScript(userLibrary);
    if (existsSync(target)) {
      const { response } = await ask({
        type: 'question',
        message: 'Replace the installed Ablecon Remote Script?',
        detail: target,
        buttons: ['Replace', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response !== 0) return;
      await fs.rm(target, { recursive: true, force: true });
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(bundledScript(), target, {
      recursive: true,
      filter: (src) => !src.includes('__pycache__') && !src.endsWith('.pyc'),
    });
    // The script from before the rename would fight the new one for the same port.
    let removedOld = false;
    const legacy = legacyScript(userLibrary);
    if (existsSync(legacy)) {
      await shell.trashItem(legacy);
      removedOld = true;
    }
    await ask({
      type: 'info',
      message: 'Remote Script installed',
      detail:
        'Now restart Live. In Live’s Settings (Preferences in Live 11) open “Link, Tempo & MIDI”, and in an empty Control Surface slot choose “Ablecon”. Leave its Input and Output set to None.' +
        (removedOld ? '\n\nThe old “Ablcon” script was moved to the Trash; if a slot still shows it, set that slot to None.' : '') +
        '\n\nInstalled to:\n' + target,
    });
  } catch (err) {
    ask({ type: 'warning', message: 'Could not install the Remote Script', detail: String(err && err.message ? err.message : err) });
  }
}

/** After an update: offer the Remote Script this version came with, if Live has an older one. */
async function offerScriptUpdate() {
  const [installed, bundled] = await Promise.all([updater.scriptVersionAt(installedScript()), updater.scriptVersionAt(bundledScript())]);
  if (!installed || !bundled || !updater.isNewer(bundled, installed)) return;
  const { response } = await ask({
    type: 'question',
    message: `Update the Remote Script in Ableton Live to ${bundled}?`,
    detail: `This version of Ablecon comes with Remote Script ${bundled}; Live has ${installed}. After installing it, restart Live (not during a service).`,
    buttons: ['Install', 'Not now'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) installScript();
}

// ---- Stream Deck (Companion) -------------------------------------------------------
// See src/companion.ts and "Stream Deck" in README.md. ABLECON_COMPANION_URL points at another
// Companion (its ws://…/trpc address), for testing; ABLECON_NO_COMPANION turns this off.

const companionLog = () => path.join(app.getPath('userData'), 'companion.log');
let companionRunning = false;
let lastCompanionState = null;

let companionLogWrites = Promise.resolve();
function logCompanion(msg) {
  server?.log(msg.startsWith("couldn't") ? 'warn' : 'info', 'companion', msg);
  const line = `${new Date().toISOString()} ${msg}\n`;
  companionLogWrites = companionLogWrites.then(() => fs.appendFile(companionLog(), line)).catch(() => {}); // in order
  console.log(`Companion: ${msg}`);
}

const companionFiles = () => (app.isPackaged ? path.join(process.resourcesPath, 'companion-module') : path.join(appRoot, 'companion-module'));

/** The module package this Ablecon carries (companion-module/hopechurch-ablecon-<version>.tgz). */
async function bundledModule() {
  const tgz = (await fs.readdir(companionFiles()).catch(() => [])).find((f) => companion.packageVersion(f));
  return tgz ? path.join(companionFiles(), tgz) : null;
}

/** The Stream Deck button page this Ablecon carries (companion-module/ablecon-buttons.companionconfig). */
function bundledButtons() {
  const file = path.join(companionFiles(), 'ablecon-buttons.companionconfig');
  return existsSync(file) ? file : null;
}

async function keepCompanionSetUp({ interactive = false, addButtons = false } = {}) {
  if (companionRunning || !server) return;
  companionRunning = true;
  let result = null;
  let error = null;
  try {
    const tgz = await bundledModule();
    if (!tgz) throw new Error('this copy of Ablecon has no Companion module package');
    result = await companion.ensureCompanion({
      tgz,
      ablePort: server.port,
      url: process.env.ABLECON_COMPANION_URL || undefined,
      busy: () => server.controller.position.playing,
      buttons: bundledButtons(),
      addButtons,
      // Remembers that the Oh CRAP! button was dealt with, so one Jeremy removes stays removed.
      stateFile: path.join(app.getPath('userData'), 'companion-state.json'),
    });
    // Log changes, and each change of state (not every quiet minute).
    for (const step of result.steps ?? []) if (result.state === 'ok') logCompanion(companion.describeStep(step));
    if (result.state !== lastCompanionState) {
      if (result.state === 'ok') logCompanion(`set up: module ${result.version} in Companion at ${result.url}`);
      else if (result.state === 'waiting') logCompanion('changes are waiting until Live stops playing');
      else if (result.state === 'not-running') logCompanion(`Companion isn't running (${result.url})`);
      lastCompanionState = result.state;
    }
  } catch (err) {
    error = err;
    const msg = String(err && err.message ? err.message : err);
    if (lastCompanionState !== `error:${msg}`) logCompanion(`couldn't set up: ${msg}`);
    lastCompanionState = `error:${msg}`;
  } finally {
    companionRunning = false;
  }
  if (!interactive) return;
  // Asked from the menu on a Companion without the button page (its Ablecon connection was there
  // before, so its own buttons were kept): offer to add the page.
  if (!error && !addButtons && result?.state === 'ok' && !result.buttonPage && bundledButtons()) {
    const { response } = await ask({
      type: 'question',
      message: `Companion is set up (Ablecon module ${result.version})`,
      detail: 'Companion has no page called "Ablecon". Add the Ablecon Stream Deck buttons (15 keys: songs 1 to 10, Play, Stop, Next song, Next section) as a new page? Your other pages stay as they are.',
      buttons: ['Add the Buttons', 'Not Now'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) return keepCompanionSetUp({ interactive: true, addButtons: true });
  }
  showCompanionResult(result, error);
}

function showCompanionResult(result, error) {
  const changes = result?.steps?.map((s) => `• ${companion.describeStep(s)}`).join('\n');
  const messages = {
    absent: ["Companion isn't on this Mac", 'Install Bitfocus Companion 5.1 or newer and start it; Ablecon then sets up its Stream Deck module by itself.'],
    'not-running': ["Companion isn't running", `Start Companion on this Mac; Ablecon sets up its Stream Deck module within a minute. (Looked for it at ${result?.url}.)`],
    waiting: ['Waiting for Live to stop', 'Ablecon changes nothing in Companion while Live is playing. It finishes as soon as Live stops.'],
    ok: [`Companion is set up (Ablecon module ${result?.version})`, changes ? `Just now:\n${changes}` : 'Nothing needed changing.'],
  };
  const [message, detail] = error
    ? ["Couldn't set up Companion", `${error.message ?? error}\n\nDetails are in ${companionLog()}.`]
    : messages[result.state];
  ask({ type: error ? 'warning' : 'info', message, detail });
}

// ---- updates -------------------------------------------------------------------
// See src/update.ts and "Updating" in README.md. ABLECON_UPDATE_FEED points the
// app at another release feed and installs without asking; it is only for
// testing an update end to end.

const updateFeed = process.env.ABLECON_UPDATE_FEED;
const updateLog = () => path.join(app.getPath('userData'), 'update.log');

/** Each update step goes to update.log, so a failed update can be looked into afterwards. */
function logUpdate(msg) {
  server?.log(/failed|wasn't|can't/.test(msg) ? 'warn' : 'info', 'update', msg);
  const line = `${new Date().toISOString()} ${msg}\n`;
  fs.appendFile(updateLog(), line).catch(() => {});
  console.log(`Update: ${msg}`);
}

async function checkForUpdates({ offer, interactive = false }) {
  if (updating) return;
  try {
    const found = await updater.checkForUpdate({ current: app.getVersion(), arch: process.arch, api: updateFeed });
    if (found && found.version !== availableUpdate?.version) logUpdate(`Ablecon ${found.version} is available (this is ${app.getVersion()})`);
    availableUpdate = found;
    server.setUpdate(found);
    buildMenu();
    if (found && updateFeed) return await installUpdate(found, { confirm: false });
    if (found && (offer || interactive)) return await offerUpdate(found);
    if (!found && interactive) {
      await ask({ type: 'info', message: 'Ablecon is up to date', detail: `You have Ablecon ${app.getVersion()}, the newest version.` });
    }
  } catch (err) {
    logUpdate(`check failed: ${err && err.message ? err.message : err}`);
    if (interactive) ask({ type: 'warning', message: 'Could not check for updates', detail: String(err && err.message ? err.message : err) });
  }
}

async function offerUpdate(info) {
  const { response } = await ask({
    type: 'info',
    message: `Ablecon ${info.version} is available`,
    detail: `You have ${app.getVersion()}.\n\n${info.notes}\n\nUpdating quits and reopens Ablecon (phones and tablets reconnect by themselves). It won't install while Live is playing.`,
    buttons: ['Update Now', 'Release Notes', 'Later'],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 0) return await installUpdate(info, { confirm: true });
  if (response === 1) shell.openExternal(info.url);
}

/** Why this copy of Ablecon can't replace itself, or null. */
async function cannotSelfUpdate(bundle) {
  if (!app.isPackaged || !bundle) return 'Updates install only into the Ablecon app, not when running from source.';
  if (bundle.includes('/AppTranslocation/') || bundle.startsWith('/Volumes/')) {
    return 'Ablecon is running from the installer or a quarantined folder. Drag Ablecon into Applications, open it from there, and update again.';
  }
  try {
    await fs.access(path.dirname(bundle), fsConstants.W_OK);
    return null;
  } catch {
    return `Ablecon can't write to ${path.dirname(bundle)}, so it can't replace itself there.`;
  }
}

function setProgress(fraction) {
  if (win && !win.isDestroyed()) win.setProgressBar(fraction);
}

/** `confirm`: ask once more before quitting (not `ask`, which is the function that shows a question). */
async function installUpdate(info, { confirm }) {
  if (updating) return;
  const fail = async (message, detail) => {
    logUpdate(`${message}: ${detail}`);
    setProgress(-1);
    updating = false;
    const { response } = await ask({ type: 'warning', message, detail, buttons: ['Open Release Page', 'OK'], defaultId: 1, cancelId: 1 });
    if (response === 0) shell.openExternal(info.url);
  };
  const blocked = updater.blockedReason(server.controller);
  if (blocked) return fail(`Ablecon ${info.version} wasn't installed`, blocked);
  const bundle = updater.appBundleFromExe(app.getPath('exe'));
  const cannot = await cannotSelfUpdate(bundle);
  if (cannot) return fail(`Ablecon ${info.version} can't be installed automatically`, `${cannot}\n\nYou can download it from the release page instead.`);

  updating = true;
  logUpdate(`installing ${info.version} over ${app.getVersion()} at ${bundle}`);
  const work = path.join(app.getPath('userData'), 'update');
  const mount = path.join(work, 'mount');
  const staged = path.join(work, path.basename(bundle));
  const run = promisify(execFile);
  try {
    await fs.rm(work, { recursive: true, force: true });
    await fs.mkdir(mount, { recursive: true });
    setProgress(0);
    const dmg = await updater.downloadVerified(info, work, { onProgress: setProgress });
    logUpdate(`downloaded and checked ${info.dmgName}`);
    setProgress(2); // indeterminate while the app is copied out
    await run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, dmg]);
    try {
      await run('/usr/bin/ditto', [path.join(mount, 'Ablecon.app'), staged]);
    } finally {
      await run('/usr/bin/hdiutil', ['detach', mount, '-force']).catch(() => {});
    }
    const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', path.join(staged, 'Contents', 'Info.plist')]);
    if (stdout.trim() !== info.version) throw new Error(`the installer holds Ablecon ${stdout.trim()}, not ${info.version}`);
    logUpdate(`copied Ablecon ${info.version} out of the installer`);
    await fs.rm(dmg, { force: true });
  } catch (err) {
    return fail(`Ablecon ${info.version} wasn't installed`, String(err && err.message ? err.message : err));
  }

  // Live may have started while it downloaded.
  const nowBlocked = updater.blockedReason(server.controller);
  if (nowBlocked) return fail(`Ablecon ${info.version} wasn't installed`, `${nowBlocked} (It's downloaded; choose Update again when Live stops.)`);
  if (confirm) {
    const { response } = await ask({
      type: 'question',
      message: `Install Ablecon ${info.version} now?`,
      detail: 'Ablecon will quit and open again in a few seconds. Phones and tablets reconnect by themselves.',
      buttons: ['Install and Reopen', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) {
      logUpdate('cancelled before installing');
      setProgress(-1);
      updating = false;
      return;
    }
    // Live may have started while the question was on screen.
    const lastBlocked = updater.blockedReason(server.controller);
    if (lastBlocked) return fail(`Ablecon ${info.version} wasn't installed`, `${lastBlocked} (It's downloaded; choose Update again when Live stops.)`);
  }
  const script = path.join(work, 'swap.sh');
  let log;
  try {
    await fs.writeFile(script, updater.SWAP_SCRIPT, { mode: 0o755 });
    log = openSync(updateLog(), 'a');
  } catch (err) {
    return fail(`Ablecon ${info.version} wasn't installed`, String(err && err.message ? err.message : err));
  }
  const previous = path.join(app.getPath('userData'), 'previous-version');
  logUpdate('quitting so the new version can be put in place');
  spawn('/bin/sh', [script, String(process.pid), bundle, staged, previous], { detached: true, stdio: ['ignore', log, log] }).unref();
  app.quit();
}

// ---- other devices ------------------------------------------------------------

async function showAddresses() {
  const urls = server.urls;
  const { response } = await ask({
    type: 'info',
    message: 'Open Ablecon on a phone, tablet or laptop',
    detail: `Connect the device to the same network as this Mac, then open:\n\n${urls.join('\n')}`,
    buttons: ['Copy Address', 'Done'],
    defaultId: 1,
  });
  if (response === 0) clipboard.writeText(urls[0]);
}

function buildMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        availableUpdate
          ? { label: `Update to Ablecon ${availableUpdate.version}…`, click: () => offerUpdate(availableUpdate) }
          : { label: 'Check for Updates…', click: () => checkForUpdates({ offer: true, interactive: true }) },
        { label: 'Show Previous Version in Finder', click: showPreviousVersion },
        { type: 'separator' },
        // The page's own Settings (⚙), like any Mac app's.
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => win?.webContents.executeJavaScript('window.openSettings && window.openSettings()').catch(() => {}) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'Open on Other Devices…', accelerator: 'CmdOrCtrl+D', click: showAddresses },
        { label: 'Open in Browser', click: () => shell.openExternal(`http://127.0.0.1:${server.port}/`) },
        { type: 'separator' },
        { label: 'Install Remote Script in Ableton Live…', click: installScript },
        { label: 'Set Up Stream Deck (Companion)', click: () => keepCompanionSetUp({ interactive: true }) },
        { label: 'Show Setlist File in Finder', click: () => (existsSync(setlistPath()) ? shell.showItemInFolder(setlistPath()) : shell.openPath(app.getPath('userData'))) },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        // Electron's own Edit menu, written out so Session Builder can sit in it.
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Session Builder…', click: () => win?.webContents.executeJavaScript('window.openSessionBuilder && window.openSessionBuilder()').catch(() => {}) },
        { type: 'separator' },
        { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
      ],
    },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** The version before the last update, kept so it can be put back by hand. */
async function showPreviousVersion() {
  const previous = path.join(app.getPath('userData'), 'previous-version', 'Ablecon.app');
  if (existsSync(previous)) return shell.showItemInFolder(previous);
  await ask({
    type: 'info',
    message: 'No previous version kept yet',
    detail: 'After an update, the version before it is kept here so it can be put back: quit Ablecon, drag it into Applications and replace the newer one.',
  });
}

// The server keeps running with the window closed, so phones stay connected.
app.on('window-all-closed', () => {});
app.on('activate', () => server && showWindow());
app.on('before-quit', () => {
  if (server) server.close();
});
