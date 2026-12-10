export function lineMoney(price, milli, vat) {
 if (![price,milli,vat].every(Number.isSafeInteger)||price<0||milli<=0||vat<0||vat>10000) throw new RangeError('Importi non validi');
 const gross=(BigInt(price)*BigInt(milli)+500n)/1000n;
 const divisor=10000n+BigInt(vat);
 const tax=(gross*BigInt(vat)+divisor/2n)/divisor;
 return {gross,tax};
}
export const validQuantity=(milli,unit,min)=>Number.isSafeInteger(milli)&&milli>0&&milli>=min&&(!['pz','conf'].includes(unit)||milli%1000===0);
