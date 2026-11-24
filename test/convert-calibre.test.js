import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { convertWithCalibre } from '../src/convert-calibre.js';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'zlib-calibre-'));
  const input = path.join(directory, '书名 含空格 & 符号.txt');
  const output = path.join(directory, '转换 结果.epub');
  t.after(async () => {
    await rm(input, { force: true });
    await rm(output, { force: true });
    await rmdir(directory);
  });
  return { directory, input, output };
}

test('Calibre adapter passes Chinese paths and metadata as literal arguments', async t => {
  const { input, output } = await fixture(t);
  await writeFile(input, 'require("node:fs").writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(1)));');
  const title = '--书名 "引号" & 符号';
  const author = '原作者';
  await convertWithCalibre({ executable: process.execPath, input, output, title, author });
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), [input, output, `--title=${title}`, `--authors=${author}`]);
});

test('Calibre adapter waits for the running process to stop before cancelling', async t => {
  const { input, output } = await fixture(t);
  await writeFile(input, 'require("node:fs").writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);');
  const controller = new AbortController();
  const conversion = convertWithCalibre({ executable: process.execPath, input, output, signal: controller.signal });
  const cancelled = assert.rejects(conversion, { name: 'AbortError', code: 'ABORT_ERR' });
  try {
    let pid;
    for (let attempt = 0; attempt < 200; attempt++) {
      pid = Number(await readFile(output, 'utf8').catch(() => ''));
      if (pid) break;
      await delay(15);
    }
    assert.ok(pid, 'the converter must start before it can be cancelled');
    controller.abort();
    await cancelled;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    controller.abort();
    await cancelled;
  }
});

test('Calibre adapter reports unsupported formats and startup failure without disclosing paths', async t => {
  const { directory, input, output } = await fixture(t);
  await assert.rejects(convertWithCalibre({ executable: process.execPath, input, output: `${output}.pdf` }), /仅支持 TXT 与 EPUB 互转/);
  await assert.rejects(convertWithCalibre({ executable: path.join(directory, 'unavailable-calibre'), input, output }), error => {
    assert.match(error.message, /无法启动 Calibre/);
    assert.ok(!error.message.includes(directory));
    return true;
  });
});
