const RETRYABLE=new Set(['55P03','40P01','40001']);
export function isRetryableTransactionError(error){
  return RETRYABLE.has(error?.code);
}
export async function runTransactionWithRetry(pool,operation,{maxAttempts=3,baseDelayMs=50,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
  if(!Number.isInteger(maxAttempts)||maxAttempts<1||maxAttempts>5)throw Error('INVALID_RETRY_ATTEMPTS');
  if(!Number.isInteger(baseDelayMs)||baseDelayMs<0||baseDelayMs>1000)throw Error('INVALID_RETRY_DELAY');
  for(let attempt=1;attempt<=maxAttempts;attempt++){
    const client=await pool.connect();
    let retry=false;
    let phase='begin';
    let discard=false;
    try{
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query('SET LOCAL lock_timeout=5000');
      await client.query('SET LOCAL statement_timeout=15000');
      phase='operation';
      const result=await operation(client);
      phase='commit';
      const committed=await client.query('COMMIT');
      if(committed.command!=='COMMIT'){
        throw Object.assign(new Error('TRANSACTION_NOT_COMMITTED'),{code:'TURENTU_COMMIT_REJECTED'});
      }
      return result;
    }catch(error){
      try{await client.query('ROLLBACK')}catch{discard=true}
      if(error?.code==='TURENTU_COMMIT_REJECTED'){discard=true;throw error;}
      if(phase==='commit'&&!isRetryableTransactionError(error)){
        discard=true;
        throw Object.assign(new Error('TRANSACTION_COMMIT_REQUIRES_RECONCILIATION'),{cause:error});
      }
      retry=!discard&&isRetryableTransactionError(error)&&attempt<maxAttempts;
      if(!retry)throw error;
    }finally{client.release(discard)}
    if(retry)await sleep(baseDelayMs*2**(attempt-1)+Math.floor(Math.random()*25));
  }
}
