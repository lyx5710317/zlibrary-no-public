import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkPrintFonts, readPeArchitecture, selectInstaller, windowsSignatureStatus } from '../scripts/check-desktop-artifacts.mjs';

test('desktop packages must include every PDF font subset, even those outside the smoke sample', () => {
  const font = Buffer.alloc(64);
  font.write('wOF2');
  font.writeUInt32BE(font.length, 8);
  const css = Buffer.from('url(./files/one.woff2) url(./files/two.woff2)');
  const read = file => file.endsWith('.css') ? css : font;
  checkPrintFonts(read);
  assert.throws(() => checkPrintFonts(file => file.endsWith('jp/files/two.woff2') ? font.subarray(0, 56) : read(file)),
    /truncated PDF font two/);
  assert.throws(() => checkPrintFonts(() => Buffer.alloc(0)), /Missing PDF font/);
});

test('PE verifier distinguishes setup bootstrap architecture from the Electron payload', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-pe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.alloc(134);
  bytes.write('MZ', 0, 'ascii');
  bytes.writeUInt32LE(128, 0x3c);
  bytes.writeUInt32LE(0x4550, 128);
  const file = path.join(directory, 'test.exe');
  for (const [machine, expected] of [[0x014c, 'ia32'], [0x8664, 'x64'], [0xaa64, 'arm64']]) {
    bytes.writeUInt16LE(machine, 132);
    await writeFile(file, bytes);
    assert.equal(await readPeArchitecture(file), expected);
  }
  bytes.writeUInt16LE(0, 132);
  await writeFile(file, bytes);
  await assert.rejects(readPeArchitecture(file), /Unknown Windows PE architecture/);
  await writeFile(file, bytes.subarray(0, 131));
  await assert.rejects(readPeArchitecture(file), /Invalid Windows PE header/);
});

test('Windows release verification requires trusted Authenticode signatures', () => {
  assert.equal(windowsSignatureStatus('NotSigned', false), 'unsigned');
  assert.equal(windowsSignatureStatus('Valid', false), 'valid');
  assert.equal(windowsSignatureStatus('Valid', true), 'valid');
  assert.throws(() => windowsSignatureStatus('NotSigned', true), /NotSigned/);
  assert.throws(() => windowsSignatureStatus('HashMismatch', false), /HashMismatch/);
  assert.throws(() => windowsSignatureStatus('NotTrusted', true), /NotTrusted/);
});

test('installer selection rejects unrelated files and ambiguous output directories', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-installer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const installer = path.join(directory, 'Z-Library.dmg');
  const evidence = path.join(directory, 'build-evidence.json');
  await writeFile(installer, '');
  await writeFile(evidence, '{}');
  assert.equal(await selectInstaller(installer, '.dmg'), installer);
  assert.equal(await selectInstaller(directory, '.dmg'), installer);
  await assert.rejects(selectInstaller(evidence, '.dmg'), /Expected a \.dmg installer/);
  await writeFile(path.join(directory, 'other.dmg'), '');
  await assert.rejects(selectInstaller(directory, '.dmg'), /found 2/);
});
