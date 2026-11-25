const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopLibrary', {
  chooseDownloadDirectory: currentDirectory => ipcRenderer.invoke('desktop-library:choose-directory', currentDirectory),
  revealDownloadedFile: jobId => ipcRenderer.invoke('desktop-library:reveal-file', jobId),
  openLibraryFile: id => ipcRenderer.invoke('desktop-library:open-library-file', id),
  revealLibraryFile: id => ipcRenderer.invoke('desktop-library:reveal-library-file', id),
  openBooxTransferPage: () => ipcRenderer.invoke('desktop-library:open-boox-transfer'),
  relinkLibraryFile: id => ipcRenderer.invoke('desktop-library:relink-library-file', id),
  chooseConversionFile: () => ipcRenderer.invoke('desktop-library:choose-conversion-file'),
  chooseExportDirectory: () => ipcRenderer.invoke('desktop-library:choose-export-directory'),
  openExportDirectory: id => ipcRenderer.invoke('desktop-library:open-export-directory', id),
  installLocalModel: () => ipcRenderer.invoke('desktop-library:install-local-model'),
  onShowCompletion(callback) {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('desktop-library:show-completion', (_event, id) => callback(id));
  },
});
