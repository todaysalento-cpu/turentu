import {randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import {createOrder} from './orders.js';
const schema=z.object({source:z.string().trim().min(1).max(160),site:z.uuid(),preview:z.boolean(),records:z.array(z.object({ref:z.string().trim().min(1).max(100),name:z.string().trim().min(1).max(160),phone:z.string().max(80),address:z.string().max(500),date:z.iso.datetime({offset:true}),mode:z.enum(['ritiro','domicilio','spedizione']),lines:z.array(z.object({variante_id:z.uuid(),quantita_millesimi:z.number().int().min(1).max(1000000000)})).min(1).max(100),expected:z.number().int().nonnegative().nullable() })).min(1).max(100)});
const fail=m=>Object.assign(new Error(m),{todayStatus:400});
export function mountImportOrders(r,{pool,manage,wrap}){
 r.post('/aziende/:id/importa/ordini',manage,wrap(async(req,res)=>{
 const parsed=schema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:parsed.error.issues.map(i=>i.path.join('.')+': '+i.message).join('; ')});
 const d=parsed.data,a=[req.params.id,req.user.id],c=await pool.connect();let ref='';
 try{await c.query('BEGIN');if(!(await c.query("SELECT 1 FROM today.aziende_utenti WHERE azienda_id=$1 AND utente_id=$2 AND ruolo IN ('titolare','responsabile') FOR SHARE",a)).rowCount)throw fail('Permesso negato');
 await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[a[0]]);
 if(!(await c.query('SELECT 1 FROM today.punti_vendita WHERE azienda_id=$1 AND id=$2',[a[0],d.site])).rowCount)throw fail('Sede non valida');
 const seen=new Set(),results=[];
 for(const x of d.records){ref=x.ref;if(seen.has(ref))throw fail('Riferimento duplicato nel file');seen.add(ref);
 const key=createHash('sha256').update(JSON.stringify([d.source.toLowerCase(),ref])).digest('hex');
 const fingerprint=createHash('sha256').update(JSON.stringify([d.site,x])).digest('hex');
 const old=(await c.query('SELECT ordine_id,fingerprint FROM today.import_order_refs WHERE azienda_id=$1 AND source_key=$2',[a[0],key])).rows[0];
 if(old){if(old.fingerprint!==fingerprint)throw fail('Ordine gia importato con dati differenti');results.push({ref,duplicate:true});continue;}
 if(x.mode!=='ritiro'&&!x.address.trim())throw fail('Indirizzo obbligatorio');
 if(new Set(x.lines.map(l=>l.variante_id)).size!==x.lines.length)throw fail('Variante ripetuta');
 const matches=(await c.query("SELECT id FROM today.clienti WHERE azienda_id=$1 AND lower(trim(nome))=lower(trim($2)) AND regexp_replace(coalesce(telefono,''),'[^0-9]','','g')=$3",[a[0],x.name,x.phone.replace(/\D/g,'')])).rows;
 if(matches.length>1)throw fail('Cliente ambiguo');
 if(!x.phone.replace(/\D/g,'')&&matches.length)throw fail('Cliente omonimo senza telefono: completare il recapito');
 const customer=matches[0]?.id||randomUUID();if(!matches.length)await c.query('INSERT INTO today.clienti(id,azienda_id,nome,telefono,indirizzo) VALUES($1,$2,$3,$4,$5)',[customer,a[0],x.name,x.phone||null,x.address||null]);
 const o=await createOrder(c,{cliente_id:customer,punto_vendita_id:d.site,modalita:x.mode,indirizzo:x.address||null,consegna_il:x.date,righe:x.lines},a);
 if(x.expected!==null&&BigInt(x.expected)!==BigInt(o.totale_centesimi))throw fail('Totale Excel diverso dal catalogo: '+o.totale_centesimi+' centesimi');
 await c.query('INSERT INTO today.import_order_refs(azienda_id,source_key,fingerprint,ordine_id,registro,riferimento) VALUES($1,$2,$3,$4,$5,$6)',[a[0],key,fingerprint,o.id,d.source,ref]);results.push({ref,total:o.totale_centesimi,duplicate:false});}
 await c.query(d.preview?'ROLLBACK':'COMMIT');res.json({preview:d.preview,results});
 }catch(e){await c.query('ROLLBACK');if(e.todayStatus)return res.status(e.todayStatus).json({error:`Ordine ${ref}: ${e.message}`});throw e;}finally{c.release();}
 }));
}
