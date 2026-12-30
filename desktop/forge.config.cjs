const { execFile } = require('node:child_process');
const { realpathSync, statSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const MakerDMG = require('./maker-dmg.cjs');
const MakerWindows = require('./maker-windows.cjs');

const packagedFiles = new Set([
  'desktop', 'src', 'public', 'node_modules', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
]);
const electronChecksums = require('electron/checksums.json');
const windowsIcon = path.join(__dirname, 'app-icon.ico');
const bundledSkills = path.resolve(__dirname, '..', 'skills');
const pdfRuntime = path.resolve(__dirname, '..', '.local', 'pdf-runtime', 'dist', 'pdf-ocr');
const llamaRuntime = path.resolve(__dirname, '..', '.local', 'llama-runtime', 'dist', 'llama-runtime');
const kindleRuntime = path.resolve(__dirname, '..', '.local', 'kindle-runtime', 'dist', 'kindle-runtime');
const kindleWriterRuntime = path.resolve(__dirname, '..', '.local', 'epub3-kindle-runtime', 'dist', 'epub3-kindle');
const signingExtensions = new Set(['.pfx', '.p12', '.p8']);
const buildOnlyIcons = new Set(['desktop/app-icon.ico', 'desktop/app-icon.icns']);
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

function ignorePackagedFile(file, target) {
  if (!file) return false;
  const relative = file.replaceAll('\\', '/').replace(/^\//, '');
  const [rootEntry] = relative.split('/');
  return !packagedFiles.has(rootEntry) || signingExtensions.has(path.extname(file).toLowerCase())
    || buildOnlyIcons.has(relative) || (target === 'win32' && relative === 'desktop/tray.png');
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
    extraResource: [bundledSkills],
    icon: path.join(__dirname, 'app-icon'),
    download: { checksums: electronChecksums },
    ...(windowsSign ? { windowsSign: { ...windowsSign, continueOnError: false } } : {}),
    ...(osxSign ? { osxSign, osxNotarize } : {}),
    ignore: ignorePackagedFile,
  },
  makers: [
    windowsSign ? {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'zlibrary_local_library',
        setupExe: 'Z-Library-Setup.exe',
        setupIcon: windowsIcon,
        iconUrl: 'https://raw.githubusercontent.com/lyx5710317/zlibrary-no-public/main/desktop/app-icon.ico',
        ...(windowsSign ? { windowsSign } : {}),
      },
    } : new MakerWindows(),
    new MakerDMG(),
  ],
  hooks: {
    async prePackage(configuration, target) {
      if (platform && target !== platform) throw new Error('The signed target must match the build host.');
      configuration.packagerConfig.ignore = file => ignorePackagedFile(file, target);
      if (target === 'darwin') {
        // Compile in the staging bundle before signing. Upgrading an installed
        // copy needs no developer tools, shell script or privileged service.
        const hooks = configuration.packagerConfig.afterCopyExtraResources ??= [];
        hooks.push(async ({ buildPath }) => {
          const helper = path.join(buildPath, 'Z-Library.app', 'Contents', 'Resources', 'zlibrary-update');
          await promisify(execFile)('/usr/bin/xcrun', [
            'clang', '-arch', 'arm64', '-mmacosx-version-min=12.0', '-Os', '-Wall', '-Wextra', '-Werror',
            path.resolve(__dirname, '..', 'scripts', 'mac-update.c'), '-o', helper,
          ], { timeout: 120_000 });
        });
      }
      if (process.platform === 'darwin' && target === 'darwin' && !osxSign) {
        // Seal the validation bundle. Ad hoc signatures have no Developer ID team for hardened library validation.
        configuration.packagerConfig.osxSign = {
          identity: '-', identityValidation: false, preAutoEntitlements: false,
          preEmbedProvisioningProfile: false, continueOnError: false,
          optionsForFile: () => ({ hardenedRuntime: false }),
        };
      }
    },
    async generateAssets(configuration, target, arch) {
      if (!['win32', 'darwin'].includes(target)) return;
      const mac = target === 'darwin';
      if (process.platform !== target || arch !== (mac ? 'arm64' : 'x64')) throw new Error('Conversion tools require a native Windows x64 or Apple Silicon build host.');
      const interpreter = process.env.ZLIB_PDF_BUILD_PYTHON;
      const script = path.resolve(__dirname, '..', 'scripts', 'build-pdf-runtime.py');
      try {
        await promisify(execFile)(interpreter || (mac ? 'python3.11' : 'py'), interpreter || mac ? [script] : ['-3.11', script],
          { windowsHide: true, timeout: 1_200_000, maxBuffer: 8 * 1024 * 1024 });
      } catch (error) {
        throw new Error(`Could not build bundled PDF OCR. Verify that 64-bit Python 3.11 is available to the builder.\n${error.stderr || error.message}`, { cause: error });
      }
      const modelBuild = path.resolve(__dirname, '..', 'scripts', 'build-llama-runtime.mjs');
      try {
        if (!mac) await promisify(execFile)(process.execPath, [modelBuild], { windowsHide: true, timeout: 540_000 });
      } catch (error) {
        throw new Error(`Could not bundle the Windows llama.cpp runtime.\n${error.stderr || error.message}`, { cause: error });
      }
      const kindleBuild = path.resolve(__dirname, '..', 'scripts', 'build-kindle-runtime.mjs');
      try {
        await promisify(execFile)(process.execPath, [kindleBuild], { windowsHide: true, timeout: 960_000 });
      } catch (error) {
        throw new Error(`Could not build the bundled MOBI and AZW3 runtime.\n${error.stderr || error.message}`, { cause: error });
      }
      const kindleWriterBuild = path.resolve(__dirname, '..', 'scripts', 'build-epub3-kindle-runtime.mjs');
      try {
        await promisify(execFile)(process.execPath, [kindleWriterBuild], { windowsHide: true, timeout: 120_000 });
      } catch (error) {
        throw new Error(`Could not bundle the desktop EPUB to AZW3 runtime.\n${error.stderr || error.message}`, { cause: error });
      }
      configuration.packagerConfig.extraResource = [bundledSkills, kindleRuntime, kindleWriterRuntime, ...(mac ? [] : [pdfRuntime, llamaRuntime, windowsIcon])];
      if (mac) {
        // fs.cp normally turns PyInstaller's relative framework links into absolute build-host paths.
        configuration.packagerConfig.afterCopyExtraResources = [async ({ buildPath }) => {
          const target = path.join(buildPath, 'Z-Library.app', 'Contents', 'Resources', 'pdf-ocr');
          await require('node:fs/promises').cp(pdfRuntime, target, { recursive: true, verbatimSymlinks: true });
        }];
      }
    },
    ...(osxSign ? { postMake: signDiskImages } : {}),
  },
};
