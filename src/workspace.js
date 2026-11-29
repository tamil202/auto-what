import { closeSync, constants, openSync } from 'node:fs';
import { join } from 'node:path';

export const segment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
export const fdPath = fd => `/proc/self/fd/${fd}`;
const directoryFlags = constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW;

export function openWorkspaceDirectory(root, path) {
  let fd = openSync(root, directoryFlags);
  try {
    if (!path.startsWith('/') || path.length > 1024) throw new Error('Invalid workspace directory');
    const parts = path.split('/').filter(Boolean);
    if (parts.length > 8 || !parts.every(part => segment.test(part))) throw new Error('Invalid workspace directory');
    for (const part of parts) {
      const next = openSync(join(fdPath(fd), part), directoryFlags);
      closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
