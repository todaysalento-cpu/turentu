import test from 'node:test';
import assert from 'node:assert/strict';
import {canWriteCatalog} from '../../services/today/catalog-policy.js';
test('catalog write roles',()=>{for(const r of ['titolare','responsabile'])assert.equal(canWriteCatalog(r),true);for(const r of ['admin','cliente','collaboratore','produzione','consegne',null])assert.equal(canWriteCatalog(r),false);});
