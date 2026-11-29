import { lstatSync, mkdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { openBearerStore } from '../src/bearer.js';

const [command, value, lifetime] = process.argv.slice(2);
let store;
try {
  const mode = process.env.MCP_AUTH_MODE || 'auto';
  const enabled = mode === 'bearer' || mode === 'both' || (mode === 'auto' && process.env.MCP_ENABLE_BEARER === '1');
  if (!enabled || !process.env.MCP_STATE) throw new Error('Enable Bearer authentication and configure a private MCP_STATE directory');
  process.umask(0o077);
  const state = resolve(process.env.MCP_STATE);
  const location = relative(resolve(process.env.MCP_DATA || process.env.MCP_WORKSPACE_HOST || './data'), state);
  if (location !== '..' && !location.startsWith('..' + sep)) throw new Error('MCP_STATE must be outside the workspace');
  mkdirSync(state, { recursive:true, mode:0o700 });
  const info = lstatSync(state);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Private state must be owned by the current user and mode 0700');
  store = openBearerStore(join(state, '.bearer.sqlite'));
  if (command === 'create' && value && lifetime) console.log(JSON.stringify(store.create(value.split(','), Number(lifetime))));
  else if (command === 'rotate' && value && lifetime) console.log(JSON.stringify(store.rotate(value, Number(lifetime))));
  else if (command === 'revoke' && value && !lifetime) console.log(JSON.stringify({revoked:store.revoke(value)}));
  else if (command === 'list' && !value) console.log(JSON.stringify(store.list()));
  else throw new Error('Usage: token.mjs create <comma-separated-scopes> <seconds> | rotate <id> <seconds> | revoke <id> | list');
} catch (error) {
  if (error.code) console.error('Token administration failed:', error.code);
  else console.error(error.message);
  process.exitCode = 1;
} finally { store?.close(); }
