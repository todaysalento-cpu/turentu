import test from 'node:test';
import assert from 'node:assert/strict';
import {createDynamicRenderQueue,serializeCandidates} from '../services/eventi/event-dynamic-render-queue.service.js';
const candidate={url:'https://example.com/events?app_code=78887',path:['data'],sampleCount:2,score:1,imageCoverage:.5,requiresApproval:false,body:'private'};
test('bridge strips extra fields and requires approval',()=>{
 const [v]=JSON.parse(serializeCandidates([candidate]));
 assert.equal(v.requiresApproval,true); assert.equal(v.body,undefined); assert.deepEqual(v.parameters,['app_code']);
});
test('bridge rejects sensitive parameters and oversized lists',()=>{
 assert.throws(()=>serializeCandidates([{...candidate,url:'https://example.com/events?token=abc'}]),/INVALID/);
 assert.throws(()=>serializeCandidates(Array(31).fill(candidate)),/INVALID/);
});
test('bridge passes bounded metadata to atomic Redis operation',async()=>{
 let args; const q=createDynamicRenderQueue({eval:async(s,o)=>{args=o.arguments;return 'null';}},{enabled:true});
 await q.complete('id','token','html',[candidate]); assert.equal(args[3],'html'); assert.equal(JSON.parse(args[4])[0].requiresApproval,true);
 await q.complete('id','token','html'); assert.equal(args[4],'');
});
