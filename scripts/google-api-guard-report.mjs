import dotenv from 'dotenv';
dotenv.config({quiet:true});
try {
  const {externalApiReport}=await import('../services/google-api/google-api-guard.service.js');
  const r=await externalApiReport();
  console.log(JSON.stringify(r,null,2));
} catch(e) {
  console.error(e?.code||'GOOGLE_GUARD_REPORT_FAILED');
  process.exitCode=1;
} finally {
  try {
    const {redisClient}=await import('../redis.js');
    if(redisClient?.isOpen) await redisClient.quit();
  } catch { process.exitCode=1; }
}
