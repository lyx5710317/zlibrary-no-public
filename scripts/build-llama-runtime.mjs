import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';

const tag = 'b12683';
const name = `llama-${tag}-bin-win-cpu-x64.zip`;
const expectedBytes = 25_215_795;
const expectedHash = 'fca58fbffa5aaaae6cb4a1bce150ce033c1e04d873299a4408521f22582f191e';
const root = fileURLToPath(new URL('../.local/llama-runtime/', import.meta.url));
const output = path.join(root, 'dist', 'llama-runtime');
const stamp = path.join(output, 'release.txt');
const archiveCache = path.join(root, name);
const projectLicense = 'LICENSE-llama.cpp';
const msvcRuntime = fileURLToPath(new URL('../.local/pdf-runtime/dist/pdf-ocr/_internal/', import.meta.url));
const redistributables = ['MSVCP140.dll', 'VCRUNTIME140.dll', 'VCRUNTIME140_1.dll'];

async function verified(file) {
  if ((await stat(file).catch(() => null))?.size !== expectedBytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === expectedHash;
}

async function download() {
  const temp = archiveCache + '.' + randomUUID() + '.part';
  let received = 0;
  try {
    const response = await fetch(`https://github.com/ggml-org/llama.cpp/releases/download/${tag}/${name}`, {
      signal: AbortSignal.timeout(480_000),
    });
    if (!response.ok || !response.body) throw new Error('The pinned llama.cpp Windows asset could not be downloaded.');
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        callback(received > expectedBytes ? new Error('Unexpected llama.cpp archive size.') : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(temp, { flags: 'wx' }));
    if (!await verified(temp)) throw new Error('The llama.cpp Windows asset did not match its published SHA-256.');
    await rename(temp, archiveCache);
  } finally { await unlink(temp).catch(() => {}); }
}

async function extract(file) {
  const zip = await yauzl.openPromise(file, { autoClose: false, strictFileNames: true });
  const copied = [];
  try {
    for await (const entry of zip.eachEntry()) {
      const name = path.posix.basename(entry.fileName);
      if (name.toLowerCase() !== 'llama-server.exe' && !/\.dll$/i.test(name) && !/^(?:LICENSE|COPYING|COPYRIGHT|NOTICE)(?:[._-].+)?$/i.test(name)) continue;
      if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(name) || copied.some(file => file.toLowerCase() === name.toLowerCase())) {
        throw new Error('Unexpected file name in the pinned llama.cpp asset.');
      }
      await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(path.join(output, name)));
      copied.push(name);
    }
    if (!copied.includes('llama-server.exe') || !copied.some(file => /\.dll$/i.test(file))
        || !copied.some(file => /^LICENSE/i.test(file))) throw new Error('The llama.cpp runtime or license file is missing.');
  } finally { zip.close(); }
  await copyFile(new URL('./llama-runtime-license.txt', import.meta.url), path.join(output, projectLicense));
  for (const file of redistributables) {
    await copyFile(path.join(msvcRuntime, file), path.join(output, file));
  }
  await writeFile(stamp, JSON.stringify({ sha256: expectedHash, files: [...copied, projectLicense, ...redistributables] }));
}

export async function buildLlamaRuntime() {
  const manifest = await readFile(stamp, 'utf8').then(JSON.parse).catch(() => null);
  if (manifest?.sha256 === expectedHash && Array.isArray(manifest.files)
      && manifest.files.includes('llama-server.exe') && manifest.files.includes(projectLicense)
      && redistributables.every(file => manifest.files.includes(file))) {
    const present = await Promise.all(manifest.files.map(file => {
      if (typeof file !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/i.test(file)) return null;
      return stat(path.join(output, file)).catch(() => null);
    }));
    if (present.every(item => item?.isFile() && item.size)) return;
  }
  await mkdir(output, { recursive: true });
  const customArchive = process.env.ZLIB_LLAMA_ARCHIVE;
  if (customArchive) {
    if (!await verified(customArchive)) throw new Error('ZLIB_LLAMA_ARCHIVE does not match the pinned Windows CPU ZIP.');
  } else if (!await verified(archiveCache)) await download();
  await extract(customArchive || archiveCache);
}

await buildLlamaRuntime();
