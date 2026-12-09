import test from 'node:test';
import assert from 'node:assert/strict';
import {detectEventArray} from '../services/eventi/event-api-schema.service.js';
import {mapApiEvent} from '../services/eventi/event-api-mapping.service.js';
test('detects Italian paginated records',()=>{const r={id:127,nome:'Concerto',inizio:'01-01-2027 00:00',fine:'01-01-2027 23:59',sede:{nome:'Teatro Apollo',citta:'Lecce'},card_images:['https://example.org/a.jpg'],categories:[{name:'Musica'}]};const found=detectEventArray({data:[r],meta:{total:26}});assert.deepEqual(found.path,['data']);const e=mapApiEvent(r);assert.equal(e.externalId,'127');assert.equal(e.start,'2027-01-01T00:00');assert.equal(e.timeNeedsReview,true);assert.equal(e.city,'Lecce');assert.equal(e.imageCandidates.length,1);});
test('detects nested English events',()=>{const r={name:'Concert',startDate:'2027-01-02T20:00:00+01:00'};assert.deepEqual(detectEventArray({result:{events:[r]}}).path,['result','events']);assert.equal(mapApiEvent(r).start,r.startDate);});
test('rejects invalid dates and unrelated arrays',()=>{assert.equal(mapApiEvent({name:'x',startDate:'2027-02-30'}),null);assert.equal(detectEventArray({data:[{name:'x'}]}),null);});
test('keeps only unique HTTPS image candidates',()=>{const e=mapApiEvent({name:'x',startDate:'2027-01-01',images:['https://example.org/a','https://example.org/a','http://internal/a','https://u:p@example.org/a']});assert.deepEqual(e.imageCandidates,['https://example.org/a']);});
