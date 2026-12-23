export function resolveArQuotePolicy(commercialType,rideType){
  const policies={
    privata:{rideType:'privata',fixed:true},
    condivisa:{rideType:'condivisa',fixed:false},
    popbus:{rideType:'riempimento',fixed:true}
  };
  if(typeof commercialType!=='string'||!Object.hasOwn(policies,commercialType))throw Error('AR_UNKNOWN_QUOTE_POLICY');
  const policy=policies[commercialType];
  if(rideType!==policy.rideType)throw Error('AR_RIDE_TYPE_MISMATCH');
  return {commercialType,rideType,fixed:policy.fixed};
}
