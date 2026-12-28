import {
    registerApiCoverCandidates
} from './event-api-cover-registration.service.js';

import {createHash} from 'node:crypto';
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

export function candidatoImportabile(evento) {
    return [evento.titolo,evento.comune,evento.sede].every(valore=>typeof valore==='string'&&valore.trim()) &&
        /^\d{4}-\d{2}-\d{2}$/.test(evento.giorno??'') && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(evento.ora??'');
}

export function importaTaccoDiBacco(db, anteprima, opzioni) {
    return importaEventiFonte(db,anteprima,SORGENTE,opzioni);
}

export async function importaEventiFonte(db, anteprima, sorgente, {applica=false, authorize=null,onDuplicate=null}={}) {
    const riepilogo = {inseribili:0, inseriti:0, gia_importati:0, possibili_duplicati:0,
        gia_iniziati:0, categorie_aggiornate:0, da_verificare:(anteprima.schede_da_verificare??[]).length, esiti:[]};
    const client = typeof db.connect === 'function' && typeof db.release !== 'function' && typeof db.totalCount === 'number' ? await db.connect() : db;
    try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '10s'");
        if (authorize) await authorize(client);
        await client.query('LOCK TABLE public.eventi, public.eventi_sorgenti_esterne IN SHARE ROW EXCLUSIVE MODE');
        for (const candidato of anteprima.candidati) {
            const risultato = await importaCandidato(client,candidato,sorgente,{onDuplicate});
            const esito = typeof risultato === 'string' ? risultato : risultato.esito;
            riepilogo[esito]++;
            riepilogo.esiti.push({ref:candidato.ref, titolo:candidato.titolo, esito, evento_id:applica && typeof risultato === 'object' && risultato.evento_id != null ? String(risultato.evento_id) : null});
        }
        await client.query(applica ? 'COMMIT' : 'ROLLBACK');
    } catch (error) {
        await client.query('ROLLBACK').catch(()=>{});
        throw error;
    } finally {
        if (client !== db) client.release();
    }
    if (applica) {
        riepilogo.inseriti = riepilogo.inseribili;

        riepilogo.copertine_api = {
            eventi: 0,
            ricevute: 0,
            inserite: 0,
            nonAutorizzate: 0,
            nonInserite: 0,
            nonValide: 0,
            errori: 0
        };

        const candidatiPerRef = new Map(
            anteprima.candidati.map(
                candidato => [candidato.ref,candidato]
            )
        );

        for (const esito of riepilogo.esiti) {

            if (!esito.evento_id) continue;

            const candidato =
                candidatiPerRef.get(esito.ref);

            if (
                !candidato ||
                !['API','SPECIFIC'].includes(candidato.fonte_estrazione) ||
                !Array.isArray(candidato.imageCandidates) ||
                !candidato.imageCandidates.length
            ) continue;

            try {
                const risultato =
                    await registerApiCoverCandidates(db, {
                        eventoId: esito.evento_id,
                        titolo: candidato.titolo,
                        paginaUrl: candidato.url,
                        provenance: candidato.fonte_estrazione,
                        imageCandidates:
                            candidato.imageCandidates
                    });

                riepilogo.copertine_api.eventi++;

                for (const key of [
                    'ricevute',
                    'inserite',
                    'nonAutorizzate',
                    'nonInserite',
                    'nonValide'
                ]) {
                    riepilogo.copertine_api[key] +=
                        Number(risultato[key] || 0);
                }

            } catch (error) {
                riepilogo.copertine_api.errori++;

                console.warn(
                    '[EVENT API COVER REGISTRATION]',
                    'Evento:', esito.evento_id,
                    'Codice:', error.code || 'ERROR'
                );
            }
        }
    }
    return riepilogo;
}

export async function importaCandidato(db, candidato, sorgente,options={}) {
    if (!candidatoImportabile(candidato) || (sorgente===SORGENTE && candidato.esito!=='CANDIDATO')) return 'da_verificare';
    let inizio;
    try {
        inizio = candidato.inizio ?? convertiOraItaliana(candidato.giorno,candidato.ora);
    } catch {
        return 'da_verificare';
    }
    if (!Number.isFinite(Date.parse(inizio))) return 'da_verificare';
    if (Date.parse(inizio) <= Date.now()) return 'gia_iniziati';
    const categoria = candidato.categoria?.trim() || 'altro';
    const riferimento = sorgente===SORGENTE ? candidato.ref : 'sha256:'+createHash('sha256').update(candidato.ref).digest('hex');
    const {rows:[giaImportato]} = await db.query(
        'SELECT evento_id FROM public.eventi_sorgenti_esterne WHERE sorgente=$1 AND riferimento_esterno=$2',
        [sorgente,riferimento]
    );
    if (giaImportato) {
        if (categoria!=='altro') {
            const {rowCount} = await db.query(`
                UPDATE public.eventi SET categoria=$2
                WHERE id=$1 AND stato='in_attesa' AND categoria_bloccata = FALSE AND COALESCE(NULLIF(TRIM(categoria),''),'altro')='altro'
            `,[giaImportato.evento_id,categoria]);
            if (rowCount) return {esito:'categorie_aggiornate',evento_id:giaImportato.evento_id};
        }
        return {esito:'gia_importati',evento_id:giaImportato.evento_id};
    }
    const titolo = titoloEvento(candidato);
    if (!options.separate && (await duplicateMatches(db,candidato,inizio)).length) {
        if(options.onDuplicate)await options.onDuplicate(db,candidato,riferimento);
        return 'possibili_duplicati';
    }
    const {rows:[evento]} = await db.query(`
        INSERT INTO public.eventi (titolo,categoria,descrizione,data_inizio,luogo_nome,citta,stato)
        SELECT $1,$6,$2,$3::timestamptz,$4,$5,'in_attesa'
        WHERE $3::timestamptz > clock_timestamp()
        RETURNING id
    `,[titolo,candidato.url ? 'Fonte: '+candidato.url : 'Fonte: '+sorgente,inizio,candidato.sede,candidato.comune,categoria]);
    if (!evento) return 'gia_iniziati';
    await db.query(`
        INSERT INTO public.eventi_sorgenti_esterne (evento_id,sorgente,riferimento_esterno)
        VALUES ($1,$2,$3)
    `,[evento.id,sorgente,riferimento]);
    return {esito:'inseribili',evento_id:evento.id};
}

export async function duplicateMatches(db,candidato,inizio=candidato.inizio){
    const titolo=titoloEvento(candidato);
    const {rows:eventi} = await db.query(
        "SELECT id::text AS id,titolo, citta, data_inizio,luogo_nome,categoria,categoria_bloccata,stato FROM public.eventi WHERE (data_inizio AT TIME ZONE 'Europe/Rome')::date=$1::date",
        [candidato.giorno]
    );
    return eventi.filter(evento=>chiave(evento.citta??'')===chiave(candidato.comune) &&
        chiave(titoloEvento({titolo:evento.titolo??'',comune:candidato.comune}))===chiave(titolo) &&
        Math.floor(Date.parse(evento.data_inizio)/60000)===Math.floor(Date.parse(inizio)/60000));

}
