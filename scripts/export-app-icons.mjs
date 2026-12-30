import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';

const windowsSizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const macIcons = [
  ['icp4', 16], ['icp5', 32], ['icp6', 64],
  ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
  ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512],
];

export function shrink(source, size) {
  if (source.width === size) return source;

  const result = new PNG({ width: size, height: size });
  const scale = source.width / size;
  for (let y = 0; y < size; y++) {
    const top = y * scale;
    const bottom = Math.min((y + 1) * scale, source.height);
    for (let x = 0; x < size; x++) {
      const left = x * scale;
      const right = Math.min((x + 1) * scale, source.width);
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      for (let sy = Math.floor(top); sy < bottom; sy++) {
        const vertical = Math.min(bottom, sy + 1) - Math.max(top, sy);
        for (let sx = Math.floor(left); sx < right; sx++) {
          const horizontal = Math.min(right, sx + 1) - Math.max(left, sx);
          const index = (sy * source.width + sx) * 4;
          // Average premultiplied color so invisible RGB cannot fringe the tile.
          const weight = vertical * horizontal * source.data[index + 3];
          red += weight * source.data[index];
          green += weight * source.data[index + 1];
          blue += weight * source.data[index + 2];
          alpha += weight;
        }
      }
      if (alpha === 0) continue;
      const index = (y * size + x) * 4;
      result.data[index] = Math.round(red / alpha);
      result.data[index + 1] = Math.round(green / alpha);
      result.data[index + 2] = Math.round(blue / alpha);
      result.data[index + 3] = Math.round(alpha / (scale * scale));
    }
  }
  return result;
}

function validateTile(image) {
  const size = image.width;
  const end = size - 1;
  const middle = Math.floor(size / 2);
  const inset = Math.ceil(end * 0.05);
  const alphaAt = (x, y) => image.data[(y * size + x) * 4 + 3];
  const corners = [[0, 0], [end, 0], [0, end], [end, end]];
  const edges = [[inset, middle], [end - inset, middle], [middle, inset], [middle, end - inset]];
  if (corners.some(([x, y]) => alphaAt(x, y) !== 0)) {
    throw new Error(`The ${size}px icon must have transparent corners`);
  }
  if (edges.some(([x, y]) => alphaAt(x, y) < 128)) {
    throw new Error(`The ${size}px icon tile must reach all four edges`);
  }
}

function validateSmallMark(image) {
  let blue = 0;
  let dark = 0;
  for (let index = 0; index < image.data.length; index += 4) {
    const [r, g, b, a] = image.data.subarray(index, index + 4);
    if (a < 200) continue;
    if (b - r >= 30 && g - r >= 20) blue++;
    if (Math.max(r, g, b) <= 165) dark++;
  }
  if (blue < 4 || dark < 4) {
    throw new Error('The 16px icon must retain both blue and charcoal parts of the mark');
  }
}

function windowsContainer(frames) {
  const directory = Buffer.alloc(6 + windowsSizes.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(windowsSizes.length, 4);
  let offset = directory.length;
  for (const [index, size] of windowsSizes.entries()) {
    const entry = 6 + index * 16;
    const png = frames.get(size);
    // ICO uses zero for a dimension of 256 pixels.
    directory[entry] = directory[entry + 1] = size % 256;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  }
  return Buffer.concat([directory, ...windowsSizes.map(size => frames.get(size))]);
}

function macHeader(type, length) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32BE(length, 4);
  return header;
}

function macContainer(frames) {
  const headers = macIcons.map(([type, size]) => macHeader(type, 8 + frames.get(size).length));
  const contents = Buffer.concat(headers);
  const data = macIcons.flatMap(([, size], index) => [headers[index], frames.get(size)]);
  const length = 16 + contents.length + data.reduce((sum, item) => sum + item.length, 0);
  return Buffer.concat([macHeader('icns', length), macHeader('TOC ', 8 + contents.length), contents, ...data]);
}

export function buildAppIcons(master) {
  const source = PNG.sync.read(master);
  if (source.width !== source.height || source.width < 1024) {
    throw new Error('The icon master must be square and at least 1024px');
  }
  validateTile(source);
  const sizes = new Set([...windowsSizes, ...macIcons.map(([, size]) => size)]);
  const frames = new Map();
  for (const size of sizes) {
    const frame = shrink(source, size);
    validateTile(frame);
    if (size === 16) validateSmallMark(frame);
    frames.set(size, PNG.sync.write(frame));
  }
  return { ico: windowsContainer(frames), icns: macContainer(frames) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const desktop = new URL('../desktop/', import.meta.url);
  const { ico, icns } = buildAppIcons(await readFile(new URL('app-icon.png', desktop)));
  await writeFile(new URL('app-icon.ico', desktop), ico);
  await writeFile(new URL('app-icon.icns', desktop), icns);
  console.log(`Exported app-icon.ico and app-icon.icns to ${fileURLToPath(desktop)}`);
}
