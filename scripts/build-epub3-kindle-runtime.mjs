import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import yauzl from 'yauzl';

const version = '0.5.2';
const mac = process.platform === 'darwin';
const name = mac ? 'epub3-kindle-v0.5.2-macos-arm64.tar.gz' : `epub3-kindle-v${version}-windows-x64.zip`;
const digest = mac ? '34c2460cf59569ecfd1a2f9816d8d7b7af907246ee8397ab1d535214dc93be60' : 'dcd1dfbe8cec93932ec982b8266c54b9da61f586bd15fd6b1c7c8ccf32b31d86';
const bytes = mac ? 1_093_528 : 1_020_301;
const root = fileURLToPath(new URL('../.local/epub3-kindle-runtime/', import.meta.url));
const output = path.join(root, 'dist', 'epub3-kindle');
const archiveFile = path.join(root, name);
const runtimeFiles = new Map([
  ['epub3-kindle.exe', 'epub3-kindle.exe'],
  ['LICENSE', 'LICENSE-epub3-kindle.txt'],
  ['THIRDPARTY_LICENSES.md', 'THIRDPARTY_LICENSES.md'],
]);

function verified(data) {
  return data?.length === bytes && createHash('sha256').update(data).digest('hex') === digest;
}

async function downloadArchive() {
  const response = await fetch(`https://github.com/cbz-tools/Epub3-Kindle/releases/download/v${version}/${name}`, {
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok || !response.body) throw new Error('The pinned Epub3-Kindle release could not be downloaded.');
  const chunks = [];
  let received = 0;
  for await (const chunk of response.body) {
    received += chunk.byteLength;
    if (received > bytes) throw new Error('Unexpected Epub3-Kindle archive size.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, received);
}

async function build() {
  if (mac ? process.arch !== 'arm64' : process.platform !== 'win32' || process.arch !== 'x64') throw new Error('The Epub3-Kindle runtime requires Windows x64.');
  const cached = await readFile(archiveFile).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const archive = verified(cached) ? cached : await downloadArchive();
  if (!verified(archive)) throw new Error('Epub3-Kindle archive failed SHA-256 verification.');
  await mkdir(output, { recursive: true });
  if (archive !== cached) await writeFile(archiveFile, archive);
  if (mac) {
    await promisify(execFile)('tar', ['-xf', archiveFile, '-C', output, 'epub3-kindle', 'LICENSE', 'THIRDPARTY_LICENSES.md']);
    await copyFile(path.join(output, 'LICENSE'), path.join(output, 'LICENSE-epub3-kindle.txt'));
  } else await extractWindows(archive);
  await check();
}

async function extractWindows(archive) {
  const zip = await yauzl.fromBufferPromise(archive, { autoClose: false, strictFileNames: true });
  const written = new Set();
  try {
    for await (const entry of zip.eachEntry()) {
      const filename = runtimeFiles.get(entry.fileName);
      if (!filename) continue;
      if (entry.uncompressedSize > 4 * 1024 * 1024 || written.has(filename) || entry.isEncrypted()) {
        throw new Error('Unexpected file in the pinned Epub3-Kindle archive.');
      }
      await writeFile(path.join(output, filename), await buffer(await zip.openReadStreamPromise(entry)));
      written.add(filename);
    }
  } finally {
    zip.close();
  }
  if (written.size !== runtimeFiles.size) throw new Error('Epub3-Kindle executable or bundled license is missing.');
}

async function check() {
  await copyFile(new URL('./epub3-kindle-dependency-licenses.txt', import.meta.url), path.join(output, 'RUST-DEPENDENCY-LICENSES.txt'));
  const { stdout } = await promisify(execFile)(path.join(output, mac ? 'epub3-kindle' : 'epub3-kindle.exe'), ['--version'], {
    windowsHide: true, timeout: 10_000,
  });
  if (!stdout.includes(version)) throw new Error('Unexpected Epub3-Kindle executable version.');
}

await build();
