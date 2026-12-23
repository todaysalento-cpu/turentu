
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

import {
  parseRechargeAmount,
  prepareWalletRechargeTx,
  bindWalletRechargeIntentTx,
  completeWalletRechargeTx
} from '../services/payments/wallet-recharge-lifecycle.service.js';

import {
  creditWalletRecharge
} from '../services/payments/wallet-recharge.service.js';

import {
  getWalletBalance
} from '../services/payments/wallet-balance.service.js';

if(
  !process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')
){
  throw Error('STRIPE TEST OBBLIGATORIO');
}

const url=new URL(process.env.DATABASE_URL);

if(url.hostname!=='127.0.0.1'){
  throw Error('DATABASE NON LOCALE');
}

url.pathname='/turentu_wallet_concurrency_test';

test('Wallet Recharge Financial Lifecycle V1',async t=>{

  const c=new pg.Client({
    connectionString:url.href
  });

  await c.connect();

  try{

    const db=(await c.query(`
      SELECT current_database() AS db,
             host(inet_server_addr()) AS host
    `)).rows[0];

    assert.equal(
      db.db,'turentu_wallet_concurrency_test'
    );

    assert.equal(db.host,'127.0.0.1');

    await c.query(
      'BEGIN ISOLATION LEVEL READ COMMITTED'
    );

    await c.query(
      "SET LOCAL lock_timeout='5s'"
    );

    await c.query(
      "SET LOCAL statement_timeout='15s'"
    );

    const users=(await c.query(`
      SELECT id
      FROM public.utente
      WHERE ambiente_operativo='test'
        AND eliminato_il IS NULL
      ORDER BY id
      LIMIT 2
    `)).rows;

    assert.equal(users.length,2);

    const userId=Number(users[0].id);
    const otherId=Number(users[1].id);

    const classified=await c.query(
      "UPDATE public.utente SET ambiente_operativo='produzione' WHERE id=ANY($1::int[]) AND ambiente_operativo='test' AND eliminato_il IS NULL RETURNING id",
      [[userId,otherId]]
    );

    assert.equal(classified.rowCount,2);

    console.log('ACCOUNT SINTETICI CLASSIFICATI NELLA TRANSAZIONE');

    const key=randomUUID();
    const amountCents=2000;

    const before=await getWalletBalance(c,userId);

    let record;
    let intent;

    async function rejected(operation,code){

      await c.query('SAVEPOINT negative_test');

      try{

        await assert.rejects(
          operation,
          e=>e.code===code
        );

      }finally{

        await c.query(
          'ROLLBACK TO SAVEPOINT negative_test'
        );

        await c.query(
          'RELEASE SAVEPOINT negative_test'
        );
      }
    }

    await t.test('01 - Importi esatti',()=>{

      assert.equal(parseRechargeAmount(20),2000);
      assert.equal(parseRechargeAmount('50.50'),5050);

      assert.throws(
        ()=>parseRechargeAmount('20.001')
      );

      assert.throws(
        ()=>parseRechargeAmount(-20)
      );
    });

    await t.test('02 - Registro preventivo',async()=>{

      const result=await prepareWalletRechargeTx(c,{
        userId,key,amountCents
      });

      record=result.record;

      assert.equal(result.replay,false);
      assert.equal(record.stato,'in_creazione');
      assert.equal(record.stripe_payment_intent,null);

      intent={
        id:'pi_test_'+randomUUID().split(String.fromCharCode(45)).join(String()),
        livemode:false,
        currency:'eur',
        amount:amountCents,
        amount_received:amountCents,
        status:'succeeded',
        metadata:{
          tipo:'RICARICA_WALLET',
          clienteId:String(userId),
          ricarica_id:String(record.id)
        }
      };
    });

    await t.test('03 - Replay idempotente',async()=>{

      const result=await prepareWalletRechargeTx(c,{
        userId,key,amountCents
      });

      assert.equal(result.replay,true);
      assert.equal(result.record.id,record.id);
    });

    await t.test('04 - Conflitto importo',async()=>{

      await rejected(
        ()=>prepareWalletRechargeTx(c,{
          userId,key,amountCents:5000
        }),
        'RECHARGE_IDEMPOTENCY_CONFLICT'
      );
    });

    await t.test('05 - Titolare errato',async()=>{

      await rejected(
        ()=>bindWalletRechargeIntentTx(c,{
          userId:otherId,
          rechargeId:record.id,
          intent
        }),
        'RECHARGE_NOT_FOUND'
      );
    });

    await t.test('06 - Importo Stripe errato',async()=>{

      await rejected(
        ()=>bindWalletRechargeIntentTx(c,{
          userId,
          rechargeId:record.id,
          intent:{...intent,amount:5000}
        }),
        'RECHARGE_INTENT_CONFLICT'
      );
    });

    await t.test('07 - Associazione PaymentIntent',async()=>{

      const bound=await bindWalletRechargeIntentTx(c,{
        userId,
        rechargeId:record.id,
        intent
      });

      assert.equal(bound.stato,'in_attesa');
      assert.equal(
        bound.stripe_payment_intent,intent.id
      );
    });

    await t.test('08 - Accredito senza movimento vietato',async()=>{

      await rejected(
        ()=>completeWalletRechargeTx(c,{
          userId,intent
        }),
        'RECHARGE_CREDIT_NOT_FOUND'
      );
    });

    await t.test('09 - Pagamento non completato',async()=>{

      await rejected(
        ()=>creditWalletRecharge(c,{
          ...intent,
          status:'processing'
        },userId),
        'RECHARGE_NOT_COMPLETED'
      );
    });

    await t.test('10 - Accredito atomico',async()=>{

      const result=await creditWalletRecharge(
        c,intent,userId
      );

      assert.equal(result.success,true);
      assert.equal(result.alreadyCredited,false);

      const row=(await c.query(`
        SELECT stato
        FROM public.wallet_ricariche
        WHERE id=$1
      `,[record.id])).rows[0];

      assert.equal(row.stato,'accreditata');

      const balance=await getWalletBalance(c,userId);

      assert.equal(
        balance.balanceCents,
        before.balanceCents+amountCents
      );
    });

    await t.test('11 - Nessun doppio accredito',async()=>{

      const result=await creditWalletRecharge(
        c,intent,userId
      );

      assert.equal(result.alreadyCredited,true);

      const count=(await c.query(`
        SELECT count(*)::int AS n
        FROM public.transazioni_wallet
        WHERE riferimento_id=$1
      `,[intent.id])).rows[0].n;

      assert.equal(count,1);

      const balance=await getWalletBalance(c,userId);

      assert.equal(
        balance.balanceCents,
        before.balanceCents+amountCents
      );
    });

    await t.test('12 - Recupero ricarica completata',async()=>{

      const result=await prepareWalletRechargeTx(c,{
        userId,key,amountCents
      });

      assert.equal(result.replay,true);
      assert.equal(result.record.stato,'accreditata');
      assert.equal(result.record.id,record.id);
    });

    await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  }finally{

    await c.query('ROLLBACK').catch(()=>{});
    await c.end();

    console.log('TEST TRANSACTION ROLLED BACK');
    console.log('NESSUN ADDEBITO STRIPE');
  }
});
