import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const options = { timeout: 5000, maxBuffer: 65536, windowsHide: true };

// Only query the connection type. Never request SSIDs, profiles or credentials.
export async function wifiConnected() {
  try {
    if (process.platform === 'win32') {
      const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const command = '[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]' +
        '::GetInternetConnectionProfile().IsWlanConnectionProfile';
      const { stdout } = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', command], options);
      return stdout.trim() === 'True';
    }
    if (process.platform === 'darwin') {
      const route = await run('/sbin/route', ['-n', 'get', 'default'], options);
      const name = route.stdout.match(/^\s*interface:\s*(\S+)/m)?.[1];
      const ports = await run('/usr/sbin/networksetup', ['-listallhardwareports'], options);
      return !!name && ports.stdout.split(/\n\s*\n/).some(block =>
        /Hardware Port:\s*(Wi-Fi|AirPort)\s*$/m.test(block) && block.match(/Device:\s*(\S+)/)?.[1] === name);
    }
  } catch { /* Missing permissions and unidentified networks are never assumed to be Wi-Fi. */ }
  return false;
}
