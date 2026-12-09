import { generateSocialDrafts } from '../services/social/social-content.service.js';
let timer,running=false;
export async function runSocialContentCycle(){
 if(running||process.env.SOCIAL_CONTENT_ENABLED!=='true')return;
 running=true;try{await generateSocialDrafts({apply:process.env.SOCIAL_CONTENT_APPLY==='true'});}catch(e){console.error('[SOCIAL CONTENT]',e.code??'ERROR');}finally{running=false;}
}
export function startSocialContentWorker(){if(timer||process.env.SOCIAL_CONTENT_ENABLED!=='true')return;timer=setInterval(()=>void runSocialContentCycle(),900000);timer.unref();void runSocialContentCycle();}
export function stopSocialContentWorker(){if(timer)clearInterval(timer);timer=undefined;}
