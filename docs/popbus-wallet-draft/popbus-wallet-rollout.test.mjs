import test from 'node:test';
import assert from 'node:assert/strict';
import {initializePopbusWalletReadiness,popbusWalletReady,isL2WalletQuote,withPopbusWalletCapability} from '../../services/payments/popbus-wallet-rollout.js';
test('Wallet flag is OFF by default, fails closed if schema missing or check fails',async()=>{
 const previous=process.env.POPBUS_WALLET_ENABLED,previousAdmin=process.env.POPBUS_ADMIN_CANCELLATION_ENABLED;
 try{delete process.env.POPBUS_WALLET_ENABLED;let calls=0;const pool={query:async()=>{calls++;return {rows:[{ready:true}]}}};
  assert.equal(popbusWalletReady(),false);assert.equal((await initializePopbusWalletReadiness(pool)).reason,'flag_off');assert.equal(calls,0);
  process.env.POPBUS_WALLET_ENABLED='true';delete process.env.POPBUS_ADMIN_CANCELLATION_ENABLED;assert.equal((await initializePopbusWalletReadiness(pool)).ready,false);process.env.POPBUS_ADMIN_CANCELLATION_ENABLED='true';assert.equal(popbusWalletReady(),false);
  assert.equal((await initializePopbusWalletReadiness({query:async()=>({rows:[{ready:false}]})})).reason,'schema_incomplete');assert.equal(popbusWalletReady(),false);
  assert.equal((await initializePopbusWalletReadiness({query:async()=>{throw Error('offline')}})).reason,'schema_check_failed');assert.equal(popbusWalletReady(),false);
  assert.equal((await initializePopbusWalletReadiness(pool)).ready,true);assert.equal(popbusWalletReady(),true);
  const quote={id:'virtual_pop_catalogo_1234567890abcdef_standard',tipo:'pop-bus',livello_popbus:'L2',fermate_catalogo_prenotabili:true,punti_da_confermare:true,prezzo:25,prezzo_massimo_popbus:35,wallet_popbus_eligible:true};
  assert.equal(withPopbusWalletCapability(quote,true).wallet_popbus_eligible,true);assert.equal(withPopbusWalletCapability(quote,false).wallet_popbus_eligible,undefined);assert.equal(withPopbusWalletCapability({...quote,evento_id:1},true).wallet_popbus_eligible,undefined);
  delete process.env.POPBUS_WALLET_ENABLED;assert.equal(popbusWalletReady(),false);
 }finally{if(previous===undefined)delete process.env.POPBUS_WALLET_ENABLED;else process.env.POPBUS_WALLET_ENABLED=previous;if(previousAdmin===undefined)delete process.env.POPBUS_ADMIN_CANCELLATION_ENABLED;else process.env.POPBUS_ADMIN_CANCELLATION_ENABLED=previousAdmin;}
});
test('eligibility only exact-priced eligible server L2 quote; invalid caps rejected',()=>{
 const q={id:'virtual_pop_catalogo_1234567890abcdef_standard',tipo:'pop-bus',livello_popbus:'L2',fermate_catalogo_prenotabili:true,punti_da_confermare:true,prezzo:25,prezzo_massimo_popbus:35};assert.equal(isL2WalletQuote(q),true);
 for(const x of [{...q,livello_popbus:'L1'},{...q,evento_id:1},{...q,corsa_id:1},{...q,punti_da_confermare:false},{...q,prezzo:0},{...q,prezzo_massimo_popbus:24},{...q,prezzo_massimo_popbus:35.001},{...q,prezzo_massimo_popbus:Infinity},{...q,id:'fake'}])assert.equal(isL2WalletQuote(x),false);
});
