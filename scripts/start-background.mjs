import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { launchBackgroundProcess } from '../src/background-start.js';
import { APP_ID, isOurServer, openBrowser, readLocalJson, serviceProfile } from '../src/startup.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const demo = process.argv.includes('--demo');
const stopping = process.argv.includes('--stop');
const dataDir = path.join(root, '.data', demo ? 'demo' : 'live');
const logDirectory = path.join(dataDir, 'logs');
const profile = serviceProfile(dataDir);
let directory = path.join(root, 'downloads', demo ? 'demo' : 'books');
try { directory = JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8')).downloadDirectory || directory; }
catch (error) { if (!stopping && error.code !== 'ENOENT') throw error; }
const port = Number(process.env.PORT || 3210);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be 1–65535');
const lastPort = Math.min(65535, port + 199);
const localIdentity = { directory, demo, workspace: root, profile };
const show = value => { console.log(`Local library: ${value}`); if (!process.argv.includes('--no-open') && process.env.OPEN_BROWSER !== '0') openBrowser(value); };

async function readDiagnostics() {
  const files = await Promise.all(['runtime.jsonl.1', 'runtime.jsonl'].map(async name => {
    try { return await readFile(path.join(logDirectory, name), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
  }));
  return files.flatMap(file => file.split('\n').flatMap(line => {
    try { return JSON.parse(line) ?? []; }
    catch { return []; }
  }));
}

function isRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
}

async function findBackground() {
  const ready = (await readDiagnostics()).reverse().filter(record => record.event === 'ready'
    && Number.isInteger(record.port) && record.port >= port && record.port <= lastPort
    && Number.isInteger(record.pid) && record.pid > 0);
  const candidates = [...new Set([...ready.map(record => record.port), ...Array.from({ length: lastPort - port + 1 }, (_, index) => port + index)])];
  const match = async candidate => {
    const health = await readLocalJson(candidate, '/api/health');
    if (health?.app !== APP_ID || health.demo !== demo || typeof health.workspace !== 'string'
        || serviceProfile(health.workspace) !== serviceProfile(root) || !Number.isInteger(health.pid) || health.pid <= 0) return null;
    if (health.profile !== undefined) return health.profile === profile ? { candidate, pid: health.pid } : null;
    // Older servers do not identify their data directory, so also corroborate their port/PID in this checkout's logs.
    const sameDirectory = typeof health.directory === 'string' && serviceProfile(health.directory) === serviceProfile(directory);
    return sameDirectory && ready.some(record => record.port === candidate && record.pid === health.pid) ? { candidate, pid: health.pid } : null;
  };
  for (let offset = 0; offset < candidates.length; offset += 12) {
    const matches = await Promise.all(candidates.slice(offset, offset + 12).map(match));
    const target = matches.find(Boolean);
    if (target) return target;
  }
}

async function stopBackground() {
  const target = await findBackground();
  if (!target) {
    console.log('本项目目录没有匹配的后台服务。');
    return;
  }
  const { candidate, pid } = target;
  const response = await fetch(`http://127.0.0.1:${candidate}/api/shutdown`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Local-Client': '1' },
    body: '{}',
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`停止服务请求失败（HTTP ${response.status}）`);

  for (let attempt = 0; attempt < 60; attempt++) {
    if (!isRunning(pid)) {
      const shutdown = (await readDiagnostics()).findLast(record => record.pid === pid
        && ['ready', 'shutdown_complete', 'shutdown_failed'].includes(record.event));
      if (shutdown?.event !== 'shutdown_complete') throw new Error(`服务已停止，未确认安全保存完成。请查看日志目录 ${logDirectory}`);
      console.log('后台服务已安全停止，下载记录已保存。');
      return;
    }
    await delay(500);
  }
  throw new Error(`已请求停止服务，等待退出超时。请查看日志目录 ${logDirectory}`);
}

async function startBackground() {
  for (let candidate = port; candidate <= lastPort; candidate++) {
    if (await isOurServer(candidate, localIdentity)) {
      console.log('Reusing the running service.');
      show(`http://127.0.0.1:${candidate}`);
      return;
    }
  }
  const launched = await launchBackgroundProcess({ args: [path.join(root, 'src/server.js'), ...(demo ? ['--demo'] : [])], cwd: root, logDirectory, env: { ...process.env, NODE_USE_SYSTEM_CA: '1', OPEN_BROWSER: '0' } });
  console.log(`Background service PID: ${launched.pid}\nOutput log: ${launched.stdout}\nError log: ${launched.stderr}`);
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    const output = await readFile(launched.stdout, 'utf8');
    const address = output.match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[0];
    if (address && await isOurServer(Number(new URL(address).port), localIdentity)) { show(address); ready = true; break; }
    await delay(500);
  }
  if (!ready) { console.error('Service readiness was not confirmed. Check the output and error logs; do not start duplicate instances.'); process.exitCode = 1; }
}

if (stopping) {
  try { await stopBackground(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
} else await startBackground();
