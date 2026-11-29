import { spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { secretText } from '../src/sensitive.js';

let localSecrets = [];
try {
  localSecrets = [...readFileSync('.env','utf8').matchAll(/^(?:MCP_[A-Z_]*(?:TOKEN|KEY|SECRET))=([a-f0-9]{64})$/gm)]
    .map(match=>match[1]);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
async function gitManifest() {
  const child = spawn('git',['ls-files','-z','--cached','--others','--exclude-standard'], {
    shell:false, stdio:['ignore','pipe','inherit'],
  });
  const status = new Promise((resolve,reject) => {
    child.once('error',reject);
    child.once('close',resolve);
  });
  const chunks=[];
  let size=0;
  for await (const chunk of child.stdout) {
    size+=chunk.length;
    if (size>4*1024*1024) {
      child.kill();
      throw new Error('Git file manifest is too large');
    }
    chunks.push(chunk);
  }
  if (await status !== 0) throw new Error('Git file enumeration failed');
  return Buffer.concat(chunks);
}
const manifest = process.argv.includes('--stdin') ? readFileSync(0) : await gitManifest();
const files = new Set(manifest.toString().split('\0').filter(Boolean));
let scanned = 0, skipped = 0;
const flagged = [];
for (const file of files) {
  if (/(?:^|\/)\.env(?:$|\.(?!example$))/.test(file)) { flagged.push(file); continue; }
  const stat = lstatSync(file,{throwIfNoEntry:false});
  if (!stat?.isFile() || stat.size > 1024 * 1024) { skipped++; continue; }
  const bytes = readFileSync(file);
  if (bytes.includes(0)) { skipped++; continue; }
  const text = bytes.toString('utf8');
  scanned++;
  if (secretText(text) || localSecrets.some(secret=>text.includes(secret))) flagged.push(file);
}
if (flagged.length) {
  console.error('Potential secret material in:');
  for (const file of flagged) console.error(JSON.stringify(file));
  process.exitCode = 1;
}
console.log(`Scanned ${scanned} text files. Skipped ${skipped} unavailable, binary, or oversized entries. Found ${flagged.length} candidate files.`);
