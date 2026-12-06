import {convertiOraItaliana} from './event-datetime.service.js';

const SORGENTE = 'tacco-di-bacco';

function titoloEvento({titolo, comune}) {
    const separatore = titolo.indexOf(' | ');
    if (separatore < 0 || chiave(titolo.slice(0,separatore)) !== chiave(comune)) return titolo;
    return titolo.slice(separatore+3).trim() || titolo;
}

function chiave(testo) {
    return testo.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}

export async function importaTaccoDiBacco(db, anteprima, {applica=false}={}) {
    const riepilogo = {inseribili:0, inseriti:0, gia_importati:0, possibili_duplicati:0,
        gia_iniziati:0, categorie_aggiornate:0, da_verificare:anteprima.schede_da_verificare.length, esiti:[]};
    await db.query('BEGIN');
    try {
        await db.query("SET LOCAL lock_timeout = '10s'");
        await db.query('LOCK TABLE public.eventi, public.eventi_sorgenti_esterne IN SHARE ROW EXCLUSIVE MODE');
        for (const candidato of anteprima.candidati) {
            const esito = await importaCandidato(db,candidato);
            riepilogo[esito]++;
            riepilogo.esiti.push({ref:candidato.ref, titolo:candidato.titolo, esito});
        }
        await db.query(applica ? 'COMMIT' : 'ROLLBACK');
    } catch (error) {
        await db.query('ROLLBACK').catch(()=>{});
        throw error;
    }
    if (applica) riepilogo.inseriti = riepilogo.inseribili;
    return riepilogo;
}

async function importaCandidato(db, candidato) {
    if (candidato.esito !== 'CANDIDATO') return 'da_verificare';
    let inizio;
    try {
        inizio = convertiOraItaliana(candidato.giorno,candidato.ora);
    } catch {
        return 'da_verificare';
    }
    if (Date.parse(inizio) <= Date.now()) return 'gia_iniziati';
    const categoria = candidato.categoria ?? 'altro';
    const {rows:[giaImportato]} = await db.query(
        'SELECT evento_id FROM public.eventi_sorgenti_esterne WHERE sorgente=$1 AND riferimento_esterno=$2',
        [SORGENTE,candidato.ref]
    );
    if (giaImportato) {
        if (categoria!=='altro') {
            const {rowCount} = await db.query(`
                UPDATE public.eventi SET categoria=$2
                WHERE id=$1 AND stato='in_attesa' AND COALESCE(NULLIF(TRIM(categoria),''),'altro')='altro'
            `,[giaImportato.evento_id,categoria]);
            if (rowCount) return 'categorie_aggiornate';
        }
        return 'gia_importati';
    }
    const titolo = titoloEvento(candidato);
    const {rows:eventi} = await db.query(
        "SELECT titolo, citta FROM public.eventi WHERE (data_inizio AT TIME ZONE 'Europe/Rome')::date=$1::date",
        [candidato.giorno]
    );
    if (eventi.some(evento=>chiave(evento.citta??'')===chiave(candidato.comune) &&
        chiave(titoloEvento({titolo:evento.titolo??'',comune:candidato.comune}))===chiave(titolo))) {
        return 'possibili_duplicati';
    }
    const {rows:[evento]} = await db.query(`
        INSERT INTO public.eventi (titolo,categoria,descrizione,data_inizio,luogo_nome,citta,stato)
        SELECT $1,$6,$2,$3::timestamptz,$4,$5,'in_attesa'
        WHERE $3::timestamptz > clock_timestamp()
        RETURNING id
    `,[titolo,'Fonte: '+candidato.url,inizio,candidato.sede,candidato.comune,categoria]);
    if (!evento) return 'gia_iniziati';
    await db.query(`
        INSERT INTO public.eventi_sorgenti_esterne (evento_id,sorgente,riferimento_esterno)
        VALUES ($1,$2,$3)
    `,[evento.id,SORGENTE,candidato.ref]);
    return 'inseribili';
}
