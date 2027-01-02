const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {PGlite}=require(process.env.PGLITE_PATH||'@electric-sql/pglite');
const migration=fs.readFileSync(path.join(__dirname,'../migrations/144_admin_operational_notifications.sql'),'utf8');
test('outbox: solo eventi nuovi, rollback, deduplica documenti, nessuna PII',async()=>{
  const db=new PGlite();
  try {
    await db.exec(`CREATE TABLE utente(id int primary key,tipo text,email text,password text);
      CREATE TABLE pending(id int primary key,tipo_corsa text,posti_richiesti int);
      CREATE TABLE richieste_pop_bus(id int primary key,posti_richiesti int);
      CREATE TABLE veicolo(id int primary key,driver_id int);
      CREATE TABLE documenti_autista(autista_id int,tipo text,url text,stato text,primary key(autista_id,tipo));
      INSERT INTO utente VALUES(10,'cliente','old@test.example','secret');`);
    await db.exec(migration);
    await db.exec(fs.readFileSync(path.join(__dirname,'../migrations/145_api_guard_notifications.sql'),'utf8'));
    assert.equal((await db.query('SELECT count(*)::int AS n FROM admin_operational_events')).rows[0].n,0);
    await db.exec(`INSERT INTO utente VALUES(11,'cliente','private@test.example','secret'),(12,'autista','private@test.example','secret'),(13,'admin','admin@test.example','secret');
      INSERT INTO pending VALUES(1,'privata',2),(2,'condivisa',1),(3,'ignota',1);
      INSERT INTO richieste_pop_bus VALUES(1,3);
      INSERT INTO veicolo VALUES(1,12);
      INSERT INTO documenti_autista VALUES(12,'licenza','https://private.example/a','pending');
      UPDATE documenti_autista SET stato='approved'; UPDATE documenti_autista SET stato='pending';
      UPDATE documenti_autista SET url='https://private.example/b';`);
    await db.exec("BEGIN; INSERT INTO utente VALUES(14,'cliente','rollback@test.example','secret'); ROLLBACK;");
    const {rows}=await db.query('SELECT kind,entity_id,message FROM admin_operational_events ORDER BY id');
    assert.deepEqual(rows.map(x=>x.kind),['customer','driver','private','shared','popbus','vehicle','document','document']);
    assert.ok(!JSON.stringify(rows).includes('private.example'));
    assert.ok(!JSON.stringify(rows).includes('@'));
    assert.ok(!JSON.stringify(rows).includes('secret'));
  } finally {await db.close();}
});

test('worker: fan-out admin, preferenze, destinatari, retry e idempotenza',async()=>{
  // Substitute only production adapters; execute the exact worker functions and SQL in isolated PostgreSQL.
  const tokenService=fs.readFileSync(path.join(__dirname,'../services/notifications/push-token.service.js'),'utf8').replace(/^import .*;\r?\n/gm,'');
  const service=tokenService+'\n'+fs.readFileSync(path.join(__dirname,'../services/notifications/admin-operational.service.js'),'utf8').replace(/^import .*;\r?\n/gm,'');
  const {dispatchEvents,deliverJobs,operationalNotificationConfig}=await import('data:text/javascript;base64,'+Buffer.from(service).toString('base64'));
  assert.equal(operationalNotificationConfig({}),null);
  assert.equal(operationalNotificationConfig({ADMIN_OPERATIONAL_NOTIFICATION_ADMIN_IDS:'1,invalid',ADMIN_OPERATIONAL_NOTIFICATIONS_MODE:'test'}),null);
  assert.deepEqual(operationalNotificationConfig({ADMIN_OPERATIONAL_NOTIFICATION_ADMIN_IDS:'1,1',ADMIN_OPERATIONAL_NOTIFICATIONS_MODE:'test'}),{ids:[1],testOnly:true});
  const db=new PGlite();
  try {
    await db.exec(`CREATE TABLE utente(id int primary key,tipo text,email text,eliminato_il timestamptz);
      CREATE TABLE pending(id int primary key,tipo_corsa text,posti_richiesti int);
      CREATE TABLE richieste_pop_bus(id int primary key,posti_richiesti int);
      CREATE TABLE veicolo(id int primary key,driver_id int);
      CREATE TABLE documenti_autista(autista_id int,tipo text,url text,stato text);
      CREATE TABLE notifications(id int generated always as identity primary key,user_id int,type text,message text,seen boolean,created_at timestamptz);
      CREATE TABLE utente_push_tokens(
        id int generated always as identity primary key,
        user_id int,
        push_token text,
        device_type text,
        created_at timestamptz default now(),
        UNIQUE(user_id,push_token)
      );

      CREATE TABLE notification_invalid_tokens(
        token_hash text primary key,
        invalidated_at timestamptz default now()
      );
      INSERT INTO utente VALUES(1,'Admin','a@example.test',null),(2,'admin','b@example.test',null),(3,'cliente','c@example.test',null),(4,'admin','removed@example.test',now());
      INSERT INTO utente_push_tokens(user_id,push_token)
   VALUES(1,'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
         (2,'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'),
         (3,'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');`);
    await db.exec(migration);
    await db.exec(fs.readFileSync(path.join(__dirname,'../migrations/145_api_guard_notifications.sql'),'utf8'));
    await db.exec("INSERT INTO admin_operational_preferences VALUES(2,'popbus',false,false); INSERT INTO richieste_pop_bus VALUES(42,2)");
    const adapter={query:async(...a)=>{const r=await db.query(...a);return {...r,rowCount:r.rows.length};},connect:async()=>({...adapter,release(){}})};
    const sockets=[], emails=[], pushes=[];
    const scope={ids:[1,2],testOnly:false};
    await dispatchEvents(adapter,async n=>sockets.push(n),scope); await dispatchEvents(adapter,async n=>sockets.push(n),scope);
    assert.deepEqual(sockets.map(n=>n.userId).sort(),[1,2]);
    const senders={scope,mailReady:()=>true,mail:async(...a)=>{emails.push(a);throw Object.assign(Error('test retry'),{code:'TEMP'});},push:async(...a)=>{pushes.push(a);return {success:true};}};
    await deliverJobs(adapter,senders);
    assert.equal(emails.length,1);assert.equal(emails[0][0],'a@example.test');assert.equal(pushes.length,1);assert.equal(pushes[0][0],'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    let rows=(await db.query('SELECT channel,status,attempts FROM admin_operational_deliveries ORDER BY channel')).rows;
    assert.deepEqual(rows,[{channel:'email',status:'pending',attempts:1},{channel:'push',status:'sent',attempts:1}]);
    await db.exec("UPDATE admin_operational_deliveries SET next_attempt=now() WHERE channel='email'");
    senders.mail=async(...a)=>emails.push(a);await deliverJobs(adapter,senders);await deliverJobs(adapter,senders);
    rows=(await db.query('SELECT channel,status,attempts FROM admin_operational_deliveries ORDER BY channel')).rows;
    assert.deepEqual(rows,[{channel:'email',status:'sent',attempts:2},{channel:'push',status:'sent',attempts:1}]);
    assert.equal(emails.length,2);assert.equal(pushes.length,1);
    // Test mode must not consume real operational events or notify another admin.
    await db.exec("INSERT INTO richieste_pop_bus VALUES(43,2); INSERT INTO admin_operational_events(event_key,kind,entity_id,message) VALUES('test:smoke','popbus','test','TEST')");
    const testScope={ids:[1],testOnly:true};
    const prior=sockets.length;
    await dispatchEvents(adapter,async n=>sockets.push(n),testScope);
    assert.deepEqual(sockets.slice(prior).map(n=>n.userId),[1]);
    assert.equal((await db.query("SELECT dispatched_at IS NULL AS queued FROM admin_operational_events WHERE event_key='popbus:43'")).rows[0].queued,true);
    await deliverJobs(adapter,{...senders,scope:testScope});
    assert.equal(emails.length,3);assert.equal(pushes.length,2);
    assert.ok(emails.every(x=>x[0]==='a@example.test'));
  }finally{await db.close();}
});
