import { registerPushToken } from '../services/notifications/push-token.service.js';

import {
  removeAccountTx
} from '../services/auth/account-lifecycle.service.js';

import {
  disconnectAccountSockets
} from '../socket.js';

import {
  processAccountRemovals
} from '../services/auth/account-removals.service.js';

import { accountExists } from '../middleware/account-exists.js';
// ======================= routes/auth.routes.js =======================
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { pool } from '../db/db.js';
import nodemailer from 'nodemailer';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import twilio from 'twilio';
import appleSignin from 'apple-signin-auth';
import { statoVerificaEmail, richiediVerificaEmail, confermaVerificaEmail } from '../services/conducenti/verifica-email.service.js';

const router = express.Router();
import { JWT_SECRET } from '../config/security.js';
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const twilioClient = twilio(process.env.TWILIO_SID, process.env.TWILIO_AUTH_TOKEN);

// -------------------- Nodemailer --------------------
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: process.env.SMTP_PORT,
  secure: process.env.SMTP_SECURE === 'true',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// ===================== MIDDLEWARE AUTH =====================
const authenticate = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : req.cookies?.token;

  if (!token) {
    console.warn('⚠️ [AUTH MIDDLEWARE] Token mancante nella richiesta');
    return res.status(401).json({ message: 'Non autenticato' });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (!(await accountExists(payload.id))) {
      return res.status(401).json({ message: 'Account non disponibile' });
    }
    req.user = payload;
    next();
  } catch (err) {
    console.error('❌ [AUTH MIDDLEWARE] Errore verifica JWT:', err.message);
    return res.status(401).json({ message: 'Token non valido o scaduto' });
  }
};

// ===================== COOKIE CONFIG =====================
const cookieOptions = {
  httpOnly: true,
  sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
  secure: process.env.NODE_ENV === 'production',
  path: '/',
  maxAge: 7 * 24 * 60 * 60 * 1000,
};

// ===================== /me =====================
router.get('/me', authenticate, (req, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : req.cookies?.token;
  res.json({ ...req.user, token });
});

// ===================== ELIMINAZIONE ACCOUNT =====================

// ACCOUNT_LIFECYCLE_V1

router.delete('/me/delete',authenticate,async(req,res)=>{

  res.set('Cache-Control','no-store');

  let client;
  let committed=false;
  let commitStarted=false;
  let discard=false;
  let target;

  try{

    const userId=Number(req.user.id);

    client=await pool.connect();

    await client.query(
      'BEGIN ISOLATION LEVEL READ COMMITTED'
    );

    await client.query(
      "SET LOCAL lock_timeout='3s'"
    );

    await client.query(
      "SET LOCAL statement_timeout='15s'"
    );

    target=(await client.query(`
      SELECT id,lower(btrim(tipo)) AS role,
             eliminato_il
      FROM utente
      WHERE id=$1
      FOR UPDATE NOWAIT
    `,[userId])).rows[0];

    if(!target || target.eliminato_il){

      await client.query('ROLLBACK');

      return res.status(401).json({
        message:'Account non disponibile'
      });
    }

    if(!['cliente','autista'].includes(target.role)){

      await client.query('ROLLBACK');

      return res.status(403).json({
        message:'Operazione non consentita'
      });
    }

    const result =
      await removeAccountTx(client,userId);

    if(!result.success){

      await client.query('ROLLBACK');

      return res.status(409).json({
        success:false,
        code:'ACCOUNT_REMOVAL_BLOCKED',
        message:'Prima di completare la cancellazione occorre risolvere gli impegni finanziari o operativi.',
        blockers:result.blockers,
        wallet:result.financial.wallet,
        supportRequired:true
      });
    }

    commitStarted=true;

    const commit=await client.query('COMMIT');

    if(commit.command!=='COMMIT'){
      throw new Error('ACCOUNT_COMMIT_UNCERTAIN');
    }

    committed=true;

  }catch(error){

    if(client && !committed){

      try{
        await client.query('ROLLBACK');
      }catch{
        discard=true;
      }
    }

    console.error(
      '[ACCOUNT REMOVAL]',
      error.code ?? error.name
    );

    if(commitStarted){

      return res.status(503).json({
        success:false,
        code:'ACCOUNT_REMOVAL_REQUIRES_VERIFICATION',
        message:'Esito da verificare. Contatta il supporto.'
      });
    }

    if(['55P03','40P01','40001'].includes(error.code)){

      return res.status(409).json({
        success:false,
        code:'ACCOUNT_REMOVAL_RETRY',
        message:'Account temporaneamente in uso. Riprova.'
      });
    }

    return res.status(500).json({
      success:false,
      message:'Impossibile completare la richiesta.'
    });

  }finally{

    client?.release(discard);
  }

  try{

    disconnectAccountSockets(
      target.id,
      target.role
    );

  }catch(error){

    console.error(
      '[ACCOUNT SOCKET DISCONNECT]',
      error.name
    );
  }

  void processAccountRemovals().catch(error=>
    console.error(
      '[ACCOUNT RESOURCE CLEANUP]',
      error.name
    )
  );

  const {maxAge,...clearOptions}=cookieOptions;

  res.clearCookie('token',clearOptions);

  return res.json({
    success:true,
    eliminato:true,
    anonimizzato:true,
    message:'Account eliminato con successo'
  });
});

// ===================== VERIFICA EMAIL NCC =====================
// Non modifica il login o la registrazione ordinaria.
const gestisciVerificaEmail = (fn) => async (req, res) => {
  try { res.json({ ok: true, data: await fn(req) }); }
  catch (error) {
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600
      ? error.status : 500;
    if (status === 500) console.error('[verifica-email]', error);
    res.status(status).json({ ok: false, error: status === 500 ? 'Errore interno' : error.message });
  }
};
router.get('/me/verifica-email', authenticate, gestisciVerificaEmail(req =>
  statoVerificaEmail(pool, req.user.id)));
router.post('/me/verifica-email/richiedi', authenticate, gestisciVerificaEmail(req =>
  richiediVerificaEmail(pool, req.user.id)));
router.post('/me/verifica-email/conferma', authenticate, gestisciVerificaEmail(req =>
  confermaVerificaEmail(pool, { utenteId: req.user.id, token: req.body?.token })));

// ===================== LOGIN =====================
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ message: 'Email e password richieste' });

  try {
    const result = await pool.query('SELECT id, email, password, tipo, nome, modalita_operativa FROM utente WHERE eliminato_il IS NULL AND email=$1', [email]);
    const user = result.rows[0];
    if (!user) return res.status(401).json({ message: 'Utente non trovato' });

    const match = await bcrypt.compare(password, user.password);
    if (!match) return res.status(401).json({ message: 'Password errata' });

    const payload = { id: user.id, role: user.tipo, email: user.email, nome: user.nome };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });

    res.cookie('token', token, cookieOptions);
    console.log(`✅ [POST /login] Login riuscito per: ${email}`);
    res.json({ ...payload, modalita_operativa: user.modalita_operativa, token });
  } catch (err) {
    console.error('❌ [POST /login] Errore server:', err);
    res.status(500).json({ message: 'Errore server' });
  }
});

// ===================== LOGOUT =====================
router.post('/logout', (req, res) => {
  res.clearCookie('token', { ...cookieOptions, maxAge: 0 });
  res.json({ message: 'Logout eseguito' });
});

// ===================== REGISTER =====================
router.post('/register', async (req, res) => {
  const { nome, email, password, tipo, modalita_operativa } = req.body;
  if (!nome || !email || !password) return res.status(400).json({ message: 'Nome, email e password richiesti' });

  // La registrazione pubblica può creare solo clienti e autisti.
  // I privilegi amministrativi devono essere assegnati separatamente.
  const tipoConsentito = tipo == null ? 'cliente' : tipo;
  if (!['cliente', 'autista'].includes(tipoConsentito)) {
    return res.status(403).json({ message: 'Ruolo non consentito per la registrazione pubblica' });
  }

  const modalitaConsentita = modalita_operativa == null ? null : modalita_operativa;
  if (modalitaConsentita !== null && (tipoConsentito !== "autista" || !["singolo", "flotta"].includes(modalitaConsentita))) {
    return res.status(400).json({ message: "Modalita operativa non valida" });
  }

  const client = await pool.connect();
  try {
    const exists = await client.query('SELECT id FROM utente WHERE eliminato_il IS NULL AND email=$1', [email]);
    if (exists.rows.length) return res.status(409).json({ message: 'Email già registrata' });

    const hashed = await bcrypt.hash(password, 10);
    const insert = await client.query(
      `INSERT INTO utente (nome, email, password, tipo, modalita_operativa) VALUES ($1, $2, $3, $4, $5) RETURNING id, tipo, email, nome, modalita_operativa`,
      [nome, email, hashed, tipoConsentito, modalitaConsentita]
    );

    const user = insert.rows[0];
    const token = jwt.sign({ id: user.id, role: user.tipo, email: user.email, nome: user.nome }, JWT_SECRET, { expiresIn: '7d' });

    res.cookie('token', token, cookieOptions);
    console.log(`✅ [POST /register] Registrazione completata per: ${email}`);
    res.json({ ...user, token });
  } catch (err) {
    console.error('❌ [POST /register] Errore:', err);
    res.status(500).json({ message: 'Errore server' });
  } finally {
    client.release();
  }
});

// ===================== LOGIN GOOGLE =====================
router.post('/google', async (req, res) => {
  const { token } = req.body ?? {};
  const audience = process.env.GOOGLE_CLIENT_ID?.trim();
  if (typeof token !== 'string' || !token) return res.status(400).json({ message: 'Token Google richiesto' });

  if (!audience) {
    console.error('[GOOGLE LOGIN] GOOGLE_CLIENT_ID is missing');
    return res.status(503).json({ message: 'Accesso Google temporaneamente non disponibile' });
  }
  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: token, audience });
    payload = ticket.getPayload();
  } catch {
    return res.status(401).json({ message: 'Sessione Google non verificata. Riprova ad accedere.' });
  }
  if (payload?.email_verified !== true || typeof payload.email !== 'string' || !payload.email.trim()) {
    return res.status(401).json({ message: 'Verifica il tuo indirizzo email su Google e riprova.' });
  }
  let client;
  try {
    client = await pool.connect();
    const email = payload.email;
    const nome = payload.name || email.split("@")[0];

    let userRes = await client.query('SELECT id, tipo, email, nome FROM utente WHERE eliminato_il IS NULL AND email=$1', [email]);
    let user;

    if (userRes.rows.length) {
      user = userRes.rows[0];
    } else {
      const hashed = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10);
      const insert = await client.query(
        `INSERT INTO utente (nome, email, password, tipo) VALUES ($1, $2, $3, $4) RETURNING id, tipo, email, nome`,
        [nome, email, hashed, 'cliente']
      );
      user = insert.rows[0];
    }

    const jwtToken = jwt.sign({ id: user.id, role: user.tipo, email: user.email, nome: user.nome }, JWT_SECRET, { expiresIn: '7d' });
    res.cookie('token', jwtToken, cookieOptions);
    res.json({ ...user, token: jwtToken });
  } catch (err) {
    console.error('❌ [POST /google] Errore login Google:', err.message);
    res.status(500).json({ message: 'Login Google fallito' });
  } finally {
    client?.release();
  }
});

// ===================== LOGIN APPLE (CORRETTO) =====================
router.post('/apple', async (req, res) => {
  const { identityToken, fullName } = req.body;
  
  console.log('🍎 [POST /apple] Richiesta ricevuta.');
  console.log('🍎 [POST /apple] APPLE_CLIENT_ID configurato:', process.env.APPLE_CLIENT_ID || 'NON IMPOSTATO');
  console.log('🍎 [POST /apple] identityToken presente:', identityToken ? `Sì (lunghezza: ${identityToken.length})` : 'NO');
  console.log('🍎 [POST /apple] fullName ricevuto:', JSON.stringify(fullName));

  if (!identityToken) {
    console.warn('⚠️ [POST /apple] identityToken mancante nel payload');
    return res.status(400).json({ message: 'Token Apple richiesto' });
  }

  const client = await pool.connect();
  try {
    console.log('🍎 [POST /apple] Avvio verifica crittografica identityToken con Apple...');
    
    // Verifica il token nativo di Apple
    const appleData = await appleSignin.verifyIdToken(identityToken, {
      audience: process.env.APPLE_CLIENT_ID, // Bundle ID dell'app iOS
      ignoreExpiration: false,
    });

    const appleId = appleData.sub;
    const email = appleData.email || `${appleId}@privaterelay.appleid.com`;
    console.log(`✅ [POST /apple] Token verificato con successo! Apple ID (sub): ${appleId}, Email decodificata: ${email}`);

    // Gestione sicura del parametro email con cast esplicito ::text per evitare l'errore sul tipo in PG
    const lookupEmail = email || null;
    let userRes = await client.query(
      'SELECT id, tipo, email, nome, apple_id FROM utente WHERE eliminato_il IS NULL AND (apple_id = $1 OR ($2::text IS NOT NULL AND email = $2::text))',
      [appleId, lookupEmail]
    );
    let user;

    if (userRes.rows.length > 0) {
      user = userRes.rows[0];
      console.log(`ℹ️ [POST /apple] Utente già esistente nel DB con ID: ${user.id}`);
      
      if (!user.apple_id) {
        console.log(`ℹ️ [POST /apple] Associazione apple_id mancante per l'utente ${user.id}. Eseguo update...`);
        await client.query('UPDATE utente SET apple_id=$1 WHERE id=$2', [appleId, user.id]);
      }
      
      // Ricarichiamo i dati freschi dell'utente
      const refreshed = await client.query('SELECT id, tipo, email, nome FROM utente WHERE id=$1', [user.id]);
      user = refreshed.rows[0];
    } else {
      console.log('ℹ️ [POST /apple] Utente non trovato nel DB. Creo un nuovo record...');
      let nome = 'Utente Apple';
      if (fullName) {
        if (typeof fullName === 'object') {
          nome = `${fullName.givenName || ''} ${fullName.familyName || ''}`.trim() || 'Utente Apple';
        } else if (typeof fullName === 'string') {
          nome = fullName.trim() || 'Utente Apple';
        }
      }

      const hashed = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10);
      const insert = await client.query(
        `INSERT INTO utente (nome, email, apple_id, password, tipo) VALUES ($1, $2, $3, $4, $5) RETURNING id, tipo, email, nome`,
        [nome, email, appleId, hashed, 'cliente']
      );
      user = insert.rows[0];
      console.log(`👤 [POST /apple] Creato nuovo utente Apple con ID DB: ${user.id}`);
    }

    const jwtToken = jwt.sign({ id: user.id, role: user.tipo, email: user.email, nome: user.nome }, JWT_SECRET, { expiresIn: '7d' });
    res.cookie('token', jwtToken, cookieOptions);
    
    console.log(`🚀 [POST /apple] Autenticazione completata con successo per utente ID: ${user.id}. Invio risposta JSON.`);
    res.json({ ...user, token: jwtToken });
  } catch (err) {
    console.error('❌ [POST /apple] ERRORE CRITICO durante la verifica o la gestione DB di Apple:', err.message);
    console.error('❌ [POST /apple] Stack trace errore:', err.stack);
    res.status(500).json({ message: 'Login Apple fallito', details: err.message });
  } finally {
    client.release();
  }
});

// ===================== SAVE PUSH TOKEN =====================

router.post('/me/push-token', authenticate, async (req, res) => {
  const { push_token, device_type } = req.body;

  if (!push_token) {
    return res.status(400).json({
      message: 'push_token richiesto'
    });
  }

  try {
    const result = await registerPushToken(
      req.user.id, push_token, device_type
    );

    if (result.rotationRequired) {
      return res.status(409).json({
        success: false,
        rotationRequired: true,
        code: 'TOKEN_ROTATION_REQUIRED',
        message: 'Generare un nuovo token Firebase'
      });
    }

    if (result.conflict) {
      return res.status(409).json({
        message: 'Token associato a un altro account'
      });
    }

    res.json({
      message: result.ignored
        ? 'Token non FCM ignorato'
        : 'Token push salvato',
      ...result
    });
  } catch (err) {
    console.error('[PUSH TOKEN]', err.code || err.name);
    res.status(500).json({ message: 'Errore server' });
  }
});


export { router };
