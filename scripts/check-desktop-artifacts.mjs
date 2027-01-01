import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const run = promisify(execFile);
const microsoftArchitectures = new Map([[0x014c, 'ia32'], [0x8664, 'x64'], [0xaa64, 'arm64']]);

export async function readPeArchitecture(file) {
  const handle = await open(file, 'r');
  try {
    const stub = Buffer.alloc(64);
    const { bytesRead } = await handle.read(stub, 0, stub.length, 0);
    if (bytesRead !== stub.length || stub.toString('ascii', 0, 2) !== 'MZ') throw new Error('Expected a Windows PE executable');
    const offset = stub.readUInt32LE(0x3c);
    const header = Buffer.alloc(6);
    const result = await handle.read(header, 0, header.length, offset);
    if (offset < stub.length || result.bytesRead !== header.length || header.readUInt32LE(0) !== 0x4550) {
      throw new Error('Invalid Windows PE header');
    }
    const arch = microsoftArchitectures.get(header.readUInt16LE(4));
    if (!arch) throw new Error('Unknown Windows PE architecture');
    return arch;
  } finally {
    await handle.close();
  }
}

export function windowsSignatureStatus(status, requireSigned) {
  if (status === 'Valid') return 'valid';
  if (status === 'NotSigned' && !requireSigned) return 'unsigned';
  throw new Error(`Windows Authenticode verification failed with status ${status}`);
}

export async function selectInstaller(location, extension) {
  const candidate = path.resolve(location);
  const info = await stat(candidate);
  if (info.isFile() && path.extname(candidate).toLowerCase() === extension) return candidate;
  if (!info.isDirectory()) throw new Error(`Expected a ${extension} installer`);
  const matches = (await readdir(candidate, { withFileTypes: true }))
    .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === extension);
  if (matches.length !== 1) throw new Error(`Expected one ${extension} installer in the supplied directory, found ${matches.length}`);
  return path.join(candidate, matches[0].name);
}

async function digest(file, algorithm = 'sha256') {
  const hash = createHash(algorithm);
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest('hex');
}

async function command(executable, args, env = process.env, timeout = 120000) {
  return run(executable, args, { env, timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
}

async function nativeOutput(executable, args) {
  const { stdout } = await command(executable, args, { ...process.env, LC_ALL: 'C' });
  return stdout.trim();
}

async function powershell(script, file) {
  const env = {
    ...process.env,
    ZLIB_ARTIFACT_TO_CHECK: file,
  };
  // A parent PowerShell 7 session can set an incompatible module path for Windows PowerShell.
  delete env.PSModulePath;
  const { stdout } = await command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], env);
  return stdout.trim();
}

const windowsMetadata = "$ErrorActionPreference = 'Stop'; $item = Get-Item -LiteralPath $env:ZLIB_ARTIFACT_TO_CHECK; $signature = Get-AuthenticodeSignature -LiteralPath $item.FullName; [pscustomobject]@{ ProductVersion = $item.VersionInfo.ProductVersion; Status = [string]$signature.Status } | ConvertTo-Json -Compress";

const squirrelMetadata = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$zip = [IO.Compression.ZipFile]::OpenRead($env:ZLIB_ARTIFACT_TO_CHECK)',
  'try {',
  "  if ($zip.Entries | Where-Object { $_.FullName -match '(^|/)model-feed(/|$)|\\.gguf$' } | Select-Object -First 1) { throw 'Squirrel package contains model weights' }",
  "  $manifests = @($zip.Entries | Where-Object { $_.FullName -match '^[^/]+\\.nuspec$' })",
  "  if ($manifests.Count -ne 1) { throw 'Expected one Squirrel package manifest' }",
  '  $reader = [IO.StreamReader]::new($manifests[0].Open())',
  '  try { [xml]$manifest = $reader.ReadToEnd() } finally { $reader.Dispose() }',
  "  $payload = $zip.GetEntry('lib/net45/resources/app.asar')",
  "  if (!$payload) { throw 'Squirrel package lacks the bundled application archive' }",
  "  $icon = $zip.GetEntry('lib/net45/resources/app-icon.ico')",
  "  if (!$icon) { throw 'Squirrel package lacks the bundled Windows icon' }",
  '  $sha = [Security.Cryptography.SHA256]::Create()',
  '  $stream = $payload.Open()',
  "  try { $digest = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() } finally { $stream.Dispose() }",
  '  $stream = $icon.Open()',
  "  try { $iconDigest = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() } finally { $stream.Dispose(); $sha.Dispose() }",
  '  [pscustomobject]@{ Id = [string]$manifest.package.metadata.id; Version = [string]$manifest.package.metadata.version; Payload = $digest; Icon = $iconDigest; IconUrl = [string]$manifest.package.metadata.iconUrl } | ConvertTo-Json -Compress',
  '} finally { $zip.Dispose() }',
].join('\n');

// A short PDF smoke test loads only the subsets needed by its sample text.
export function checkPrintFonts(read) {
  for (const family of ['noto-serif-tc', 'noto-serif-jp']) {
    const base = 'node_modules/@fontsource-variable/' + family + '/';
    const css = read(base + 'index.css').toString('utf8');
    const subsets = [...css.matchAll(/url\(\.\/files\/([a-z0-9-]+\.woff2)\)/g)];
    if (!subsets.length) throw new Error('Missing PDF font declarations for ' + family);
    for (const [, name] of subsets) {
      const bytes = read(base + 'files/' + name);
      if (bytes.length < 48 || bytes.toString('ascii', 0, 4) !== 'wOF2' || bytes.readUInt32BE(8) !== bytes.length) {
        throw new Error('Invalid or truncated PDF font ' + name);
      }
    }
  }
}

async function checkBundle(archive, expected, platform) {
  const { extractFile, listPackage } = await import('@electron/asar');
  const manifest = JSON.parse(extractFile(archive, 'package.json'));
  if (manifest.name !== expected.name || manifest.main !== expected.main || manifest.version !== expected.version) {
    throw new Error(`Packaged application manifest does not match ${expected.name} ${expected.version}`);
  }
  const entries = listPackage(archive).map(entry => entry.replaceAll('\\', '/'));
  // @electron/asar splits directory names using the host separator.
  checkPrintFonts(file => extractFile(archive, path.normalize(file)));
  if (entries.some(entry => /(^|\/)model-feed(\/|$)|\.gguf$/i.test(entry))) {
    throw new Error('Application archive contains model weights');
  }
  const windowIcon = platform === 'win32' ? '/desktop/app-icon.png' : '/desktop/tray.png';
  if (!entries.includes(windowIcon) || entries.includes('/desktop/app-icon.ico') || entries.includes('/desktop/app-icon.icns')
      || (platform === 'win32' && entries.includes('/desktop/tray.png'))) {
    throw new Error(`Unexpected application archive icons for ${platform}`);
  }
}

async function checkSquirrel(installer, appArchive, expectedVersion) {
  const directory = path.dirname(installer);
  const name = `zlibrary_local_library-${expectedVersion}-full.nupkg`;
  const packageFile = path.join(directory, name);
  const releases = (await readFile(path.join(directory, 'RELEASES'), 'utf8')).replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const matching = releases.map(line => line.trim().split(/\s+/)).filter(([, filename]) => filename === name);
  if (matching.length !== 1 || matching[0].length !== 3) throw new Error('Squirrel release list lacks a unique matching full package');
  const [sha1, , size] = matching[0];
  const [packageInfo, packageSha1, appSha] = await Promise.all([
    stat(packageFile), digest(packageFile, 'sha1'), digest(appArchive),
  ]);
  if (String(packageInfo.size) !== size || packageSha1 !== sha1.toLowerCase()) {
    throw new Error('Squirrel package size or digest does not match RELEASES');
  }
  const manifest = JSON.parse(await powershell(squirrelMetadata, packageFile));
  if (manifest.Id !== 'zlibrary_local_library' || manifest.Version !== expectedVersion || manifest.Payload !== appSha) {
    throw new Error('Squirrel package payload does not match the checked application');
  }
  const brandIcon = fileURLToPath(new URL('../desktop/app-icon.ico', import.meta.url));
  if (manifest.Icon !== await digest(brandIcon) || manifest.IconUrl !== 'https://raw.githubusercontent.com/lyx5710317/zlibrary-no-public/main/desktop/app-icon.ico') {
    throw new Error('Squirrel package does not use the ZlibraryNo Windows icon');
  }
  return { package: name, appArchiveSha256: appSha };
}

async function smokeTest(executable) {
  for (const name of ['check-desktop.mjs', 'check-opds.mjs', 'check-app-updates.mjs']) {
    const script = fileURLToPath(new URL(name, import.meta.url));
    const { stdout } = await command(process.execPath, [script, executable], process.env, 240000);
    process.stdout.write(stdout);
  }
}

async function checkWindows(options, expected) {
  const { app, installer, arch, requireSigned, smoke } = options;
  const archive = path.join(path.dirname(app), 'resources', 'app.asar');
  await checkBundle(archive, expected, 'win32');
  if (await readPeArchitecture(app) !== arch) throw new Error(`Windows application is not ${arch}`);
  const installerArch = await readPeArchitecture(installer);
  // Setup can have a 32-bit bootstrap even when its Electron payload is x64.
  if (installerArch !== 'ia32' && installerArch !== arch) throw new Error('Unexpected Windows setup bootstrap architecture');
  const appInfo = JSON.parse(await powershell(windowsMetadata, app));
  if (appInfo.ProductVersion !== expected.version) throw new Error('Windows file version differs from package metadata');
  const installerInfo = JSON.parse(await powershell(windowsMetadata, installer));
  const signatures = {
    app: windowsSignatureStatus(appInfo.Status, requireSigned),
    installer: windowsSignatureStatus(installerInfo.Status, requireSigned),
  };
  const inno = path.basename(path.dirname(path.dirname(installer))) === 'inno.windows';
  if (inno && installerInfo.ProductVersion?.trim() !== expected.version) throw new Error('Unexpected installer version');
  const payload = inno ? { inno: { appArchiveSha256: await digest(archive) } }
    : { squirrel: await checkSquirrel(installer, archive, expected.version) };
  if (smoke) await smokeTest(app);
  return { installerArch, appVersion: appInfo.ProductVersion, signatures, ...payload };
}

async function macSignature(file, requireSigned, diskImage = false) {
  let details;
  try {
    ({ stderr: details } = await command('codesign', ['--display', '--verbose=4', file], { ...process.env, LC_ALL: 'C' }));
  } catch (error) {
    if (diskImage && !requireSigned && /code object is not signed at all/i.test(error.stderr || '')) return 'unsigned';
    throw error;
  }
  const adHoc = /^Signature=adhoc$/m.test(details);
  const deep = diskImage ? [] : ['--deep'];
  await nativeOutput('codesign', ['--verify', ...deep, '--strict', file]);
  if (!requireSigned) return adHoc ? 'ad-hoc' : 'signature-verified';
  if (adHoc || !/^Authority=Developer ID Application:/m.test(details)) throw new Error('macOS release requires a Developer ID application signature');
  await nativeOutput('xcrun', ['stapler', 'validate', file]);
  if (!diskImage) await nativeOutput('spctl', ['--assess', '--type', 'execute', file]);
  return 'notarized';
}

async function checkMac(options, expected) {
  const { app, installer, arch, requireSigned, smoke } = options;
  if (path.extname(app) !== '.app') throw new Error('Expected a macOS .app bundle');
  const temp = await mkdtemp(path.join(tmpdir(), 'zlib-desktop-artifact-'));
  const mount = path.join(temp, 'mounted');
  const installed = path.join(temp, 'installed', path.basename(app));
  let attached = false;
  try {
    await mkdir(mount);
    await mkdir(path.dirname(installed));
    await nativeOutput('hdiutil', ['verify', installer]);
    const installerSignature = await macSignature(installer, requireSigned, true);
    await nativeOutput('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, installer]);
    attached = true;
    if (await readlink(path.join(mount, 'Applications')) !== '/Applications') throw new Error('Disk image lacks the Applications shortcut');
    const mounted = path.join(mount, path.basename(app));
    await nativeOutput('ditto', [mounted, installed]);
    const info = path.join(installed, 'Contents', 'Info.plist');
    const version = await nativeOutput('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', info]);
    if (version !== expected.version) throw new Error('macOS application version differs from package metadata');
    const icon = await nativeOutput('plutil', ['-extract', 'CFBundleIconFile', 'raw', info]);
    if (path.basename(icon) !== icon || path.extname(icon) !== '.icns') throw new Error('Invalid macOS bundle icon name');
    const appIconSha256 = await digest(path.join(installed, 'Contents', 'Resources', icon));
    if (appIconSha256 !== await digest(fileURLToPath(new URL('../desktop/app-icon.icns', import.meta.url)))) {
      throw new Error('macOS application icon does not match the ZlibraryNo artwork');
    }
    const executableName = await nativeOutput('plutil', ['-extract', 'CFBundleExecutable', 'raw', info]);
    if (executableName !== 'Z-Library') throw new Error('Unexpected macOS bundle executable');
    const executable = path.join(installed, 'Contents', 'MacOS', executableName);
    const slices = (await nativeOutput('lipo', ['-archs', executable])).split(/\s+/);
    const expectedSlice = arch === 'x64' ? 'x86_64' : arch;
    if (slices.length !== 1 || slices[0] !== expectedSlice) throw new Error(`macOS app does not match architecture ${arch}`);
    const helper = path.join(installed, 'Contents', 'Resources', 'zlibrary-update');
    const helperInfo = await lstat(helper);
    if (!helperInfo.isFile() || !(helperInfo.mode & 0o111)) throw Error('Missing macOS update executable');
    const helperSlices = (await nativeOutput('lipo', ['-archs', helper])).split(/\s+/);
    if (!helperSlices.includes(expectedSlice)) throw Error(`macOS update helper does not support ${arch}`);
    await nativeOutput('codesign', ['--verify', '--strict', helper]);
    const relativeArchive = path.join('Contents', 'Resources', 'app.asar');
    const archive = path.join(installed, relativeArchive);
    await checkBundle(archive, expected, 'darwin');
    const appArchiveSha256 = await digest(archive);
    if (appArchiveSha256 !== await digest(path.join(app, relativeArchive))) throw new Error('Installed DMG app differs from the checked package');
    const appSignature = await macSignature(installed, requireSigned);
    if (smoke) {
      await smokeTest(executable);
      // Run against the installed bundle so missing or broken DMG resources fail validation.
      const script = fileURLToPath(new URL('check-conversion-matrix.mjs', import.meta.url));
      const { stdout } = await command(process.execPath, [script, executable], process.env, 480000);
      process.stdout.write(stdout);
    }
    return { appVersion: version, signatures: { app: appSignature, installer: installerSignature }, appArchiveSha256, appIconSha256 };
  } finally {
    // Detach the image before touching the temporary directory.
    if (attached) await nativeOutput('hdiutil', ['detach', mount]);
    await rm(temp, { recursive: true, force: true });
  }
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      platform: { type: 'string' }, arch: { type: 'string' }, app: { type: 'string' },
      installer: { type: 'string' }, output: { type: 'string' }, version: { type: 'string' },
      'require-signed': { type: 'boolean' }, smoke: { type: 'boolean' },
    },
  });
  const { platform, arch, app, installer, output } = values;
  if (!['win32', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch) || !app || !installer || !output) {
    throw new Error('Use --platform win32|darwin --arch x64|arm64 --app <path> --installer <path> --output <directory>');
  }
  if (process.platform !== platform) throw new Error('Run the artifact check on the matching operating system');
  const expected = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const suppliedVersion = values.version;
  if (suppliedVersion) expected.version = suppliedVersion;
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(expected.version)) throw new Error('Expected a three-part release version');
  const requireSigned = values['require-signed'] === true;
  const smoke = values.smoke === true;
  const artifact = await selectInstaller(installer, platform === 'win32' ? '.exe' : '.dmg');
  if (platform === 'win32' && path.basename(artifact) !== 'Z-Library-Setup.exe') throw new Error('Unexpected setup filename');
  const inputs = { app: path.resolve(app), installer: artifact, arch, requireSigned, smoke };
  const result = await (platform === 'win32' ? checkWindows(inputs, expected) : checkMac(inputs, expected));
  const evidence = path.resolve(output);
  const file = path.basename(artifact);
  if (/[\r\n]/.test(file)) throw new Error('Invalid installer filename for checksum manifest');
  await mkdir(evidence, { recursive: true });
  const stagedArtifact = path.join(evidence, file);
  if (path.relative(stagedArtifact, artifact)) await copyFile(artifact, stagedArtifact);
  const sha256 = await digest(stagedArtifact);
  const { size } = await stat(stagedArtifact);
  const report = {
    version: expected.version, platform, arch,
    mode: requireSigned ? 'signed-release' : 'validation',
    ...(/^[a-f0-9]{40}$/i.test(process.env.GITHUB_SHA || '') ? { commit: process.env.GITHUB_SHA } : {}),
    installer: { file, bytes: size, sha256 }, demoSmoke: smoke ? 'passed' : 'not-run', ...result,
  };
  await writeFile(path.join(evidence, 'SHA256SUMS.txt'), `${sha256}  ${file}\n`, 'utf8');
  await writeFile(path.join(evidence, 'build-evidence.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
