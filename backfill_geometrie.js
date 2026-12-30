// Default: no network or database connection. Explicit, bounded paid operation.
import { parseBackfillOptions, shouldStopPaidScript } from './services/google-api/paid-script-policy.js';
import { withGoogleApiContext } from './services/google-api/google-api-guard.service.js';

async function main() {
  const options=parseBackfillOptions(process.argv.slice(2));
  if(!options){
    console.log('Nessuna operazione. Uso: node backfill_geometrie.js --apply --allow-paid-api --limit=N (1-100)');
    return;
  }
  await import('dotenv/config');
  if(!process.env.GOOGLE_MAPS_API_KEY) throw new Error('GOOGLE_MAPS_API_KEY_MISSING');
  const [{pool},{default:polyline},{default:ngeohash},{getRouteGeometry}]=await Promise.all([
    import('./db/db.js'),import('polyline'),import('ngeohash'),import('./utils/maps.util.js')
  ]);
  let client, failures=0;
  try {
    client=await pool.connect();
    const res=await client.query(`
      SELECT id, ST_Y(origine::geometry) AS lat1, ST_X(origine::geometry) AS lon1,
             ST_Y(destinazione::geometry) AS lat2, ST_X(destinazione::geometry) AS lon2
      FROM corse WHERE percorso_polyline IS NULL ORDER BY id LIMIT $1
    `,[options.limit]);
    console.log('Corse selezionate:',res.rows.length);
    for(const c of res.rows){
      try {
        const route=await getRouteGeometry({lat:c.lat1,lon:c.lon1},{lat:c.lat2,lon:c.lon2});
        if(typeof route?.polyline!=='string'||!route.polyline||
          !Number.isFinite(route.distanzaKm)||route.distanzaKm<=0) throw new Error('ROUTING_INVALID');
        const hashes=polyline.decode(route.polyline).map(p=>ngeohash.encode(p[0],p[1],5));
        const result=await client.query(`
          UPDATE corse SET percorso_polyline=$1,path_geohashes=$2,distanza=$3
          WHERE id=$4 AND percorso_polyline IS NULL
        `,[route.polyline,hashes,route.distanzaKm,c.id]);
        console.log('Corsa',c.id,result.rowCount===1?'aggiornata':'gia aggiornata');
      } catch(e) {
        failures++;
        console.warn('Errore corsa',c.id,e?.code??'BACKFILL_ERROR');
        if(shouldStopPaidScript(e)) break;
      }
    }
  } finally {
    client?.release();
    await pool.end();
    try {const {redisClient}=await import('./redis.js');if(redisClient?.isOpen)await redisClient.quit();}catch{failures++;}
  }
  if(failures)process.exitCode=1;
}
try {await withGoogleApiContext('backfill-geometrie',main);}
catch(e){console.error(e?.code??e?.message??'BACKFILL_ERROR');process.exitCode=1;}
