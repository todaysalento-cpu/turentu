import {resolveArModelAAuthorization} from '../services/payments/ar-model-a-resolver.service.js';
import {inspectArCaptureReadiness} from '../services/payments/ar-operational-guard.service.js';
import {authorizeArWalletTx} from '../services/payments/ar-wallet-payment.service.js';
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {reserveWallet} from '../services/payments/wallet-reservation.service.js';
import {getWalletBalance} from '../services/payments/wallet-balance.service.js';
const u=new URL(process.env.DATABASE_URL);
if(u.hostname!=='127.0.0.1'||u.pathname!=='/turentu_wallet_concurrency_test')throw Error('DATABASE NON SICURO');
const c=new pg.Client({connectionString:u.toString(),ssl:false});
let passed=0;
const pass=n=>{passed++;console.log('PASS '+passed+' - '+n)};
await c.connect();
try {
const d=(await c.query('SELECT current_database() AS db,host(inet_server_addr()) AS host')).rows[0];
if(d.db!=='turentu_wallet_concurrency_test'||d.host!=='127.0.0.1')throw Error('DATABASE NON SICURO');
await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
const createUser=async()=>Number((await c.query('INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo) VALUES($1,$2,$3,$4,$5) RETURNING id',['WALLET TEST',randomUUID()+'@example.invalid','cliente','test-disabled','test'])).rows[0].id);
const a=await createUser();
const b=await createUser();
const group=async user=>{const id=randomUUID();await c.query('INSERT INTO public.ar_gruppi(id,cliente_id,expires_at,prezzo_andata_cents,prezzo_ritorno_cents,andata_tipo,ritorno_tipo) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,user,new Date(Date.now()+3600000),6000,6000,'condivisa','condivisa']);return id};
await c.query('INSERT INTO public.transazioni_wallet(utente_id,importo,tipo,riferimento_id) VALUES($1,$2,$3,$4)',[a,500,'RICARICA_WALLET',randomUUID()]);
const flush=()=>c.query('SET CONSTRAINTS ALL IMMEDIATE');
const deferred=()=>c.query('SET CONSTRAINTS ALL DEFERRED');
const rejectDeferred=async(fn,message,name)=>{await c.query('SAVEPOINT deferred_test');try{await fn();await assert.rejects(flush,e=>e.message===message);pass(name)}finally{await c.query('ROLLBACK TO SAVEPOINT deferred_test');await c.query('RELEASE SAVEPOINT deferred_test')}};
const g=await group(a);
const auth=await authorizeArWalletTx(c,{userId:a,groupId:g});
assert.equal(auth.payment.stato,'autorizzato');pass('Autorizzazione Wallet reale nel DB locale');
await flush();await deferred();
const driver=async()=>Number((await c.query('INSERT INTO public.utente(nome,email,tipo,password,ambiente_operativo,modalita_operativa) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',['AR TEST DRIVER',randomUUID()+'@example.invalid','autista','test-disabled','test','singolo'])).rows[0].id);
const vehicle=async d=>Number((await c.query('INSERT INTO public.veicolo(driver_id,modello,posti_totali,ambiente_operativo) VALUES($1,$2,$3,$4) RETURNING id',[d,'AR TEST VEHICLE',4,'test'])).rows[0].id);
const v1=await vehicle(await driver());
const v2=await vehicle(await driver());
assert.notEqual(v1,v2);pass('Due veicoli sintetici distinti');
const ride=async(v,h)=>Number((await c.query('INSERT INTO public.corse(veicolo_id,start_datetime,arrivo_datetime,tipo_corsa,stato,posti_totali,posti_disponibili,posti_prenotati,origine_address,destinazione_address) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',[v,new Date(Date.now()+h*3600000),new Date(Date.now()+(h+1)*3600000),'condivisa','accettata',4,3,1,'AR TEST ORIGINE','AR TEST DESTINAZIONE'])).rows[0].id);
const r1=await ride(v1,24);
const r2=await ride(v2,48);
assert.notEqual(r1,r2);pass('Due corse condivise persistite');
const createTratta=async(r,leg)=>(await c.query('INSERT INTO public.corse_tratte(corsa_id,direzione,distanza_km,durata_secondi,partenza_prevista,arrivo_previsto,stato_temporale) SELECT id,$2,20,3600,start_datetime,arrivo_datetime,$3 FROM public.corse WHERE id=$1 RETURNING id',[r,leg,'programmato'])).rows[0].id;
const t1=await createTratta(r1,'andata');
const t2=await createTratta(r2,'ritorno');
assert.notEqual(t1,t2);
console.log('FIXTURE: DUE TRATTE TERRITORIALI CREATE');
const book=async(r,leg,trattaId)=>Number((await c.query('INSERT INTO public.prenotazioni(corsa_id,cliente_id,posti_prenotati,posti_richiesti,prezzo_totale,ar_group_id,ar_tratta,tratta_id,start_offset,end_offset,km_utente,start_index_polyline,end_index_polyline) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id',[r,a,1,1,'60.00',g,leg,trattaId,0,20000,20,0,1])).rows[0].id);
const b1=await book(r1,'andata',t1);
const b2=await book(r2,'ritorno',t2);
assert.notEqual(b1,b2);pass('Prenotazioni inserite con trigger attivi');
await c.query('UPDATE public.ar_gruppi SET stato=$1 WHERE id=$2',['confermato',g]);
await flush();
const committed=await c.query('COMMIT');
assert.equal(committed.command,'COMMIT');
console.log('FIXTURE SINTETICA CONFERMATA NEL DATABASE LOCALE');
const paymentId=auth.payment.id;
const reservationId=auth.payment.wallet_reservation_id;
const initial=await getWalletBalance(c,a);
const pool=new pg.Pool({connectionString:u.toString(),ssl:false,max:2});
try{
const lockTest=async(table,id,label)=>{
  const x=await pool.connect();
  let y;
  try{
    y=await pool.connect();
    for(const z of [x,y]){
      const d=(await z.query('SELECT current_database() AS db,host(inet_server_addr()) AS host')).rows[0];
      assert.equal(d.db,'turentu_wallet_concurrency_test');
      assert.equal(d.host,'127.0.0.1');
      await z.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await z.query('SET LOCAL lock_timeout=5000');
      await z.query('SET LOCAL statement_timeout=15000');
    }
    await x.query('SELECT id FROM public.'+table+' WHERE id=$1 FOR UPDATE',[id]).then(r=>assert.equal(r.rowCount,1));
    await assert.rejects(()=>resolveArModelAAuthorization(y,{bookingId:b1,corsaId:r1,proposedCents:4000}),e=>e.code==='55P03');
    pass('Conflitto concorrente reale: '+label);
    await y.query('ROLLBACK');
    await x.query('ROLLBACK');
    await y.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await y.query('SET LOCAL statement_timeout=15000');
    const result=await resolveArModelAAuthorization(y,{bookingId:b1,corsaId:r1,proposedCents:4000});
    assert.equal(result.authorizedCents,6000);
    assert.equal(result.proposedCents,4000);
    pass('Resolver operativo dopo rilascio: '+label);
  }finally{
    if(y){try{await y.query('ROLLBACK')}finally{y.release()}}
    try{await x.query('ROLLBACK')}finally{x.release()}
  }
};
await lockTest('corse',r1,'corsa');
await lockTest('prenotazioni',b1,'prenotazione');
await lockTest('ar_gruppi',g,'gruppo A/R');
await lockTest('ar_pagamenti',paymentId,'pagamento unificato');
await lockTest('utente',a,'cliente Wallet');
await lockTest('wallet_riserve',reservationId,'riserva Wallet');
assert.deepEqual(await getWalletBalance(c,a),initial);pass('Saldo e riserva invariati dopo tutti i conflitti');
assert.equal(Number((await c.query('SELECT count(*) AS n FROM public.transazioni_wallet WHERE utente_id=$1',[a])).rows[0].n),1);pass('Nessun addebito concorrente');
assert.equal(passed,18);
console.log('RISULTATO '+passed+'/18 PASS');
}finally{await pool.end()}
}finally{try{await c.query('ROLLBACK')}finally{await c.end()}}
