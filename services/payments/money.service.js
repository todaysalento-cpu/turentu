export function centsToDecimal(cents) {
  if (!Number.isSafeInteger(cents)) throw new Error('INVALID_MONEY_CENTS');
  const n=BigInt(cents);
  const a=n<0n?-n:n;
  return (n<0n?'-':'')+String(a/100n)+'.'+String(a%100n).padStart(2,'0');
}
export function decimalToCents(value) {
  if(typeof value!=='string' || !/^-?[0-9]+(?:[.][0-9]+)?$/.test(value)) throw new Error('INVALID_MONEY_DECIMAL');
  const negative=value.startsWith('-');
  const parts=(negative?value.slice(1):value).split('.');
  const fraction=parts[1]||'';
  if(/[1-9]/.test(fraction.slice(2))) throw new Error('INVALID_MONEY_PRECISION');
  let n=BigInt(parts[0])*100n+BigInt(fraction.padEnd(2,'0').slice(0,2));
  if(negative)n=-n;
  const result=Number(n);
  if(!Number.isSafeInteger(result))throw new Error('MONEY_OVERFLOW');
  return result;
}

export function parseDatabaseCents(value) {
  if(typeof value!=='string' || !/^-?[0-9]+(?:[.]0+)?$/.test(value))throw new Error('INVALID_DATABASE_CENTS');
  const n=BigInt(value.split('.')[0]);
  const result=Number(n);
  if(!Number.isSafeInteger(result))throw new Error('MONEY_OVERFLOW');
  return result;
}
