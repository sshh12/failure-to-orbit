/** A worker of the page on a thread of Node's: `ThreadWorker` stands in for the browser's `Worker`, and this file, run on the thread, for its scope. */
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

export class ThreadWorker {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  private readonly thread: Worker;
  constructor(url: string | URL) {
    this.thread = new Worker(fileURLToPath(import.meta.url), { workerData: { page: String(url) }, execArgv: ['--import', 'tsx'] });
    this.thread.on('message', (data: unknown) => this.onmessage?.({ data }));
    this.thread.on('error', (e) => this.onerror?.({ message: String(e) }));
  }
  postMessage(message: unknown): void {
    this.thread.postMessage(message);
  }
  terminate(): void {
    void this.thread.terminate();
  }
}

const file = isMainThread ? undefined : (workerData as { page?: string } | null)?.page;
if (file !== undefined) {
  const port = parentPort!;
  const scope: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(m: unknown): void } = { onmessage: null, postMessage: (m) => port.postMessage(m) };
  Object.assign(globalThis, { self: scope });
  void import(file).then(() => port.on('message', (data: unknown) => scope.onmessage?.({ data })));
}
