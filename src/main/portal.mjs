import { randomInt } from 'node:crypto';
import { get } from 'node:http';
import { isIPv4 } from 'node:net';
import { gunzipSync } from 'node:zlib';

const campuses = new Map([
  ['university-town', '10.0.3.2'],
  ['panyu', '10.0.3.2'],
  ['dongfeng', '10.0.3.6'],
  ['longdong', '10.0.3.6'],
]);
const probeUrl = new URL('http://captive.apple.com/hotspot-detect.html');
const api = '/eportal/portal/';
const version = '4.1.3';
const maxResponseBytes = 524288;
const accountPattern = /^[\p{L}\p{N}_.@-]{1,128}$/u;

const compatibleSettings = {
  login_method: '1',
  en_md5: '0',
  password_cut: '0',
  enable_r3: '0',
  account_prefix: '1',
  en_perceive: '0',
  check_online_method: '0',
  ipv6_state: '0',
  io_mode: '0',
  register_mode: '1',
  enable_https: '0',
  account_suffix: '',
};

export class PortalError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.name = 'PortalError';
    this.code = code;
    this.retryable = retryable;
  }
}

const unavailable = () => new PortalError('unavailable', '暂时无法连接此校区的认证服务。', true);
const networkChanged = () => new PortalError('network-changed', '当前网络地址与校园认证页不一致，请确认已连接校园 Wi-Fi。', true);
const unsupported = () => new PortalError('unsupported', '学校认证页面当前需要手动处理，请打开官方认证网页。');
const cancelled = () => new PortalError('cancelled', '已取消校园网认证操作。');

export function portalURL(campus) {
  const host = campuses.get(campus);
  if (!host) throw new PortalError('campus', '请选择有效的校区。');
  return `http://${host}/`;
}

export function portalAgreementURL(campus) {
  return new URL('a09.htm', portalURL(campus)).href;
}

function normalizeAccount(value) {
  if (typeof value !== 'string') return '';
  const account = value.trim().replace(/^,[01],/, '');
  return accountPattern.test(account) ? account : '';
}

export function samePortalAccount(configured, observed) {
  const selected = normalizeAccount(configured).toLowerCase();
  const active = normalizeAccount(observed).toLowerCase();
  if (!selected || !active) return false;
  return selected === active || (!selected.includes('@') && selected === active.split('@')[0]);
}

function readHTTP(url, { signal, localAddress } = {}) {
  return new Promise((resolve, reject) => {
    let timer;
    const fail = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    const request = get(url, {
      signal,
      localAddress,
      family: 4,
      agent: false,
      headers: {
        'Accept-Encoding': 'gzip, identity',
        'Cache-Control': 'no-cache, no-store',
        Pragma: 'no-cache',
      },
    }, (response) => {
      const { statusCode, headers, socket } = response;
      const source = socket.localAddress;
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          fail(unsupported());
          response.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      response.on('error', () => fail(signal?.aborted ? cancelled() : unavailable()));
      response.on('end', () => {
        clearTimeout(timer);
        try {
          let buffer = Buffer.concat(chunks, size);
          if (headers['content-encoding'] === 'gzip' || (buffer[0] === 0x1f && buffer[1] === 0x8b)) {
            buffer = gunzipSync(buffer, { maxOutputLength: maxResponseBytes });
          } else if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') {
            throw unsupported();
          }
          const encoding = /charset\s*=\s*["']?(?:gbk|gb2312|gb18030)/i.test(headers['content-type'] ?? '')
            ? 'gb18030'
            : 'utf8';
          resolve({ statusCode, location: headers.location, source, body: new TextDecoder(encoding).decode(buffer) });
        } catch {
          fail(unsupported());
        }
      });
    });
    request.on('error', () => fail(signal?.aborted ? cancelled() : unavailable()));
    timer = setTimeout(() => {
      fail(unavailable());
      request.destroy();
    }, 5000);
  });
}

function addressFrom(...fields) {
  return fields.find((field) => typeof field === 'string' && field.startsWith('10.') && isIPv4(field));
}

function isPrivateController(value) {
  if (!isIPv4(value)) return false;
  const [first, second] = value.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function portalController(response, from, origin) {
  const destination = response.location ?? response.body.match(
    /\b(?:window\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i,
  )?.[1];
  if (!destination) return null;
  let url;
  try {
    url = new URL(destination.replaceAll('&amp;', '&'), from);
  } catch {
    return null;
  }
  if (url.origin !== origin.origin || url.username || url.password || !['/', '/a79.htm'].includes(url.pathname)) return null;
  const params = new Map([...url.searchParams].map(([key, value]) => [key.toLowerCase(), value]));
  const ip = ['wlanacip', 'acip', 'switchip', 'nasip', 'nas-ip'].map((key) => params.get(key)).find(isPrivateController);
  const name = ['wlanacname', 'sysname', 'nasname', 'nas-name'].map((key) => params.get(key)).find(Boolean) ?? '';
  if (!ip || /[\x00-\x1f\x7f]/.test(name) || name.length > 128) return null;
  return { ip, name };
}

// Applying the settings and form from the actual school endpoint keeps the
// client on the normal PC login flow, including the school's manual prompts.
export function createPortalClient(send = readHTTP) {
  async function request(url, options) {
    if (options.signal?.aborted) throw cancelled();
    let response;
    try {
      response = await send(url, options);
    } catch (error) {
      if (options.signal?.aborted) throw cancelled();
      if (error instanceof PortalError) throw error;
      throw unavailable();
    }
    if (options.signal?.aborted) throw cancelled();
    if (options.localAddress && response.source !== options.localAddress) throw networkChanged();
    return response;
  }

  async function content(url, options) {
    const response = await request(url, options);
    if (response.statusCode >= 500) throw unavailable();
    if (response.statusCode !== 200 || response.location || !response.body) throw unsupported();
    return response;
  }

  async function jsonp(origin, path, data, options, scriptVersion = version) {
    const url = new URL(path, origin);
    if (path.startsWith(api)) url.port = '801';
    const callback = `dr${randomInt(1000, 10000)}`;
    url.search = new URLSearchParams({ callback, ...data, jsVersion: scriptVersion, lang: 'zh', v: String(randomInt(500, 10000)) });
    const { body } = await content(url, options);
    const wrapped = body.trim().replace(/;$/, '').trim();
    if (!wrapped.startsWith(`${callback}(`) || !wrapped.endsWith(')')) throw unsupported();
    let result;
    try {
      result = JSON.parse(wrapped.slice(callback.length + 1, -1));
    } catch {
      throw unsupported();
    }
    if (!isObject(result)) throw unsupported();
    return result;
  }

  async function landing(origin, options) {
    const { body, source } = await content(new URL('a79.htm', origin), options);
    const variable = (name) => body.match(new RegExp(`\\b${name}\\s*=\\s*(['"])([^'"]*)\\1`))?.[2].trim();
    if (!body.includes('Dr.COMWebLoginID_') || !/src=["']a41\.js\b/i.test(body)) throw unsupported();
    const ip = addressFrom(variable('v46ip'), variable('ss5'), variable('v4ip'));
    const mac = variable('ss4')?.replace(/[:-]/g, '').toUpperCase();
    const vlan = variable('vlanid');
    if (!ip || ip !== source) throw networkChanged();
    if (!/^[\dA-F]{12}$/.test(mac ?? '') || !/^\d{1,4}$/.test(vlan ?? '') || Number(vlan) > 4095) throw unsupported();
    return { ip, mac, vlan, options: { ...options, localAddress: ip } };
  }

  async function session(origin, current) {
    const data = await jsonp(origin, '/drcom/chkstatus', {}, current.options, '4.X');
    if (addressFrom(data.v46ip, data.ss5, data.v4ip) !== current.ip) throw networkChanged();
    if (String(data.result) === '0') return { state: 'offline' };
    if (String(data.result) !== '1') throw unsupported();
    const username = normalizeAccount(data.uid);
    const fee = String(data.fee);
    const hasFee = String(data.fsele) === '1' && /^-?\d{1,12}$/.test(fee) && fee !== '1234567890';
    return {
      state: 'online',
      ...(username && { username }),
      ...(hasFee && { balanceCny: Math.trunc(Number(fee) / 100) / 100 }),
    };
  }

  async function controller(campus, origin, current, login) {
    const candidates = login ? [origin, probeUrl] : [origin];
    for (const url of candidates) {
      try {
        const redirect = portalController(await request(url, current.options), url, origin);
        if (redirect) return redirect;
      } catch (error) {
        if (error.code === 'cancelled' || error.code === 'network-changed') throw error;
      }
    }
    // This controller was observed specifically on the University Town gdut SSID.
    if (campus === 'university-town' && current.options.ssid?.toLowerCase() === 'gdut') {
      return { ip: '172.16.254.2', name: '' };
    }
    // The official direct-IP portal starts with empty AC fields when no
    // captive redirect supplies them. Keep that same normal browser behavior.
    return { ip: '', name: '' };
  }

  async function settings(origin, current, ac) {
    const response = await jsonp(origin, `${api}page/loadConfig`, {
      program_index: '',
      wlan_vlan_id: current.vlan,
      wlan_user_ip: Buffer.from(current.ip).toString('base64'),
      wlan_user_ipv6: '',
      wlan_user_ssid: '',
      wlan_user_areaid: '',
      wlan_ac_ip: Buffer.from(ac.ip).toString('base64'),
      wlan_ap_mac: '000000000000',
      gw_id: '000000000000',
    }, current.options, '4.X');
    const config = response.data;
    if (String(response.code) !== '1' || !isObject(config) || !Object.entries(compatibleSettings)
      .every(([key, expected]) => String(config[key]) === expected)) throw unsupported();
    return config;
  }

  async function ensureScript(origin, options, action) {
    const { body } = await content(new URL('a40.js', origin), options);
    const observed = body.match(/\bjsVersion\s*=\s*['"]([\d.]+)['"]/)?.[1];
    if (observed !== version) throw unsupported();
    const signature = action === 'login'
      ? /login\.login_portal\s*=\s*function\b/
      : /portal_logout\s*:\s*function\b/;
    if (!signature.test(body)) throw unsupported();
  }

  async function ensureLoginForm(origin, options, config) {
    const identifiers = [config.program_index, config.page_index];
    if (!identifiers.every((item) => typeof item === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(item))) throw unsupported();
    const url = new URL(`/eportal/extern/${identifiers.join('/')}/pc.js`, origin);
    url.port = '801';
    const { body } = await content(url, options);
    const template = body.replace(/\\(["'])/g, '$1');
    if (!/\bbodyContent\s*=/.test(template) || !/name=["']DDDDD["']/.test(template) || !/name=["']upass["']/.test(template)) {
      throw unsupported();
    }
    for (const [tag] of template.matchAll(/<(?:input|select|div)\b[^>]*>/gi)) {
      const name = tag.match(/\bname\s*=\s*['"]([^'"]+)['"]/i)?.[1]?.toLowerCase();
      if (name === 'captcha' && !/display\s*:\s*none|\btype\s*=\s*["']hidden["']/i.test(tag)) throw unsupported();
      if (['isp_select', 'isp_radio', 'checkiomode', 'checkperceive'].includes(name)) throw unsupported();
      if (name === 'c1' && (!options.agreementAccepted || !/href\s*=\s*["']a09\.htm["']/i.test(template))) {
        throw new PortalError('agreement', '请先在软件中阅读并同意学校的上网免责声明。');
      }
    }
  }

  async function currentConnection(origin, current) {
    const fresh = await landing(origin, current.options);
    if (current.mac !== fresh.mac || current.vlan !== fresh.vlan) throw networkChanged();
  }

  function connectionFields(current, ac) {
    return {
      wlan_user_ip: current.ip,
      wlan_user_ipv6: '',
      wlan_user_mac: current.mac,
      wlan_ac_ip: ac.ip,
      wlan_ac_name: ac.name,
    };
  }

  async function getPortalStatus(campus, options = {}) {
    const origin = new URL(portalURL(campus));
    return session(origin, await landing(origin, options));
  }

  async function loginPortal(campus, username, password, options = {}) {
    const account = normalizeAccount(username);
    if (!account || typeof password !== 'string' || !password || password.length > 256 || /[\x00-\x1f\x7f]/.test(password)) {
      throw new PortalError('credentials', '请检查校园网账号和密码。');
    }
    const origin = new URL(portalURL(campus));
    const current = await landing(origin, options);
    const status = await session(origin, current);
    if (status.state === 'online') return status;

    const ac = await controller(campus, origin, current, true);
    const config = await settings(origin, current, ac);
    if (!['0', '1'].includes(String(config.is_vlan))) throw unsupported();
    await Promise.all([ensureScript(origin, current.options, 'login'), ensureLoginForm(origin, current.options, config)]);
    if (String(config.is_vlan) === '1') {
      const plan = await jsonp(origin, `${api}custom/operator`, { account, r: '0' }, current.options);
      if (String(plan.code) !== '1' || plan.result !== 'ok') {
        throw new PortalError('operator', '此账号需要在官方认证页确认套餐或首次开通。');
      }
    }

    await currentConnection(origin, current);
    const result = await jsonp(origin, `${api}login`, {
      login_method: '1',
      user_account: `,0,${account}`,
      user_password: password,
      ...connectionFields(current, ac),
      terminal_type: '1',
    }, current.options);
    const code = String(result.ret_code);
    if (!['1', 'ok'].includes(String(result.result)) && code !== '2') {
      // The school's browser distinguishes authentication busy/timeouts from refusal.
      if (['3', '6', '8'].includes(code)) {
        throw new PortalError('temporarily-rejected', '学校认证系统繁忙或超时，稍后可以重试。', true);
      }
      if (code === '1') throw new PortalError('credentials', '学校拒绝该账号或密码，请核对后重试。');
      throw new PortalError('rejected', '学校认证未通过，请在官方网页确认账号和套餐状态。');
    }
    const verified = await session(origin, current);
    if (verified.state !== 'online') throw new PortalError('unconfirmed', '认证已提交，学校暂未确认当前设备在线。', true);
    return verified.username ? verified : { ...verified, username: account };
  }

  async function logoutPortal(campus, expectedUsername = '', options = {}) {
    const origin = new URL(portalURL(campus));
    const current = await landing(origin, options);
    const status = await session(origin, current);
    if (status.state === 'offline') return status;
    const protectsAccount = expectedUsername && samePortalAccount(expectedUsername, status.username);
    const explicitCurrentDevice = options.allowCurrentDevice === true && (!expectedUsername || !status.username);
    if (!protectsAccount && !explicitCurrentDevice) {
      throw new PortalError('account-changed', '当前在线账号与待退出的账号不一致，请在官方网页确认。');
    }

    const ac = await controller(campus, origin, current, false);
    const config = await settings(origin, current, ac);
    if (!['0', '1'].includes(String(config.ac_logout))) throw unsupported();
    await ensureScript(origin, current.options, 'logout');
    await currentConnection(origin, current);
    const latest = await session(origin, current);
    if (latest.state === 'offline') return latest;
    if (latest.username !== status.username) throw new PortalError('account-changed', '当前在线账号已变化，请重新确认。');

    // These placeholders are from the official browser's own-session logout.
    const result = await jsonp(origin, `${api}logout`, {
      login_method: '1',
      user_account: 'drcom',
      user_password: '123',
      ac_logout: String(config.ac_logout),
      register_mode: '1',
      ...connectionFields(current, ac),
      wlan_vlan_id: current.vlan,
    }, current.options);
    if (!['1', 'ok'].includes(String(result.result))) throw new PortalError('logout-rejected', '学校认证服务未确认退出，请在官方网页检查。');
    const verified = await session(origin, current);
    if (verified.state !== 'offline') throw new PortalError('unconfirmed', '退出已提交，学校暂未确认当前设备下线。', true);
    return verified;
  }

  return { getPortalStatus, loginPortal, logoutPortal };
}

export const { getPortalStatus, loginPortal, logoutPortal } = createPortalClient();
