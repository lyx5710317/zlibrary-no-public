import { verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const repository = 'lyx5710317/zlibrary-no-public';
export const feedUrl = 'https://raw.githubusercontent.com/' + repository + '/main/updates.json';
export const maxFeedBytes = 65536;
export const suffixes = {
  'win32-x64': 'windows-x64-setup.exe',
  'darwin-arm64': 'macos-arm64.dmg',
  android: 'android-validation.apk',
};
const publicKey = Buffer.from(readFileSync(new URL('./update-key.txt', import.meta.url), 'utf8').trim(), 'base64');
const versionPattern = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/;

export function compareVersions(left, right) {
  const parts = [left, right].map(v => {
    if (typeof v !== 'string' || !versionPattern.test(v)) throw new Error('版本号无效');
    return v.split('.').map(Number);
  });
  for (let i = 0; i < 3; i++) {
    const delta = parts[0][i] - parts[1][i];
    if (delta) return Math.sign(delta);
  }
  return 0;
}

export function updateFile(platform, version) {
  if (!Object.hasOwn(suffixes, platform)) throw new Error('不支持此平台');
  compareVersions(version, version);
  return 'ZlibraryNo-' + version + '-' + suffixes[platform];
}

export function readFeed(text, key = publicKey) {
  if (Buffer.byteLength(text) > maxFeedBytes) throw new Error('更新清单过大');
  const { payload, signature } = JSON.parse(text);
  if (typeof payload !== 'string' || typeof signature !== 'string' ||
      !verify(null, Buffer.from(payload), { key, format: 'der', type: 'spki' }, Buffer.from(signature, 'base64'))) {
    throw new Error('更新清单签名无效');
  }
  const data = JSON.parse(payload);
  if (data.format !== 1 || !Number.isSafeInteger(data.sequence) || data.sequence < 1 || !data.targets ||
      !Object.keys(data.targets).length) throw new Error('更新清单格式无效');
  for (const [platform, entry] of Object.entries(data.targets)) {
    const { tag, version, date, notes, size, sha256, mirror, code } = entry;
    updateFile(platform, version);
    if (typeof tag !== 'string' || !tag.startsWith('v')) throw new Error('发布标签无效');
    compareVersions(tag.slice(1), tag.slice(1));
    if (!Number.isSafeInteger(size) || size < 1 || size > 2 ** 31 ||
        !/^[a-f0-9]{64}$/.test(sha256) || typeof notes !== 'string' || !notes.trim() || notes.length > 2000 ||
        !/^\d{4}-\d\d-\d\d$/.test(date) ||
        (platform === 'android' && (!Number.isSafeInteger(code) || code < 1 || size > 512 * 1024 ** 2)) ||
        (platform !== 'android' && tag !== 'v' + version) ||
        (mirror && !/^https:\/\/pan\.baidu\.com\/s\/[\w-]+(?:\?pwd=[\w-]+)?$/.test(mirror))) {
      throw new Error('更新信息无效');
    }
  }
  return data;
}

export function selectUpdate(data, platform, current) {
  const item = data.targets[platform];
  if (!item) throw new Error('暂无适用此设备的安装包');
  if (compareVersions(item.version, current) <= 0) return null;
  const file = updateFile(platform, item.version);
  const release = 'https://github.com/' + repository + '/releases/';
  return { ...item, file, url: release + 'download/' + item.tag + '/' + file, page: release + 'tag/' + item.tag };
}
