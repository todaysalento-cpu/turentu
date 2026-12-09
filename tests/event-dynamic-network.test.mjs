import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDynamicUrl,validateDynamicAddresses,createDynamicNetwork} from '../services/eventi/event-dynamic-network.service.js';
const domains=new Set(['example.com']);
test('dynamic URL policy rejects credentials, ports and unapproved hosts',()=>{
 for(const u of ['http://example.com','https://example.com:8443','https://a@example.com','https://other.example','https://127.0.0.1']) assert.throws(()=>validateDynamicUrl(u,domains),/URL_NOT_ALLOWED/);
 assert.equal(validateDynamicUrl('https://example.com/a#b',domains).href,'https://example.com/a');
});
test('dynamic DNS policy rejects mixed and nonpublic addresses',()=>{
 for(const a of [[],['127.0.0.1'],['10.0.0.1'],['169.254.169.254'],['8.8.8.8','192.168.1.1'],['::1']]) assert.throws(()=>validateDynamicAddresses(a),/IP_NOT_ALLOWED/);
 assert.equal(validateDynamicAddresses(['8.8.8.8']),'8.8.8.8');
});
test('transport rejects POST and unapproved URLs before network',async()=>{
 const n=createDynamicNetwork({domains});
 await assert.rejects(n.read('https://example.com',{method:'POST'}),/METHOD_NOT_ALLOWED/);
 await assert.rejects(n.read('https://other.example'),/URL_NOT_ALLOWED/);
});
