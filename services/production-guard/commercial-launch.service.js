export function launchEnabled(name){
  return process.env[name]==='true';
}

export function assertLaunchEnabled(name){
  if(!launchEnabled(name)){
    throw Object.assign(
      new Error('Servizio temporaneamente non disponibile'),
      {
        status:503,
        statusCode:503,
        code:name.replace(/_ENABLED$/,'_DISABLED')
      }
    );
  }
}

export function requireLaunch(...names){
  return (req,res,next)=>{
    res.set('Cache-Control','no-store');

    for(const name of names){
      if(!launchEnabled(name)){
        return res.status(503).json({
          success:false,
          code:name.replace(/_ENABLED$/,'_DISABLED'),
          error:'Servizio temporaneamente non disponibile'
        });
      }
    }

    return next();
  };
}
