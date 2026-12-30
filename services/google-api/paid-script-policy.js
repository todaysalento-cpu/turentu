import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
// Additional explicit consent for offline scripts. No network/database activity.
export function parseBackfillOptions(args) {
  if(args.length===0) return null;
  const limits=args.filter(a=>/^--limit=\d+$/.test(a));
  const unknown=args.filter(a=>!['--apply','--allow-paid-api'].includes(a)&&!/^--limit=\d+$/.test(a));
  const n=limits.length===1?Number(limits[0].slice(8)):0;
  if(unknown.length||args.filter(x=>x==='--apply').length!==1||
    args.filter(x=>x==='--allow-paid-api').length!==1||
    !Number.isSafeInteger(n)||n<1||n>100)
    throw new Error('BACKFILL_REQUIRES_APPLY_PAID_API_AND_LIMIT_1_TO_100');
  return {limit:n};
}
export function requirePaidApiPermission(args) {
  if(args.filter(a=>a==='--allow-paid-api').length!==1)
    throw new Error('PAID_API_EXPLICIT_PERMISSION_REQUIRED');
}
export function shouldStopPaidScript(error) {
  return /^(GOOGLE|GEOAPIFY)_GUARD_/.test(String(error?.code??error?.message??''));
}

// Only live singleton transports apply this entrypoint check. Test factories
// inject a simulated transport and never require a paid-operation flag.
export function isPaidScriptEntrypoint(entry,repoRoot=root) {
  if(typeof entry!=='string'||!entry)return false;
  const rel=path.relative(repoRoot,path.resolve(entry)).split(path.sep).join('/');
  return /^(?:tests|scripts)\//.test(rel)||
    /(?:^|\/)(?:test[-_]|backfill[-_])[^/]+\.(?:js|mjs|cjs)$/.test(rel);
}
export function enforceLiveScriptPermission(provider,{entry=process.argv[1],args=process.argv.slice(2)}={}) {
  if(!isPaidScriptEntrypoint(entry))return;
  try {requirePaidApiPermission(args);}
  catch{const code=provider+'_GUARD_CLI_PERMISSION_REQUIRED';throw Object.assign(new Error(code),{code,status:503});}
}
