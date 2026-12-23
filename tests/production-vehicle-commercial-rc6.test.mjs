import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCommercialEligibility } from '../services/production-guard/production-guard.service.js';
import { lockCommercialVehicle, getCommercialVehicleIds } from '../services/production-guard/production-guard.repository.js';
import { commercialState, configureVehicle, reviewDocument, setVerification,
  setCommercialEnabled, replaceVehicleDocuments, assertCurrentAdmin, vehicleId } from '../services/production-guard/vehicle-commercial-management.service.js';
import { runTransactionWithRetry } from '../services/payments/transaction-retry.service.js';

const base={vehicle_id:1,driver_id:7,operator_type:'autista',operator_deleted_at:null,
  operator_mode:'singolo',operator_environment:'produzione',vehicle_environment:'produzione',
  vehicle_status:'attivo',verification_status:'verificato',license_number:'NCC-1',license_city:'Lecce',
  commercial_enabled:false};
function fake({enabled=false,approved=true,failUpload=false}={}){
  const v={...base,commercial_enabled:enabled};
  const docs=['licenza_ncc','assicurazione','libretto'].map((tipo,i)=>({
    id:i+1,tipo,stato:approved?'approvato':'pending',created_at:'2026-01-01',
    versione:'1',caricato:true
  }));
  const calls=[];
  let snapshot, releases=0;
  const result=rows=>({rows,rowCount:rows.length});
  const bump=d=>{d.versione=String(Number(d.versione)+1)};
  const client={async query(sql,p=[]){
    sql=sql.replace(/\s+/g,' ').trim();
    calls.push(sql);
    if(sql.startsWith('BEGIN')){snapshot=structuredClone({v,docs});return {};}
    if(sql.startsWith('SET LOCAL'))return {};
    if(sql==='COMMIT')return {command:'COMMIT'};
    if(sql==='ROLLBACK'){Object.assign(v,snapshot.v);docs.splice(0,docs.length,...snapshot.docs);return {command:'ROLLBACK'};}
    if(sql.startsWith('SELECT v.id FROM'))return result(p[0]===1?[{id:1}]:[]);
    if(sql.includes('AS documents_approved')){
      return result(p[0]===undefined||p[0]===1?[{...v,documents_approved:docs.length===3&&
        new Set(docs.map(d=>d.tipo)).size===3&&docs.every(d=>d.stato==='approvato'&&d.caricato)}]:[]);
    }
    if(sql.startsWith('SELECT id,tipo,stato'))return result(docs.map(d=>({...d})));
    if(sql.startsWith('SELECT id FROM public.utente'))return result(p[0]===99?[{id:99}]:[]);
    if(sql.startsWith('UPDATE public.documenti_autista SET stato=$4')){
      const d=docs.find(d=>d.id===p[0]&&d.versione===p[5]);
      if(!d)return result([]);
      d.stato=p[3];bump(d);return result([{id:d.id}]);
    }
    if(sql.startsWith("UPDATE public.documenti_autista SET stato='pending'")){
      for(const d of docs.filter(d=>d.tipo==='licenza_ncc')){d.stato='pending';bump(d);}
      return result([]);
    }
    if(sql.startsWith('INSERT INTO public.documenti_autista')){
      if(failUpload&&p[2]==='libretto')throw Error('simulated write failure');
      const d=docs.find(d=>d.tipo===p[2]);d.stato='pending';bump(d);return result([]);
    }
    if(sql.startsWith('UPDATE public.veicolo SET numero_licenza_ncc')){
      Object.assign(v,{license_number:p[1],license_city:p[2],vehicle_environment:p[3],vehicle_status:p[4],commercial_enabled:false});
      if(p[5])v.verification_status=null;
      return result([]);
    }
    if(sql.startsWith('UPDATE public.veicolo SET abilitato_commercialmente=false')){
      v.commercial_enabled=false;v.verification_status=null;return result([]);
    }
    if(sql.startsWith('UPDATE public.veicolo SET stato_verifica')){
      assert.equal(p[2],p[1]==='verificato');v.verification_status=p[1];if(!p[2])v.commercial_enabled=false;return result([]);
    }
    if(sql.startsWith('UPDATE public.veicolo SET abilitato_commercialmente=$2')){
      v.commercial_enabled=p[1];return result([]);
    }
    throw Error('SQL non simulato: '+sql);
  },release(){releases++;}};
  const tx=fn=>runTransactionWithRetry({connect:async()=>client},fn,{maxAttempts:1});
  return {v,docs,calls,client,tx,releases:()=>releases};
}
const enable=async(f)=>f.tx(async db=>setCommercialEnabled(db,1,{abilitato_commercialmente:true,
  revisione:(await commercialState(db,1)).revisione}));

test('guard requires explicit positive document evidence',()=>{
  for(const value of [undefined,false,null,1]) assert.equal(evaluateCommercialEligibility({...base,commercial_enabled:true,documents_approved:value}).allowed,false);
  assert.equal(evaluateCommercialEligibility({...base,commercial_enabled:true,documents_approved:true}).allowed,true);
});
test('write lock precedes fresh document read',async()=>{
  const f=fake({enabled:true});assert.equal((await lockCommercialVehicle(f.client,1)).allowed,true);
  assert.match(f.calls[0],/FOR UPDATE OF v, u/);assert.match(f.calls[1],/documents_approved/);
});
test('cache list and booking deny missing documents',async()=>{
  const f=fake({enabled:true,approved:false});
  assert.equal((await getCommercialVehicleIds(f.client)).size,0);
  assert.equal((await lockCommercialVehicle(f.client,1)).reason,'NCC_DOCUMENTS_NOT_APPROVED');
});
test('three approvals do not activate; explicit verify then enable',async()=>{
  const f=fake({approved:false}); await assert.rejects(enable(f),{code:'NCC_DOCUMENTS_NOT_APPROVED'});
  for(const d of f.docs) await f.tx(db=>reviewDocument(db,1,d.id,{versione:d.versione,stato:'approvato'}));
  assert.equal(f.v.commercial_enabled,false);assert.equal(f.v.verification_status,null);
  await f.tx(db=>setVerification(db,1,'verificato'));
  assert.equal(f.v.commercial_enabled,false);
  await enable(f);assert.equal(f.v.commercial_enabled,true);
});
test('replacement atomically revokes and rejects old document version',async()=>{
  const f=fake({enabled:true});
  await f.tx(db=>replaceVehicleDocuments(db,1,7,{libretto:'https://example.invalid/new'}));
  assert.equal(f.v.commercial_enabled,false);assert.equal(f.v.verification_status,null);
  assert.equal(f.docs[2].stato,'pending');
  await assert.rejects(f.tx(db=>reviewDocument(db,1,3,{versione:'1',stato:'approvato'})),{code:'STALE_DOCUMENT_REVIEW'});
});
test('failed second upload rolls back first and releases connection',async()=>{
  const f=fake({enabled:true,failUpload:true});
  await assert.rejects(f.tx(db=>replaceVehicleDocuments(db,1,7,{licenza_ncc:'https://example.invalid/a',libretto:'https://example.invalid/b'})),/simulated/);
  assert.equal(f.docs[0].stato,'approvato');assert.equal(f.v.commercial_enabled,true);
  assert.equal(f.releases(),1);assert.ok(f.calls.includes('ROLLBACK'));
});
test('foreign uploader cannot mutate',async()=>{
  const f=fake({enabled:true});
  await assert.rejects(f.tx(db=>replaceVehicleDocuments(db,1,8,{libretto:'x'})),{code:'VEHICLE_NOT_FOUND'});
  assert.equal(f.v.commercial_enabled,true);
});
test('stale activation rejected even with all documents approved',async()=>{
  const f=fake();
  await assert.rejects(f.tx(db=>setCommercialEnabled(db,1,{abilitato_commercialmente:true,revisione:'old'})),{code:'STALE_VEHICLE_REVIEW'});
});
test('licence amendment invalidates approval and activation',async()=>{
  const f=fake({enabled:true});const s=await commercialState(f.client,1);
  await f.tx(db=>configureVehicle(db,1,{revisione:s.revisione,numero_licenza_ncc:'NCC-2',comune_licenza:'Lecce',ambiente_operativo:'produzione',stato:'attivo'}));
  assert.equal(f.docs[0].stato,'pending');assert.equal(f.v.commercial_enabled,false);
});
test('rejection requires note and revokes eligibility',async()=>{
  const f=fake({enabled:true});
  await assert.rejects(f.tx(db=>reviewDocument(db,1,1,{versione:'1',stato:'rifiutato'})),{code:'REJECTION_REASON_REQUIRED'});
  await f.tx(db=>reviewDocument(db,1,1,{versione:'1',stato:'rifiutato',note_admin:'Illeggibile'}));
  assert.equal(f.v.commercial_enabled,false);
});
test('disable always works without revision',async()=>{
 const f=fake({enabled:true});await f.tx(db=>setCommercialEnabled(db,1,{abilitato_commercialmente:false}));
 assert.equal(f.v.commercial_enabled,false);
});
test('test vehicle and missing operator mode cannot activate',async()=>{
 for(const patch of [{vehicle_environment:'test'},{operator_mode:null},{operator_environment:'test'}]){
  const f=fake();Object.assign(f.v,patch);await assert.rejects(enable(f));assert.equal(f.v.commercial_enabled,false);
 }
});
test('current administrative role rechecked in DB and locked',async()=>{
 const f=fake();await assertCurrentAdmin(f.client,99,true);
 assert.match(f.calls.at(-1),/FOR SHARE/);await assert.rejects(assertCurrentAdmin(f.client,7),{status:403});
});
test('reject unsafe IDs and string flags',async()=>{
 for(const id of ['1.5','-1','1e2',2147483648])assert.throws(()=>vehicleId(id),{status:400});
 const f=fake();await assert.rejects(f.tx(db=>setCommercialEnabled(db,1,{abilitato_commercialmente:'true'})),{status:400});
});

test('RC5 financial switches remain fail-closed and independent',async()=>{
  const {launchEnabled,assertLaunchEnabled}=await import('../services/production-guard/commercial-launch.service.js');
  const flags=['WALLET_RECHARGE_ENABLED','WALLET_BOOKING_ENABLED','STRIPE_BOOKING_ENABLED','AR_BOOKING_ENABLED','POPBUS_BOOKING_ENABLED'];
  const old=Object.fromEntries(flags.map(k=>[k,process.env[k]]));
  try{
    for(const k of flags) delete process.env[k];
    for(const k of flags){assert.equal(launchEnabled(k),false);assert.throws(()=>assertLaunchEnabled(k),{status:503});}
    for(const k of flags){process.env[k]='true';assert.equal(launchEnabled(k),true);delete process.env[k];}
  }finally{for(const k of flags){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}
});
