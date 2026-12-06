import { load } from 'cheerio';
import { createEventImageNetwork } from '../event-image-network.service.js';

const detailPath = /\/(?:event[io]?|events|appuntamenti|concert[io]|spettacol[io]|sagr[ae])\/[^/]+/iu;

const normalize = text => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function publicUrl(value, base) {
    if (typeof value !== 'string' || !value.trim() || !URL.canParse(value, base)) return null;
    const url = new URL(value, base);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/u.test(url.hostname)) return null;
    url.hash = '';
    return url;
}

function collectEvents(value, records) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
        for (const item of value) collectEvents(item, records);
        return;
    }
    const types = [value['@type']].flat().filter(type => typeof type === 'string');
    if (types.some(type => /(?:^|\/)[A-Za-z]*Event$/u.test(type))) records.push(value);
    for (const item of Object.values(value)) collectEvents(item, records);
}

function cover(value, page) {
    for (const image of [value].flat()) {
        const url = publicUrl(typeof image === 'string' ? image : image?.contentUrl ?? image?.url, page);
        if (!url) continue;
        const filename = normalize(url.pathname.split('/').at(-1));
        if (!/\b(?:logo|banner|placeholder|default|avatar|favicon|sponsor|sprite|icon)\b/u.test(filename)) return url.href;
    }
    return null;
}

function samplePage(html, page, fallbackTitle) {
    const $ = load(html);
    const records = [];
    for (const script of $('script[type="application/ld+json"]').toArray().slice(0, 20)) {
        try { collectEvents(JSON.parse($(script).text()), records); }
        catch { /* Il documento può contenere JSON-LD non valido. */ }
    }
    const summary = normalize($('h1').first().text() || fallbackTitle);
    const openGraph = $('meta[property="og:image"]').first().attr('content');
    const events = records.slice(0, 12).flatMap(record => {
        if (typeof record.name !== 'string' || !record.name.trim() ||
            typeof record.startDate !== 'string' || !Number.isFinite(Date.parse(record.startDate))) return [];
        const venue = [record.location].flat().find(location => location && typeof location === 'object');
        const url = publicUrl(record.url, page);
        const title = record.name.trim().slice(0, 180);
        return [{
            titolo: title,
            data: record.startDate.slice(0, 40),
            comune: String(venue?.address?.addressLocality ?? '').slice(0, 100),
            sede: String(venue?.name ?? '').slice(0, 100),
            url: url?.hostname === page.hostname ? url.href : page.href,
            immagine: cover(record.image, page) ||
                (records.length === 1 && summary.includes(normalize(title)) ? cover(openGraph, page) : null),
            strutturato: true
        }];
    });
    if (events.length) return events;

    for (const node of $('[itemscope][itemtype]').toArray().slice(0, 60)) {
        const scope = $(node);
        if (!/(?:^|\/)[A-Za-z]*Event(?:\s|$)/u.test(scope.attr('itemtype') ?? '')) continue;
        const field = (root, property) => {
            const element = root.find('[itemprop~="' + property + '"]').first();
            return element.attr('content') ?? element.attr('datetime') ?? element.attr('src') ??
                element.attr('href') ?? element.text().trim();
        };
        const title = field(scope, 'name');
        const date = field(scope, 'startDate');
        if (!title || !date || !Number.isFinite(Date.parse(date))) continue;
        const venue = scope.find('[itemprop~="location"]').first();
        const url = publicUrl(field(scope, 'url'), page);
        events.push({
            titolo: title.slice(0, 180), data: date.slice(0, 40),
            comune: field(venue, 'addressLocality').slice(0, 100),
            sede: (venue.attr('content') ?? (field(venue, 'name') || venue.text().trim())).slice(0, 100),
            url: url?.hostname === page.hostname ? url.href : page.href,
            immagine: cover(field(scope, 'image'), page), strutturato: true
        });
        if (events.length === 12) break;
    }
    if (events.length) return events;
    const title = $('h1').first().text().trim();
    const date = $('main time[datetime], article time[datetime]').first().attr('datetime');
    const detail = detailPath.test(page.pathname);
    if (!detail || !title || !date || !Number.isFinite(Date.parse(date))) return [];
    return [{
        titolo: title.slice(0, 180), data: date.slice(0, 40), comune: '', sede: '', url: page.href,
        immagine: cover($('main [itemprop="image"], article [itemprop="image"]').first().attr('src'), page) ||
            cover(openGraph, page), strutturato: false
    }];
}

function evaluate(events, pages, keywords) {
    const sample = [...events.values()].slice(0, 10);
    const count = predicate => sample.filter(predicate).length;
    const immagini = count(event => event.immagine);
    const completi = count(event => event.comune && event.sede && /T\d{2}:\d{2}/u.test(event.data));
    const strutturati = count(event => event.strutturato);
    const pertinenti = count(event => {
        const search = normalize([event.titolo, event.comune, event.sede, new URL(event.url).pathname].join(' '));
        return keywords.some(word => search.split(' ').includes(word));
    });
    return {
        schede: sample,
        analizzate: sample.length,
        immagini, completi, strutturati, pertinenti, pagine: pages,
        punteggio: sample.length
            ? Math.round((40 * immagini + 25 * completi + 20 * pertinenti + 15 * strutturati) / sample.length)
            : null
    };
}

async function searchBrave(query, key, fetchWeb) {
    const searchUrl = new URL('https://api.search.brave.com/res/v1/web/search');
    searchUrl.search = new URLSearchParams({ q: query, count: '20', country: 'IT', search_lang: 'it' });
    const response = await fetchWeb(searchUrl, {
        headers: { Accept: 'application/json', 'X-Subscription-Token': key },
        signal: AbortSignal.timeout(6000), redirect: 'error'
    });
    if (!response.ok) throw new Error('BRAVE_HTTP_' + response.status);
    const data = await response.json();
    return (Array.isArray(data.web?.results) ? data.web.results : []).slice(0, 20);
}

export async function discoverEventSources(query, { db, key, fetchWeb = fetch,
    network = createEventImageNetwork }) {
    const searches = await Promise.allSettled([
        searchBrave(query, key, fetchWeb),
        searchBrave(query + ' calendario programma locandina', key, fetchWeb)
    ]);
    if (searches.every(search => search.status === 'rejected')) throw searches[0].reason;
    const [main = [], alternative = []] = searches.map(search => search.value);
    const results = [...Array(Math.max(main.length, alternative.length)).keys()]
        .flatMap(index => [main[index], alternative[index]]);
    const groups = new Map();
    for (const result of results) {
        const page = publicUrl(result?.url);
        if (!page) continue;
        if (!groups.has(page.hostname)) {
            if (groups.size === 12) continue;
            groups.set(page.hostname, new Map());
        }
        const pages = groups.get(page.hostname);
        if (pages.size < 2) pages.set(page.href, String(result.title ?? page.hostname).slice(0, 180));
    }
    if (!groups.size) return [];
    const domains = [...groups.keys()];
    const { rows } = await db.query(
        'SELECT dominio, (download_abilitato AND verificato_il IS NOT NULL AND NULLIF(TRIM(licenza), \'\') IS NOT NULL) AS riuso_verificato FROM public.event_image_sources WHERE dominio=ANY($1::text[])',
        [domains]
    );
    const known = new Map(rows.map(row => [row.dominio, row]));
    const reader = network({ domains: new Set(domains), maxPageCrawlDelay: 8 });
    const stopWords = new Set(['eventi', 'evento', 'della', 'delle', 'degli', 'nella', 'nelle', 'prossimi']);
    const keywords = normalize(query).split(' ').filter(word => word.length >= 3 && !stopWords.has(word));
    const sources = await Promise.all([...groups].map(async ([dominio, hits]) => {
        const sample = new Map();
        const pages = [];
        const queue = [...hits];
        const seen = new Set(hits.keys());
        for (const [url, title] of queue) {
            try {
                const html = await reader.readPage(url);
                const page = new URL(url);
                const events = samplePage(html, page, title);
                for (const event of events) {
                    const identity = normalize(event.titolo) + '|' + event.data + '|' + normalize(event.comune || event.sede);
                    if (!sample.has(identity) || !sample.get(identity).immagine) sample.set(identity, event);
                }
                if (queue.length < 3 && !events.some(event => event.immagine)) {
                    const $ = load(html);
                    const eventLinks = $('main a[href], article a[href], [role="main"] a[href]').toArray();
                    const links = [...events.map(event => [event.url, event.titolo]),
                        ...eventLinks.slice(0, 150).map(node => [$(node).attr('href'), $(node).text()])];
                    for (const [href, label] of links) {
                        const detail = publicUrl(href, page);
                        if (!detail || detail.hostname !== dominio || seen.has(detail.href) ||
                            !detailPath.test(detail.pathname)) continue;
                        seen.add(detail.href);
                        queue.push([detail.href, label.trim().slice(0, 180)]);
                        if (queue.length === 3) break;
                    }
                }
                pages.push({ url, leggibile: true });
            } catch {
                pages.push({ url, leggibile: false });
            }
        }
        return { dominio, censita: known.has(dominio), riuso_verificato: Boolean(known.get(dominio)?.riuso_verificato),
            ...evaluate(sample, pages, keywords) };
    }));
    return sources.sort((a, b) => (b.punteggio ?? -1) - (a.punteggio ?? -1) || b.analizzate - a.analizzate);
}
