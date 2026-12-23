import { createHash } from 'node:crypto';
import { evaluateCommercialEligibility } from './production-guard.service.js';
import { lockCommercialVehicleRows, readCommercialVehicle } from './production-guard.repository.js';

export const REQUIRED_DOCUMENTS = Object.freeze(['licenza_ncc','assicurazione','libretto']);
export function deny(code, status=409) {
  throw Object.assign(new Error(code), {code, status});
}
export function vehicleId(value) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) ||
      Number(value) < 1 || Number(value) > 2147483647) deny('INVALID_ID',400);
  return Number(value);
}
export async function assertCurrentAdmin(db, id, lock=false) {
  const r = await db.query(`SELECT id FROM public.utente
    WHERE id=$1 AND eliminato_il IS NULL AND lower(btrim(tipo))='admin'` +
    (lock ? ' FOR SHARE' : ''), [vehicleId(id)]);
  if (r.rowCount !== 1) deny('ADMIN_REQUIRED',403);
}
async function documents(db,id,owner) {
  const {rows} = await db.query(`SELECT id,tipo,stato,created_at,
    xmin::text AS versione, COALESCE(btrim(url) <> '',false) AS caricato
    FROM public.documenti_autista WHERE veicolo_id=$1 AND autista_id=$2
      AND tipo=ANY($3::text[]) ORDER BY tipo,id`,[id,owner,REQUIRED_DOCUMENTS]);
  return rows;
}
export async function commercialState(db,id) {
  const v=await readCommercialVehicle(db,id);
  if (!v) deny('VEHICLE_NOT_FOUND',404);
  const docs=await documents(db,id,v.driver_id);
  const revision=createHash('sha256').update(JSON.stringify([v,docs])).digest('hex');
  return {veicolo:v, documenti:docs, revisione:revision,
    idoneita:evaluateCommercialEligibility(v),
    idoneita_attivazione:evaluateCommercialEligibility({...v,commercial_enabled:true})};
}
async function lockedState(db,id) {
  if (!await lockCommercialVehicleRows(db,id)) deny('VEHICLE_NOT_FOUND',404);
  const state=await commercialState(db,id);
  if (state.veicolo.vehicle_status==='eliminato' || state.veicolo.operator_deleted_at!==null)
    deny('VEHICLE_UNAVAILABLE');
  return state;
}
function revision(state,body) {
  if (typeof body.revisione!=='string' || state.revisione!==body.revisione)
    deny('STALE_VEHICLE_REVIEW');
}
function requiredText(value) {
  if(value===null || value==='') return null;
  if(typeof value!=='string'||value.trim().length>100) deny('INVALID_LICENSE',400);
  return value.trim()||null;
}
export async function configureVehicle(db,id,body) {
  const state=await lockedState(db,id);
  revision(state,body);
  const license=requiredText(body.numero_licenza_ncc);
  const city=requiredText(body.comune_licenza);
  const environment=body.ambiente_operativo;
  const status=body.stato;
  if(!['produzione','test','non_classificato'].includes(environment) ||
     !['attivo','sospeso'].includes(status)) deny('INVALID_VEHICLE_CONFIGURATION',400);
  const changed=license!==state.veicolo.license_number || city!==state.veicolo.license_city;
  // Configuration never enables a vehicle. Editing licence data invalidates
  // its document approval and aggregate vehicle verification.
  if(changed) await db.query(`UPDATE public.documenti_autista SET stato='pending',note_admin=NULL
    WHERE veicolo_id=$1 AND autista_id=$2 AND tipo='licenza_ncc'`,[id,state.veicolo.driver_id]);
  await db.query(`UPDATE public.veicolo SET numero_licenza_ncc=$2,comune_licenza=$3,
    ambiente_operativo=$4,stato=$5,abilitato_commercialmente=false,
    stato_verifica=CASE WHEN $6 THEN NULL ELSE stato_verifica END
    WHERE id=$1`,[id,license,city,environment,status,changed]);
  return commercialState(db,id);
}
export async function reviewDocument(db,id,docId,body) {
  const state=await lockedState(db,id);
  const doc=state.documenti.find(d=>Number(d.id)===docId);
  if(!doc) deny('DOCUMENT_NOT_FOUND',404);
  if(typeof body.versione!=='string'||body.versione!==doc.versione) deny('STALE_DOCUMENT_REVIEW');
  if(!['approvato','rifiutato'].includes(body.stato)) deny('INVALID_DOCUMENT_STATUS',400);
  if(body.stato==='approvato'&&!doc.caricato) deny('DOCUMENT_MISSING');
  const note=body.note_admin??null;
  if(note!==null && (typeof note!=='string'||note.length>1000)) deny('INVALID_NOTE',400);
  if(body.stato==='rifiutato' && !note?.trim()) deny('REJECTION_REASON_REQUIRED',400);
  const r=await db.query(`UPDATE public.documenti_autista SET stato=$4,note_admin=$5
    WHERE id=$1 AND veicolo_id=$2 AND autista_id=$3 AND xmin::text=$6
    RETURNING id`,[docId,id,state.veicolo.driver_id,body.stato,note,body.versione]);
  if(r.rowCount!==1) deny('STALE_DOCUMENT_REVIEW');
  await revokeVehicle(db,id);
  return commercialState(db,id);
}
export async function revokeVehicle(db,id) {
  await db.query('UPDATE public.veicolo SET abilitato_commercialmente=false,stato_verifica=NULL WHERE id=$1',[id]);
}
export async function setVerification(db,id,status) {
  const state=await lockedState(db,id);
  if(![null,'pending','verificato','rifiutato','sospeso','non_verificato'].includes(status))
    deny('INVALID_VERIFICATION_STATUS',400);
  if(status==='verificato' &&
    (!state.veicolo.documents_approved || !String(state.veicolo.license_number??'').trim() ||
     !String(state.veicolo.license_city??'').trim())) deny('NCC_DOCUMENTS_OR_LICENSE_INCOMPLETE');
  await db.query(`UPDATE public.veicolo SET stato_verifica=$2,
    abilitato_commercialmente=CASE WHEN $3::boolean THEN abilitato_commercialmente ELSE false END
    WHERE id=$1`,[id,status,status==='verificato']);
  return commercialState(db,id);
}
export async function setCommercialEnabled(db,id,body) {
  const state=await lockedState(db,id);
  if(typeof body.abilitato_commercialmente!=='boolean') deny('INVALID_COMMERCIAL_FLAG',400);
  if(body.abilitato_commercialmente){
    revision(state,body);
    const eligibility=state.idoneita_attivazione;
    if(!eligibility.allowed) deny(eligibility.reason);
  }
  await db.query('UPDATE public.veicolo SET abilitato_commercialmente=$2 WHERE id=$1',
    [id,body.abilitato_commercialmente]);
  return commercialState(db,id);
}
export async function replaceVehicleDocuments(db,id,owner,urls) {
  const state=await lockedState(db,id);
  if(Number(state.veicolo.driver_id)!==Number(owner) || state.veicolo.operator_type!=='autista')
    deny('VEHICLE_NOT_FOUND',404);
  const entries=Object.entries(urls);
  if(!entries.length||entries.some(([type,url])=>!REQUIRED_DOCUMENTS.includes(type)||
    typeof url!=='string'||!url.trim())) deny('INVALID_DOCUMENT_UPLOAD',400);
  for(const [type,url] of entries){
    await db.query(`INSERT INTO public.documenti_autista (autista_id,veicolo_id,tipo,url,stato,created_at)
      VALUES ($1,$2,$3,$4,'pending',NOW())
      ON CONFLICT (autista_id,veicolo_id,tipo) DO UPDATE SET
        url=EXCLUDED.url,stato='pending',note_admin=NULL,created_at=NOW()`,[owner,id,type,url]);
  }
  await revokeVehicle(db,id);
}
