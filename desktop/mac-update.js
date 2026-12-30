import { spawn } from 'node:child_process';
import { closeSync, fstatSync, writeSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tr } from '../public/i18n.js';
import { prepareMacUpdate } from './mac-update-stage.js';

// Do not forward one-off URLs, file paths or debugging flags across an update.
export function macRestartArgs(app) {
  if (!app.commandLine.hasSwitch('user-data-dir')) return [];
  const args = ['--user-data-dir=' + app.getPath('userData')];
  for (const flag of ['use-mock-keychain', 'disable-background-networking']) {
    if (app.commandLine.hasSwitch(flag)) args.push('--' + flag);
  }
  return args;
}

export async function startMacHelper({ helper, appPath, staged, installedInfo, stagedInfo, args, item }) {
  const child = spawn(helper, [
    appPath, staged, String(installedInfo.dev), String(installedInfo.ino), String(stagedInfo.ino), ...args,
  ], {
    detached: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: '/',
    env: { ...process.env, ZLIB_MAC_UPDATE_VERSION: item?.version },
  });
  const abort = () => {
    child.stdin.destroy();
    child.stdout.destroy();
    child.unref();
  };
  child.stdin.on('error', () => {}); // A helper that already exited can close its pipe.
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(Error('Update helper timed out')), 10000);
      function done(error) {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      child.once('error', done);
      child.once('exit', () => done(Error('Update helper stopped')));
      child.stdout.once('error', done);
      child.stdout.once('data', data => done(data.toString() === 'R' ? null : Error('Invalid helper response')));
    });
  } catch (cause) {
    abort();
    throw Object.assign(new Error(tr('未能启动更新程序，请重试'), { cause }), { code: 'MAC_UPDATE' });
  }
  return {
    abort,
    async commit() {
      await new Promise((resolve, reject) => child.stdin.end('I', err => err ? reject(err) : resolve()));
      child.stdout.destroy();
      child.unref();
    },
  };
}

// The helper cannot swap anything until the service has flushed its state,
// the commit byte has been sent and this instance has actually exited.
export async function installMacUpdate(options, { prepare = prepareMacUpdate, start = startMacHelper } = {}) {
  const { blocked, shutdown, finish, failed } = options;
  const stage = await prepare(options);
  let helper, committed = false, closing = false;
  try {
    let message = blocked();
    if (message) return message;
    helper = await start({ ...options, ...stage });
    message = blocked();
    if (message) return message;
    closing = true;
    await shutdown();
    await helper.commit();
    committed = true;
  } catch (error) {
    if (!closing) throw error;
    failed(error);
  } finally {
    if (!committed) {
      helper?.abort();
      await stage.cleanup().catch(() => {});
    }
    if (closing) finish();
  }
  return '';
}

export function macUpdateStart() {
  const mode = process.env.ZLIB_MAC_UPDATE;
  const version = process.env.ZLIB_MAC_UPDATE_VERSION;
  delete process.env.ZLIB_MAC_UPDATE;
  delete process.env.ZLIB_MAC_UPDATE_VERSION;
  if (process.platform !== 'darwin' || !['launch', 'rollback'].includes(mode)) return;
  try {
    if (!fstatSync(3).isFIFO()) return;
    if (mode === 'rollback') closeSync(3);
    return { mode, version };
  } catch { return; }
}

export async function acknowledgeMacUpdate(window, version) {
  // A successful navigation alone can still leave a blank renderer. Wait for
  // the first /api/state response and the preload bridge before accepting it.
  for (let attempt = 0; attempt < 150; attempt++) {
    const readyVersion = await window.webContents.executeJavaScript(
      'window.desktopLibrary?.update && document.documentElement.dataset.readyVersion');
    if (readyVersion === version) {
      writeSync(3, 'Y');
      closeSync(3);
      return;
    }
    await delay(100);
  }
  throw Error('Update startup timed out');
}
