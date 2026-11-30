const formatoGiorno = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Rome'});
export const giornoItaliano = data => formatoGiorno.format(data);

export function giornoValido(anno,mese,giorno) {
    const iso = [anno,String(mese).padStart(2,'0'),String(giorno).padStart(2,'0')].join('-');
    const data = new Date(iso);
    return Number.isFinite(data.getTime()) && data.toISOString().slice(0,10)===iso ? iso : null;
}

export async function leggiFonte(url, fetchFonte = fetch) {
    const risposta = await fetchFonte(url,{signal:AbortSignal.timeout(25000)});
    if(!risposta.ok) throw new Error(`FONTE_HTTP_${risposta.status}`);
    return risposta.text();
}

export function riepilogaAnteprima(sorgente, candidati, limite, statistiche) {
    if(!Number.isInteger(limite)||limite<1||limite>1000) throw new Error('LIMITE_FONTE_NON_VALIDO');
    candidati.sort((a,b)=>a.giorno.localeCompare(b.giorno)||(a.ora??'99:99').localeCompare(b.ora??'99:99')||a.ref.localeCompare(b.ref));
    return {sorgente,mode:'--dry-run',...statistiche,totale_candidati:candidati.length,candidati:candidati.slice(0,limite)};
}

export function daVerificare({comune,ora,sede}) {
    return [!comune&&'comune',!ora&&'orario',!sede&&'sede'].filter(Boolean);
}
