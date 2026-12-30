import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { registerKOReader } from '../desktop/koreader.js';

const customLauncher = { skip: process.platform === 'darwin' && 'macOS uses the system application launcher' };

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'ko-program-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const program = path.join(dir, process.platform === 'win32' ? 'KOReader.exe' : 'koreader');
  const config = path.join(dir, 'koreader-program.json');
  const book = path.join(dir, 'test book.epub');
  await writeFile(program, 'invalid launcher A', { mode: 0o600 });
  await writeFile(book, 'book');

  // The desktop module imports spawn as a named binding. Keep both bindings
  // in sync and never send the dummy launcher to the operating system.
  const launches = [], opened = [];
  const stub = t.mock.method(childProcess, 'spawn', (file, args, options) => {
    launches.push({ file, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });

  const vault = new Map();
  const credentials = {
    async seal(text) {
      const key = 'token-' + vault.size;
      vault.set(key, text);
      return key;
    },
    async open(key) {
      if (!vault.has(key)) throw new Error('Unknown token');
      return vault.get(key);
    },
  };
  const service = {
    resolveLibraryFile: async () => ({ file: book, bytes: 4 }),
    markLibraryOpened: async id => opened.push(id),
  };
  const dialog = {
    file: program, answer: 1, picks: 0,
    async showOpenDialog() {
      this.picks++;
      return { canceled: !this.file, filePaths: this.file ? [this.file] : [] };
    },
    async showMessageBox(_, options) {
      assert.equal(options.detail, program);
      assert.equal(options.cancelId, 0);
      return { response: this.answer };
    },
  };
  function connect() {
    let handler;
    registerKOReader({
      ipcMain: { handle(channel, fn) { assert.equal(channel, 'desktop-library:koreader'); handler = fn; } },
      dialog, credentials, data: () => dir, window: () => ({}), current: () => service, valid: () => true,
    });
    return action => handler({}, action, action === 'open' ? 'book-id' : undefined);
  }
  return { connect, dialog, program, config, book, launches, opened };
}

test('KOReader settings persist only a sealed selection and preserve it on cancellation', customLauncher, async t => {
  const { connect, dialog, program, config, launches } = await fixture(t);
  const invoke = connect();
  assert.equal(await invoke('program'), '');
  dialog.file = path.join(path.dirname(program), 'other.exe');
  await assert.rejects(invoke('choose-program'), /KOReader/);
  dialog.file = program;
  assert.equal(await invoke('choose-program'), program);
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')), { sealed: 'token-0' });
  dialog.file = null;
  assert.equal(await invoke('choose-program'), null);
  dialog.file = program;
  dialog.answer = 0;
  assert.equal(await invoke('choose-program'), null);
  const restart = connect();
  assert.equal(await restart('program'), program);
  assert.equal(await restart('forget-program'), true);
  await assert.rejects(readFile(config), { code: 'ENOENT' });
  assert.equal(await restart('program'), '');
  assert.equal(launches.length, 0);
});

test('KOReader distinguishes one-time opening from trusting the program for subsequent books', customLauncher, async t => {
  const { connect, dialog, program, book, launches, opened } = await fixture(t);
  const invoke = connect();
  assert.equal(await invoke('open'), true);
  assert.equal(await invoke('program'), '');
  assert.deepEqual(launches[0], { file: program, args: [book], options: { detached: true, stdio: 'ignore', shell: false } });
  dialog.answer = 2;
  assert.equal(await invoke('open'), true);
  const restart = connect();
  assert.equal(await restart('program'), program);
  assert.equal(await restart('open'), true);
  assert.equal(dialog.picks, 2);
  assert.equal(launches.length, 3);
  assert.deepEqual(opened, ['book-id', 'book-id', 'book-id']);
});

test('a same-size KOReader replacement or unreadable credential requires a fresh choice', customLauncher, async t => {
  const { connect, dialog, program, config, launches, opened } = await fixture(t);
  const invoke = connect();
  await invoke('choose-program');
  await writeFile(program, 'invalid launcher B');
  dialog.file = null;
  assert.equal(await invoke('program'), '');
  assert.equal(await invoke('open'), null);
  assert.equal(dialog.picks, 2);
  await writeFile(program, 'invalid launcher A');
  assert.equal(await invoke('program'), program);
  await writeFile(config, JSON.stringify({ sealed: 'unknown' }));
  assert.equal(await invoke('open'), null);
  assert.equal(dialog.picks, 3);
  assert.deepEqual(launches, []);
  assert.deepEqual(opened, []);
});

test('KOReader does not save or run a file replaced while the confirmation dialog is open', customLauncher, async t => {
  const { connect, dialog, program, config, launches, opened } = await fixture(t);
  const invoke = connect();
  for (const [action, response] of [['choose-program', 1], ['open', 1], ['open', 2]]) {
    await writeFile(program, 'invalid launcher A');
    dialog.showMessageBox = async () => {
      await writeFile(program, 'invalid launcher B');
      return { response };
    };
    await assert.rejects(invoke(action), /KOReader 程序已更改/);
    await assert.rejects(readFile(config), { code: 'ENOENT' });
  }
  assert.deepEqual(launches, []);
  assert.deepEqual(opened, []);
});
