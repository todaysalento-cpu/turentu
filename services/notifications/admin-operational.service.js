import { getFcmTokens, invalidateFcmToken } from './push-token.service.js';
import { pool } from '../../db/db.js';
import { sendNotification } from '../../socket.js';
import { isGmailConfigured, sendTurentuEmail } from '../auth/gmail.service.js';
import { sendPush } from './push.service.js';

export const kinds = ['private','popbus','shared','customer','driver','vehicle','document','api_guard'];
const titles = {
  private:'Nuova richiesta Privata',popbus:'Nuova richiesta PopBus',shared:'Nuova richiesta Condivisa',
  customer:'Nuovo cliente',driver:'Nuovo autista',vehicle:'Nuovo veicolo',document:'Documenti da verificare',api_guard:'Monitoraggio API'
};

export function operationalNotificationConfig(env=process.env) {
  const raw=String(env.ADMIN_OPERATIONAL_NOTIFICATION_ADMIN_IDS||'').trim();
  const ids=raw.split(',').map(x=>x.trim());
  if(!raw||ids.some(x=>!/^\d{1,10}$/.test(x)||Number(x)<1||Number(x)>2147483647)) return null;
  const mode=env.ADMIN_OPERATIONAL_NOTIFICATIONS_MODE;
  if(!['test','live'].includes(mode)) return null;
  return {ids:[...new Set(ids.map(Number))],testOnly:mode==='test'};
}

export async function dispatchEvents(db = pool, socket = sendNotification, scope=operationalNotificationConfig()) {
  if(!scope?.ids?.length) return;
  for (let i=0;i<30;i++) {
    const c=await db.connect(); let notifications=[]; let found=false;
    try {
      await c.query('BEGIN');
      const {rows:[event]}=await c.query(`SELECT * FROM admin_operational_events WHERE dispatched_at IS NULL AND (event_key LIKE 'test:%')=$1::boolean ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1`,[scope.testOnly]);
      if(event) {
        found=true;
        const {rows:admins}=await c.query(`SELECT u.id, coalesce(p.email,true) AS email_enabled, coalesce(p.push,true) AS push_enabled
          FROM utente u LEFT JOIN admin_operational_preferences p ON p.admin_id=u.id AND p.kind=$1
          WHERE lower(btrim(u.tipo))='admin' AND u.eliminato_il IS NULL AND u.id=ANY($2::int[])`,[event.kind,scope.ids]);
        if(!admins.length) { await c.query('ROLLBACK'); return; }
        for(const a of admins) {
          const {rows:[n]}=await c.query(`INSERT INTO notifications(user_id,type,message,seen,created_at)
            VALUES($1,$2,$3,false,now()) RETURNING id,user_id,type,message,seen,created_at`,[a.id,`admin_operational_${event.kind}`,event.message]);
          notifications.push(n);
          for(const channel of ['email','push']) if(a[channel+'_enabled']) await c.query(`INSERT INTO admin_operational_deliveries(event_id,admin_id,notification_id,channel) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[event.id,a.id,n.id,channel]);
        }
        await c.query('UPDATE admin_operational_events SET dispatched_at=now() WHERE id=$1',[event.id]);
      }
      await c.query('COMMIT');
    } catch(e) { await c.query('ROLLBACK').catch(()=>{}); throw e; }
    finally { c.release(); }
    if(!found) return;
    for(const n of notifications) {
      try { await socket({userId:n.user_id,role:'admin',notification:n}); }
      catch(e) { console.warn('Admin notification socket:',e.code||e.name); }
    }
  }
}

export async function deliverJobs(db=pool, {mail=sendTurentuEmail,push=sendPush,mailReady=isGmailConfigured,scope=operationalNotificationConfig()}={}) {
  if(!scope?.ids?.length) return;
  // Lease before networking. The external providers are at-least-once on ambiguous failures.
  for(let i=0;i<40;i++) {
    const {rows:[job]}=await db.query(`WITH candidate AS (
      SELECT d.id FROM admin_operational_deliveries d JOIN admin_operational_events e ON e.id=d.event_id
      WHERE d.status='pending' AND d.next_attempt<=now() AND d.attempts<5
      AND (d.channel<>'email' OR $1) AND d.admin_id=ANY($2::bigint[])
      AND (e.event_key LIKE 'test:%')=$3::boolean ORDER BY d.next_attempt,d.id FOR UPDATE OF d SKIP LOCKED LIMIT 1
    ) UPDATE admin_operational_deliveries d SET attempts=d.attempts+1,next_attempt=now()+interval '10 minutes'
      FROM candidate c WHERE d.id=c.id RETURNING d.*`,[mailReady(),scope.ids,scope.testOnly]);
    if(!job) break;
    let status='sent', error=null;
    try {
      const {rows:[recipient]}=await db.query(`SELECT u.email,e.kind,e.message,e.entity_id,
        coalesce(p.email,true) AS email_enabled,coalesce(p.push,true) AS push_enabled
        FROM admin_operational_events e JOIN utente u ON u.id=$2
        LEFT JOIN admin_operational_preferences p ON p.admin_id=u.id AND p.kind=e.kind
        WHERE e.id=$1 AND lower(btrim(u.tipo))='admin' AND u.eliminato_il IS NULL`,[job.event_id,job.admin_id]);
      if(!recipient || !recipient[job.channel+'_enabled']) status='skipped';
      else if(job.channel==='email') {
        if(!recipient.email) status='skipped';
        else await mail(recipient.email,'Turentu Admin - '+titles[recipient.kind],recipient.message+'\n\nConsulta il pannello Admin di Turentu per i dettagli.');
      } else {

        const [token] = await getFcmTokens(job.admin_id, db);

        if (!token) status = 'skipped';
        else {
          const result = await push(
            token,
            titles[recipient.kind],
            recipient.message,
            {
              type: 'admin_operational_' + recipient.kind,
              notificationId: String(job.notification_id),
              entityId: recipient.entity_id
            }
          );

          if (!result?.success) {
            await invalidateFcmToken(
              token, result?.code, db
            );

            throw Object.assign(
              new Error('PUSH_FAILED'),
              { code: result?.code }
            );
          }
        }
      }
    } catch(e) { error=String(e.code||e.name||'DELIVERY_ERROR').slice(0,100); status=job.attempts>=5?'failed':'pending'; }
    await db.query(`UPDATE admin_operational_deliveries SET status=$2,last_error=$3,
      finished_at=CASE WHEN $2='pending' THEN NULL ELSE now() END,
      next_attempt=now()+($4::int * interval '1 minute') WHERE id=$1 AND attempts=$5`,[job.id,status,error,5*2**(job.attempts-1),job.attempts]);
  }
  await db.query(`UPDATE admin_operational_deliveries d SET status='failed',finished_at=now(),last_error='LEASE_EXPIRED' FROM admin_operational_events e WHERE e.id=d.event_id AND d.status='pending' AND d.attempts>=5 AND d.next_attempt<=now() AND d.admin_id=ANY($1::bigint[]) AND (e.event_key LIKE 'test:%')=$2::boolean`,[scope.ids,scope.testOnly]);
}

let timer,running=false;
export function startAdminOperationalNotifications() {
  if(process.env.ADMIN_OPERATIONAL_NOTIFICATIONS_ENABLED!=='true'||timer) return;
  const scope=operationalNotificationConfig();
  if(!scope) {console.error('Admin operational notifications disabled: required admin IDs and mode');return;}
  const tick=async()=>{
    if(running) return; running=true;
    try { await dispatchEvents(pool,sendNotification,scope); await deliverJobs(pool,{scope}); }
    catch(e) { console.error('Admin operational notifications:',e.code||e.name); }
    finally {running=false;}
  };
  timer=setInterval(tick,15000); timer.unref(); void tick();
}
