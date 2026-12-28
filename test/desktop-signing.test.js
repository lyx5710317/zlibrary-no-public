import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const configuration = fileURLToPath(new URL('../desktop/forge.config.cjs', import.meta.url));
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:ZLIB_DESKTOP_SIGN$|ZLIB_WINDOWS_|ZLIB_MAC_|WINDOWS_CERTIFICATE_PASSWORD$|WINDOWS_SIGN_HOOK_MODULE_PATH$|DEBUG$)/i.test(name)));

function loadConfiguration(platform, values = {}, check = '', prepare = '') {
  const script = `
    const assert = require('node:assert/strict');
    Object.defineProperty(process, 'platform', { value: process.argv[1] });
    ${prepare}
    (async () => {
      const config = require(process.argv[2]);
      ${check}
    })().catch(error => { console.error(error.message); process.exitCode = 1; });
  `;
  const result = spawnSync(process.execPath, ['-e', script, platform, configuration], {
    env: { ...environment, ...values }, encoding: 'utf8', windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

async function fixture(t, suffix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-signing-test-'));
  const file = path.join(directory, `fixture${suffix}`);
  t.after(async () => {
    await rm(file, { force: true });
    await rmdir(directory);
  });
  await writeFile(file, 'fixture for configuration validation only');
  return file;
}

test('native macOS validation builds seal the app with an ad hoc signature without notarizing', () => {
  for (const platform of ['win32', 'darwin']) {
    const result = loadConfiguration(platform, {}, `
      assert.equal(config.packagerConfig.windowsSign, undefined);
      assert.equal(config.packagerConfig.osxSign, undefined);
      assert.equal(config.packagerConfig.osxNotarize, undefined);
      const installer = config.makers[0];
      assert.equal(installer.name, 'inno');
      assert.deepEqual(installer.defaultPlatforms, ['win32']);
      assert.equal(installer.isSupportedOnCurrentPlatform(), process.platform === 'win32');
      assert.equal(installer.config?.windowsSign, undefined);
      assert.equal(config.hooks.postMake, undefined);
      await config.hooks.prePackage(config, process.platform);
      if (process.platform === 'darwin') {
        const { optionsForFile, ...signing } = config.packagerConfig.osxSign;
        assert.deepEqual(signing, {
          identity: '-', identityValidation: false, preAutoEntitlements: false,
          preEmbedProvisioningProfile: false, continueOnError: false,
        });
        assert.deepEqual(optionsForFile(), { hardenedRuntime: false });
      } else {
        assert.equal(config.packagerConfig.osxSign, undefined);
      }
      assert.equal(config.packagerConfig.ignore('/desktop/forge.config.cjs'), false);
      assert.equal(config.packagerConfig.ignore('/desktop/app-icon.png'), false);
      assert.equal(config.packagerConfig.ignore('/desktop/tray.png'), process.platform === 'win32');
      assert.equal(config.packagerConfig.ignore('/desktop/app-icon.ico'), true);
      assert.equal(config.packagerConfig.ignore('/desktop/app-icon.icns'), true);
      for (const file of ['/desktop/a.pfx', '/desktop/a.P12', '/src/keys/a.p8', '/.local/a.pfx']) {
        assert.equal(config.packagerConfig.ignore(file), true);
      }
    `);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('desktop signing refuses partial, unrequested, and off-platform settings', () => {
  const examples = [
    ['win32', { ZLIB_DESKTOP_SIGN: '1' }, /ZLIB_WINDOWS_CERTIFICATE_FILE.*ZLIB_WINDOWS_CERTIFICATE_PASSWORD/],
    ['darwin', { ZLIB_DESKTOP_SIGN: '1' }, /ZLIB_MAC_SIGN_IDENTITY.*ZLIB_MAC_NOTARY_API_ISSUER/],
    ['win32', { ZLIB_WINDOWS_CERTIFICATE_PASSWORD: 'fixture-secret' }, /require ZLIB_DESKTOP_SIGN=1/],
    ['win32', { ZLIB_DESKTOP_SIGN: '1', ZLIB_MAC_SIGN_IDENTITY: 'fixture identity' }, /must match the build host/],
    ['linux', { ZLIB_DESKTOP_SIGN: '1' }, /native Windows or macOS host/],
    ['win32', { ZLIB_DESKTOP_SIGN: 'false' }, /must be 0 or 1/],
  ];
  for (const [platform, values, message] of examples) {
    const result = loadConfiguration(platform, values);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /fixture-secret/);
  }
});

test('Windows signs both package and installer without serializing the certificate password', async t => {
  const file = await fixture(t, '.pfx');
  const values = {
    ZLIB_DESKTOP_SIGN: '1', ZLIB_WINDOWS_CERTIFICATE_FILE: file, ZLIB_WINDOWS_CERTIFICATE_PASSWORD: 'fixture-secret',
  };
  const result = loadConfiguration('win32', values, `
    const { realpathSync } = require('node:fs');
    const options = config.makers[0].config.windowsSign;
    assert.equal(options.certificateFile, realpathSync(process.env.ZLIB_WINDOWS_CERTIFICATE_FILE));
    assert.deepEqual(options.hashes, ['sha256']);
    assert.deepEqual(config.packagerConfig.windowsSign, { ...options, continueOnError: false });
    assert.equal(process.env.WINDOWS_CERTIFICATE_PASSWORD, 'fixture-secret');
    assert.doesNotMatch(JSON.stringify(config), /fixture-secret/);
    await assert.rejects(config.hooks.prePackage(null, 'darwin'), /must match the build host/);
  `);
  assert.equal(result.status, 0, result.stderr);
  const debug = loadConfiguration('win32', { ...values, DEBUG: 'electron-*' });
  assert.equal(debug.status, 1);
  assert.match(debug.stderr, /Disable electron-windows-sign debug logging/);
  assert.doesNotMatch(debug.stderr, /fixture-secret/);
  const missing = loadConfiguration('win32', { ...values, ZLIB_WINDOWS_CERTIFICATE_FILE: file + '.missing' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ZLIB_WINDOWS_CERTIFICATE_FILE must name a nonempty/);
});

test('macOS signs and notarizes the app and applies the same requirement to the disk image', async t => {
  const key = await fixture(t, '.p8');
  const values = {
    ZLIB_DESKTOP_SIGN: '1', ZLIB_MAC_SIGN_IDENTITY: 'Developer ID Application: Fixture',
    ZLIB_MAC_NOTARY_API_KEY_FILE: key, ZLIB_MAC_NOTARY_API_KEY_ID: 'TESTKEY000',
    ZLIB_MAC_NOTARY_API_ISSUER: '79c6a6d1-44d5-418a-b193-f74c9464db6b',
  };
  const result = loadConfiguration('darwin', values, `
    const { realpathSync } = require('node:fs');
    assert.deepEqual(config.packagerConfig.osxSign, {
      identity: process.env.ZLIB_MAC_SIGN_IDENTITY, continueOnError: false,
    });
    await config.hooks.prePackage(config, 'darwin');
    assert.equal(config.packagerConfig.osxSign.identity, process.env.ZLIB_MAC_SIGN_IDENTITY);
    assert.equal(config.packagerConfig.osxNotarize.appleApiKey, realpathSync(process.env.ZLIB_MAC_NOTARY_API_KEY_FILE));
    assert.equal(config.packagerConfig.osxNotarize.appleApiKeyId, process.env.ZLIB_MAC_NOTARY_API_KEY_ID);
    assert.equal(config.packagerConfig.osxNotarize.appleApiIssuer, process.env.ZLIB_MAC_NOTARY_API_ISSUER);
    const results = [{ artifacts: ['fixture.dmg'] }];
    assert.equal(await config.hooks.postMake(null, results), results);
    assert.deepEqual(commands.map(([tool, args]) => [tool, args[0]]), [
      ['/usr/bin/codesign', '--force'], ['/usr/bin/xcrun', 'notarytool'], ['/usr/bin/xcrun', 'stapler'],
    ]);
    assert.ok(commands[1][1].includes('fixture.dmg'));
    await assert.rejects(config.hooks.postMake(null, [{ artifacts: [] }]), /did not produce a DMG/);
  `, `
    const commands = [];
    require('node:child_process').execFile = (tool, args, options, done) => {
      commands.push([tool, args]);
      done(null, { stdout: '{"status":"Accepted"}' });
    };
  `);
  assert.equal(result.status, 0, result.stderr);
});
