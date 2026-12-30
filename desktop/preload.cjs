const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('desktopLibrary', {
  ...(process.platform === 'win32' ? {
    menuItems: () => ipcRenderer.invoke('desktop-library:menu-items'),
    runMenuItem: id => ipcRenderer.invoke('desktop-library:run-menu-item', id),
  } : {}),
  importLegacy: () => ipcRenderer.invoke('desktop-library:import-legacy'),
  chooseBooklistText: () => ipcRenderer.invoke('desktop-library:choose-booklist'),
  onMenuCommand(callback) {
    if (typeof callback === 'function') ipcRenderer.on('desktop-library:menu-command', (_event, name) => callback(name));
  },
  chooseDownloadDirectory: currentDirectory => ipcRenderer.invoke('desktop-library:choose-directory', currentDirectory),
  revealDownloadedFile: jobId => ipcRenderer.invoke('desktop-library:reveal-file', jobId),
  openLibraryFile: id => ipcRenderer.invoke('desktop-library:open-library-file', id),
  revealLibraryFile: id => ipcRenderer.invoke('desktop-library:reveal-library-file', id),
  openBooxTransferPage: () => ipcRenderer.invoke('desktop-library:open-boox-transfer'),
  openCalibreNoInbox: handoffId => ipcRenderer.invoke('desktop-library:open-calibreno-inbox', handoffId),
  chooseCalibreNoInbox: () => ipcRenderer.invoke('desktop-library:choose-calibreno-inbox'),
  receiveWithCalibreNo: () => ipcRenderer.invoke('desktop-library:receive-with-calibreno'),
  openCalibreNoBook: (libraryId, bookId) => ipcRenderer.invoke('desktop-library:open-calibreno-book', libraryId, bookId),
  relinkLibraryFile: id => ipcRenderer.invoke('desktop-library:relink-library-file', id),
  update: action => ipcRenderer.invoke('desktop-library:update', action),
  onUpdate(callback) {
    if (typeof callback === 'function') ipcRenderer.on('desktop-library:update-state', (_event, state) => callback(state));
  },
  opds: (action, options) => ipcRenderer.invoke('desktop-library:opds', action, options),
  koreader: (action, ids, request) => ipcRenderer.invoke('desktop-library:koreader', action, ids, request),
  importLibraryBooks: (kind, mode) => ipcRenderer.invoke('desktop-library:import-books', kind, mode),
  cancelLibraryImport: () => ipcRenderer.invoke('desktop-library:cancel-import-books'),
  onLibraryImportProgress(callback) {
    if (typeof callback === 'function') ipcRenderer.on('desktop-library:import-progress', (_event, update) => callback(update));
  },
  trashLibraryBooks: ids => ipcRenderer.invoke('desktop-library:trash-books', ids),
  dropConversionFile: file => ipcRenderer.invoke('desktop-library:drop-conversion-file', webUtils.getPathForFile(file)),
  convertAndRecycle: input => ipcRenderer.invoke('desktop-library:convert-recycle', input),
  retryConversionSource: id => ipcRenderer.invoke('desktop-library:retry-conversion', id),
  openConvertedFile: (id, reveal = false) => ipcRenderer.invoke('desktop-library:open-conversion', id, reveal),
  saveConversionCopy: id => ipcRenderer.invoke('desktop-library:save-conversion-copy', id),
  chooseConversionFile: () => ipcRenderer.invoke('desktop-library:choose-conversion-file'),
  chooseExportDirectory: () => ipcRenderer.invoke('desktop-library:choose-export-directory'),
  exportMcpLog: filter => ipcRenderer.invoke('desktop-library:export-mcp-log', filter),
  openExportDirectory: id => ipcRenderer.invoke('desktop-library:open-export-directory', id),
  onShowCompletion(callback) {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('desktop-library:show-completion', (_event, id) => callback(id));
  },
});
