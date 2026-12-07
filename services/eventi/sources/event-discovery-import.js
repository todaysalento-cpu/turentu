import {createHash} from 'node:crypto';
import {convertiOraItaliana} from '../event-datetime.service.js';

const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone:'Europe/Rome', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', hourCycle:'h23'
});

export function preparaEventoDiscovery(evento, now=Date.now()) {
    const mancanti = [];
    if (!evento.comune.trim()) mancanti.push('comune');
    if (!evento.sede.trim()) mancanti.push('sede');
    let giorno, ora, inizio;
    const match = evento.data.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/u);
    if (match) {
        try {
            if (/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(evento.data)) {
                const istante = new Date(evento.data);
                const parti = Object.fromEntries(formatter.formatToParts(istante).map(part => [part.type,part.value]));
                giorno = [parti.year,parti.month,parti.day].join('-');
                ora = parti.hour+':'+parti.minute;
                inizio = istante.toISOString();
            } else {
                [,giorno,ora] = match;
                inizio = convertiOraItaliana(giorno,ora);
            }
        } catch { /* L'orario mancante o ambiguo richiede verifica. */ }
    }
    if (!inizio) mancanti.push('orario');
    else if (Date.parse(inizio)<=now) mancanti.push('evento già iniziato');
    if (mancanti.length) return {mancanti,giorno,ora,inizio};

    const normalizza = valore => valore.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu,' ').trim();
    const ref = createHash('sha256').update(JSON.stringify([
        new URL(evento.url).hostname, normalizza(evento.titolo), normalizza(evento.comune), inizio
    ])).digest('hex');
    return {mancanti,candidato:{
        ref,titolo:evento.titolo,comune:evento.comune,sede:evento.sede,url:evento.url,giorno,ora,inizio,categoria:typeof evento.categoria===String.fromCharCode(115,116,114,105,110,103)?evento.categoria.trim():null
    }};
}
