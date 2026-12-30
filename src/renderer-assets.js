export const rendererFontFiles = [
  'fonts/Inter-400.ttf', 'fonts/Inter-500.ttf', 'fonts/Inter-600.ttf', 'fonts/GeistMono-400.ttf',
];

// Share the same offline entry points between the desktop service and its UI fixtures.
export const rendererAssets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  ...Object.fromEntries([
    'opds.js', 'updates.js', 'theme.js', 'i18n.js', 'english.js', 'mcp-clients.js', 'mcp-log.js', 'conversion-status.js', 'queue-view.js', 'text-booklist.js', 'library-tools.js', 'webdav-plan.js',
    'app.js', 'ui-controls.js', 'library.js', 'transfer.js', 'conversion.js', 'corpus.js', 'ai.js', 'ai-local.js', 'calibreno-handoff.js', 'webdav.js',
  ].map(file => ['/' + file, [file, 'text/javascript; charset=utf-8']])),
  ...Object.fromEntries(rendererFontFiles.map(file => ['/' + file, [file, 'font/ttf']])),
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/preferences.css': ['preferences.css', 'text/css; charset=utf-8'],
  '/workflows.css': ['workflows.css', 'text/css; charset=utf-8'],
  '/icons.svg': ['icons.svg', 'image/svg+xml'],
  '/icons-LICENSE.txt': ['icons-LICENSE.txt', 'text/plain; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/brand-logo.png': ['brand-logo.png', 'image/png'],
};
