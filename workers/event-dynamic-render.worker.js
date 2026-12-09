import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// Dependency injection keeps worker orchestration independently testable.
export async function processRenderJob(queue, render, { heartbeatMs = 15000 } = {}) {
  const job = await queue.claim();
  if (!job) return false;
  let lost = false;
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(async () => {
      if (!lost) await queue.heartbeat(job.id, job.token);
    }).catch(() => { lost = true; });
  }, heartbeatMs);
  try {
    const result = await render(job.url);
    clearInterval(timer);
    await pending;
    if (!lost) {
      if (typeof result === 'string') await queue.complete(job.id, job.token, result);
      else await queue.complete(job.id, job.token, result.html, result.apiCandidates);
    }
  } catch (error) {
    clearInterval(timer);
    await pending;
    if (!lost) {
      try { await queue.fail(job.id, job.token); }
      catch (failure) { if (!String(failure.message).includes('RENDER_LEASE_LOST')) throw failure; }
    }
    if (!String(error.message).includes('RENDER_LEASE_LOST')) console.warn('[event-render] job failed:', job.id);
  } finally { clearInterval(timer); }
  return true;
}

export async function runWorker({ queue, render, signal, pollMs = 5000 }) {
  while (!signal.aborted) {
    try { if (await processRenderJob(queue, render)) continue; }
    catch { console.warn('[event-render] queue unavailable'); }
    await sleep(pollMs, undefined, { signal }).catch(error => {
      if (error.name !== 'AbortError') throw error;
    });
  }
}

async function main() {
  if (process.env.EVENT_DYNAMIC_RENDER_WORKER_ENABLED !== 'true') {
    console.log('[event-render] worker disabled'); return;
  }
  if (process.env.EVENT_DYNAMIC_RENDER_ENABLED !== 'true') throw new Error('RENDER_QUEUE_DISABLED');
  const domains = new Set((process.env.EVENT_DYNAMIC_RENDER_ALLOWED_DOMAINS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
  if (!domains.size) throw new Error('RENDER_DOMAINS_REQUIRED');
  const { ensureRedisReady } = await import('../redis.js');
  const { createDynamicRenderQueue } = await import('../services/eventi/event-dynamic-render-queue.service.js');
  const { fetchDynamicSource, renderDynamicHtml, renderRoutedPage } = await import('../services/eventi/event-dynamic-render.service.js');
  const capture = process.env.EVENT_DYNAMIC_RENDER_API_CAPTURE_ENABLED === 'true';
  const routed = process.env.EVENT_DYNAMIC_RENDER_ROUTED_EXPERIMENTAL === 'true';
  const { createDynamicNetwork } = await import('../services/eventi/event-dynamic-network.service.js');
  const redis = await ensureRedisReady();
  const queue = createDynamicRenderQueue(redis, { enabled: true });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    console.log('[event-render] worker ready');
    await runWorker({ queue, signal: controller.signal, render: async url => routed ? renderRoutedPage(url, { network: createDynamicNetwork({ domains }), apiCaptureHosts: capture ? [...domains] : null }) : renderDynamicHtml(await fetchDynamicSource(url, domains)) });
  } finally {
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
    await redis.quit();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error('[event-render]', error.message); process.exitCode = 1; });
}
