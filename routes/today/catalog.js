import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {catalogWriteRoles} from '../../services/today/catalog-policy.js';
const nome=z.string().trim().min(1).max(160);
const uuid=z.uuid();
const categoria=z.object({nome}).strict();
const prodotto=z.object({nome,categoria_id:uuid.nullable().default(null),descrizione:z.string().max(5000).default(''),attivo:z.boolean().default(true),pubblico:z.boolean().default(false),stagionale:z.boolean().default(false)}).strict();
const variante=z.object({nome,sku:z.string().trim().min(1).max(100).nullable().default(null),barcode:z.string().trim().min(1).max(100).nullable().default(null),unita:z.enum(['pz','kg','l','conf']),prezzo_centesimi:z.number().int().min(0).max(2147483647),iva_bp:z.number().int().min(0).max(10000),quantita_minima:z.number().positive().max(999999999).refine(v=>Math.abs(v*1000-Math.round(v*1000))<0.0001).default(1),preparazione_minuti:z.number().int().min(0).max(525600).default(0),su_ordinazione:z.boolean().default(false),attivo:z.boolean().default(true)}).strict();
const disponibilita=z.object({disponibile:z.boolean()}).strict();
const immagine=z.object({url:z.url().max(2000).refine(v=>v.startsWith('https://')),posizione:z.number().int().min(0).max(10000).default(0)}).strict();
// All table and column names below are fixed by the server, never by requests.
export function mountCatalog(r,{pool,wrap,read,manage}) {
 const base='/aziende/:id';
 const allowed=(alias='')=>`EXISTS (SELECT 1 FROM today.aziende_utenti m WHERE m.azienda_id=$1 AND m.utente_id=$2 ${alias})`;
 const write=allowed('AND m.ruolo IN (\'titolare\',\'responsabile\')');
 const args=req=>[req.params.id,req.user.id];
 const list=(path,table,extra='')=>r.get(base+path,read,wrap(async(req,res)=>{
  const p=args(req); if(extra){p.push(uuid.parse(req.params.prodottoId));}
  const {rows}=await pool.query(`SELECT t.* FROM today.${table} t WHERE t.azienda_id=$1 AND ${allowed()} ${extra} ORDER BY t.id LIMIT 200`,p);res.json(rows);
 }));
 const insert=(path,table,schema,columns,parent=false)=>r.post(base+path,manage,wrap(async(req,res)=>{
  const data=schema.parse(req.body);const values=[...args(req),randomUUID(),...columns.map(c=>data[c])];
  const names=['id','azienda_id',...columns];const slots=['$3','$1',...columns.map((_,i)=>`$${i+4}`)];
  if(parent){names.push('prodotto_id');values.push(uuid.parse(req.params.prodottoId));slots.push(`$${values.length}`);}
  const {rows}=await pool.query(`INSERT INTO today.${table} (${names.join(',')}) SELECT ${slots.join(',')} WHERE ${write} RETURNING *`,values);
  if(!rows.length)return res.status(403).json({error:'Permesso negato'});res.status(201).json(rows[0]);
 }));
 list('/categorie','categorie_prodotti');insert('/categorie','categorie_prodotti',categoria,['nome']);
 list('/prodotti','prodotti');insert('/prodotti','prodotti',prodotto,['nome','categoria_id','descrizione','attivo','pubblico','stagionale']);
 list('/prodotti/:prodottoId/varianti','varianti_prodotti','AND t.prodotto_id=$3');insert('/prodotti/:prodottoId/varianti','varianti_prodotti',variante,['nome','sku','barcode','unita','prezzo_centesimi','iva_bp','quantita_minima','preparazione_minuti','su_ordinazione','attivo'],true);
 list('/prodotti/:prodottoId/immagini','prodotti_immagini','AND t.prodotto_id=$3');insert('/prodotti/:prodottoId/immagini','prodotti_immagini',immagine,['url','posizione'],true);
 r.get(base+'/disponibilita',read,wrap(async(req,res)=>{res.json((await pool.query(`SELECT d.* FROM today.prodotti_disponibilita d WHERE d.azienda_id=$1 AND ${allowed()} ORDER BY variante_id,punto_vendita_id LIMIT 200`,args(req))).rows);}));
 r.put(base+'/varianti/:varianteId/disponibilita/:sedeId',manage,wrap(async(req,res)=>{
  const {disponibile}=disponibilita.parse(req.body);const {rows}=await pool.query(`INSERT INTO today.prodotti_disponibilita(azienda_id,variante_id,punto_vendita_id,disponibile) SELECT $1,$3,$4,$5 WHERE ${write} ON CONFLICT(azienda_id,variante_id,punto_vendita_id) DO UPDATE SET disponibile=EXCLUDED.disponibile RETURNING *`,[...args(req),uuid.parse(req.params.varianteId),uuid.parse(req.params.sedeId),disponibile]);if(!rows.length)return res.status(403).json({error:'Permesso negato'});res.json(rows[0]);
 }));
 const edit=(path,table,schema,columns)=>r.patch(base+path,manage,wrap(async(req,res)=>{
 const d=schema.parse(req.body), key=uuid.parse(req.params.itemId);
 const {rows}=await pool.query(`UPDATE today.${table} SET ${columns.map((k,i)=>k+'=$'+(i+4)).join(',')} WHERE azienda_id=$1 AND id=$3 AND ${write} RETURNING *`,[...args(req),key,...columns.map(k=>d[k])]);
 if(!rows.length)return res.sendStatus(404);res.json(rows[0]);}));
 edit('/prodotti/:itemId','prodotti',prodotto,['nome','categoria_id','descrizione','attivo','pubblico','stagionale']);
 edit('/varianti/:itemId','varianti_prodotti',variante,['nome','sku','barcode','unita','prezzo_centesimi','iva_bp','quantita_minima','preparazione_minuti','su_ordinazione','attivo']);
 for(const [path,table] of [['prodotti','prodotti'],['varianti','varianti_prodotti']])r.delete(base+'/'+path+'/:itemId',manage,wrap(async(req,res)=>{
 const {rows}=await pool.query(`UPDATE today.${table} SET attivo=false WHERE azienda_id=$1 AND id=$3 AND ${write} RETURNING id`,[...args(req),uuid.parse(req.params.itemId)]);if(!rows.length)return res.sendStatus(404);res.json({archiviato:true});}));
}
