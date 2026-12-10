import test from 'node:test';
import assert from 'node:assert/strict';
import {canManage,canManageMembers} from '../../services/today/permissions.js';
test('ruoli aziendali',()=>{for(const r of ['titolare','responsabile'])assert.equal(canManage(r),true);for(const r of ['admin','cliente','collaboratore','produzione','consegne',null])assert.equal(canManage(r),false);assert.equal(canManageMembers('titolare'),true);assert.equal(canManageMembers('responsabile'),false);});
