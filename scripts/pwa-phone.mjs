import { execFileSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { opdsInterfaces } from '../src/opds.js';

const defaultDir = path.join(process.env.LOCALAPPDATA || path.join(homedir(), '.local', 'share'), 'ZlibraryNo', 'PWA');
const openssl = process.platform === 'win32' && existsSync('C:/Program Files/Git/usr/bin/openssl.exe')
  ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl';
const prefix = 'ZlibraryNo Local Test ';
export function phoneAddress(requested, interfaces = opdsInterfaces()) {
  const candidates = interfaces.filter(item => item.address !== '127.0.0.1' &&
    (requested ? item.address === requested : !/virtual|vmware|vethernet|docker|vpn|wsl|tunnel|tailscale/i.test(item.name)));
  if (candidates.length !== 1) throw new Error('请选择本机的一张私有网卡，用 PWA_ADDRESS 指定它的 IPv4 地址。');
  return candidates[0].address;
}

function privateKey(passphrase) {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({
    type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase,
  });
}

// Windows does not implement POSIX mode 0600. Bind the saved credentials to the
// current user's DPAPI key. Neither the key nor the profile is a command argument.
function windowsProfile(input, operation) {
  const executable = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$data=[Convert]::FromBase64String([Console]::ReadLine()); ' +
    '$out=[Security.Cryptography.ProtectedData]::' + operation + '($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Console]::Write([Convert]::ToBase64String($out))';
  const output = execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, stdio: 'pipe', input: Buffer.from(input).toString('base64') + '\n', encoding: 'utf8',
  });
  return Buffer.from(output, 'base64');
}

// The issuer signs one IP certificate. OpenSSL only receives the passphrase via stdin.
// The encrypted signing key lives in a private temporary directory, never in the saved profile.
async function issue(address, directory) {
  const tmp = await mkdtemp(path.join(directory, 'issue-'));
  const passphrase = randomBytes(32).toString('hex');
  const name = prefix + randomBytes(5).toString('hex').toUpperCase();
  function run(args) {
    try {
      return execFileSync(openssl, args, { cwd: tmp, windowsHide: true, stdio: 'pipe', input: passphrase + '\n' });
    } catch (error) {
      throw new Error(error.code === 'ENOENT' ? '请安装 OpenSSL 3 或 Git for Windows。' : '本机未能签发测试证书，请检查 OpenSSL 3。');
    }
  }
  try {
    const key = privateKey(passphrase);
    await writeFile(path.join(tmp, 'issuer.key'), privateKey(passphrase), { mode: 0o600 });
    await writeFile(path.join(tmp, 'server.key'), key, { mode: 0o600 });
    await writeFile(path.join(tmp, 'server.cnf'), [
      'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=serverAuth', 'subjectAltName=IP:' + address,
      'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid', '',
    ].join('\n'));
    run(['req', '-new', '-x509', '-sha256', '-key', 'issuer.key', '-passin', 'stdin',
      '-days', '31', '-subj', '/CN=' + name, '-out', 'issuer.crt',
      '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-addext', 'subjectKeyIdentifier=hash']);
    run(['req', '-new', '-key', 'server.key', '-passin', 'stdin', '-subj', '/CN=' + address, '-out', 'server.csr']);
    const cert = run(['x509', '-req', '-in', 'server.csr', '-CA', 'issuer.crt', '-CAkey', 'issuer.key',
      '-passin', 'stdin', '-sha256', '-days', '30', '-extfile', 'server.cnf',
      '-set_serial', '0x' + randomBytes(16).toString('hex')]);
    const serverKey = createPrivateKey({ key, passphrase }).export({ type: 'pkcs8', format: 'pem' });
    return { key: serverKey.toString(), cert: cert.toString(), root: await readFile(path.join(tmp, 'issuer.crt'), 'utf8') };
  } finally {
    if (path.dirname(tmp) === directory && /^issue-[\w-]{6}$/.test(path.basename(tmp))) {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

function inspect(address, profile) {
  const root = new X509Certificate(profile.root);
  const server = new X509Certificate(profile.cert);
  if (!root.ca || !root.subject.startsWith('CN=' + prefix) || !root.verify(root.publicKey) ||
      server.ca || !server.checkIP(address) || !server.checkIssued(root) || !server.verify(root.publicKey) ||
      !server.checkPrivateKey(createPrivateKey(profile.key)) || !server.keyUsage?.includes('1.3.6.1.5.5.7.3.1')) {
    throw new Error('本机测试证书未通过校验，无法启动。');
  }
  if (Date.parse(server.validTo) <= Date.now() || Date.parse(root.validTo) <= Date.now()) return null;
  return { address, cert: profile.cert, key: profile.key, root: root.raw };
}

export async function phoneTls(requested, home = defaultDir) {
  const address = phoneAddress(requested);
  const dir = path.resolve(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, address + '.private');
  const windows = process.platform === 'win32';
  const stored = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stored !== undefined) {
    const tls = inspect(address, JSON.parse(windows ? windowsProfile(stored, 'Unprotect') : stored));
    if (tls) return tls;
  }
  const profile = await issue(address, dir);
  const tls = inspect(address, profile);
  if (!tls) throw new Error('请检查电脑时间。');
  const pending = file + '.' + randomBytes(8).toString('hex');
  const data = JSON.stringify(profile);
  await writeFile(pending, windows ? windowsProfile(data, 'Protect') : data, { flag: 'wx', mode: 0o600 });
  await rename(pending, file);
  return tls;
}
