import { randomUUID } from 'node:crypto';
import { appendFile, readFile, rm } from 'node:fs/promises';

const statuses = new Set(['retrying', 'online', 'stopped', 'paused']);

export class RecoveryLog {
  constructor(file) {
    this.file = file;
    this.runs = [];
    this.active = null;
    this.pending = Promise.resolve();
  }

  async load() {
    const content = await readFile(this.file, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    for (const line of content.split('\n')) {
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        // Keep earlier complete records after an interrupted write.
        continue;
      }
      if (typeof event?.id === 'string' && typeof event.at === 'string' && Number.isFinite(Date.parse(event.at)) &&
          statuses.has(event.status) && (event.problems === undefined ||
            (Array.isArray(event.problems) && event.problems.every((problem) => typeof problem === 'string')))) {
        this.#apply(event);
      }
    }
  }

  record({ status, problems }) {
    if (problems === undefined && !this.active) return Promise.resolve();
    const event = { id: this.active?.id ?? randomUUID(), at: new Date().toISOString(), status, problems };
    this.#apply(event);
    return this.#write(() => appendFile(this.file, `\n${JSON.stringify(event)}\n`, { mode: 0o600 }));
  }

  clear() {
    this.runs = [];
    this.active = null;
    return this.#write(() => rm(this.file, { force: true }));
  }

  #write(action) {
    this.pending = this.pending.catch(() => {}).then(action);
    return this.pending;
  }

  #apply({ id, at, status, problems }) {
    if (this.active?.id !== id) {
      if (problems === undefined) return;
      this.active = { id, startedAt: at, updatedAt: at, status, retryCount: 0, attempts: [] };
      this.runs.unshift(this.active);
    }
    const run = this.active;
    if (problems !== undefined) {
      run.retryCount = run.attempts.length;
      run.attempts.push({ at, problems, online: status === 'online' });
    }
    run.status = status;
    run.updatedAt = at;
    if (status !== 'retrying') this.active = null;
  }
}
