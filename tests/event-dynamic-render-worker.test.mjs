import test from 'node:test';
import assert from 'node:assert/strict';
import { processRenderJob, runWorker } from '../workers/event-dynamic-render.worker.js';
const job = { id: 'id', token: 'token', url: 'https://example.com/' };
test('worker returns false on empty queue', async () => {
  assert.equal(await processRenderJob({ claim: async () => null }, () => assert.fail()), false);
});
test('worker completes claimed job with fencing token', async () => {
  let result;
  await processRenderJob({ claim: async () => job, complete: async (...args) => { result = args; } }, async url => { assert.equal(url, job.url); return '<h1>Event</h1>'; });
  assert.deepEqual(result, ['id', 'token', '<h1>Event</h1>']);
});
test('worker returns failed render to queue', async () => {
  let result;
  await processRenderJob({ claim: async () => job, fail: async (...args) => { result = args; } }, async () => { throw new Error('fixture'); });
  assert.deepEqual(result, ['id', 'token']);
});
test('worker stops polling on abort', async () => {
  const c = new AbortController();
  await runWorker({ queue: { claim: async () => { c.abort(); return null; } }, render: () => assert.fail(), signal: c.signal });
});
test('worker forwards API candidates with HTML', async () => {
  const apiCandidates = [{url:'https://example.com/events'}];
  let result;
  await processRenderJob({claim:async()=>job,complete:async(...args)=>{result=args;}},async()=>({html:'html',apiCandidates}));
  assert.deepEqual(result,['id','token','html',apiCandidates]);
});
