// Volume faders: moving a channel's (and the master's) fader in Live, against the fake Live over UDP.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LiveClient } from '../src/liveClient.ts';
import { Controller } from '../src/controller.ts';
import { FakeLive, demoSet } from './fakeLive.ts';

async function setup(opts: { oldScript?: boolean } = {}) {
  const fake = new FakeLive(demoSet());
  fake.oldScript = !!opts.oldScript;
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 500, heartbeatMs: 60_000 });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-fader-'));
  const controller = new Controller(client, path.join(dir, 's.json'));
  controller.scanSettleMs = 5;
  await controller.init();
  await client.start();
  const end = Date.now() + 3000;
  while (controller.tracks.length === 0) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
  return { fake, controller, done: () => { client.stop(); fake.close(); } };
}

test('each channel and the master show their fader level as Live reports it', async () => {
  const { controller, done } = await setup();
  try {
    assert.deepEqual(controller.tracks[1].volume, { value: 0.85, text: '0.0 dB' });
    assert.deepEqual(controller.snapshot().masterVolume, { value: 0.85, text: '0.0 dB' });
  } finally {
    done();
  }
});

test('moving a fader sets it in Live at once, the page sees it, and the range is kept', async () => {
  const { fake, controller, done } = await setup();
  try {
    await controller.setVolume(1, 'Keys', 0.7);
    assert.equal(fake.volumeOf(1).value, 0.7);
    assert.equal(controller.tracks[1].volume!.value, 0.7, 'shown straight away');
    assert.match(controller.tracks[1].volume!.text!, /^-\d+\.\d dB$/);
    await controller.setVolume(1, 'Keys', 3);
    assert.equal(fake.volumeOf(1).value, 1, 'no further than +6 dB');
    await controller.setVolume(-1, 'Master', 0.6);
    assert.equal(fake.volumeOf(-1).value, 0.6);
    assert.equal(controller.masterVolume!.value, 0.6);
    await assert.rejects(controller.setVolume(1, 'Synth', 0.5), /moved or been renamed/);
    await assert.rejects(controller.setVolume(1, 'Keys', Number.NaN), /number/);
    assert.equal(fake.volumeOf(1).value, 1, 'nothing changed');
  } finally {
    done();
  }
});

test('the fake shows the levels Live 12 showed on Jeremy\'s set', async () => {
  const fake = new FakeLive(demoSet());
  for (const [value, text] of [[1, '6.0 dB'], [0.85, '0.0 dB'], [0.7, '-6.0 dB'], [0.5, '-14.0 dB'], [0, '-inf dB'], [0.6019, '-9.924 dB'], [0.851, '0.04 dB']] as const) {
    fake.volumes.set(1, value);
    assert.equal(fake.volumeOf(1).text, text, `${value}`);
  }
});

test('dragging a fader doesn\'t pile up reads of the whole mixer', async () => {
  const { fake, controller, done } = await setup();
  try {
    const before = fake.calls.filter((c) => c.method === 'mixer').length;
    // Live reports a change for every step of a drag; each would ask for the mixer again.
    await Promise.all(Array.from({ length: 20 }, () => controller.refreshTracks()));
    const reads = fake.calls.filter((c) => c.method === 'mixer').length - before;
    assert.ok(reads <= 2, `${reads} mixer reads for 20 changes`);
  } finally {
    done();
  }
});

test('with an older Remote Script, faders say to update it and nothing else breaks', async () => {
  const { controller, done } = await setup({ oldScript: true });
  try {
    assert.equal(controller.tracks[1].volume, undefined);
    assert.equal(controller.masterVolume, null);
    await assert.rejects(controller.setVolume(1, 'Keys', 0.7), /newer Remote Script/);
    await controller.setMute(1, 'Keys', true);
    assert.equal(controller.tracks[1].muted, true);
  } finally {
    done();
  }
});
