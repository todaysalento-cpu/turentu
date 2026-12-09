import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverEventApis} from '../services/eventi/event-api-discovery.service.js';
const opts={allowedHosts:['example.org']};
const entry={url:'https://example.org/api/eventi?app_code=78887',method:'GET',status:200,contentType:'application/json; charset=utf-8',body:JSON.stringify({data:[{id:127,nome:'Concerto',inizio:'01-01-2027 00:00',card_images:['https://example.org/a.jpg']}]})};
test('detects observed event API and territorial parameter',()=>{const [r]=discoverEventApis([entry],opts);assert.deepEqual(r.parameters,['app_code']);assert.deepEqual(r.path,['data']);assert.equal(r.imageCoverage,1);assert.equal(r.requiresApproval,true);});
test('rejects unauthorized hosts and sensitive endpoints',()=>{for(const url of ['https://other.org/events','http://example.org/events','https://example.org/auth/events','https://example.org/events?access_token=x']) assert.deepEqual(discoverEventApis([{...entry,url}],opts),[]);});
test('rejects failed responses, POST and unrelated JSON',()=>{for(const change of [{status:429},{method:'POST'},{body:'{"data":[{"name":"x"}]}'},{contentType:'text/html'},{body:'invalid'}]) assert.deepEqual(discoverEventApis([{...entry,...change}],opts),[]);});
test('deduplicates observed URLs and requires explicit allowlist',()=>{assert.equal(discoverEventApis([entry,entry],opts).length,1);assert.deepEqual(discoverEventApis([entry]),[]);});
