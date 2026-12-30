
import express from 'express';
import { monitorPayments } from './richieste-monitor.service.js';
import { pool } from '../../db/db.js';
import { authMiddleware, requireRole } from '../../middleware/auth.js';

const router = express.Router();

router.use(authMiddleware, requireRole('Admin', 'admin'));

const configs = {
  private: {
    table: 'public.pending',
    fields: 'id, cliente_id, veicolo_id, origine_address, destinazione_address, start_datetime, posti_richiesti, prezzo, stato, created_at, expires_at, corsa_id, tipo_corsa, ar_group_id, ar_tratta, ar_vincolata',
    base: "LOWER(tipo_corsa) IN ('privata','privato','private')"
  },
  popbus: {
    table: 'public.richieste_pop_bus',
    fields: 'id, cliente_id, origine_address, destinazione_address, start_datetime, posti_richiesti, prezzo, stato, created_at, classe, corsa_id, evento_id, conferma_entro, ar_group_id, ar_tratta, ar_vincolata, origine_fermata_id, destinazione_fermata_id, prezzo_massimo_autorizzato',
    base: 'TRUE'
  }
};

router.get('/statistiche', async (req, res) => {
  try {
    const data = {};
    for (const [key, c] of Object.entries(configs)) {
      const result = await pool.query(
        'SELECT stato, COUNT(*)::int AS richieste, ' +
        'COALESCE(SUM(posti_richiesti),0)::int AS passeggeri ' +
        'FROM ' + c.table +
        ' WHERE ' + c.base +
        ' GROUP BY stato ORDER BY stato'
      );
      data[key] = result.rows;
    }
    res.json(data);
  } catch (err) {
    console.error('Admin richieste statistiche:', err.message);
    res.status(500).json({error:'Errore statistiche'});
  }
});

router.get('/monitoraggio-pagamenti', async (req,res) => {
  try { res.set('Cache-Control','no-store'); res.json(await monitorPayments(pool)); }
  catch(err) { console.error('Admin monitoraggio pagamenti:',err.code||err.name);res.status(503).json({error:'Monitoraggio pagamenti non disponibile'}); }
});

router.get('/:tipo', async (req, res) => {
  const tipo = req.params.tipo;

  if (!Object.hasOwn(configs, tipo)) {
    return res.status(404).json({error:'Tipo non valido'});
  }

  const c = configs[tipo];

  try {
    const params = [];
    const where = [c.base];

    if (req.query.stato) {
      params.push(String(req.query.stato));
      where.push('stato = $' + params.length);
    }

    if (req.query.q) {
      params.push('%' + String(req.query.q).slice(0,200) + '%');
      const p = '$' + params.length;
      where.push('(origine_address ILIKE ' + p +
        ' OR destinazione_address ILIKE ' + p + ')');
    }

    if (tipo === 'popbus' && req.query.classe) {
      params.push(String(req.query.classe).toUpperCase());
      where.push('classe = $' + params.length);
    }

    if (tipo === 'popbus' && req.query.eventi === '1') {
      where.push('evento_id IS NOT NULL');
    }

    if (req.query.future === '1') {
      where.push('start_datetime >= NOW()');
    }

    if (req.query.payment_ids !== undefined) {
      const ids=String(req.query.payment_ids).split(',');
      if(ids.length>500 || ids.some(id=>!/^\d{1,18}$/.test(id))) return res.status(400).json({error:'Filtro pagamenti non valido'});
      params.push(ids);
      where.push('id = ANY($'+params.length+'::bigint[])');
    }
    const clause = ' WHERE ' + where.join(' AND ');

    const page = Math.max(1,
      Math.min(100000, Math.floor(Number(req.query.page) || 1)));

    const sortable = [
      'id',
      'cliente_id',
      'origine_address',
      'destinazione_address',
      'start_datetime',
      'posti_richiesti',
      'prezzo',
      'stato',
      'ar_tratta',
      'created_at',
      ...(tipo === 'popbus' ? ['classe', 'evento_id'] : [])
    ];

    const requestedSort = String(req.query.sort || '');
    const sort = sortable.includes(requestedSort)
      ? requestedSort
      : 'created_at';

    const direction =
      String(req.query.dir).toLowerCase() === 'asc'
        ? 'ASC'
        : 'DESC';

    const orderBy =
      sort + ' ' + direction + ' NULLS LAST' +
      (sort === 'id' ? '' : ', id DESC');

    const limit = 50;
    const offset = (page - 1) * limit;

    const count = await pool.query(
      'SELECT COUNT(*)::int AS totale FROM ' +
      c.table + clause, params
    );

    const result = await pool.query(
      'SELECT ' + c.fields +
      ' FROM ' + c.table + clause +
      ' ORDER BY ' + orderBy +
      ' LIMIT $' + (params.length + 1) +
      ' OFFSET $' + (params.length + 2),
      [...params, limit, offset]
    );

    res.json({
      tipo,
      page,
      limit,
      totale: count.rows[0].totale,
      richieste: result.rows
    });

  } catch (err) {
    console.error('Admin richieste:', err.message);
    res.status(500).json({error:'Errore recupero richieste'});
  }
});

export default router;
