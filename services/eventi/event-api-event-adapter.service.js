import { validateApiUrl } from './event-api-url-validation.service.js';

export function adaptApiEvent(event, profileUrl, domain) {
    validateApiUrl(profileUrl, { allowedHosts: [domain], allowCursor: false });
    const text = value => typeof value === 'string' ? value.trim() : '';
    if (!event || !text(event.title) || !text(event.externalId) ||
        !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(text(event.start))) return null;
    const review = event.timeNeedsReview !== false || !event.start.includes('T');
    const images = new Set();
    for (const value of (Array.isArray(event.imageCandidates) ? event.imageCandidates.slice(0, 100) : [])) {
        if (typeof value !== 'string' || value.length > 2048) continue;
        try {
            const url = new URL(value);
            if (url.protocol !== 'https:' || url.username || url.password || url.port) continue;
            url.hash = '';
            images.add(url.href);
            if (images.size >= 12) break;
        } catch { /* Invalid candidate. */ }
    }
    return {
        titolo: text(event.title),
        comune: text(event.city),
        sede: text(event.venue),
        data: review ? event.start.slice(0, 10) : event.start,
        url: profileUrl,
        categoria: Array.isArray(event.categories) ? event.categories.map(text).filter(Boolean)[0] ?? null : null,
        immagine: null,
        imageCandidates: [...images],
        externalId: event.externalId,
        timeNeedsReview: review,
        data_originale: event.start,
        data_fine: event.end ?? null,
        indirizzo: text(event.address) || null,
        latitude: Number.isFinite(event.latitude) && Math.abs(event.latitude) <= 90 && Number.isFinite(event.longitude) && Math.abs(event.longitude) <= 180 ? event.latitude : null,
        longitude: Number.isFinite(event.latitude) && Math.abs(event.latitude) <= 90 && Number.isFinite(event.longitude) && Math.abs(event.longitude) <= 180 ? event.longitude : null,
        fonte_estrazione: 'API',
        fonti_estrazione: ['API']
    };
}
