import test from 'node:test';
import assert from 'node:assert/strict';
import {lineMoney,validQuantity} from '../../services/today/order-money.js';
test('IVA inclusa e quantita',()=>{assert.deepEqual(lineMoney(1220,2000,2200),{gross:2440n,tax:440n});assert.deepEqual(lineMoney(101,500,0),{gross:51n,tax:0n});assert.equal(validQuantity(500,'pz',1),false);assert.equal(validQuantity(500,'kg',500),true);assert.equal(validQuantity(499,'kg',500),false);});
