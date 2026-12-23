export function validateModelAAuthorization({proposedCents,authorizedCents,state,model}){
  if(!Number.isSafeInteger(proposedCents)||proposedCents<=0||!Number.isSafeInteger(authorizedCents)||authorizedCents<=0)throw Error('MODEL_A_INVALID_AMOUNT');
  if(model==='legacy'){
    if(state==='autorizzazione'&&proposedCents<=authorizedCents)return true;
    if(state==='pagato'&&proposedCents===authorizedCents)return true;
  }else if(model==='unified_ar'){
    if(state==='autorizzato'&&proposedCents<=authorizedCents)return true;
  }else{
    throw Error('MODEL_A_UNKNOWN_PAYMENT_MODEL');
  }
  throw Object.assign(new Error('La nuova quota non rispetta l autorizzazione finanziaria'),{code:'NCC_MODEL_A_PAYMENT_INVALID'});
}
