import test from 'node:test';
import assert from 'node:assert/strict';
import {walletArCycleEligible,selectWalletArPhysicalBundle} from '../services/popbus/v2/wallet-ar-physical-bundle-selector.js';
const registry={esclusiIds:[9],arPairs:[{andata:1,ritorno:2},{andata:3,ritorno:4}]};
const wallet=new Set([1,2]);
const c=(ids,v,start,end,margin=10)=>({richiestaIds:ids,vehicleId:v,partenzaBase:start,ritornoBase:end,economia:{centesimi:{margine:margin}}});
test('Wallet AR bundle must close both legs; other legacy AR remains atomic',()=>{
 assert.equal(walletArCycleEligible([1],registry,wallet),true);
 assert.equal(walletArCycleEligible([3],registry,wallet),false);
 assert.equal(walletArCycleEligible([1,9],registry,wallet),false);
 assert.deepEqual(selectWalletArPhysicalBundle([c([1],1,100,200)],registry,wallet),[]);
 const a=c([1],1,100,200),b=c([2],2,1000,1200);
 assert.deepEqual(selectWalletArPhysicalBundle([a,b],registry,wallet),[a,b]);
});
test('Reject duplicate passengers and conflicting vehicle cycles; prefer valid closed set',()=>{
 const a=c([1,5],1,100,200),bad=c([2,5],2,400,500),overlap=c([2],1,150,250),good=c([2],1,400,500);
 assert.deepEqual(selectWalletArPhysicalBundle([a,bad,overlap],registry,wallet),[]);
 assert.deepEqual(selectWalletArPhysicalBundle([a,bad,overlap,good],registry,wallet),[a,good]);
});
