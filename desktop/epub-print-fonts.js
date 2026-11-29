import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const files = new Map();
let styles;

// Only the font files referenced by the two bundled stylesheets are served to the print session.
export function printFontStyles() {
  styles ??= Promise.all(['noto-serif-tc', 'noto-serif-jp'].map(async family => {
    const stylesheet = require.resolve('@fontsource-variable/' + family);
    const css = await readFile(stylesheet, 'utf8');
    return css.replace(/url\(\.\/files\/([a-z0-9-]+\.woff2)\)/g, (_match, name) => {
      const route = '/fonts/' + name;
      files.set(route, path.join(path.dirname(stylesheet), 'files', name));
      return 'url(' + route + ')';
    });
  })).then(parts => parts.join('\n')).catch(error => {
    styles = undefined;
    throw error;
  });
  return styles;
}

export async function printFontResource(pathname) {
  const file = files.get(pathname);
  return file ? new Response(await readFile(file), { headers: { 'Content-Type': 'font/woff2' } }) : null;
}
