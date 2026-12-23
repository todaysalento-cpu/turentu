import test from 'node:test';
import assert from 'node:assert/strict';

import {
  creditWalletRecharge
} from '../services/payments/wallet-recharge.service.js';

test('Stripe Mode Guard - isolamento finanziario',async t=>{

  const original=process.env.STRIPE_SECRET_KEY;

  let dbCalls=0;

  const client={
    async query(){
      dbCalls++;
      throw new Error('DATABASE_ACCESS_FORBIDDEN');
    }
  };

  const cases=[
    {
      name:'LIVE respinge TEST',
      key:'sk_live_fixture',
      mode:false,
      expected:'STRIPE_MODE_MISMATCH'
    },
    {
      name:'TEST respinge LIVE',
      key:'sk_test_fixture',
      mode:true,
      expected:'STRIPE_MODE_MISMATCH'
    },
    {
      name:'LIVE respinge modalità assente',
      key:'sk_live_fixture',
      expected:'STRIPE_MODE_MISMATCH'
    },
    {
      name:'TEST respinge modalità assente',
      key:'sk_test_fixture',
      expected:'STRIPE_MODE_MISMATCH'
    },
    {
      name:'Configurazione sconosciuta respinta',
      key:'invalid_fixture',
      mode:true,
      expected:'STRIPE_MODE_UNCONFIGURED'
    },
    {
      name:'Configurazione assente respinta',
      key:null,
      mode:false,
      expected:'STRIPE_MODE_UNCONFIGURED'
    },
    {
      name:'LIVE compatibile supera controllo modalità',
      key:'sk_live_fixture',
      mode:true,
      expected:'INVALID_RECHARGE_TYPE'
    },
    {
      name:'TEST compatibile supera controllo modalità',
      key:'sk_test_fixture',
      mode:false,
      expected:'INVALID_RECHARGE_TYPE'
    }
  ];

  try{

    for(const c of cases){

      await t.test(c.name,async()=>{

        if(c.key===null){
          delete process.env.STRIPE_SECRET_KEY;
        }else{
          process.env.STRIPE_SECRET_KEY=c.key;
        }

        const intent={
          id:'pi_fixture',
          livemode:c.mode,
          metadata:{tipo:'INVALID_FIXTURE'}
        };

        await assert.rejects(
          ()=>creditWalletRecharge(client,intent),
          error=>error.code===c.expected
        );

        assert.equal(dbCalls,0);

        console.log('[PASS]',c.name);

      });
    }

  }finally{

    if(original===undefined){
      delete process.env.STRIPE_SECRET_KEY;
    }else{
      process.env.STRIPE_SECRET_KEY=original;
    }

  }

  assert.equal(dbCalls,0);

  console.log('DATABASE NON CONTATTATO');
  console.log('STRIPE NON CONTATTATO');

});
