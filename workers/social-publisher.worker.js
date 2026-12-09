import { pool } from '../db/db.js';
let timer, running = false;
export async function runSocialPublisherCycle({db=pool, env=process.env}={}) {
  if(running || env.SOCIAL_PUBLISHER_ENABLED !== 'true' || env.SOCIAL_PUBLISHER_DRY_RUN !== 'true') return;
  running=true;
  let client;
  try {
    client=await db.connect();
    await client.query('BEGIN');
    const settings=(await client.query('SELECT * FROM public.social_settings WHERE id=1 FOR UPDATE')).rows[0];
    if(settings?.enabled) {
      const count=Number((await client.query("SELECT count(*) FROM public.social_publications WHERE simulated_at >= date_trunc('day',now(),'Europe/Rome')")).rows[0].count);
      if(count<settings.daily_limit) {
        const result=await client.query(`UPDATE public.social_publications SET status='simulated',simulated_at=now() WHERE id IN (SELECT q.id FROM public.social_publications q JOIN public.social_posts p ON p.id=q.post_id JOIN public.social_accounts a ON a.id=q.account_id WHERE q.status='pending' AND q.scheduled_at<=now() AND p.status='approved' AND a.enabled ORDER BY q.scheduled_at,q.id LIMIT 1 FOR UPDATE OF q SKIP LOCKED) RETURNING id`);
        for(const row of result.rows) await client.query("INSERT INTO public.social_logs(publication_id,action) VALUES($1,'simulated')",[row.id]);
      }
    }
    await client.query('COMMIT');
  } catch(error) {
    if(client) await client.query('ROLLBACK').catch(()=>{});
    console.error('[SOCIAL PUBLISHER]',error.code??'ERROR');
  } finally { client?.release(); running=false; }
}
export function startSocialPublisherWorker(){
  if(timer || process.env.SOCIAL_PUBLISHER_ENABLED!=='true' || process.env.SOCIAL_PUBLISHER_DRY_RUN!=='true') return;
  timer=setInterval(()=>void runSocialPublisherCycle(),60000); timer.unref(); void runSocialPublisherCycle();
}
export function stopSocialPublisherWorker(){if(timer) clearInterval(timer);timer=undefined;}
