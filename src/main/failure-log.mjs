import { readFile, writeFile, rename } from 'node:fs/promises';

const limit = 120;
const errorMessages = Object.freeze({
  credentials: '学校拒绝了校园网账号或密码',
  rejected: '学校网关拒绝了认证请求',
  'temporarily-rejected': '学校认证系统繁忙或超时',
  'logout-rejected': '学校网关拒绝了本机下线请求',
  unsupported: '无法识别学校网关返回的认证页面',
  agreement: '学校门户要求确认免责声明',
  controller: '无法确定当前无线控制器',
  operator: '学校门户要求选择运营商',
  unavailable: '无法连接学校网关',
  'network-changed': '认证期间网络发生变化',
  unconfirmed: '学校网关未确认认证结果',
  'account-changed': '认证期间在线账号发生变化',
  'drcom-stalled': 'Dr.COM 无法在当前客户端重新拨号，正在尝试重启',
});

export function describeFailure(error, mode) {
  if (mode === 'pppoe') return error.code === 'rejected' ? '系统拨号凭据未通过认证' : '系统拨号未完成';
  if (mode === 'portal') return errorMessages[error.code] ?? '无线认证未完成';
  if (error.code === 'drcom-popup') return `Dr.COM 拨号弹窗触发重试${error.rasCode ? `（${error.rasCode}）` : ''}`;
  return errorMessages[error.code] ?? '学校客户端未能检查或打开';
}

export class FailureLog {
  constructor(file) {
    this.file = file;
    this.items = [];
    this.pending = Promise.resolve();
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      if (Array.isArray(data)) this.items = data.slice(0, limit);
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('无法读取本地失败日志。');
    }
  }

  record(error, mode) {
    const title = describeFailure(error, mode);
    this.items = [{ at: new Date().toISOString(), title }, ...this.items].slice(0, limit);
    return this.#write();
  }

  clear() {
    this.items = [];
    return this.#write();
  }

  #write() {
    const snapshot = JSON.stringify(this.items);
    this.pending = this.pending.catch(() => {}).then(async () => {
      await writeFile(`${this.file}.tmp`, snapshot, { mode: 0o600 });
      await rename(`${this.file}.tmp`, this.file);
    });
    return this.pending;
  }
}
