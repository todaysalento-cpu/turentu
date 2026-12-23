import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileNccCapture } from '../services/payments/ncc-reconciliation.service.js';

const intent={id:'pi_ncc_test',status:'succeeded',currency:'eur',capture_method:'manual',amount_received:10000,metadata:{tipo:'privata'}};
const payment={id:1,stato:'pagato',importo:100,currency:'eur',payment_corsa_id:10,prenotazione_id:20,booking_corsa_id:10,corsa_stato:'completata',commissione:15,guadagno_autista:85};
function mock(rows){
  const anomalies=[];
  const client={async query(sql,args){
    if(sql.includes('FROM public.pagamenti')) return {rowCount:rows.length,rows};
    if(sql.includes('stripe_reconciliation_anomalies')){anomalies.push(args);return {rowCount:1,rows:[{id:1,status:'pending',occurrences:1}]};}
    throw new Error('SQL inatteso: '+sql);
  }};
  return {client,anomalies};
}
async function verify(rows,i,status,code){
  const m=mock(rows);
  const r=await reconcileNccCapture(m.client,i);
  assert.equal(r.status,status);
  if(code){assert.equal(r.code,code);assert.equal(m.anomalies.length,1);assert.ok(m.anomalies[0].includes(code));}
  else assert.equal(m.anomalies.length,0);
}
test('01 Incasso coerente',()=>verify([payment],intent,'already_reconciled'));
test('02 Pagamento assente',()=>verify([],intent,'anomaly','NCC_CAPTURE_WITHOUT_PAYMENT'));
test('03 Pagamento duplicato',()=>verify([payment,payment],intent,'anomaly','NCC_DUPLICATE_PAYMENT'));
test('04 Prenotazione assente',()=>verify([{...payment,prenotazione_id:null}],intent,'anomaly','NCC_CAPTURE_WITHOUT_BOOKING'));
test('05 Corsa incoerente',()=>verify([{...payment,payment_corsa_id:99}],intent,'anomaly','NCC_BOOKING_OWNERSHIP_CONFLICT'));
test('06 Corsa in corso',()=>verify([{...payment,corsa_stato:'in_corso'}],intent,'anomaly','NCC_CAPTURE_RIDE_NOT_COMPLETED'));
test('07 Corsa annullata',()=>verify([{...payment,corsa_stato:'annullata'}],intent,'anomaly','NCC_CAPTURE_RIDE_NOT_COMPLETED'));
test('08 Incasso non riconciliato',()=>verify([{...payment,stato:'autorizzazione'}],intent,'anomaly','NCC_CAPTURE_NOT_RECONCILED'));
test('09 Importo incoerente',()=>verify([payment],{...intent,amount_received:9000},'anomaly','NCC_CAPTURE_AMOUNT_MISMATCH'));
test('10 Valuta non valida',()=>verify([payment],{...intent,currency:'usd'},'anomaly','NCC_INVALID_CAPTURE'));
test('11 Cattura automatica',()=>verify([payment],{...intent,capture_method:'automatic'},'anomaly','NCC_INVALID_CAPTURE'));
test('12 Competenze mancanti',()=>verify([{...payment,commissione:0,guadagno_autista:0}],intent,'anomaly','NCC_ACCOUNTING_INCOMPLETE'));
test('13 Competenze incoerenti',()=>verify([{...payment,guadagno_autista:80}],intent,'anomaly','NCC_ACCOUNTING_INCOMPLETE'));
test('14 Pagamento gia rimborsato',()=>verify([{...payment,stato:'rimborsato'}],intent,'already_refunded'));
test('15 Errore PostgreSQL propagato',async()=>{await assert.rejects(()=>reconcileNccCapture({query:async()=>{throw new Error('DATABASE_ERROR')}},intent),/DATABASE_ERROR/)});
