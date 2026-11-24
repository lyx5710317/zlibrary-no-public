import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';

const conversionTimeoutMs = 3 * 60 * 1000;

export async function findCalibre() {
  const windows = process.platform === 'win32';
  const executable = windows ? 'ebook-convert.exe' : 'ebook-convert';
  const known = windows ? [
    process.env.ProgramW6432 && path.join(process.env.ProgramW6432, 'Calibre2'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Calibre2'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Calibre2'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Calibre2'),
  ] : [
    process.platform === 'darwin' ? '/Applications/calibre.app/Contents/MacOS' : '/opt/calibre',
    '/usr/bin', '/usr/local/bin',
    process.platform === 'darwin' && '/opt/homebrew/bin',
  ];
  const onPath = (process.env.PATH || '').split(path.delimiter)
    .map(directory => directory.trim().replace(/^"(.*)"$/, '$1'));
  const directories = new Set([...known, ...onPath].filter(directory => directory && path.isAbsolute(directory)));
  for (const directory of directories) {
    const candidate = path.join(directory, executable);
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { /* Try the next installation location. */ }
  }
  return null;
}

function cancelled() {
  return Object.assign(new Error('转换已取消。'), { name: 'AbortError', code: 'ABORT_ERR' });
}

export async function convertWithCalibre({ executable, input, output, signal, title, author }) {
  if (signal?.aborted) throw cancelled();
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) {
    throw new Error('未找到 Calibre，请安装后重试。');
  }
  if (typeof input !== 'string' || typeof output !== 'string' || !path.isAbsolute(input) || !path.isAbsolute(output)) {
    throw new Error('无法定位转换文件，请从书库重新选择。');
  }
  const sourceFormat = path.extname(input).toLowerCase();
  const targetFormat = path.extname(output).toLowerCase();
  if (!['.txt', '.epub'].includes(sourceFormat) || !['.txt', '.epub'].includes(targetFormat) || sourceFormat === targetFormat) {
    throw new Error('当前仅支持 TXT 与 EPUB 互转。');
  }

  const args = [input, output];
  if (targetFormat === '.epub') {
    if (typeof title === 'string' && title.trim()) args.push(`--title=${title.trim()}`);
    if (typeof author === 'string' && author.trim()) args.push(`--authors=${author.trim()}`);
  }
  let child;
  try {
    child = spawn(executable, args, { shell: false, windowsHide: true, stdio: 'ignore' });
  } catch {
    throw new Error('无法启动 Calibre，请检查安装后重试。');
  }

  let interruption;
  let processError;
  const closed = new Promise(resolve => {
    child.on('error', error => { processError = error; });
    // Cleanup by the caller starts only after Calibre has stopped writing.
    child.once('close', resolve);
  });
  function stop(error) {
    if (interruption || child.exitCode !== null || child.signalCode !== null) return;
    interruption = error;
    child.kill('SIGKILL');
  }

  const abort = () => stop(cancelled());
  const timer = setTimeout(() => stop(new Error('Calibre 转换超时，请检查源文件后重试。')), conversionTimeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const code = await closed;
    if (interruption) throw interruption;
    if (processError) throw new Error('无法启动 Calibre，请检查安装后重试。');
    if (code !== 0) throw new Error('Calibre 转换失败，请检查源文件能否正常打开。');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
