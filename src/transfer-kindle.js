import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import nodemailer from 'nodemailer';

const contentTypes = new Map([
  ['epub', 'application/epub+zip'],
  ['pdf', 'application/pdf'],
  ['txt', 'text/plain'],
]);
const maxAttachmentBytes = 50_000_000;
const unconfirmed = {
  status: 'unconfirmed',
  message: '无法确认发件服务器是否已接收邮件。请先查看 Kindle 书库和发件邮箱，再决定是否重发。',
};

function field(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hostName(value) {
  return value.length > 0 && value.length <= 253 && value.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function emailAddress(value) {
  const [local, domain, extra] = value.split('@');
  return extra === undefined && value.length <= 254 && local.length <= 64
    && /^[a-z0-9_!#$%&'*+\-/=?^`{|}~]+(?:\.[a-z0-9_!#$%&'*+\-/=?^`{|}~]+)*$/i.test(local)
    && typeof domain === 'string' && domain.includes('.') && hostName(domain);
}

export function normalizeKindleTarget(input) {
  const sender = field(input?.sender);
  const recipient = field(input?.recipient);
  const host = field(input?.host).toLowerCase();
  const username = field(input?.username) || sender;
  const portText = typeof input?.port === 'number' ? String(input.port) : field(input?.port);
  const port = portText ? Number(portText) : 465;
  if (!emailAddress(sender)) throw new Error('请输入有效的发件邮箱。');
  if (!emailAddress(recipient) || !/@(?:free\.)?kindle\.com$/i.test(recipient)) {
    throw new Error('请输入亚马逊分配的 Send to Kindle 收件地址。');
  }
  if (!hostName(host)) throw new Error('请输入 SMTP 服务器域名，例如 smtp.example.com。');
  if ((input?.port != null && !['number', 'string'].includes(typeof input.port))
    || (portText && !/^\d{1,5}$/.test(portText)) || port < 1 || port > 65535) {
    throw new Error('SMTP 端口应为 1 到 65535 之间的整数。');
  }
  if (username.length > 254 || /[\x00-\x1f\x7f]/.test(username)) throw new Error('SMTP 用户名格式无效。');
  return { id: 'kindle', sender, recipient, host, port, username };
}

function smtpFailure(error) {
  const { code, responseCode } = error || {};
  if (['EAUTH', 'ENOAUTH', 'EOAUTH2'].includes(code)) return new Error('SMTP 登录失败，请检查用户名和邮箱授权码。');
  if (code === 'ETLS' || /CERT|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code || '')) {
    return new Error('无法与 SMTP 服务器建立安全连接，请检查域名、端口和服务器证书。');
  }
  if (responseCode === 552) return new Error('发件服务器拒绝接收邮件，请检查邮件大小限制和邮箱配额。');
  if (code === 'EENVELOPE') return new Error('发件服务器拒绝了发件人或收件地址，请检查邮箱设置。');
  if (code === 'EDNS') return new Error('找不到 SMTP 服务器，请检查域名。');
  if (code === 'ETIMEDOUT' || code === 'EABORT') return new Error('SMTP 操作超时或已停止，请检查网络后重试。');
  if (['ECONNECTION', 'ECONNREFUSED', 'ESOCKET', 'EPROTOCOL'].includes(code)) {
    return new Error('无法连接到 SMTP 服务器，请检查网络、域名和端口。');
  }
  return new Error('SMTP 操作失败，请检查发件邮箱设置。');
}

function checkAttachmentSize(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error('本地书籍文件为空或不可读取。');
  if (bytes >= maxAttachmentBytes) throw new Error('Kindle 邮件附件须小于 50 MB，请使用 Send to Kindle 网页上传。');
}

export function createKindleTransfer({ getSecret, createTransport = nodemailer.createTransport } = {}) {
  async function transportFor(target) {
    const pass = await getSecret?.(target.id);
    if (typeof pass !== 'string' || !pass.trim()) throw new Error('请先保存 SMTP 邮箱授权码。');
    const secure = target.port === 465;
    return createTransport({
      host: target.host,
      port: target.port,
      secure,
      requireTLS: !secure,
      forceAuth: true,
      auth: { user: target.username, pass },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  return {
    async test(input) {
      const target = normalizeKindleTarget(input);
      const transport = await transportFor(target);
      try {
        await transport.verify();
      } catch (error) {
        throw smtpFailure(error);
      }
      return { status: 'connected', message: 'SMTP 连接和登录成功。请发送一本书验证 Kindle 收件。' };
    },

    async send(input, file, { signal } = {}) {
      const target = normalizeKindleTarget(input);
      const format = field(file?.format).toLowerCase();
      const filename = field(file?.filename);
      const contentType = contentTypes.get(format);
      if (!contentType || path.extname(filename).toLowerCase() !== `.${format}`) {
        throw new Error('Kindle 邮件传书支持 EPUB、PDF 和 TXT 文件。');
      }
      if (/[\\/\x00-\x1f\x7f]/.test(filename)) throw new Error('书籍文件名无效。');
      if (typeof file?.file !== 'string' || !path.isAbsolute(file.file)) throw new Error('本地书籍文件不可读取。');
      checkAttachmentSize(file.bytes);
      if (signal?.aborted) throw new Error('传书已停止。');

      const transport = await transportFor(target);
      const handle = await open(file.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
        .catch(() => { throw new Error('本地书籍文件不可读取。'); });
      let attachment;
      let source;
      let transmissionStarted = false;
      let readFailed = false;
      try {
        const info = await handle.stat().catch(() => { throw new Error('本地书籍文件不可读取。'); });
        if (!info.isFile()) throw new Error('本地书籍文件不可读取。');
        checkAttachmentSize(info.size);
        if (info.size !== file.bytes || (Number.isFinite(file.mtime) && info.mtimeMs !== file.mtime)
            || (Number.isFinite(file.ctime) && info.ctimeMs !== file.ctime)) {
          throw new Error('本地书籍文件已变化，请重新选择后发送。');
        }

        async function* readAttachment() {
          transmissionStarted = true;
          source = handle.createReadStream({ start: 0, end: info.size - 1, autoClose: false });
          try {
            let bytesRead = 0;
            for await (const chunk of source) {
              bytesRead += chunk.length;
              yield chunk;
            }
            const after = await handle.stat();
            if (bytesRead !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
              throw new Error('传书期间本地书籍文件已变化。');
            }
          } catch (error) {
            readFailed = true;
            throw error;
          }
        }
        attachment = Readable.from(readAttachment());
        const timeout = AbortSignal.timeout(180_000);
        const sendSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

        let result;
        try {
          result = await transport.sendMail({
            from: target.sender,
            to: target.recipient,
            envelope: { from: target.sender, to: [target.recipient] },
            subject: 'Send to Kindle',
            text: 'Sent from ZlibraryNo.',
            attachments: [{ filename, content: attachment, contentType }],
            signal: sendSignal,
          });
        } catch (error) {
          if (readFailed) throw new Error('读取书籍文件失败，请检查文件是否可用。');
          // A lost connection after streaming begins can hide the server's final acceptance reply.
          if (transmissionStarted && !(error?.responseCode >= 400 && error.responseCode < 600)) return unconfirmed;
          if (signal?.aborted) throw new Error('传书已停止。');
          throw smtpFailure(error);
        }

        if (!result?.accepted?.some(address => address.toLowerCase() === target.recipient.toLowerCase())) return unconfirmed;
        return { status: 'sent', message: '发件服务器已接收邮件。请等待亚马逊处理并在 Kindle 上同步。' };
      } finally {
        attachment?.destroy();
        source?.destroy();
        await handle.close().catch(() => {});
      }
    },
  };
}
