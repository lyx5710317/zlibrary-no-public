const { MakerBase } = require('@electron-forge/maker-base');
const { execFile } = require('node:child_process');
const { mkdir, stat } = require('node:fs/promises');
const { promisify } = require('node:util');
const path = require('node:path');

module.exports = class MakerWindows extends MakerBase {
  name = 'inno';
  defaultPlatforms = ['win32'];
  isSupportedOnCurrentPlatform() { return process.platform === 'win32'; }

  async make({ dir, makeDir, packageJSON, targetArch }) {
    const { version } = packageJSON;
    if (targetArch !== 'x64' || !/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected x64 and a release version');
    const output = path.resolve(makeDir, 'inno.windows', targetArch);
    await mkdir(output, { recursive: true });
    const compiler = require.resolve('innosetup/bin/ISCC.exe');
    await promisify(execFile)(compiler, [
      '/Qp', '/O' + output, '/DAppVersion=' + version, '/DPayload=' + path.resolve(dir),
      path.resolve(__dirname, '../scripts/windows.iss'),
    ], { windowsHide: true, timeout: 900_000, maxBuffer: 4 * 1024 * 1024 });
    const setup = path.join(output, 'Z-Library-Setup.exe');
    if (!(await stat(setup)).size) throw Error('Empty Windows installer');
    return [setup];
  }
};
