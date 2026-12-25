// Resolve the system palette before the first paint, keeping the saved choice intact.
{
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  const syncPalette = () => document.documentElement.toggleAttribute('data-system-dark', dark.matches);
  syncPalette();
  dark.addEventListener('change', syncPalette);
}
