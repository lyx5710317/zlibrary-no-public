import { Readable } from 'node:stream';
import { net } from 'electron';

export function fetchDesktopModel(url, { signal, headers }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = net.request({ url: url.href, redirect: 'manual', credentials: 'omit', cache: 'no-store', headers });
    let response;
    const abort = () => {
      reject(signal.reason);
      response?.destroy(signal.reason);
      request.abort();
    };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    // Let the model downloader validate and follow redirects one at a time.
    request.once('redirect', (status, _method, location) => {
      cleanup();
      resolve({ status, headers: new Headers({ location }), body: null });
      request.abort();
    });
    request.once('response', incoming => {
      response = incoming;
      const body = Readable.toWeb(response, { strategy: {
        highWaterMark: response.readableHighWaterMark,
        size: chunk => chunk.byteLength,
      } });
      response.once('end', cleanup);
      response.once('close', () => {
        cleanup();
        if (!response.readableEnded) request.abort();
      });
      resolve({ status: response.statusCode, headers: new Headers(response.headers), body });
    });
    request.once('error', error => {
      cleanup();
      reject(error);
      response?.destroy(error);
    });
    request.end();
  });
}
