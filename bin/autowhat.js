#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { initializeWorkspace } from '../src/init-workspace.js';
import { readConfig } from '../src/config.js';
import pkg from '../package.json' with {type:'json'};

const [command='help', ...args] = process.argv.slice(2);
if (command !== 'init' && existsSync('.env')) process.loadEnvFile('.env');
try {
  switch (command) {
    case 'init':
      if (args.length && (args.length !== 2 || args[0] !== '--workspace')) {
        throw new Error('Usage: autowhat init [--workspace PATH]');
      }
      console.log('MCP workspace: ' + initializeWorkspace(args[1]));
      console.log('Create a scoped token with autowhat token create files:read 3600.');
      break;
    case 'start':
      await import('../src/server.js');
      break;
    case 'stdio':
      await import('../src/stdio.js');
      break;
    case 'token':
      process.argv.splice(2,1);
      await import('../ops/token.mjs');
      break;
    case 'doctor': {
      const config = readConfig();
      console.log(JSON.stringify({version:pkg.version,node:process.versions.node,architecture:process.arch,
        oauth:config.oauthEnabled,bearer:config.bearerEnabled,runner:!!config.runnerSocket,whatsapp:!!config.whatsappSocket}));
      break;
    }
    case 'status': {
      const {port} = readConfig();
      const res = await fetch('http://127.0.0.1:'+port+'/readyz',{signal:AbortSignal.timeout(3000)});
      console.log('Readiness HTTP ' + res.status);
      if (!res.ok) process.exitCode = 1;
      break;
    }
    case 'version':
    case '--version':
      console.log(pkg.version);
      break;
    case 'help':
    case '--help':
      console.log('Usage: autowhat init [--workspace PATH] | start | status | doctor | stdio | token | version');
      break;
    default:
      throw new Error('Unknown command. Run autowhat help.');
  }
} catch (error) {
  console.error(error.code ?? error.message);
  process.exitCode = 1;
}
