import {
    resolveEventSourceNavigation
} from '../event-source-navigation.service.js';
import { load } from 'cheerio';
import { deduplicateApiCandidates } from '../event-api-candidate-recovery.service.js';
import { createApiCandidateBudget } from '../event-api-candidate-budget.service.js';
import { validateRenderedHtml } from '../event-rendered-html.service.js';
import {leggiCartelloneTeatroRoma,teatroRomaCalendario,teatroRomaHost} from './teatro-di-roma-calendar.js';
import { createEventImageNetwork } from '../event-image-network.service.js';

const detailPath = /\/(?:event[io]?|events|appuntamenti|concert[io]|spettacol[io]|sagr[ae])\/[^/]+/iu;

const normalize = text => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const agendaPath = /(?:^|\/)(?:agenda|calendario(?:-eventi)?|programma(?:zione)?|cartellone|eventi|appuntamenti|manifestazioni)(?:\/|$)/iu;
const normalizeHost = host => host.replace(/^www\./iu,'');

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

// Conservative fallback: explicit year, valid calendar date, no inferred time.
function italianDate(text) {
    const months = 'gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre'.split(' ');
    const matches = [...String(text).matchAll(/\b(\d{1,2})\s+(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\s+(20\d{2})\b/giu)];
    const numeric = [...String(text).matchAll(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2})\b/gu)];
    if (matches.length + numeric.length !== 1) return null;
    const m = matches[0] ?? numeric[0];
    const month = matches.length ? months.indexOf(m[2].toLowerCase())+1 : Number(m[2]);
    const date = `${m[3]}-${String(month).padStart(2,'0')}-${m[1].padStart(2,'0')}`;
    const stamp = Date.parse(date);
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0,10)!==date) return null;
    const times = [...String(text).matchAll(/\b(?:ore|alle)\s+([01]?\d|2[0-3])[:.]([0-5]\d)\b/giu)];
    return times.length===1 ? `${date}T${times[0][1].padStart(2,'0')}:${times[0][2]}` : date;
}

function universalHtmlEvents($, page, limit) {
    const scope = $('main, [role="main"]').length ? $('main, [role="main"]') : $('body');
    const events = [];
    const seen = new Set();
    for (const node of scope.find('article, li, tr, [class*="event-card"], [class*="event-item"], [class*="evento"]').toArray().slice(0,400)) {
        const card = $(node);
        if (card.find('article, tr, [class*="event-card"], [class*="event-item"]').length) continue;
        const heading = card.find('h2,h3,h4,[itemprop="name"],.event-title,.titolo-evento').first();
        const link = heading.closest('a[href]').add(heading.find('a[href]')).first();
        const fallback = card.find('a[href]').toArray().find(a => {
            const url = publicUrl($(a).attr('href'),page);
            return url && detailPath.test(url.pathname);
        });
        const url = publicUrl(link.attr('href') ?? $(fallback).attr('href'),page);
        const title = (heading.text().trim() || $(fallback).text().trim()).slice(0,180);
        if (!title || !url || url.hostname!==page.hostname || !detailPath.test(url.pathname)) continue;
        const copy = card.clone(); copy.find("td, th, p, div, span, br, a, h2, h3, h4").after(" "); const text = copy.text().replace(/\s+/gu,' ').trim();
        if (text.length>2500 || /\b(?:dal|fino al)\s+\d/iu.test(text) || /\b\d{1,2}\s*[-–]\s*\d{1,2}\b/u.test(text)) continue;
        const date = italianDate(text);
        if (!date) continue;
        const key = JSON.stringify([url.href,normalize(title),date]);
        if (seen.has(key)) continue;
        seen.add(key);
        const image = card.find('img').first();
        events.push({titolo:title,data:date,url:url.href,
            comune:card.find('[itemprop~="addressLocality"],.event-city,.comune').first().text().trim().slice(0,100),
            sede:card.find('[itemprop~="location"],.event-location,.event-venue,.luogo').first().text().trim().slice(0,100),
            immagine:cover(image.attr('data-src') ?? image.attr('data-lazy-src') ?? image.attr('src'),page),strutturato:false});
        if (events.length>=limit) break;
    }
    return events;
}

function htmlEvents($, page, limit) {
    const events = [];
    const scope = $('main, [role="main"]').length ? $('main, [role="main"]') : $('body');
    for (const node of scope.find('time[datetime]').toArray().slice(0,200)) {
        const date = $(node).attr('datetime')?.trim();
        if (!/^\d{4}-\d{2}-\d{2}(?:$|T)/u.test(date ?? '') || !Number.isFinite(Date.parse(date))) continue;
        const card = $(node).closest('article, li, [class*="event-card"], [class*="event-item"]');
        if (!card.length) continue;
        const heading = card.find('h2,h3,h4').first();
        const link = heading.closest('a[href]').add(heading.find('a[href]')).first();
        const fallbackLink = card.find('a[href]').toArray().find(item => {
            const url = publicUrl($(item).attr('href'), page);
            return url && detailPath.test(url.pathname);
        });
        const url = publicUrl(link.attr('href') ?? $(fallbackLink).attr('href'), page);
        const title = (heading.text().trim() || $(fallbackLink).text().trim()).slice(0,180);
        if (!title || !url || url.hostname !== page.hostname || (url.href === page.href && !detailPath.test(page.pathname))) continue;
        const image = card.find('img').first();
        events.push({
            titolo:title, data:date.slice(0,40), url:url.href,
            comune:card.find('[itemprop~="addressLocality"], .event-city').first().text().trim().slice(0,100),
            sede:card.find('[itemprop~="location"], .event-location, .event-venue').first().text().trim().slice(0,100),
            immagine:cover(image.attr('data-src') ?? image.attr('src'),page), strutturato:false
        });
        if (events.length === limit) break;
    }
    return events;
}

function samplePage(html, page, fallbackTitle, limit) {
    const $ = load(html);
    if (teatroRomaHost(page.hostname)) {
        const cartellone = leggiCartelloneTeatroRoma($,page,cover);
        if (cartellone.length) return cartellone;
    }
    const records = [];
    for (const script of $('script[type="application/ld+json"], script#__NEXT_DATA__[type="application/json"]').toArray().slice(0, 20)) {
        try { collectEvents(JSON.parse($(script).text()), records); }
        catch { /* Il documento può contenere JSON-LD non valido. */ }
    }
    const summary = normalize($('h1').first().text() || fallbackTitle);
    const openGraph = $('meta[property="og:image"]').first().attr('content');
    const events = records.slice(0, limit).flatMap(record => {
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
            tema: [record['@type']].flat().join(' ').replace(/([a-z])([A-Z])/gu, '$1 $2'),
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
        if (events.length === limit) break;
    }
    if (events.length) return events;
    const cards = htmlEvents($, page, limit);
    if (cards.length) return cards;
    const universal = universalHtmlEvents($, page, limit);
    if (universal.length) return universal;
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

const stopWords = new Set(['eventi','evento','della','delle','degli','dello','nella','nelle','prossimi','programma','calendario','locandina','per','con']);
const topics = [
    ['sagra','sagre','enogastronomia'], ['concerto','concerti','musica','musicale'],
    ['teatro','teatrale','teatrali','spettacolo','spettacoli'],
    ['festival','rassegna','rassegne'], ['mostra','mostre','esposizione']
];

function queryTerms(query) {
    return [...new Set(normalize(query).split(' ').filter(word => word.length >= 3 && !stopWords.has(word)))];
}

function relevance(keywords, values) {
    if (!keywords.length) return 1;
    const words = new Set(normalize(values.join(' ')).split(' '));
    return keywords.filter(word => words.has(word) ||
        topics.some(topic => topic.includes(word) && topic.some(alias => words.has(alias)))).length / keywords.length;
}

function evaluate(events, pages, keywords, limite=10) {
    const today = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Rome'}).format(new Date());
    const ranked = [...events.values()].map(event => {
        const date = new Date(event.data);
        const month = new Intl.DateTimeFormat('it-IT',{month:'long',timeZone:'Europe/Rome'}).format(date);
        const score = relevance(keywords,[event.titolo,event.comune,event.sede,event.tema,new URL(event.url).pathname,month]);
        return {event,score,future:(event.dataFine ?? event.data).slice(0,10) >= today};
    }).sort((a,b) => Number(b.future)-Number(a.future) || b.score-a.score ||
        Number(Boolean(b.event.immagine))-Number(Boolean(a.event.immagine)));
    const sample = ranked.slice(0, limite).map(({event}) => event);
    const count = predicate => sample.filter(predicate).length;
    const immagini = count(event => event.immagine);
    const completi = count(event => event.comune && event.sede && /T\d{2}:\d{2}/u.test(event.data));
    const strutturati = count(event => event.strutturato);
    const pertinenti = ranked.slice(0,limite).filter(item => item.score >= 0.6).length;
    return {
        schede: sample,
        analizzate: sample.length,
        immagini, completi, strutturati, pertinenti, pagine: pages,
        punteggio: sample.length
            ? Math.round((10 * immagini + 30 * completi + 40 * pertinenti + 20 * strutturati) / sample.length)
            : null
    };
}

// Sitemap requests use the same protected network reader as HTML pages.
async function sitemapCandidates(reader, seeds, keywords, maxMaps=3) {
    if (!reader.readSitemap) return [];
    const origin = new URL(seeds[0][0]).origin;
    const pending = [origin + '/sitemap.xml'];
    const seen = new Set(pending);
    const found = new Map();
    for (let i=0; i<pending.length && i<maxMaps; i++) {
        try {
            const $ = load(await reader.readSitemap(pending[i]), {xmlMode:true});
            for (const node of $('sitemapindex > sitemap > loc, urlset > url > loc').toArray().slice(0,5000)) {
                const url = publicUrl($(node).text().trim(), origin);
                if (!url || url.origin !== origin) continue;
                if ($(node).parent().is('sitemap')) {
                    if (!seen.has(url.href) && pending.length<maxMaps) {
                        seen.add(url.href); pending.push(url.href);
                    }
                } else if (detailPath.test(url.pathname) || agendaPath.test(url.pathname)) {
                    found.set(url.href, relevance(keywords,[url.pathname]));
                }
            }
        } catch { /* Optional sitemap; HTML remains available. */ }
    }
    return [...found].sort((a,b)=>b[1]-a[1]).slice(0,30).map(([url])=>[url,'']);
}

// Conservative matching: never merge conflicting locations or sessions.
const MAX_ORIGIN_PAGES = 12;

function extractionMetadata(previous, event) {
    const modes = new Set([...(previous?.fonti_estrazione ?? []), ...event.fonti_estrazione]);
    const fonti_estrazione = ['STATIC_HTML', 'RENDERED_HTML'].filter(mode => modes.has(mode));
    const pagine_origine = [...new Set([...(previous?.pagine_origine ?? []), ...event.pagine_origine])].slice(0, MAX_ORIGIN_PAGES);
    return {
        provenienza: fonti_estrazione.length > 1 ? 'MIXED' : fonti_estrazione[0],
        fonti_estrazione,
        pagine_origine
    };
}

function mergeSourceEvent(sample, event, navigationUrl, mode) {
    const origin = new URL(navigationUrl);
    // Do not duplicate potentially sensitive query parameters in provenance.
    origin.search = '';
    event = {...event, fonti_estrazione: [mode], pagine_origine: [origin.href]};
    Object.assign(event, extractionMetadata(null, event));
    const title = normalize(event.titolo);
    const city = normalize(event.comune);
    const venue = normalize(event.sede);
    const detail = detailPath.test(new URL(event.url).pathname);
    const matches = [];
    for (const [key, previous] of sample) {
        if (normalize(previous.titolo) !== title || previous.data !== event.data) continue;
        const pc = normalize(previous.comune);
        const pv = normalize(previous.sede);
        if ((city && pc && city !== pc) || (venue && pv && venue !== pv)) continue;
        if (previous.dataFine && event.dataFine && previous.dataFine !== event.dataFine) continue;
        const sameDetail = detail && previous.url === event.url;
        const sameLocation = city && pc === city && venue && pv === venue;
        const sameObservation = key === JSON.stringify([navigationUrl,event.url,title,event.data,city,venue,event.dataFine ?? null]);
        if (sameDetail || sameLocation || sameObservation) matches.push([key,previous]);
    }
    if (matches.length === 1) {
        const [key, previous] = matches[0];
        const merged = {...previous};
        for (const field of ['comune','sede','immagine','tema','dataFine']) {
            if (!merged[field] && event[field]) merged[field] = event[field];
        }
        if (detail && !detailPath.test(new URL(previous.url).pathname)) merged.url = event.url;
        merged.strutturato = Boolean(previous.strutturato || event.strutturato);
        Object.assign(merged, extractionMetadata(previous, event));
        sample.set(key, merged);
        return;
    }
    const key = JSON.stringify([navigationUrl,event.url,title,event.data,city,venue,event.dataFine ?? null]);
    if (!sample.has(key)) sample.set(key,{...event});
    else {
        const previous = sample.get(key);
        sample.set(key, {...previous, ...extractionMetadata(previous, event)});
    }
}

// Internal candidate collection; never turn unverified API metadata into events.
function mappingSignature(candidate) {
    const canonical = value => Array.isArray(value) ? value.map(canonical) :
        value && typeof value === 'object' ? Object.fromEntries(
            Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
    return JSON.stringify(canonical({path: candidate.path,
        fieldMapping: candidate.fieldMapping ?? null, imageMapping: candidate.imageMapping ?? null}));
}

function collectApiCandidates(state, inspection, navigation, apiBudget, reservationKey) {
    if (inspection.apiRecovery?.status !== 'COMPLETED' ||
        !Array.isArray(inspection.apiCandidates) ||
        typeof inspection.sourceId !== 'string' ||
        !/^[1-9][0-9]*$/.test(inspection.sourceId)) return;
    const hostname = navigation.hostname;
    const incoming = inspection.apiCandidates.slice(0, 30).filter(candidate =>
        candidate?.sourceId === inspection.sourceId &&
        candidate.sourceHostname === hostname && candidate.requiresApproval === true);
    if (!incoming.length) return;
    const recovered = deduplicateApiCandidates(incoming, {allowedHosts:[hostname]});
    if (recovered.status !== 'COMPLETED') return;
    const keyOf = candidate => JSON.stringify([candidate.sourceId, candidate.sourceHostname, candidate.profileUrl]);
    const merged = new Map(state.candidates.map(candidate => [keyOf(candidate), candidate]));
    const priority = candidate => [Number(Boolean(candidate.fieldMapping)),
        Number(Boolean(candidate.fieldMapping?.fields?.externalId)),
        candidate.score, candidate.sampleCount, candidate.imageCoverage];
    function compare(a,b) {
        const pa = priority(a), pb = priority(b);
        for (let i=0; i<pa.length; i++) if (pa[i] !== pb[i]) return pa[i]-pb[i];
        return 0;
    }
    const conflicts = new Set((recovered.diagnostics.profileConflicts ?? []).map(item => item.profileUrl));
    // The authorization layer may already have deduplicated conflicting observations.
    for (const item of (inspection.apiRecovery.diagnostics?.profileConflicts ?? []).slice(0,30)) {
        if (typeof item?.profileUrl === 'string') conflicts.add(item.profileUrl);
    }
    for (const candidate of recovered.candidates) {
        const associated = {...candidate, sourceId:inspection.sourceId,
            sourceHostname:hostname, requiresApproval:true};
        const key = keyOf(associated);
        const previous = merged.get(key);
        const conflict = conflicts.has(candidate.profileUrl) || Boolean(previous &&
            mappingSignature(previous) !== mappingSignature(associated));
        if (conflict) state.diagnostics.conflictObservations++;
        const winner = !previous || compare(associated, previous)>0 ? associated : previous;
        merged.set(key, {...winner, ...(conflict || previous?.requiresReview ? {requiresReview:true} : {})});
    }
    const ranked = [...merged.values()].sort((a,b) => compare(b,a));
    const selected = [];
    let bytes = 2;
    for (const candidate of ranked) {
        const size = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + (selected.length ? 1 : 0);
        if (selected.length >= 30 || bytes + size > 65536) {
            state.diagnostics.sourceBudgetExcluded++;
            continue;
        }
        selected.push(candidate);
        bytes += size;
    }
    const reservation = apiBudget.reserve(reservationKey, selected);
    if (!reservation.accepted) {
        state.diagnostics.rejectedUpdates++;
        // Preserve conflict evidence on retained profiles when the replacement cannot fit.
        const marked = state.candidates.map(candidate => merged.get(keyOf(candidate))?.requiresReview
            ? {...candidate, requiresReview:true} : candidate);
        if (apiBudget.reserve(reservationKey, marked).accepted) state.candidates = marked;
        else state.diagnostics.conflictMarkingRejected++;
        return;
    }
    state.candidates = selected;
}

async function sampleSource(
    reader,
    queue,
    keywords,
    {
        maxPages = 3,
        limit = 12,
        dynamicEnqueue = null,
        includeApiCandidates = false,
        apiBudget = createApiCandidateBudget()
    } = {}
) {
    const sample = new Map();
    const pages = [];
    const apiState = {candidates: [], diagnostics: {conflictObservations:0,
        sourceBudgetExcluded:0, rejectedUpdates:0, conflictMarkingRejected:0, recoveryErrors:0}};
    const reservationKey = normalizeHost(new URL(queue[0]?.[0] ?? 'https://empty.invalid').hostname);
    const seen = new Set(queue.map(([url]) => url));
    let sitemapAttempted = false;
    for (const [url, title] of queue) {
        try {
        const navigation = resolveEventSourceNavigation(url);

if (!navigation) {
    throw new Error('SOURCE_NAVIGATION_INVALID');
}

const html = await reader.readPage(navigation.httpUrl);
const page = new URL(navigation.httpUrl);
            let events = samplePage(html, page, title, limit);
            let extractionMode = 'STATIC_HTML';
            const $ = load(html);

            let dinamica = !events.length && Boolean(
                $('#__next, #__nuxt, #root, [ng-version]').length &&
                !$('main article, main time').length &&
                $('script[src]').length
            );

            let rendering = null;

            if (dynamicEnqueue && !events.length) {

                try {

                    const inspection =
                        await dynamicEnqueue.inspect({
                            url: navigation.navigationUrl,
                            html,
                            eventCount: events.length
                        });

                    dinamica =
                        dinamica || inspection.dynamic === true;

                    if (inspection.dynamic === true) {

                        rendering = {
                            stato: inspection.status,
                            punteggio: inspection.score,
                            motivazioni: inspection.reasons,
                            job_id: inspection.jobId ?? null
                        };

                    }

                    if (inspection.dynamic === true && inspection.status === 'COMPLETED') {
                        if (includeApiCandidates === true) {
                            try {
                                collectApiCandidates(apiState, inspection, navigation, apiBudget, reservationKey);
                            } catch { apiState.diagnostics.recoveryErrors++; }
                        }
                        const validation = validateRenderedHtml(inspection.html);
                        rendering.validazione_html = validation.status;
                        if (validation.valid) {
                            try {
                                const renderedEvents = samplePage(validation.html, page, title, limit);
                                events = renderedEvents.slice(0, limit);
                                extractionMode = 'RENDERED_HTML';
                                rendering.eventi_renderizzati = events.length;
                            } catch {
                                rendering.validazione_html = 'RENDERED_EXTRACTION_FAILED';
                            }
                        }
                    }

                } catch {

                    rendering = {
                        stato: 'AUTO_ENQUEUE_FAILED'
                    };

                }

            }


            for (const event of events) {
                mergeSourceEvent(sample, event, navigation.navigationUrl, extractionMode);
            }
            if (queue.length < maxPages) {
                const $ = load(html);
                const eventLinks = $('main a[href], article a[href], [role="main"] a[href], nav a[href]').toArray();
                const next = publicUrl($('[rel~="next"][href]').first().attr('href'),page);
                if (maxPages > 3 && next?.hostname === page.hostname && !seen.has(next.href)) {
                    seen.add(next.href);
                    queue.push([next.href,'']);
                }
                const links = [...events.map(event => [event.url, event.titolo]),
                    ...eventLinks.slice(0, 150).map(node => [$(node).attr('href'), $(node).text()])];
                links.sort((a,b) => relevance(keywords,b)-relevance(keywords,a));
                for (const [href, label] of links) {
                    if (queue.length >= maxPages) break;
                    const detail = publicUrl(href, page);
                    if (!detail || detail.hostname !== page.hostname || seen.has(detail.href) ||
                        (!detailPath.test(detail.pathname) && !agendaPath.test(detail.pathname) &&
                         (!keywords.length || label.trim().length < 8 || relevance(keywords,[label,detail.pathname]) < 0.6))) continue;
                    seen.add(detail.href);
                    queue.push([detail.href, label.trim().slice(0, 180)]);
                    if (queue.length === maxPages) break;
                }
            }
            if (!sitemapAttempted && queue.length < maxPages && !events.length && queue.length === pages.length+1) {
                sitemapAttempted = true;
                for (const candidate of await sitemapCandidates(reader,queue,keywords)) {
                    if (queue.length >= maxPages) break;
                    if (!seen.has(candidate[0])) { seen.add(candidate[0]); queue.push(candidate); }
                }
            }
            pages.push({
                url,
                leggibile: true,
                eventi: events.length,
                dinamica,
                ...(rendering ? { rendering } : {})
            });

        } catch {
            pages.push({ url, leggibile: false, errore: "LETTURA_O_ANALISI_FALLITA" });
        }
    }
    return {sample,pages,apiCandidates:apiState.candidates,
        apiDiagnostics:{...apiState.diagnostics,
            retainedProfiles:apiState.candidates.length,
            retainedBytes:Buffer.byteLength(JSON.stringify(apiState.candidates),'utf8'),
            reviewProfiles:apiState.candidates.filter(candidate => candidate.requiresReview).length}};
}


export async function estraiEventiFonteWeb(
    dominio,
    urls,
    {network = createEventImageNetwork, dynamicEnqueue = null, includeApiCandidates = false} = {}
) {

    const indirizzi = teatroRomaHost(dominio)
        ? [...new Set([teatroRomaCalendario, ...urls])]
        : urls;

    const pages = indirizzi
        .slice(0, 3)
        .map(url => resolveEventSourceNavigation(url))
        .filter(page =>
            page &&
            normalizeHost(page.hostname) === normalizeHost(dominio)
        );

    const reader = network({
        domains: new Set(pages.map(page => page.hostname)),
        maxPageCrawlDelay: 8
    });

    const {sample, pages: esiti, apiCandidates, apiDiagnostics} = await sampleSource(
        reader,
        pages.map(page => [page.navigationUrl, '']),
        [],
        {
            maxPages: 20,
            limit: 100,
            dynamicEnqueue,
            includeApiCandidates
        }
    );

    if (!esiti.some(pagina => pagina.leggibile)) {
        throw new Error('FONTE_WEB_NON_LEGGIBILE');
    }

    return {...evaluate(sample, esiti, [], 100), ...(includeApiCandidates === true ? {apiCandidates, apiDiagnostics} : {})};

}


async function searchBrave(query, key, fetchWeb, offset=0) {
    const searchUrl = new URL('https://api.search.brave.com/res/v1/web/search');
    searchUrl.search = new URLSearchParams({ q: query, count: '20', offset: String(offset), country: 'IT', search_lang: 'it' });
    const response = await fetchWeb(searchUrl, {
        headers: { Accept: 'application/json', 'X-Subscription-Token': key },
        signal: AbortSignal.timeout(6000), redirect: 'error'
    });
    if (!response.ok) throw new Error('BRAVE_HTTP_' + response.status);
    const data = await response.json();
    return (Array.isArray(data.web?.results) ? data.web.results : []).slice(0, 20);
}

export async function discoverEventSources(query, { db, key, fetchWeb = fetch,
    network = createEventImageNetwork, budget = {}, dynamicEnqueue = null, includeApiCandidates = false }) {
    const keywords = queryTerms(query);
    const queryBase = keywords.join(' ') || query;
    const bounded = (value, fallback, max) => Number.isInteger(value) ? Math.max(1, Math.min(max,value)) : fallback;
    const maxDomains = bounded(budget.maxDomains,120,200);
    const maxAnalyzed = bounded(budget.maxAnalyzed,24,60);
    const maxRequests = bounded(budget.maxRequests,12,24);
    const maxPages = bounded(budget.maxPages,4,8);
    const variants = [...new Set([query,'calendario eventi '+queryBase,'cartellone '+queryBase,
        'agenda comune '+queryBase,'programma pro loco '+queryBase,
        'cosa fare '+queryBase,'eventi turismo '+queryBase,
        'associazioni culturali '+queryBase,'manifestazioni '+queryBase])];
    const jobs = variants.map(variant => [variant,0]);
    for (const variant of variants) jobs.push([variant,1]);
    const lists = [];
    let firstError;
    let rateLimited = false;
    // Sequential requests avoid the previous burst of simultaneous Brave calls.
    for (const [variant,offset] of jobs.slice(0,maxRequests)) {
        if (rateLimited) break;
        try { lists.push(await searchBrave(variant,key,fetchWeb,offset)); }
        catch (error) {
            firstError ??= error;
            if (/BRAVE_HTTP_(429|401|403)$/.test(error.message)) rateLimited = true;
        }
    }
    if (!lists.length) throw firstError ?? new Error('BRAVE_NO_RESPONSE');
    const results = Array.from({length:Math.max(...lists.map(list => list.length))},
        (_,index) => lists.map(list => list[index])).flat();
    const groups = new Map();
    for (const result of results) {
 const navigation = resolveEventSourceNavigation(result?.url);
if (!navigation) continue;

const page = new URL(navigation.navigationUrl);
        const domain = normalizeHost(page.hostname);
        if (!groups.has(domain)) groups.set(domain,new Map());
        const hits = groups.get(domain);
        for (const name of [...page.searchParams.keys()]) {
            if (/^(?:utm_|fbclid$|gclid$)/iu.test(name)) page.searchParams.delete(name);
        }
        if (hits.has(page.href)) continue;
        const title = String(result.title ?? page.hostname).slice(0,180);
        const description = String(result.description ?? '').slice(0,250);
        const agenda = agendaPath.test(page.pathname) && !detailPath.test(page.pathname) ||
            /\b(?:calendario|agenda|cartellone|programmazione)\b/u.test(normalize(title));
        hits.set(page.href,{title,agenda,score:relevance(keywords,[title,description,page.pathname])});
    }
    if (!groups.size) return [];
    const domains = [...groups.keys()].flatMap(domain => [domain,'www.'+domain]);
    const { rows } = await db.query(
        'SELECT dominio, pagine_anteprima_eventi, (download_abilitato AND verificato_il IS NOT NULL AND NULLIF(TRIM(licenza), \'\') IS NOT NULL) AS riuso_verificato FROM public.event_image_sources WHERE dominio=ANY($1::text[])',
        [domains]
    );
    const known = new Map();
    for (const row of rows) {
        const domain = normalizeHost(row.dominio);
        const previous = known.get(domain);
        if (!previous || row.pagine_anteprima_eventi?.length && !previous.pagine_anteprima_eventi?.length ||
            row.riuso_verificato && !previous.pagine_anteprima_eventi?.length) known.set(domain,row);
    }
    const candidates = [...groups].map(([domain,hits]) => {
        const ranked = [...hits].sort((a,b) =>
            (b[1].score+0.35*Number(b[1].agenda))-(a[1].score+0.35*Number(a[1].agenda)));
        return {domain,hits:ranked.slice(0,Math.min(3,maxPages)),score:ranked[0][1].score+0.35*Number(ranked[0][1].agenda)};
    }).sort((a,b) => b.score-a.score || Number(known.has(a.domain))-Number(known.has(b.domain))).slice(0,maxDomains);
    const daAnalizzare = candidates.slice(0,maxAnalyzed);
    const hosts = new Set(daAnalizzare.flatMap(candidate => candidate.hits.map(([url]) => new URL(url).hostname)));
    if (daAnalizzare.some(({domain}) => teatroRomaHost(domain))) hosts.add(new URL(teatroRomaCalendario).hostname);
    const reader = network({ domains:hosts, maxPageCrawlDelay:8 });
    const sources = [];

// Shared API candidate budget for the entire discovery run.
const apiBudget = createApiCandidateBudget();
    const analyze = async ({domain,hits},index) => {
        const queue = hits.map(([url,hit]) => [url,hit.title]);
        if (teatroRomaHost(domain) && !queue.some(([url]) => url===teatroRomaCalendario)) {
            queue.unshift([teatroRomaCalendario,'Calendario Teatro di Roma']);
        }
        const dominio = known.get(domain)?.dominio ?? new URL(queue[0][0]).hostname;

const {sample, pages, apiCandidates = [], apiDiagnostics = null} =
    index < daAnalizzare.length
        ? await sampleSource(
            reader,
            queue.slice(0, maxPages),
            keywords,
            {
                limit: 30,
                maxPages,
                dynamicEnqueue,
                includeApiCandidates,
                apiBudget
            }
        )
        : {
            sample: new Map(),
            pages: queue.map(([url, titolo]) => ({
                url,
                titolo,
                leggibile: null
            }))
        };

        const quality = evaluate(sample,pages,keywords,20);
        return {dominio,censita:known.has(domain),riuso_verificato:Boolean(known.get(domain)?.riuso_verificato),
            ricorrente:quality.pertinenti>=2, anteprima_salvata:Boolean(known.get(domain)?.pagine_anteprima_eventi?.length), ...quality, ...(includeApiCandidates === true ? {apiCandidates, apiDiagnostics} : {})};
    };
    for (let i=0;i<candidates.length;i+=6) {
        sources.push(...await Promise.all(candidates.slice(i,i+6).map((candidate,index)=>analyze(candidate,i+index))));
    }
    return sources.sort((a,b) => Number(Boolean(b.pertinenti))-Number(Boolean(a.pertinenti)) ||
        Number(b.ricorrente)-Number(a.ricorrente) || b.pertinenti-a.pertinenti ||
        (b.punteggio ?? -1)-(a.punteggio ?? -1) || Number(a.censita)-Number(b.censita));
}
