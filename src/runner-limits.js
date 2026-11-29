import { constants, accessSync, readFileSync } from 'node:fs';

const read = path => {
  try { return readFileSync('/sys/fs/cgroup/' + path, 'utf8').trim(); } catch { return ''; }
};
const positiveLimit = (value, maximum) => /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= maximum;

export function verifyRunnerLimits(readLimit = read) {
  const memory = readLimit('memory.max') || readLimit('memory/memory.limit_in_bytes');
  const pids = readLimit('pids.max') || readLimit('pids/pids.max');
  const [quota, period] = (readLimit('cpu.max') ||
    [readLimit('cpu/cpu.cfs_quota_us'), readLimit('cpu/cpu.cfs_period_us')].join(' ')).split(/\s+/);
  if (!positiveLimit(memory, 256 * 1024 * 1024) || !positiveLimit(pids, 48) ||
      !positiveLimit(period, 1_000_000) || !positiveLimit(quota, Number(period))) {
    throw new Error('Runner requires effective Docker memory, PID and CPU cgroup limits');
  }
}

export function runnerMetrics() {
  return {
    ok: true,
    memoryBytes: Number(read('memory.current') || read('memory/memory.usage_in_bytes')) || 0,
    pids: Number(read('pids.current') || read('pids/pids.current')) || 0,
    cpuUsageUsec: Number(/^usage_usec (\d+)$/m.exec(read('cpu.stat'))?.[1]) ||
      Math.floor((Number(read('cpuacct/cpuacct.usage')) || 0) / 1000),
    uptimeSeconds: Math.floor(process.uptime()),
  };
}

export function runtimeInventory() {
  const executables={};
  for(const name of ['node','npm','yarn','pnpm','python3','pip','java','javac','mvn','gradle','php','composer',
    'go','rustc','cargo','chromium','chromium-browser','google-chrome','git']) {
    executables[name]=['/usr/local/bin','/usr/bin','/bin'].some(directory=>{
      try { accessSync(directory+'/'+name,constants.X_OK); return true; } catch { return false; }
    });
  }
  return { nodeVersion:process.version,executables,network:'disabled' };
}
