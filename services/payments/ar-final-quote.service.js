export function validateArFinalQuote({andataAuthorizedCents,ritornoAuthorizedCents,andataFinalCents,ritornoFinalCents,andataFixed=false,ritornoFixed=false}){
  const amounts=[andataAuthorizedCents,ritornoAuthorizedCents,andataFinalCents,ritornoFinalCents];
  if(amounts.some(n=>!Number.isSafeInteger(n)||n<=0))throw Error('AR_INVALID_QUOTE_AMOUNT');
  if(typeof andataFixed!=='boolean'||typeof ritornoFixed!=='boolean')throw Error('AR_INVALID_QUOTE_POLICY');
  if(andataFinalCents>andataAuthorizedCents)throw Error('AR_ANDATA_LIMIT_EXCEEDED');
  if(ritornoFinalCents>ritornoAuthorizedCents)throw Error('AR_RITORNO_LIMIT_EXCEEDED');
  if(andataFixed&&andataFinalCents!==andataAuthorizedCents)throw Error('AR_ANDATA_FIXED_PRICE_MISMATCH');
  if(ritornoFixed&&ritornoFinalCents!==ritornoAuthorizedCents)throw Error('AR_RITORNO_FIXED_PRICE_MISMATCH');
  const authorizedCents=andataAuthorizedCents+ritornoAuthorizedCents;
  const finalCents=andataFinalCents+ritornoFinalCents;
  if(!Number.isSafeInteger(authorizedCents)||!Number.isSafeInteger(finalCents))throw Error('AR_QUOTE_OVERFLOW');
  return {authorizedCents,finalCents,releasedCents:authorizedCents-finalCents,andataFinalCents,ritornoFinalCents};
}
