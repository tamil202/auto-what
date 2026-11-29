import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function inspectNpmCache(root) {
  let entries = 0;
  let bytes = 0;
  function inspect(path) {
    const stat = lstatSync(path);
    if (++entries > 10000) throw new Error('Cache exceeds its entry limit');
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) inspect(join(path,name));
    } else if (!stat.isFile() || stat.nlink !== 1 || (bytes += stat.size) > 12 * 1024 * 1024) {
      throw new Error('Cache exceeds 12 MiB or contains an unsafe entry');
    }
  }
  if (!lstatSync(root).isDirectory()) throw new Error('Cache root must be a directory');
  inspect(root);
  return { entries, bytes };
}
