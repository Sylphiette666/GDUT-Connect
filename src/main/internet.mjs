import { get } from 'node:https';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

const maxBodyBytes = 512;
const appleSuccess = '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>';
const probes = [
  { url: 'https://captive.apple.com/hotspot-detect.html', status: 200, expected: appleSuccess },
  { url: 'https://connect.rom.miui.com/generate_204', status: 204, expected: '' },
];

function usableAddress(address) {
  switch (isIP(address)) {
    case 4: return !/^(?:0\.|127\.|169\.254\.)/.test(address);
    case 6: return !/^(?:::|fe[89ab])/i.test(address);
    default: return false;
  }
}

function probeInternet(request, target, options) {
  const { signal, localAddress } = options;
  if (signal.aborted) return Promise.resolve(false);

  return new Promise((resolve) => {
    let pending;
    const finish = (result) => {
      signal.removeEventListener('abort', cancel);
      resolve(result && !signal.aborted);
    };
    const cancel = () => {
      finish(false);
      pending?.destroy();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      pending = request(target.url, {
        signal,
        localAddress,
        ...(localAddress ? { family: isIP(localAddress) } : { autoSelectFamily: true }),
        agent: false,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        maxHeaderSize: 8192,
        headers: { 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache, no-store' },
      }, (response) => {
        const { headers, socket, statusCode } = response;
        response.on('error', () => finish(false));
        response.on('close', () => finish(false));
        if (signal.aborted || statusCode !== target.status || headers.location !== undefined ||
            (localAddress && socket?.localAddress !== localAddress) ||
            (headers['content-encoding'] && headers['content-encoding'] !== 'identity') ||
            (Number(headers['content-length']) > (target.status === 204 ? 0 : maxBodyBytes))) {
          finish(false);
          response.destroy();
          return;
        }

        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBodyBytes) {
            finish(false);
            response.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          finish(target.status === 204 ? body === '' : body.trim() === target.expected);
        });
      });
      pending.on('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

export function createInternetCheck({ request = get, interfaces = networkInterfaces, timeoutMs = 2800 } = {}) {
  return async function checkInternet({ signal, localAddress } = {}) {
    if (signal?.aborted) return false;
    try {
      const addresses = Object.values(interfaces()).flatMap((entries) => entries ?? []);
      if (!addresses.some(({ address, internal }) => !internal && usableAddress(address) && (!localAddress || localAddress === address))) return false;
    } catch {
      return false;
    }

    const outstanding = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, outstanding.signal]) : outstanding.signal;
    const deadline = setTimeout(() => outstanding.abort(), timeoutMs);
    try {
      return await new Promise((resolve) => {
        let remaining = probes.length;
        for (const target of probes) {
          probeInternet(request, target, { signal: combinedSignal, localAddress }).then((online) => {
            if (online || --remaining === 0) resolve(online && !combinedSignal.aborted);
          });
        }
      });
    } finally {
      clearTimeout(deadline);
      outstanding.abort();
    }
  };
}

export const checkInternet = createInternetCheck();
