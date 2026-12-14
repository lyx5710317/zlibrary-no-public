import { lstatSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export function windowsMcpRuntime(profile, executable) {
  // Squirrel recursively removes the install root during a full upgrade, following
  // directory junctions in it. Keep the stable launcher in the profile instead.
  const root = realpathSync.native(profile);
  const current = path.join(root, 'mcp-runtime');
  const version = path.dirname(executable);
  const expected = realpathSync.native(version);
  const relative = path.relative(path.dirname(expected), root);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
    throw new Error('The MCP runtime must be outside the Squirrel installation');
  }
  let replacing = false;
  try {
    if (!lstatSync(current).isSymbolicLink()) throw new Error('MCP runtime path is not a junction');
    replacing = true;
    try {
      if (realpathSync.native(current) === expected) return current;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const temporary = path.join(root, '.mcp-runtime-' + randomUUID());
  const previous = temporary + '-previous';
  symlinkSync(version, temporary, 'junction');
  try {
    // Windows cannot rename a directory junction over an existing one.
    if (replacing) renameSync(current, previous);
    try {
      renameSync(temporary, current);
    } catch (error) {
      if (replacing) renameSync(previous, current);
      throw error;
    }
    if (replacing) unlinkSync(previous);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return current;
}
