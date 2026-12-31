// Page side of the worker, with an in-page fallback (no Worker support, blocked
// module workers).
import { runJob } from './core/jobs.js';

export const cancelled = () => Object.assign(new Error('cancelled'), { name: 'AbortError', cancelled: true });

export class WorkerClient {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.serial = 0;
    this.counts = {}; // requests by type, for tests
    this.useWorker = typeof Worker !== 'undefined';
  }

  ensure() {
    if (!this.useWorker || this.worker) return this.worker;
    const fallback = (reason) => {
      console.warn('EMprobe: worker unavailable, computing in the page', reason);
      this.useWorker = false;
      this.worker = null;
    };
    try {
      this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = ({ data }) => this.receive(data);
      this.worker.onerror = (event) => {
        const lost = [...this.pending.values()];
        this.pending.clear();
        fallback(event?.message || event);
        for (const entry of lost) entry.reject(new Error('the worker failed; run the analysis again'));
      };
    } catch (error) { fallback(error); }
    return this.worker;
  }

  receive({ job, result, progress, error, code }) {
    const entry = this.pending.get(job);
    if (!entry) return;
    if (progress != null) { entry.onProgress?.(progress); return; }
    this.pending.delete(job);
    if (error) entry.reject(Object.assign(new Error(error), { code }));
    else entry.resolve(result);
  }

  request(type, message, { transfer = [], onProgress = null } = {}) {
    this.counts[type] = (this.counts[type] || 0) + 1;
    const worker = this.ensure();
    if (!worker) return new Promise((resolve) => { setTimeout(resolve, 0); }).then(() => runJob(type, message, (f) => onProgress?.(f))).then(([result]) => result);
    this.serial += 1;
    const job = this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(job, { resolve, reject, onProgress });
      worker.postMessage({ ...message, type, job }, transfer);
    });
  }

  // Drops everything in flight. An idle worker is kept (starting one costs tens of milliseconds).
  cancel() {
    if (!this.pending.size) return;
    this.stop();
  }

  stop() {
    this.worker?.terminate();
    this.worker = null;
    const lost = [...this.pending.values()];
    this.pending.clear();
    for (const entry of lost) entry.reject(cancelled());
  }
}
