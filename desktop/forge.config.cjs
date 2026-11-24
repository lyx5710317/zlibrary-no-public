const packagedFiles = new Set([
  'desktop', 'src', 'public', 'node_modules', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
]);
const electronChecksums = require('electron/checksums.json');

module.exports = {
  packagerConfig: {
    name: 'Z-Library',
    executableName: 'Z-Library',
    appBundleId: 'com.zlibrarylocallibrary.desktop',
    asar: true,
    download: { checksums: electronChecksums },
    ignore(file) {
      if (!file) return false;
      const [rootEntry] = file.replaceAll('\\', '/').replace(/^\//, '').split('/');
      return !packagedFiles.has(rootEntry);
    },
  },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'zlibrary_local_library',
        setupExe: 'Z-Library-Setup.exe',
      },
    },
    {
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: { format: 'ULFO' },
    },
  ],
};
