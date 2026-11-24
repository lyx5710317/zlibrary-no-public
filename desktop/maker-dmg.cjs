const { execFile } = require('node:child_process');
const { mkdir, mkdtemp, rename, rm, symlink } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { MakerBase } = require('@electron-forge/maker-base');

const run = promisify(execFile);

module.exports = class MakerDMG extends MakerBase {
  name = 'dmg';
  defaultPlatforms = ['darwin'];

  isSupportedOnCurrentPlatform() {
    return process.platform === 'darwin';
  }

  async make({ dir, makeDir, appName, packageJSON, targetArch }) {
    const output = path.resolve(makeDir, 'dmg', targetArch);
    const filename = `${appName}-${packageJSON.version}-${targetArch}.dmg`;
    const bundle = `${appName}.app`;
    await mkdir(output, { recursive: true });
    const staging = await mkdtemp(path.join(output, '.dmg-'));
    try {
      const contents = path.join(staging, 'contents');
      const image = path.join(staging, filename);
      await mkdir(contents);
      // ditto preserves the bundle's framework symlinks and signing metadata.
      await run('/usr/bin/ditto', [path.join(dir, bundle), path.join(contents, bundle)], { timeout: 120_000 });
      await symlink('/Applications', path.join(contents, 'Applications'));
      await run('/usr/bin/hdiutil', [
        'create', '-srcfolder', contents, '-volname', appName, '-fs', 'HFS+', '-format', 'ULFO', image,
      ], { timeout: 300_000 });
      const artifact = path.join(output, filename);
      await rename(image, artifact);
      return [artifact];
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
};
