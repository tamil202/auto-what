import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const accessLifetime = 300;
export const refreshLifetime = 30 * 24 * 60 * 60;
export const isSecret = value => typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
export const digest = value => createHash('sha256').update(value).digest('hex');
export function equal(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function save(filename, state) {
  const temp = `${filename}.${randomBytes(8).toString('hex')}`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, filename);
  } catch (error) {
    if (error.code !== 'ENOENT') unlinkSync(temp);
    throw error;
  }
  const directory = openSync(dirname(filename), 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

export function createAuth({ signingSecret, initialRefresh, filename, now = () => Math.floor(Date.now() / 1000) }) {
  if (!isSecret(signingSecret) || !isSecret(initialRefresh) || signingSecret === initialRefresh) {
    throw new Error('Set distinct 32-byte lowercase hexadecimal MCP_SIGNING_KEY and MCP_INITIAL_REFRESH_TOKEN');
  }

  const generation = digest(initialRefresh);
  const key = Buffer.from(signingSecret, 'hex');
  const sign = body => createHmac('sha256', key).update(`auto-what-access:${generation}:${body}`).digest('hex');
  let state;
  try {
    state = JSON.parse(readFileSync(filename, 'utf8'));
    if (!isSecret(state?.generation) || !isSecret(state.refreshHash) || !Number.isSafeInteger(state.expiresAt)) {
      throw new Error('Invalid MCP authentication state');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (state?.generation !== generation) {
    state = { generation, refreshHash: generation, expiresAt: now() + refreshLifetime };
    save(filename, state);
  }

  return {
    authorize(header) {
      const match = /^Bearer (mcp1\.\d{1,12}\.[a-f0-9]{32})\.([a-f0-9]{64})$/.exec(header ?? '');
      if (!match || match[0] !== header) return false;
      const expiresAt = Number(match[1].split('.')[1]);
      const current = now();
      return expiresAt > current && expiresAt <= current + accessLifetime && equal(sign(match[1]), match[2]);
    },
    exchange(header) {
      const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
      const current = now();
      if (!isSecret(token) || state.expiresAt <= current || !equal(digest(token), state.refreshHash)) {
        return undefined;
      }
      const refreshToken = randomBytes(32).toString('hex');
      const next = { generation, refreshHash: digest(refreshToken), expiresAt: current + refreshLifetime };
      save(filename, next);
      state = next;
      const body = `mcp1.${current + accessLifetime}.${randomBytes(16).toString('hex')}`;
      return {
        token_type: 'Bearer',
        access_token: `${body}.${sign(body)}`,
        expires_in: accessLifetime,
        refresh_token: refreshToken,
        refresh_expires_in: refreshLifetime,
      };
    },
  };
}
