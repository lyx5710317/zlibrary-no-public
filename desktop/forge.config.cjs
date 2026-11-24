const { execFile } = require('node:child_process');
const { realpathSync, statSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const packagedFiles = new Set([
  'desktop', 'src', 'public', 'node_modules', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
]);
const electronChecksums = require('electron/checksums.json');
const windowsIcon = path.join(__dirname, 'app-icon.ico');
const signingExtensions = new Set(['.pfx', '.p12', '.p8']);
const windowsCredentials = ['ZLIB_WINDOWS_CERTIFICATE_FILE', 'ZLIB_WINDOWS_CERTIFICATE_PASSWORD'];
const macCredentials = [
  'ZLIB_MAC_SIGN_IDENTITY', 'ZLIB_MAC_NOTARY_API_KEY_FILE', 'ZLIB_MAC_NOTARY_API_KEY_ID', 'ZLIB_MAC_NOTARY_API_ISSUER',
];

function signingFile(name, extensions) {
  let file;
  try {
    file = realpathSync(process.env[name]);
    const info = statSync(file);
    if (!info.isFile() || !info.size || !extensions.includes(path.extname(file).toLowerCase())) throw new Error();
  } catch {
    throw new Error(`${name} must name a nonempty ${extensions.join(' or ')} file.`);
  }
  const relative = path.relative(realpathSync(path.join(__dirname, '..')), file);
  if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    throw new Error(`${name} must be stored outside the project directory.`);
  }
  return file;
}

function getSigningOptions() {
  const mode = process.env.ZLIB_DESKTOP_SIGN;
  const supplied = names => names.some(name => Boolean(process.env[name]));
  if (!mode || mode === '0') {
    if (supplied([...windowsCredentials, ...macCredentials])) {
      throw new Error('Desktop signing credentials require ZLIB_DESKTOP_SIGN=1.');
    }
    return {};
  }
  if (mode !== '1') throw new Error('ZLIB_DESKTOP_SIGN must be 0 or 1.');

  const platform = process.platform;
  if (platform !== 'win32' && platform !== 'darwin') {
    throw new Error('Signed desktop builds require a native Windows or macOS host.');
  }
  const windows = platform === 'win32';
  if (supplied(windows ? macCredentials : windowsCredentials)) {
    throw new Error('Desktop signing credentials must match the build host.');
  }
  const missing = (windows ? windowsCredentials : macCredentials).filter(name => !process.env[name]?.trim());
  if (missing.length) throw new Error(`Missing desktop signing configuration: ${missing.join(', ')}.`);

  if (windows) {
    // windows-sign logs its signtool arguments in debug mode, including /p.
    if (require('debug').enabled('electron-windows-sign') || process.env.WINDOWS_SIGN_HOOK_MODULE_PATH) {
      throw new Error('Disable electron-windows-sign debug logging and custom hooks before signing.');
    }
    const certificateFile = signingFile('ZLIB_WINDOWS_CERTIFICATE_FILE', ['.pfx', '.p12']);
    // Squirrel serializes its signing options into a temporary executable. Keep
    // the password in the child process environment rather than those options.
    process.env.WINDOWS_CERTIFICATE_PASSWORD = process.env.ZLIB_WINDOWS_CERTIFICATE_PASSWORD;
    return { platform, windowsSign: { certificateFile, hashes: ['sha256'], signWithParams: [] } };
  }

  return {
    platform,
    osxSign: { identity: process.env.ZLIB_MAC_SIGN_IDENTITY.trim(), continueOnError: false },
    osxNotarize: {
      appleApiKey: signingFile('ZLIB_MAC_NOTARY_API_KEY_FILE', ['.p8']),
      appleApiKeyId: process.env.ZLIB_MAC_NOTARY_API_KEY_ID.trim(),
      appleApiIssuer: process.env.ZLIB_MAC_NOTARY_API_ISSUER.trim(),
    },
  };
}

const { platform, windowsSign, osxSign, osxNotarize } = getSigningOptions();

async function signDiskImages(_configuration, results) {
  const images = results.flatMap(result => result.artifacts).filter(file => path.extname(file) === '.dmg');
  if (!images.length) throw new Error('The signed macOS build did not produce a DMG.');
  const run = promisify(execFile);
  const { appleApiKey, appleApiKeyId, appleApiIssuer } = osxNotarize;
  for (const file of images) {
    await run('/usr/bin/codesign', ['--force', '--sign', osxSign.identity, '--timestamp', file], { timeout: 120_000 });
    const { stdout } = await run('/usr/bin/xcrun', [
      'notarytool', 'submit', file, '--key', appleApiKey, '--key-id', appleApiKeyId, '--issuer', appleApiIssuer,
      '--wait', '--output-format', 'json',
    ], { timeout: 1_200_000 });
    if (JSON.parse(stdout).status !== 'Accepted') throw new Error('Apple rejected notarization of the desktop disk image.');
    await run('/usr/bin/xcrun', ['stapler', 'staple', file], { timeout: 120_000 });
  }
  return results;
}

module.exports = {
  packagerConfig: {
    name: 'Z-Library',
    executableName: 'Z-Library',
    appBundleId: 'com.zlibrarylocallibrary.desktop',
    asar: true,
    ...(process.platform === 'win32' ? { icon: windowsIcon } : {}),
    download: { checksums: electronChecksums },
    ...(windowsSign ? { windowsSign: { ...windowsSign, continueOnError: false } } : {}),
    ...(osxSign ? { osxSign, osxNotarize } : {}),
    ignore(file) {
      if (!file) return false;
      const [rootEntry] = file.replaceAll('\\', '/').replace(/^\//, '').split('/');
      return !packagedFiles.has(rootEntry) || signingExtensions.has(path.extname(file).toLowerCase());
    },
  },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'zlibrary_local_library',
        setupExe: 'Z-Library-Setup.exe',
        setupIcon: windowsIcon,
        ...(windowsSign ? { windowsSign } : {}),
      },
    },
    {
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: { format: 'ULFO' },
    },
  ],
  ...(platform ? {
    hooks: {
      async prePackage(_configuration, target) {
        if (target !== platform) throw new Error('The signed target must match the build host.');
      },
      ...(osxSign ? { postMake: signDiskImages } : {}),
    },
  } : {}),
};
