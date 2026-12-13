import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { loadWorkerCode } from '../src/build-worker.ts';

describe('loadWorkerCode', () => {
  it('bundles the production Worker entry with esbuild', async () => {
    const workerCode = await loadWorkerCode({
      workerEntry: resolve('packages/runtime/src/index.ts'),
    });

    expect(workerCode.length).toBeGreaterThan(1000);
    expect(workerCode).toContain('export');
    expect(workerCode).toContain('fetch');
  });

  it('loads an already bundled Worker without invoking esbuild', async () => {
    const workerCode = await loadWorkerCode({
      workerBundle: resolve('packages/deployment-core/test/fixtures/worker-bundle.js'),
    });

    expect(workerCode.trimEnd()).toBe('export default { fetch() { return new Response("ok"); } };');
  });
});
