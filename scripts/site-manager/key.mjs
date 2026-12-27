import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function signingKey(file, initialize = false) {
  if (process.platform !== 'win32') throw Error('管理器签名需要 Windows 用户数据保护服务');
  const crypt = (input, action) => {
    const ps = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
      '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());' +
      '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' +
      action + '($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))'],
      { windowsHide: true, input: input.toString('base64'), encoding: 'utf8' });
    if (result.status !== 0 || !result.stdout) throw Error('无法使用当前 Windows 账号的签名密钥');
    return Buffer.from(result.stdout.trim(), 'base64');
  };
  if (initialize) {
    const {privateKey} = generateKeyPairSync('ed25519');
    const der = privateKey.export({format:'der', type:'pkcs8'});
    const blob = crypt(der,'Protect');
    if (!der.equals(crypt(blob,'Unprotect'))) throw Error('密钥保护自检失败');
    writeFileSync(file, blob, {flag:'wx', mode:0o600});
  }
  const key = createPrivateKey({key:crypt(readFileSync(file),'Unprotect'), type:'pkcs8',format:'der'});
  if (key.asymmetricKeyType !== 'ed25519') throw Error('签名密钥类型不符');
  return key;
}
export function publicPart(key) {
  return createPublicKey(key).export({format:'der',type:'spki'}).toString('base64');
}
