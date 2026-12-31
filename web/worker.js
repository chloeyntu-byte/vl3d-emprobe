// Web Worker: runs the jobs of core/jobs.js.
import { runJob } from './core/jobs.js';

self.onmessage = (event) => {
  const { job, type, ...message } = event.data || {};
  let last = performance.now();
  const progress = (fraction) => {
    const now = performance.now();
    if (now - last < 40) return;
    last = now;
    self.postMessage({ job, progress: fraction });
  };
  try {
    const [result, transfer] = runJob(type, message, progress);
    self.postMessage({ job, result }, transfer);
  } catch (error) {
    self.postMessage({ job, error: String(error?.message || error), code: error?.code || 'EM-WORKER' });
  }
};
