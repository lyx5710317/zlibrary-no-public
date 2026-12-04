import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { buildAppIcons } from '../scripts/export-app-icons.mjs';

const readIcon = name => readFile(new URL(`../desktop/${name}`, import.meta.url));

function decodeIco(ico) {
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4);
  const frames = new Map();
  let nextOffset = 6 + count * 16;
  for (let index = 0; index < count; index++) {
    const entry = 6 + index * 16;
    const size = ico[entry] || 256;
    assert.equal(ico[entry + 1] || 256, size);
    assert.equal(ico.readUInt16LE(entry + 4), 1);
    assert.equal(ico.readUInt16LE(entry + 6), 32);
    assert.equal(ico.readUInt32LE(entry + 12), nextOffset);
    const end = nextOffset + ico.readUInt32LE(entry + 8);
    frames.set(size, PNG.sync.read(ico.subarray(nextOffset, end)));
    nextOffset = end;
  }
  assert.equal(nextOffset, ico.length);
  return frames;
}

function decodeIcns(icns) {
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);
  assert.equal(icns.subarray(8, 12).toString('ascii'), 'TOC ');
  const contentsEnd = 8 + icns.readUInt32BE(12);
  const frames = new Map();
  let nextOffset = contentsEnd;
  for (let index = 16; index < contentsEnd; index += 8) {
    const header = icns.subarray(index, index + 8);
    assert.deepEqual(icns.subarray(nextOffset, nextOffset + 8), header);
    const end = nextOffset + header.readUInt32BE(4);
    frames.set(header.subarray(0, 4).toString('ascii'), PNG.sync.read(icns.subarray(nextOffset + 8, end)));
    nextOffset = end;
  }
  assert.equal(nextOffset, icns.length);
  return frames;
}

test('both desktop icon containers match the same transparent app icon master', async () => {
  const [master, windows, mac] = await Promise.all([
    readIcon('app-icon.png'), readIcon('app-icon.ico'), readIcon('app-icon.icns'),
  ]);
  const expected = buildAppIcons(master);
  const windowsFrames = decodeIco(windows);
  const macFrames = decodeIcns(mac);
  const expectedWindows = decodeIco(expected.ico);
  const expectedMac = decodeIcns(expected.icns);
  assert.deepEqual([...windowsFrames.keys()], [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]);
  const macSizes = {
    icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512,
    ic10: 1024, ic11: 32, ic12: 64, ic13: 256, ic14: 512,
  };
  assert.deepEqual([...macFrames.keys()], Object.keys(macSizes));
  for (const [frames, originals] of [[windowsFrames, expectedWindows], [macFrames, expectedMac]]) {
    for (const [key, frame] of frames) {
      const size = typeof key === 'number' ? key : macSizes[key];
      assert.equal(frame.width, size);
      assert.equal(frame.height, size);
      assert.ok(frame.data.equals(originals.get(key).data), `Stale icon frame: ${key}`);
    }
  }
});

test('the icon exporter rejects an opaque square canvas', () => {
  const opaque = new PNG({ width: 1024, height: 1024 });
  opaque.data.fill(255);
  assert.throws(() => buildAppIcons(PNG.sync.write(opaque)), /transparent corners/);
});
