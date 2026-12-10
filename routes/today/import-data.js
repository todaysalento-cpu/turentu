import multer from 'multer';
import ExcelJS from 'exceljs';
import csv from 'csv-parser';
import {Readable} from 'node:stream';
import {createHash, randomUUID} from 'node:crypto';
import {z} from 'zod';

function cellText(cell) {
  const value = cell.isMerged ? cell.master.value : cell.value;
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return String(value).slice(0, 500);
  if (Array.isArray(value.richText)) return value.richText.map(part => part.text ?? '').join('').slice(0, 500);
  if (typeof value.text === 'string') return value.text.slice(0, 500);
  if ('result' in value) return value.result == null ? '' : String(value.result).slice(0, 500);
  if (typeof value.hyperlink === 'string') return value.hyperlink.slice(0, 500);
  return '';
}

const aliases = {
  cliente:['cliente','nome cliente','ragione sociale'],
  telefono:['telefono','cellulare','whatsapp'],
  email:['email','e mail'],
  prodotto:['prodotto','nome prodotto','articolo'],
  variante:['variante','nome variante','gusto','formato','gusto panettone','gusto panettone 1 kg'],
  descrizione:['descrizione','descrizione prodotto','descrizione articolo','note prodotto'],
  sku:['sku','codice'],
  prezzo:['prezzo','prezzo listino','prezzo listino €'],
  consegna_il:['data consegna','consegna'],
  numero:['n ordine','numero ordine'],
  modalita:['modalita'],
  quantita:['quantita','pezzi'],
  stato:['stato']
};
const norm = s => String(s ?? '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9€]+/g,' ').trim();
const suggest = s => Object.keys(aliases).find(k => aliases[k].includes(norm(s))) || '';
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), {todayStatus:status});

const catalogPayload = z.object({
  mode:z.literal('catalog'),
  sourceName:z.string().trim().min(1).max(255),
  productName:z.string().trim().min(1).max(160),
  description:z.string().trim().max(5000).default(''),
  siteId:z.uuid(),
  ivaBp:z.number().int().min(0).max(10000),
  records:z.array(z.object({
    sku:z.string().trim().min(1).max(100),
    name:z.string().trim().min(1).max(160),
    priceCents:z.number().int().min(0).max(2147483647)
  }).strict()).min(1).max(100)
}).strict().refine(d => new Set(d.records.map(x => x.sku.toUpperCase())).size === d.records.length, {message:'Codici SKU duplicati nel file'});

const customersPayload = z.object({
  mode:z.literal('customers'),
  sourceName:z.string().trim().min(1).max(255),
  records:z.array(z.object({
    name:z.string().trim().min(1).max(160),
    phone:z.string().trim().max(80).nullable().default(null),
    email:z.string().trim().email().max(254).nullable().default(null)
  }).strict()).min(1).max(500)
}).strict();

export function mountImport(r,{pool,manage,wrap}) {
  const upload = multer({
    storage:multer.memoryStorage(),
    limits:{fileSize:2*1024*1024,files:1,fields:1,fieldSize:10}
  }).single('file');

  r.post('/aziende/:id/importa/analisi',manage,(req,res,next) =>
    upload(req,res,e => e ? res.status(400).json({error:'File non valido o superiore a 2 MB'}) : next()),
    wrap(async(req,res) => {
      res.set('Cache-Control','no-store');
      if(!req.file) return res.status(400).json({error:'Selezionare un file'});
      const sheets = [];
      const add = (name,rows) => {
        const scores = rows.slice(0,20).map(row => row.filter(x => suggest(x)).length);
        const best = Math.max(0,...scores);
        sheets.push({name,rows,header:best?scores.indexOf(best):0});
      };
      try {
        if(/\.xlsx$/i.test(req.file.originalname)) {
          const workbook = new ExcelJS.Workbook();
          await workbook.xlsx.load(req.file.buffer);
          if(workbook.worksheets.length>20) throw Error('Troppi fogli');
          for(const sheet of workbook.worksheets) {
            if(sheet.rowCount>5000 || sheet.columnCount>100) throw Error('Foglio oltre i limiti');
            const rows=[];
            for(let i=1;i<=sheet.rowCount;i++) {
              const row=sheet.getRow(i);
              rows.push(Array.from({length:sheet.columnCount},(_,j)=>cellText(row.getCell(j+1))));
            }
            add(sheet.name,rows);
          }
        } else if(/\.csv$/i.test(req.file.originalname)) {
          const rows=[];
          const separator=req.body.separator===';'?';':',';
          const buffer=req.file.buffer.toString('utf8').replace(/^\uFEFF/,'');
          for await(const row of Readable.from([buffer]).pipe(csv({headers:false,separator,maxRowBytes:65536}))) {
            const values=Object.values(row);
            if(rows.length>=5000 || values.length>100) throw Error('CSV oltre i limiti');
            rows.push(values.map(v=>String(v).slice(0,500)));
          }
          add('CSV',rows);
        } else throw Error('Formato non supportato');
      } catch(error) {
        console.error('[Today import analysis]',error?.message || error);
        return res.status(400).json({error:'File non leggibile o oltre i limiti consentiti'});
      }
      res.json({sheets:sheets.map(s=>({...s,total:s.rows.length,rows:s.rows.slice(0,100),suggestions:(s.rows[s.header]||[]).map(suggest)}))});
    })
  );

  r.post('/aziende/:id/importa/conferma',manage,wrap(async(req,res) => {
    res.set('Cache-Control','no-store');
    const mode=req.body?.mode;
    const parsed=(mode==='catalog'?catalogPayload:customersPayload).safeParse(req.body);
    if(!parsed.success) return res.status(400).json({error:parsed.error.issues.map(i=>`${i.path.join('.')||'importazione'}: ${i.message}`).join('; ')});
    const d=parsed.data;
    if(d.mode==='catalog' && d.records.some(x=>/^(totale(?: complessivo| generale)?|subtotale|riepilogo)$/i.test(x.sku.trim()) || /^(totale(?: complessivo| generale)?|subtotale|riepilogo)$/i.test(x.name.trim()))) return res.status(400).json({error:'Il listino contiene righe di riepilogo: escluderle prima di importare.'});
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      const membership=(await client.query(
        "SELECT ruolo FROM today.aziende_utenti WHERE azienda_id=$1 AND utente_id=$2 AND ruolo IN ('titolare','responsabile') FOR SHARE",
        [req.params.id,req.user.id]
      )).rows[0];
      if(!membership) throw fail(403,'Permesso negato');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[req.params.id]);

      const fingerprint=hash(JSON.stringify({azienda:req.params.id,payload:d}));
      const old=(await client.query(
        'SELECT risultato FROM today.import_batches WHERE azienda_id=$1 AND fingerprint=$2',
        [req.params.id,fingerprint]
      )).rows[0];
      if(old) {
        await client.query('COMMIT');
        return res.json({...old.risultato,duplicate_batch:true,message:'Questo file e questi dati risultano gia importati.'});
      }

      const batchId=randomUUID();
      await client.query(
        'INSERT INTO today.import_batches(id,azienda_id,fingerprint,source_name,tipo,creato_da,risultato) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [batchId,req.params.id,fingerprint,d.sourceName,d.mode,req.user.id,JSON.stringify({in_corso:true})]
      );

      const result={
        batch_id:batchId,
        tipo:d.mode,
        varianti_inserite:0,
        varianti_gia_presenti:0,
        clienti_inseriti:0,
        clienti_gia_presenti:0
      };

      if(d.mode==='catalog') {
        const site=(await client.query(
          'SELECT id FROM today.punti_vendita WHERE azienda_id=$1 AND id=$2',
          [req.params.id,d.siteId]
        )).rows[0];
        if(!site) throw fail(400,'Punto vendita non appartenente all’azienda selezionata');

        let product=(await client.query(
          'SELECT id FROM today.prodotti WHERE azienda_id=$1 AND lower(trim(nome))=lower(trim($2)) ORDER BY id LIMIT 1',
          [req.params.id,d.productName]
        )).rows[0];
        if(!product) {
          product=(await client.query(
            'INSERT INTO today.prodotti(id,azienda_id,categoria_id,nome,descrizione,attivo,pubblico,stagionale) VALUES($1,$2,NULL,$3,$4,true,false,false) RETURNING id',
            [randomUUID(),req.params.id,d.productName,d.description || ('Importato da '+d.sourceName)]
          )).rows[0];
        }

        for(const item of d.records) {
          const sku=item.sku.toUpperCase();
          let variant=(await client.query(
            'SELECT id,prodotto_id,nome FROM today.varianti_prodotti WHERE azienda_id=$1 AND upper(sku)=upper($2)',
            [req.params.id,sku]
          )).rows[0];
          if(variant) {
            if(variant.prodotto_id!==product.id || norm(variant.nome)!==norm(item.name)) {
              throw fail(409,'SKU '+sku+' gia associato a un prodotto o gusto differente. Nessun dato importato.');
            }
            result.varianti_gia_presenti++;
          } else {
            variant=(await client.query(
              `INSERT INTO today.varianti_prodotti
               (id,azienda_id,prodotto_id,nome,sku,barcode,unita,prezzo_centesimi,iva_bp,quantita_minima,preparazione_minuti,su_ordinazione,attivo)
               VALUES($1,$2,$3,$4,$5,NULL,'pz',$6,$7,1,0,false,true) RETURNING id`,
              [randomUUID(),req.params.id,product.id,item.name,sku,item.priceCents,d.ivaBp]
            )).rows[0];
            result.varianti_inserite++;
          }
          await client.query(
            'INSERT INTO today.prodotti_disponibilita(azienda_id,variante_id,punto_vendita_id,disponibile) VALUES($1,$2,$3,true) ON CONFLICT(azienda_id,variante_id,punto_vendita_id) DO NOTHING',
            [req.params.id,variant.id,d.siteId]
          );
          await client.query(
            `INSERT INTO today.import_records(id,azienda_id,batch_id,entity_type,source_key,target_id)
             VALUES($1,$2,$3,'variante',$4,$5)
             ON CONFLICT(azienda_id,entity_type,source_key) DO NOTHING`,
            [randomUUID(),req.params.id,batchId,'sku:'+sku,variant.id]
          );
        }
      } else {
        for(const item of d.records) {
          const normalizedPhone=(item.phone||'').replace(/\D/g,'');
          const sourceKey=hash(norm(item.name)+'|'+normalizedPhone);
          const already=(await client.query(
            "SELECT target_id FROM today.import_records WHERE azienda_id=$1 AND entity_type='cliente' AND source_key=$2",
            [req.params.id,sourceKey]
          )).rows[0];
          if(already) { result.clienti_gia_presenti++; continue; }

          let customer=(await client.query(
            `SELECT id FROM today.clienti
             WHERE azienda_id=$1 AND lower(trim(nome))=lower(trim($2))
               AND regexp_replace(COALESCE(telefono,''),'[^0-9]','','g')=$3
             ORDER BY id LIMIT 1`,
            [req.params.id,item.name,normalizedPhone]
          )).rows[0];
          if(!customer) {
            customer=(await client.query(
              'INSERT INTO today.clienti(id,azienda_id,nome,telefono,email,indirizzo) VALUES($1,$2,$3,$4,$5,NULL) RETURNING id',
              [randomUUID(),req.params.id,item.name,item.phone,item.email]
            )).rows[0];
            result.clienti_inseriti++;
          } else {
            result.clienti_gia_presenti++;
          }
          await client.query(
            `INSERT INTO today.import_records(id,azienda_id,batch_id,entity_type,source_key,target_id)
             VALUES($1,$2,$3,'cliente',$4,$5)
             ON CONFLICT(azienda_id,entity_type,source_key) DO NOTHING`,
            [randomUUID(),req.params.id,batchId,sourceKey,customer.id]
          );
        }
      }

      await client.query(
        'UPDATE today.import_batches SET risultato=$3 WHERE azienda_id=$1 AND id=$2',
        [req.params.id,batchId,JSON.stringify(result)]
      );
      await client.query('COMMIT');
      res.status(201).json(result);
    } catch(error) {
      await client.query('ROLLBACK');
      if(error.todayStatus) return res.status(error.todayStatus).json({error:error.message});
      if(error.code==='23505') return res.status(409).json({error:'Un dato risulta gia presente. Nessuna importazione parziale eseguita.'});
      throw error;
    } finally {
      client.release();
    }
  }));
}
