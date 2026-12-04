import { readFile, writeFile, rename } from 'node:fs/promises';

const limit = 120;
const errorMessages = Object.freeze({
  rejected: '学校网关拒绝了认证请求',
  'logout-rejected': '学校网关拒绝了本机下线请求',
  unsupported: '无法识别学校网关返回的认证页面',
  agreement: '学校门户要求确认免责声明',
  controller: '无法确定当前无线控制器',
  operator: '学校门户要求选择运营商',
  unavailable: '无法连接学校网关',
  'network-changed': '认证期间网络发生变化',
  unconfirmed: '学校网关未确认认证结果',
  'account-changed': '认证期间在线账号发生变化',
});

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
    const title = mode === 'pppoe'
      ? (error.code === 'rejected' ? '系统拨号凭据未通过认证' : '系统拨号未完成')
      : mode === 'portal' ? (errorMessages[error.code] ?? '无线认证未完成') : '学校客户端未能打开';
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
