const endpoint = 'https://api.search.brave.com/res/v1/images/search';
const limits = `
for i,key in ipairs(KEYS) do
  if tonumber(redis.call('GET',key) or '0') >= tonumber(ARGV[i]) then return 0 end
end
for i,key in ipairs(KEYS) do
  if redis.call('INCR',key) == 1 then redis.call('EXPIRE',key,tonumber(ARGV[i+2])) end
end
return 1
`;

function positiveLimit(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function publicHttps(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  url.hash = '';
  return url.href;
}

export async function searchBraveCoverImages(event, { key, redis, fetchWeb = fetch,
  daily = process.env.EVENT_COVER_BRAVE_IMAGES_DAILY_LIMIT,
  monthly = process.env.EVENT_COVER_BRAVE_IMAGES_MONTHLY_LIMIT,
  now = new Date() } = {}) {
  const empty = stato => ({ stato, risultati: [] });
  if (!key || !positiveLimit(daily) || !positiveLimit(monthly)) return empty('PROVIDER_NON_CONFIGURATO');
  if (!redis?.isReady) return empty('BUDGET_NON_DISPONIBILE');
  const date = new Date(event.data_inizio);
  const localDate = event.data_inizio && Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('it-IT', { dateStyle: 'long', timeZone: 'Europe/Rome' }).format(date) : '';
  const query = [event.titolo, event.citta, localDate, 'locandina'].filter(Boolean)
    .join(' ').trim().split(/\s+/u).slice(0, 50).join(' ').slice(0, 390);
  if (!event.titolo?.trim()) return empty('NESSUN_RISULTATO');

  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Rome' }).format(now);
  let reserved;
  try {
    reserved = await redis.eval(limits, {
      keys: ['event-cover:{brave-images}:day:'+day, 'event-cover:{brave-images}:month:'+day.slice(0,7)],
      arguments: [String(daily), String(monthly), '172800', '3024000']
    });
  } catch { return empty('BUDGET_NON_DISPONIBILE'); }
  if (Number(reserved) !== 1) return empty('BUDGET_ESAURITO');

  const url = new URL(endpoint);
  url.search = new URLSearchParams({ q: query, country: 'IT', search_lang: 'it', count: '20', safesearch: 'strict' });
  try {
    const response = await fetchWeb(url, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': key },
      redirect: 'error', signal: AbortSignal.timeout(6000)
    });
    if (response.status === 429) return empty('LIMITE_PROVIDER');
    if (!response.ok) return empty('ERRORE_PROVIDER');
    const result = await response.json();
    const seen = new Set();
    const risultati = (Array.isArray(result.results) ? result.results.slice(0,20) : []).flatMap(item => {
      const pagina = publicHttps(item?.url);
      const originale = publicHttps(item?.properties?.url);
      if (!pagina || !originale || seen.has(originale)) return [];
      seen.add(originale);
      return [{ pagina, originale, miniatura: publicHttps(item.thumbnail?.src),
        titolo: String(item.title ?? '').slice(0,180), dominio: new URL(pagina).hostname,
        larghezza: item.properties.width ?? null, altezza: item.properties.height ?? null,
        provider: 'brave-images', query, acquisito_il: now.toISOString() }];
    });
    return { stato: risultati.length ? 'RISULTATI_TROVATI' : 'NESSUN_RISULTATO', risultati };
  } catch (error) {
    return empty(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'TIMEOUT' : 'ERRORE_PROVIDER');
  }
}
