import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createKindleTransfer, normalizeKindleTarget } from '../src/transfer-kindle.js';

const input = { sender: 'reader@example.com', recipient: 'user@kindle.com', host: 'SMTP.EXAMPLE.COM' };
const contents = Buffer.from('A book to send.');

async function localBook(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kindle-transfer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = '读书 TXT.txt';
  const file = path.join(directory, filename);
  await writeFile(file, contents);
  return { file, filename, format: 'TXT', bytes: contents.length };
}

async function readAttachment(message) {
  const chunks = [];
  for await (const chunk of message.attachments[0].content) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('normalizes Kindle settings and restricts sending to Send to Kindle addresses', () => {
  assert.deepEqual(normalizeKindleTarget(input), {
    ...input, id: 'kindle', host: 'smtp.example.com', port: 465, username: input.sender,
  });
  assert.throws(() => normalizeKindleTarget({ ...input, recipient: 'user@kindle.com, other@example.com' }), /Send to Kindle/);
  assert.throws(() => normalizeKindleTarget({ ...input, port: '5.87' }), /端口/);
});

test('tests SMTP login with implicit TLS or required STARTTLS', async () => {
  const options = [];
  const transfer = createKindleTransfer({
    getSecret(id) { assert.equal(id, 'kindle'); return 'app-password'; },
    createTransport(config) { options.push(config); return { async verify() { return true; } }; },
  });
  assert.equal((await transfer.test(input)).status, 'connected');
  assert.equal((await transfer.test({ ...input, port: '587', username: 'reader' })).status, 'connected');
  assert.deepEqual(options.map(({ secure, requireTLS, auth }) => ({ secure, requireTLS, user: auth.user })), [
    { secure: true, requireTLS: false, user: input.sender },
    { secure: false, requireTLS: true, user: 'reader' },
  ]);
});

test('streams the chosen book and distinguishes SMTP acceptance from an interrupted send', async t => {
  const file = await localBook(t);
  const transfer = createKindleTransfer({
    getSecret: () => 'app-password',
    createTransport: () => ({
      async sendMail(message) {
        assert.deepEqual(message.envelope, { from: input.sender, to: [input.recipient] });
        assert.equal(message.attachments[0].filename, file.filename);
        assert.deepEqual(await readAttachment(message), contents);
        return { accepted: [input.recipient] };
      },
    }),
  });
  assert.equal((await transfer.send(input, file)).status, 'sent');

  const interrupted = createKindleTransfer({
    getSecret: () => 'app-password',
    createTransport: () => ({
      async sendMail(message) {
        await readAttachment(message);
        throw Object.assign(new Error('sample SMTP response with sensitive data'), { code: 'ESOCKET' });
      },
    }),
  });
  const result = await interrupted.send(input, file);
  assert.equal(result.status, 'unconfirmed');
  assert.match(result.message, /再决定是否重发/);
});

test('rejects the actual file size even when library metadata is stale', async t => {
  const file = await localBook(t);
  await truncate(file.file, 50_000_000);
  const transfer = createKindleTransfer({
    getSecret: () => 'app-password',
    createTransport: () => ({ async sendMail() { assert.fail('oversized file was submitted'); } }),
  });
  await assert.rejects(transfer.send(input, file), /小于 50 MB/);
});

test('does not submit a changed or truncated Kindle attachment as a completed transfer', async t => {
  const file = await localBook(t);
  let attempted = 0;
  const transfer = createKindleTransfer({
    getSecret: () => 'app-password',
    createTransport: () => ({
      async sendMail(message) {
        attempted++;
        await truncate(file.file, 3);
        await readAttachment(message);
        return { accepted: [input.recipient] };
      },
    }),
  });
  await writeFile(file.file, 'Already changed.');
  await assert.rejects(transfer.send(input, file), /文件已变化/);
  assert.equal(attempted, 0);
  await writeFile(file.file, contents);
  await assert.rejects(transfer.send(input, file), /读取书籍文件失败/);
  assert.equal(attempted, 1);
});
