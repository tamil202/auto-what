import { createHash } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readSync, realpathSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const legacyFiles = ['.auth-state.json', '.oauth.sqlite'];

function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function readState(filename, consume) {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024) {
      throw new Error('Unexpected legacy authentication file');
    }
    const buffer = Buffer.alloc(64 * 1024);
    for (let offset = 0; offset < stat.size;) {
      const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
      if (!bytes) throw new Error('Authentication state changed during migration');
      consume(buffer.subarray(0, bytes));
      offset += bytes;
    }
  } finally {
    closeSync(fd);
  }
}

function checksum(filename) {
  const hash = createHash('sha256');
  readState(filename, bytes => hash.update(bytes));
  return hash.digest('hex');
}

function writeState(filename, produce) {
  const pending = filename + '.pending';
  if (lstatSync(pending, { throwIfNoEntry: false })) unlinkSync(pending);
  const fd = openSync(pending, 'wx', 0o600);
  try {
    produce(bytes => {
      for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    });
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(pending, filename);
}

export function privateState(workspace, state) {
  if (!state) return workspace;
  const destination = resolve(state);
  const inside = relative(resolve(workspace), destination);
  if (inside !== '..' && !inside.startsWith('..' + sep)) {
    throw new Error('MCP_STATE must be outside the execution workspace');
  }
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const info = lstatSync(destination);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Invalid private state directory ownership or permissions');
  const actual = relative(realpathSync(workspace),realpathSync(destination));
  if (actual !== '..' && !actual.startsWith('..' + sep)) throw new Error('MCP_STATE must be outside the execution workspace');
  for (const name of [...legacyFiles,'.bearer.sqlite','.projects.sqlite']) {
    const file = lstatSync(join(destination,name),{throwIfNoEntry:false});
    if (file && (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid() || (file.mode & 0o077))) {
      throw new Error('Invalid private state file ownership or permissions');
    }
  }

  const marker = join(destination, '.workspace-state-migrated');
  if (existsSync(marker)) return destination;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(join(workspace, '.oauth.sqlite' + suffix), { throwIfNoEntry: false })) {
      throw new Error('Legacy SQLite migration requires a cleanly stopped OAuth server');
    }
  }
  for (const name of legacyFiles) {
    const from = join(workspace, name);
    if (!lstatSync(from, { throwIfNoEntry: false })) continue;
    const to = join(destination, name);
    if (!existsSync(to)) writeState(to, write => readState(from, write));
    else if (checksum(from) !== checksum(to)) throw new Error('Conflicting authentication state. Resolve it before starting the runner.');
    syncDirectory(destination);
    unlinkSync(from);
    syncDirectory(workspace);
  }
  writeState(marker, write => write(Buffer.from('1\n')));
  syncDirectory(destination);
  return destination;
}

export function assertNoLegacyState(workspace) {
  for (const name of [...legacyFiles, ...['-wal', '-shm', '-journal'].map(suffix => '.oauth.sqlite' + suffix)]) {
    if (lstatSync(join(workspace, name), { throwIfNoEntry: false })) {
      throw new Error('Authentication state is still in the execution workspace');
    }
  }
}
