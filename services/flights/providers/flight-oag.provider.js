const OAG_ENDPOINT = 'https://api.oag.com/flight-instances';


// Provider errors are diagnosed using only allowlisted categories; never log raw
// response bodies, request URLs, credentials or subscription identifiers.
export function parseRetryAfter(value, now=Date.now()) {
  if(typeof value!=='string'||!value.trim()) return null;
  const text=value.trim();
  const seconds=/^\d+$/.test(text)?Number(text):Math.ceil((Date.parse(text)-now)/1000);
  return Number.isSafeInteger(seconds)&&seconds>=0&&seconds*1000<=Number.MAX_SAFE_INTEGER-now?seconds:null;
}
async function providerErrorCategory(response) {
  let reader,text='';
  try {
    reader=response.body?.getReader();
    if(reader){const decoder=new TextDecoder();let size=0;
      while(size<4096){const {done,value}=await reader.read();if(done)break;const n=Math.min(value.byteLength,4096-size);
        text+=decoder.decode(value.subarray(0,n),{stream:true});size+=n;if(n<value.byteLength)break;}
      text+=decoder.decode();
    }
  } catch {} finally { if(reader){try{void reader.cancel().catch(()=>{});}catch{}} }
  if(response.status===429){
    if(/out of call volume|quota|monthly limit|daily limit|subscription limit|call volume/i.test(text))return 'OAG_QUOTA_EXCEEDED';
    if(/rate limit|too many requests|throttl/i.test(text))return 'OAG_RATE_LIMIT';
    return 'OAG_RATE_OR_QUOTA';
  }
  if(response.status===400&&/limit|page size|pagesize|maximum results/i.test(text))return 'OAG_PARAMETER_LIMIT';
  return null;
}

export class OagProviderError extends Error {
  constructor(code, status = null) {
    super(code);
    this.name = 'OagProviderError';
    this.code = code;
    this.status = status;
  }
}

export function createOagProvider({
  apiKey = process.env.OAG_API_KEY,
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000,
  pageSize = 10,
  authorizeRequest
} = {}) {

  async function search({
    airport,
    direction,
    date,
    flightNumber,
    cursor
  }, { signal } = {}) {

    if (!apiKey?.trim()) {
      throw new OagProviderError('OAG_KEY_MISSING');
    }

    airport = String(airport || '').trim().toUpperCase();

    if (!/^[A-Z]{3}$/.test(airport)) {
      throw new OagProviderError('OAG_INVALID_AIRPORT');
    }

    if (!['arrivals', 'departures'].includes(direction)) {
      throw new OagProviderError('OAG_INVALID_DIRECTION');
    }

    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date || '') ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date
    ) {
      throw new OagProviderError('OAG_INVALID_DATE');
    }

    const url = new URL(OAG_ENDPOINT);

    const params = new URLSearchParams({
      version: 'v2',
      CodeType: 'IATA',
      Limit: String(pageSize)
    });

    if (direction === 'arrivals') {
      params.set('ArrivalAirport', airport);
      params.set('ArrivalDateTime', date);
    } else {
      params.set('DepartureAirport', airport);
      params.set('DepartureDateTime', date);
    }

    if (flightNumber) {
      const normalized = String(flightNumber)
        .toUpperCase()
        .replace(/\s+/g, '');

      const match = normalized.match(
        /^([A-Z][A-Z0-9]|[0-9][A-Z])(\d{1,4})$/
      );

      if (!match) {
        throw new OagProviderError(
          'OAG_INVALID_FLIGHT_NUMBER'
        );
      }

      params.set('CarrierCode', match[1]);
      params.set('FlightNumber', match[2]);
    }

    if (cursor != null) {
      if (
        typeof cursor !== 'string' ||
        cursor.length > 1024 ||
        !cursor.length
      ) {
        throw new OagProviderError('OAG_INVALID_CURSOR');
      }

      params.set('After', cursor);
    }

    url.search = params.toString();

    signal?.throwIfAborted();

    // Nessuna chiamata senza autorizzazione del budget.
    if (
      typeof authorizeRequest !== 'function' ||
      await authorizeRequest({signal}) !== true
    ) {
      throw new OagProviderError('OAG_BUDGET_DENIED');
    }

    signal?.throwIfAborted();

    const timeout = AbortSignal.timeout(timeoutMs);

    let response;

    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          'Subscription-Key': apiKey.trim(),
          Accept: 'application/json'
        },
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([signal, timeout])
          : timeout
      });

    } catch (error) {
      signal?.throwIfAborted();

      throw new OagProviderError(
        timeout.aborted
          ? 'OAG_TIMEOUT'
          : 'OAG_NETWORK_ERROR'
      );
    }

    if (!response.ok) {
      const error=new OagProviderError(`OAG_HTTP_${response.status}`,response.status);
      error.retryAfterSeconds=parseRetryAfter(response.headers?.get?.('Retry-After'));
      error.providerReason=await providerErrorCategory(response);
      throw error;
    }

    let payload;

    try {
      payload = await response.json();
    } catch {
      throw new OagProviderError('OAG_INVALID_JSON');
    }

    if (!Array.isArray(payload?.data)) {
      throw new OagProviderError(
        'OAG_INVALID_RESPONSE'
      );
    }

    let nextCursor = null;

    if (payload.paging?.next) {
      let next;

      try {
        next = new URL(payload.paging.next);
      } catch {
        throw new OagProviderError('OAG_INVALID_PAGING');
      }

      if (
        next.origin !== url.origin ||
        next.pathname !== url.pathname
      ) {
        throw new OagProviderError('OAG_INVALID_PAGING');
      }

      nextCursor = next.searchParams.get('After');

      if (!nextCursor || nextCursor === cursor) {
        throw new OagProviderError('OAG_INVALID_PAGING');
      }
    }

    return {
      provider: 'oag',
      data: payload.data,
      paging: {
        limit: pageSize,
        totalCount: payload.paging?.totalCount ?? null,
        totalPages: payload.paging?.totalPages ?? null,
        hasMore: Boolean(nextCursor),
        nextCursor
      }
    };
  }

  return { search };
}