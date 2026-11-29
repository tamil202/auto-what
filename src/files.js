import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, opendirSync,
  openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { sensitiveName, secretText } from './sensitive.js';
import { fdPath, openWorkspaceDirectory, segment } from './workspace.js';

export const defaultFileBytes = 256 * 1024;
const maxEntries = 256;
const maxDepth = 8;
export const publicDotfile = name => name === '.gitignore' || name === '.env.example';


export class FileError extends Error {}

function resolvePath(path, directory = '/') {
  if (!directory.startsWith('/')) throw new FileError('The current directory must be an absolute workspace path');

  function apply(parts, input) {
    if (!input || input.length > 1024) throw new FileError('Invalid workspace path');
    for (const part of input.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        parts.pop();
        continue;
      }
      if ((!publicDotfile(part) && (!segment.test(part) || sensitiveName(part))) || parts.length >= maxDepth) throw new FileError('Invalid workspace path');
      parts.push(part);
    }
    return parts;
  }

  const base = apply([], directory);
  return '/' + apply(path.startsWith('/') ? [] : base, path).join('/');
}

export function fileTools(root, {maxBytes = defaultFileBytes} = {}) {
  if (!lstatSync(root).isDirectory()) throw new Error('MCP_DATA must be a directory');
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && /^\.write-[0-9a-f-]{36}$/.test(entry.name)) unlinkSync(join(root, entry.name));
  }

  function withDirectory(path, operation) {
    let fd;
    try {
      fd = openWorkspaceDirectory(root, path);
    } catch {
      throw new FileError('Directory not found');
    }
    try {
      return operation(fdPath(fd));
    } finally {
      closeSync(fd);
    }
  }

  function withFile(path, operation) {
    const separator = path.lastIndexOf('/');
    if (path === '/') throw new FileError('A filename is required');
    return withDirectory(path.slice(0, separator) || '/', directory =>
      operation(join(directory, path.slice(separator + 1))));
  }

  function eachEntry(directory, operation) {
    const iterator = opendirSync(directory);
    try {
      let scanned = 0;
      for (let item = iterator.readSync(); item; item = iterator.readSync()) {
        if (++scanned > 4096) throw new FileError('Directory scan exceeds the entry limit');
        operation(item);
      }
    } finally {
      iterator.closeSync();
    }
  }

  function list(directory) {
    const files = [];
    const directories = [];
    withDirectory(directory, anchor => eachEntry(anchor, entry => {
      if (!publicDotfile(entry.name) && (!segment.test(entry.name) || sensitiveName(entry.name))) return;
      if (files.length + directories.length >= 2048) throw new FileError('Directory listing exceeds the entry limit');
      if (entry.isFile()) files.push(entry.name);
      if (entry.isDirectory() && !publicDotfile(entry.name)) directories.push(entry.name);
    }));
    // Preserve the original flat workspace result shape.
    return directories.length ? { files: files.sort(), directories: directories.sort() } : { files: files.sort() };
  }

  function read(path) {
    return withFile(path, target => readAt(path, target));
  }

  function readAt(path, target) {
    let fd;
    try {
      fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new FileError('File not found');
      if (stat.size > maxBytes) throw new FileError('File exceeds the size limit');
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > maxBytes) throw new FileError('File exceeds the size limit');
      const bytes = buffer.subarray(0, length);
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (secretText(content)) throw new FileError('Sensitive content is restricted');
      return {
        name: path.slice(1),
        content,
        revision: createHash('sha256').update(bytes).digest('hex'),
      };
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ELOOP') throw new FileError('File not found');
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  function requireRoom() {
    let entries = 0;
    function visit(directory, depth) {
      if (depth >= maxDepth) return;
      withDirectory(directory, anchor => eachEntry(anchor, item => {
        if (!segment.test(item.name) || item.name === 'node_modules') return;
        if (++entries >= maxEntries) throw new FileError('Workspace is full');
        if (item.isDirectory()) visit(join(directory, item.name), depth + 1);
      }));
    }
    visit('/', 0);
  }

  function write(path, target, content, create) {
    if (secretText(content)) throw new FileError('Sensitive content is restricted');
    if (Buffer.byteLength(content) > maxBytes || !content.isWellFormed()) {
      throw new FileError(`Content must be valid UTF-8 text up to ${maxBytes} bytes`);
    }
    if (create) requireRoom();
    const stage = join(target, '..', `.write-${randomUUID()}`);
    const fd = openSync(stage, 'wx', 0o600);
    let failure;
    try {
      try {
        writeFileSync(fd, content, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (create) linkSync(stage, target);
      else renameSync(stage, target);
    } catch (error) {
      failure = error.code === 'EEXIST' ? new FileError('File already exists') : error;
    } finally {
      try {
        unlinkSync(stage);
      } catch (error) {
        if (error.code !== 'ENOENT' && !failure) failure = error;
      }
    }
    if (failure) throw failure;
    return { name: path.slice(1), revision: createHash('sha256').update(content).digest('hex') };
  }

  function existing(path, target, revision) {
    const file = readAt(path, target);
    if (file.revision !== revision) throw new FileError('File changed. Read it again for the current revision');
    return file;
  }

  const workspacePath = { type: 'string', minLength: 1, maxLength: 1024 };
  const content = { type: 'string', maxLength: maxBytes };
  const revision = { type: 'string', pattern: '^[a-f0-9]{64}$' };
  const definitions = [
    ['list_files', 'List files and subdirectories. Omit directory to list the workspace root.',
      { directory: workspacePath }, [], ({ directory = '/' }) => list(resolvePath(directory))],
    ['read_file', 'Read a UTF-8 file and its revision. name can be an absolute workspace path.',
      { name: workspacePath, directory: workspacePath }, ['name'], ({ name, directory }) => read(resolvePath(name, directory))],
    ['cd', 'Resolve a directory within the workspace. Pass the returned directory into later tool calls.',
      { path: workspacePath, directory: workspacePath }, ['path'], ({ path, directory }) => {
        const resolved = resolvePath(path, directory);
        withDirectory(resolved, () => {});
        return { directory: resolved };
      }],
    ['create_directory', 'Create a new directory. Its parent must already exist.',
      { path: workspacePath, directory: workspacePath }, ['path'], ({ path, directory }) => {
        const resolved = resolvePath(path, directory);
        if (publicDotfile(resolved.split('/').at(-1))) throw new FileError('A directory cannot use a reserved dotfile name');
        requireRoom();
        try {
          withFile(resolved, target => mkdirSync(target, { mode: 0o700 }));
        } catch (error) {
          if (error.code === 'EEXIST') throw new FileError('Path already exists');
          throw error;
        }
        return { directory: resolved };
      }, 'create'],
    ['create_file', 'Create a UTF-8 file. Fails if the path already exists.',
      { name: workspacePath, content, directory: workspacePath }, ['name', 'content'],
      args => {
        const path = resolvePath(args.name, args.directory);
        return withFile(path, target => write(path, target, args.content, true));
      }, 'create'],
    ['update_file', 'Replace the whole file using the revision from read_file.',
      { name: workspacePath, content, revision, directory: workspacePath }, ['name', 'content', 'revision'], args => {
        const path = resolvePath(args.name, args.directory);
        return withFile(path, target => {
          existing(path, target, args.revision);
          return write(path, target, args.content, false);
        });
      }, 'replace'],
    ['edit_file', 'Replace one exact occurrence of oldText with newText using the revision from read_file.',
      { name: workspacePath, oldText: { ...content, minLength: 1 }, newText: content, revision, directory: workspacePath },
      ['name', 'oldText', 'newText', 'revision'], args => {
        const path = resolvePath(args.name, args.directory);
        return withFile(path, target => {
          const { content: current } = existing(path, target, args.revision);
          const index = current.indexOf(args.oldText);
          if (index < 0 || current.indexOf(args.oldText, index + 1) >= 0) {
            throw new FileError('oldText must match exactly once');
          }
          const updated = current.slice(0, index) + args.newText + current.slice(index + args.oldText.length);
          return write(path, target, updated, false);
        });
      }, 'replace'],
  ];
  const tools = definitions.map(([name, description, properties, required, run, mutation]) => ({
    name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { openWorldHint: false, readOnlyHint: !mutation, ...(mutation && { destructiveHint: mutation === 'replace' }) },
    run,
  }));

  return {
    remove(name, revision) {
      const path = resolvePath(name);
      return withFile(path, target => { existing(path, target, revision); unlinkSync(target); });
    },
    move(name, destination, revision) {
      const path = resolvePath(name);
      const next = resolvePath(destination);
      return withFile(path, target => withFile(next, output => {
        existing(path, target, revision);
        try { linkSync(target, output); } catch (error) {
          if (error.code === 'EEXIST') throw new FileError('Destination already exists');
          throw error;
        }
        try { unlinkSync(target); } catch (error) { unlinkSync(output); throw error; }
      }));
    },
    list: tools.map(({ run, ...tool }) => tool),
    call(name, args = {}) {
      const tool = tools.find(tool => tool.name === name);
      if (!tool || !args || typeof args !== 'object' || Array.isArray(args)) throw new FileError('Invalid tool or arguments');
      const { properties, required } = tool.inputSchema;
      if (!required.every(field => Object.hasOwn(args, field)) || !Object.entries(args).every(([key, value]) => {
        if (!Object.hasOwn(properties, key)) return false;
        const schema = properties[key];
        return typeof value === 'string' && value.isWellFormed() && value.length >= (schema.minLength ?? 0) &&
          value.length <= (schema.maxLength ?? 1024) && (!schema.pattern || new RegExp(schema.pattern).test(value));
      })) throw new FileError('Invalid tool arguments');
      return tool.run(args);
    },
  };
}
