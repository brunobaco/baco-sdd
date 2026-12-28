import { lstatSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { currentBranch, git, revParse } from './git.mjs';
import { protectedBranches } from './config.mjs';

export function onDelivery({ root, config }, ent) {
  const branch = 'baco/' + ent;
  return currentBranch(root) === branch && !protectedBranches(config).includes(branch);
}

// Paths may not yet exist. Refuse links (including dangling ones) before writing
// through any parent, or a regular file also linked somewhere else.
export function safePath(root, dest) {
  const rel = relative(root, dest);
  if (!rel || isAbsolute(rel) || rel.split(sep)[0] === '..') return false;
  let p = root;
  for (const part of rel.split(sep)) {
    p = join(p, part);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) return true;
    if (!st.isDirectory() && !(p === dest && st.isFile() && st.nlink === 1)) return false;
  }
  return true;
}

// A previously staged file outside the list must never enter an engine commit.
export function commitFiles(root, paths, message) {
  const files = paths.map(p => ':(literal)' + p);
  git(['add', '--', ...files], root);
  if (!git(['diff', '--cached', '--name-only', '--', ...files], root)) return null;
  git(['commit', '--only', '-m', message, '--', ...files], root);
  return revParse('HEAD', root);
}

export const failure = (code, key, params = {}, data = {}) => ({
  code, data: { ...data, error: { key, params } }, messages: [{ key, params }],
});
