import { readFile } from 'node:fs/promises';

const path = new URL('../../data/stop-network/poli-pubblici-search.json', import.meta.url);
const labels = {
    stazione_ferroviaria: 'Stazione ferroviaria',
    aeroporto: 'Aeroporto',
    terminal_aeroportuale: 'Terminal aeroportuale',
    terminal_traghetti: 'Terminal traghetti',
    autostazione: 'Autostazione',
    ospedale: 'Ospedale',
    stadio: 'Stadio',
    interesse_pubblico: 'Luogo di interesse pubblico'
};
const keywords = {
    stazione_ferroviaria: 'treno ferrovia fs',
    aeroporto: 'airport voli aerostazione',
    terminal_aeroportuale: 'aeroporto airport voli aerostazione',
    terminal_traghetti: 'porto traghetto imbarco',
    autostazione: 'autobus bus pullman',
    ospedale: 'sanita pronto soccorso',
    stadio: 'calcio impianto sportivo',
    interesse_pubblico: 'museo universita comune'
};
const norm = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
let cached;

async function catalog() {
    cached ??= readFile(path,'utf8').then(raw => {
        const { places } = JSON.parse(raw);
        const rows = places.filter(p => labels[p.kind] && p.name &&
            !(p.kind === 'aeroporto' && /\bmilitar\w*/i.test(p.name)) &&
            /^turentu_[nw]\d+$/.test(p.id) && Number.isFinite(p.lat) && Number.isFinite(p.lng) &&
            Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180).map(p => {
            const name = norm(p.name);
            const key = norm([p.name,p.comune,labels[p.kind],keywords[p.kind]].join(' '));
            return { ...p, nameKey:name, communeKey:norm(p.comune), terms:key.split(' ') };
        });
        return { rows, byId: new Map(rows.map(row=>[row.id,row])) };
    }).catch(error => {
        cached = undefined;
        throw error;
    });
    return cached;
}

export async function suggerimentiPoli(testo) {
    const q=norm(testo);
    if(q.length<2) return [];
    const words=q.split(' ');
    const generic = new Set(['stazione','ferroviaria','ospedale','aeroporto','terminal',
        'aeroportuale','stadio','autostazione','traghetti','porto','museo','universita']);
    const locality = words.filter(word => !generic.has(word)).join(' ');
    const rank = p => {
        const name = p.nameKey===q ? 30 : p.nameKey.startsWith(q) ? 20 : p.nameKey.includes(q) ? 10 : 0;
        const city = locality && p.communeKey===locality ? 40 : 0;
        return name + city + (p.kind === 'terminal_aeroportuale' && words.includes('aeroporto') ? 5 : 0);
    };
    const {rows}=await catalog();
    return rows.filter(p=>words.every(word=>p.terms.some(t=>t.startsWith(word))))
        .sort((a,b)=>rank(b)-rank(a)||a.name.localeCompare(b.name,'it')||a.id.localeCompare(b.id))
        .slice(0,4).map(p=>({
            place_id:p.id,
            description:[p.name,p.comune,labels[p.kind],'© OpenStreetMap'].filter(Boolean).join(' · '),
            lat:p.lat,lng:p.lng
        }));
}

export async function coordinatePolo(id) {
    const {byId}=await catalog();
    const p=byId.get(id);
    return p?{lat:p.lat,lng:p.lng}:null;
}


// Nearby lookup uses only the existing independent OSM catalog, never Google.
export function selectStrategicPoli(rows,center,radius=20000) {
    if(!Number.isFinite(center?.lat)||!Number.isFinite(center?.lng)||Math.abs(center.lat)>90||Math.abs(center.lng)>180||(center.lat===0&&center.lng===0))return [];
    if(![1000,20000].includes(radius))return [];
    const r=Math.PI/180;
    const kinds=new Set(['stazione_ferroviaria','aeroporto','terminal_aeroportuale','autostazione','ospedale']);
    const seen=new Set(), candidates=[];
    for(const p of rows){
        if(!kinds.has(p.kind)&&!(p.kind==='interesse_pubblico'&&/universit|politecnic/i.test(p.nameKey??norm(p.name))))continue;
        if(!/^turentu_[nw]\d+$/.test(p.id)||!p.name||!Number.isFinite(p.lat)||!Number.isFinite(p.lng)||Math.abs(p.lat)>90||Math.abs(p.lng)>180||(p.lat===0&&p.lng===0))continue;
        if(p.kind==='aeroporto'&&/\bmilitar\w*/i.test(p.name))continue;
        const h=Math.sin((p.lat-center.lat)*r/2)**2+Math.cos(center.lat*r)*Math.cos(p.lat*r)*Math.sin((p.lng-center.lng)*r/2)**2;
        const meters=6371000*2*Math.asin(Math.sqrt(Math.max(0,Math.min(1,h))));
        if(meters>radius||seen.has(p.id))continue;
        seen.add(p.id);
        candidates.push({meters,place_id:p.id,description:[p.name,p.comune,labels[p.kind],'© OpenStreetMap'].filter(Boolean).join(' · '),name:p.name,address:p.comune??'',lat:p.lat,lng:p.lng});
    }
    return candidates.sort((a,b)=>a.meters-b.meters||a.place_id.localeCompare(b.place_id)).slice(0,12).map(({meters,...row})=>row);
}
export async function poliStrategiciVicini(center,radius=20000) {
    const {rows}=await catalog();
    return selectStrategicPoli(rows,center,radius);
}
