import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, realpath, rm, rmdir, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { tr } from '../public/i18n.js';
import { compareVersions } from '../src/update-feed.js';
import { verifyFile } from './updates.js';

const execute = promisify(execFile);
const command = (tool, args) => execute(tool, args, { timeout: 180_000 });
const bundleName = 'Z-Library.app';
const identity = 'com.zlibrarylocallibrary.desktop';
const snapshot = file => lstat(file, { bigint: true });
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function failure(message, cause) {
  if (cause?.code === 'ENOSPC' || cause?.code === 'EDQUOT') return Error('space');
  return Object.assign(new Error(message, { cause }), { code: 'MAC_UPDATE' });
}

async function inspectBundle(bundle, version, arch, run) {
  const contents = path.join(bundle, 'Contents');
  const plist = path.join(contents, 'Info.plist');
  const binary = path.join(contents, 'MacOS', 'Z-Library');
  const info = await snapshot(bundle);
  if (!info.isDirectory() || !(await lstat(contents)).isDirectory() || !(await lstat(plist)).isFile() ||
      !(await lstat(path.dirname(binary))).isDirectory() || !(await lstat(binary)).isFile()) throw Error('Invalid bundle');
  const data = JSON.parse((await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist])).stdout);
  if (data.CFBundleIdentifier !== identity || data.CFBundleExecutable !== 'Z-Library' ||
      data.CFBundlePackageType !== 'APPL' || data.CFBundleShortVersionString !== version) throw Error('Wrong app');
  if (data.LSMinimumSystemVersion) {
    const system = (await run('/usr/bin/sw_vers', ['-productVersion'])).stdout.trim();
    const full = value => value.split('.').length === 2 ? value + '.0' : value;
    if (compareVersions(full(system), full(data.LSMinimumSystemVersion)) < 0) throw Error('Unsupported macOS');
  }
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  // codesign rejects a missing slice, without relying on Xcode's lipo at runtime.
  const { stderr } = await run('/usr/bin/codesign', ['--display', '--verbose=2', '--architecture', arch, bundle]);
  const team = /^TeamIdentifier=([A-Z0-9]+)$/m.exec(stderr)?.[1];
  if (!team && !/^Signature=adhoc$/m.test(stderr)) throw Error('Unknown signing identity');
  if (!sameFile(info, await snapshot(bundle))) throw Error('Bundle changed');
  return { info, team };
}

async function detach(mount, run) {
  for (let attempt = 0; ; attempt++) {
    try {
      await run('/usr/bin/hdiutil', ['detach', mount]);
      return;
    } catch (cause) {
      if (attempt === 2) throw failure(tr('无法卸载更新镜像，请关闭占用该镜像的程序后重试。'), cause);
      await delay(250 * (attempt + 1));
    }
  }
}

async function copyFromImage(file, item, staged, run) {
  // Keep the mount outside the staging tree. Never recursively delete a mount point.
  const temp = await mkdtemp(path.join(tmpdir(), 'zlibrary-mount-'));
  const image = path.join(temp, 'verified.dmg');
  const mount = path.join(temp, 'volume');
  let attached = false;
  try {
    const source = await lstat(file);
    if (!source.isFile() || source.nlink !== 1 || source.size !== item.size) throw Error('digest');
    // Mount the exact private snapshot that was hashed, even if the cache is replaced.
    await copyFile(file, image, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    if (!await verifyFile(image, item)) throw Error('digest');
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, image]);
    attached = true;
    const sourceApp = path.join(mount, bundleName);
    if (!(await lstat(sourceApp)).isDirectory()) throw Error('Invalid image');
    const { stdout } = await run('/usr/bin/du', ['-sk', sourceApp]);
    const { bavail, bsize } = await statfs(path.dirname(staged));
    if (Number.parseInt(stdout, 10) * 1024 + 32 * 1024 ** 2 > bavail * bsize) throw Error('space');
    await run('/usr/bin/ditto', [sourceApp, staged]).catch(cause => {
      throw failure(tr('无法复制新版应用，请检查磁盘空间和文件夹权限。'), cause);
    });
  } finally {
    // An interrupted attach may have created a mount before reporting failure.
    if (attached || await lstat(mount).catch(() => false)) await detach(mount, run);
    await rm(image, { force: true });
    await rmdir(mount).catch(() => {});
    await rmdir(temp);
  }
}

export async function prepareMacUpdate({ file, item, appPath, current, arch = process.arch }, run = command) {
  let folder, folderInfo;
  const cleanup = async () => {
    if (!folderInfo) return;
    const now = await snapshot(folder).catch(() => null);
    if (now && sameFile(now, folderInfo)) await rm(folder, { recursive: true, force: true });
    folderInfo = undefined;
  };
  let message = tr('当前安装位置无法更新，请将应用放到可写的“应用程序”文件夹后重试。');
  try {
    if (!path.isAbsolute(appPath) || path.extname(appPath) !== '.app' ||
        !(await lstat(appPath)).isDirectory() || (await realpath(appPath)).split(path.sep).includes('AppTranslocation'))
      throw Error('Unsafe install location');
    folder = await mkdtemp(path.join(path.dirname(appPath), '.zlibrary-update-'));
    folderInfo = await snapshot(folder);
    const staged = path.join(folder, bundleName);
    message = tr('当前应用验证失败，请从发布页重新安装。');
    const installed = await inspectBundle(appPath, current, arch, run);
    if (folderInfo.dev !== installed.info.dev) throw Error('Cross-device installation');
    message = tr('新版应用与当前安装不匹配或签名无效，请检查发布页。');
    if (compareVersions(item.version, current) <= 0) throw Error('Not an upgrade');
    message = tr('无法读取更新镜像，请重试或查看发布页。');
    await copyFromImage(file, item, staged, run);
    message = tr('新版应用与当前安装不匹配或签名无效，请检查发布页。');
    const next = await inspectBundle(staged, item.version, arch, run);
    if (installed.team && installed.team !== next.team) throw Error('Signing team mismatch');
    if (next.team) await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', staged]);
    if (!sameFile(installed.info, await snapshot(appPath))) throw Error('Installation changed');
    return { staged, cleanup, installedInfo: installed.info, stagedInfo: next.info };
  } catch (cause) {
    await cleanup();
    if (cause.code === 'MAC_UPDATE' || ['digest', 'space'].includes(cause.message)) throw cause;
    throw failure(message, cause);
  }
}
