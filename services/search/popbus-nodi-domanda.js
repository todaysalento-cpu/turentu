// Perimetro di raccolta, distinto da quello di esercizio. Ogni gruppo
// autorizza il prodotto origini x destinazioni per un solo livello e verso.
// Esempio: L2:8>7,508;L3:8>4,618;L3:618>8
export function versiDomanda(level, config=process.env.POPBUS_NODI_DOMANDA || '') {
  if (!config.trim()) return [];
  const pairs=new Map();
  for(const entry of config.split(';')){
    const match=/^(L[123]):([1-9]\d*(?:,[1-9]\d*)*)>([1-9]\d*(?:,[1-9]\d*)*)$/.exec(entry.trim());
    if(!match) return [];
    const [,tier,left,right]=match;
    const origins=left.split(','),destinations=right.split(',');
    if([...origins,...destinations].some(x=>!Number.isSafeInteger(Number(x))))return [];
    if(tier!==level)continue;
    if(origins.length*destinations.length+pairs.size>5000)return [];
    for(const a of origins)for(const b of destinations)if(a!==b)pairs.set(a+'>'+b,{a,b});
  }
  return [...pairs.values()];
}

// I riferimenti sono riservati alla quotazione della domanda. Non vengono
// inseriti in pixel_fermate né in popbus_direttrici_livello.
export async function nodiDomanda(db,level,event,verso,coordinates,ids){
  const directions=versiDomanda(level).filter(({a,b})=>!ids||(a===String(ids[0])&&b===String(ids[1])));
  if(!directions.length)return [];
  const {rows}=await db.query(`
    WITH links AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(a bigint,b bigint)
    ), nodes AS (
      SELECT n.id,n.nome,n.evento_id,n.posizione::geography pos
      FROM public.nodi_territoriali n LEFT JOIN public.eventi e ON e.id=n.evento_id
      WHERE n.attivo AND n.posizione IS NOT NULL AND NOT ST_IsEmpty(n.posizione::geometry)
      AND (ST_X(n.posizione::geometry)<>0 OR ST_Y(n.posizione::geometry)<>0)
      AND n.nome !~* '^[[:space:]]*(\\[TEST PIXEL\\]|TEST PIXEL)'
      AND (n.evento_id IS NULL OR (e.stato='approvato' AND e.data_inizio>now()
        AND ($5::boolean=false OR e.data_fine>e.data_inizio)))
    )
    SELECT o.id origine,d.id destinazione,
      o.nome origine_nome,d.nome destinazione_nome,
      ST_Y(o.pos::geometry) origine_lat,ST_X(o.pos::geometry) origine_lon,
      ST_Y(d.pos::geometry) destinazione_lat,ST_X(d.pos::geometry) destinazione_lon,
      false origine_ok,false destinazione_ok,$2::text livello,true solo_nodi
    FROM links x JOIN nodes o ON o.id=x.a JOIN nodes d ON d.id=x.b
    WHERE o.evento_id IS NOT DISTINCT FROM $3::bigint
      AND d.evento_id IS NOT DISTINCT FROM $4::bigint
      AND NOT EXISTS(SELECT FROM public.popbus_direttrici_livello z
        WHERE z.origine=x.a AND z.destinazione=x.b AND z.livello=$2)
      AND ($6::float8 IS NULL OR (
        ST_DWithin(o.pos,ST_SetSRID(ST_Point($6,$7),4326)::geography,1500)
        AND ST_DWithin(d.pos,ST_SetSRID(ST_Point($8,$9),4326)::geography,1500)))
    ORDER BY ST_Distance(o.pos,ST_SetSRID(ST_Point($6,$7),4326)::geography)
          +ST_Distance(d.pos,ST_SetSRID(ST_Point($8,$9),4326)::geography),o.id,d.id LIMIT 8`,
    [JSON.stringify(directions),level,verso==='ritorno'?event:null,verso==='ritorno'?null:event,
     verso==='ritorno',...(coordinates??[null,null,null,null])]);
  return rows;
}
