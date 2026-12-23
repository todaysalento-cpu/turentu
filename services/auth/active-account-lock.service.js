
/**
 * ACTIVE_ACCOUNT_FINANCIAL_LOCK_V1
 *
 * Deve essere chiamato all'interno di una
 * transazione READ COMMITTED.
 *
 * Il lock rimane attivo fino a COMMIT/ROLLBACK.
 */

export async function lockActiveAccountTx(client,userId){

  const id = Number(userId);

  if(!Number.isSafeInteger(id) || id<=0){

    throw Object.assign(
      new Error('ACCOUNT_ID_INVALID'),
      {
        code:'ACCOUNT_ID_INVALID',
        status:400
      }
    );
  }

  const isolation = await client.query(
    'SHOW transaction_isolation'
  );

  if(
    isolation.rows[0].transaction_isolation
      !== 'read committed'
  ){
    throw Object.assign(
      new Error('ACCOUNT_ISOLATION_UNSUPPORTED'),
      {
        code:'ACCOUNT_ISOLATION_UNSUPPORTED',
        status:409
      }
    );
  }

  const result = await client.query(`
    SELECT id,eliminato_il,ambiente_operativo
    FROM public.utente
    WHERE id=$1
    FOR UPDATE NOWAIT
  `,[id]);

  if(
    result.rowCount!==1 ||
    result.rows[0].eliminato_il!==null
  ){

    throw Object.assign(
      new Error('Account non disponibile'),
      {
        code:'ACCOUNT_UNAVAILABLE',
        status:409
      }
    );
  }

  return result.rows[0];
}


// COMMERCIAL_FINANCIAL_GUARD_V1

export async function lockCommercialAccountTx(
  client,userId
){
  const account=await lockActiveAccountTx(
    client,userId
  );

  if(
    !['produzione','non_classificato']
      .includes(account.ambiente_operativo)
  ){
    throw Object.assign(
      new Error(
        'Account non abilitato alle operazioni commerciali'
      ),
      {
        code:'ACCOUNT_COMMERCIAL_DISABLED',
        status:403
      }
    );
  }

  return account;
}
