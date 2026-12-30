import test from 'node:test';
import assert from 'node:assert/strict';
import { browserPreference, browserCandidates, resolveBrowser, pageAccessProblem } from '../src/browser-config.js';

test('defaults to Chrome and auto prefers Chrome before Edge', async () => {
  assert.equal(browserPreference(), 'chrome');
  assert.equal(browserCandidates('auto', {})[0].name, 'Chrome');
  const selected = await resolveBrowser('auto', { env: {}, exists: async () => {} });
  assert.equal(selected.name, 'Chrome');
  assert.equal(selected.profile, 'browser-profile-chrome');
});
test('explicit Chrome selection never silently falls back to Edge', async () => {
  await assert.rejects(() => resolveBrowser('chrome', { env: {}, exists: async p => { if (!p.includes('Edge')) throw new Error('missing'); } }), /未找到 Chrome/);
  assert.ok(browserCandidates('chrome', {}).every(c => c.name === 'Chrome'));
  assert.ok(browserCandidates('edge', {}).every(c => c.profile === 'browser-profile'));
});
test('user-local installs and explicit executable paths are supported', async () => {
  const sampleProfile = ['C:', 'Users', 'test', 'AppData', 'Local'].join('/');
  assert.ok(browserCandidates('chrome', { LOCALAPPDATA: sampleProfile }, 'win32').some(c => c.executablePath.includes('Users')));
  const selected = await resolveBrowser('chrome', { env: { BROWSER_PATH: 'D:/custom/chrome.exe' }, exists: async () => {} });
  assert.equal(selected.executablePath, 'D:/custom/chrome.exe');
  assert.throws(() => browserPreference('unknown'));
});
test('distinguishes access denial, verification and login from a normal page', () => {
  assert.equal(pageAccessProblem('Access Denied | DiamWall', '', 'https://example.com/s/a').code, 'SITE_ACCESS_DENIED');
  assert.equal(pageAccessProblem('Loading', 'Checking your browser', 'https://example.com').code, 'SITE_VERIFICATION_REQUIRED');
  assert.equal(pageAccessProblem('Sign in', '', 'https://example.com/login').code, 'LOGIN_REQUIRED');
  assert.equal(pageAccessProblem('Books', 'Welcome', 'https://example.com'), null);
});

test('recognizes localized access denials without treating normal books or challenges as denials', () => {
  const url = 'https://library.example/login';
  const reference = 'DW - TEST - A123 - B123 - C123';
  for (const body of [
    '即将前往\nlibrary.example\n无法授权此次访问。\n如需访问，请联系该网站并提供此参考编号。',
    '正在打开 library.example\n参考编号\n' + reference,
    'Your request cannot be authorized. Contact the website with this reference number.',
    '无法授权此次访问。',
  ]) {
    const issue = pageAccessProblem('Loading', body, url, 200);
    assert.equal(issue.code, 'SITE_ACCESS_DENIED');
    assert.doesNotMatch(issue.message, /DW|library\.example/);
  }
  assert.equal(pageAccessProblem('Loading', '', url, 403).code, 'SITE_ACCESS_DENIED');
  assert.equal(pageAccessProblem('Loading', '', url, 429).code, 'SITE_RATE_LIMITED');
  assert.equal(pageAccessProblem('Books', '', 'https://library.example', 401).code, 'LOGIN_REQUIRED');
  assert.equal(pageAccessProblem('Just a moment', '参考编号 ' + reference, url, 403).code, 'SITE_VERIFICATION_REQUIRED');
  assert.equal(pageAccessProblem('Just a moment | DiamWall', '请完成安全验证', url, 403).code, 'SITE_VERIFICATION_REQUIRED');
  assert.equal(pageAccessProblem('Books', '图书 即将前往世界尽头', 'https://library.example'), null);
  assert.equal(pageAccessProblem('Books', '技术书籍 DiamWall ' + reference, 'https://library.example'), null);
  assert.equal(pageAccessProblem('Forbidden Planet | Library', 'Books', 'https://library.example'), null);
});

test('macOS finds per-user Chrome and Edge without considering unrelated relative Windows paths', async () => {
  const env = { HOME: '/Users/Fixture Account' };
  for (const [preference, name, profile] of [
    ['chrome', 'Google Chrome', 'browser-profile-chrome'],
    ['edge', 'Microsoft Edge', 'browser-profile'],
  ]) {
    const userInstall = env.HOME + '/Applications/' + name + '.app/Contents/MacOS/' + name;
    const checked = [];
    const browser = await resolveBrowser(preference, { platform: 'darwin', env, exists: async file => {
      checked.push(file);
      if (file !== userInstall) throw new Error('not installed');
    } });
    assert.equal(browser.executablePath, userInstall);
    assert.equal(browser.profile, profile);
    assert.deepEqual(checked, [userInstall.slice(env.HOME.length), userInstall]);
  }
});
