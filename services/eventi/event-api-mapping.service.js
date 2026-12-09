const pick = (o, keys) => keys.map(k => o?.[k]).find(v => v != null && v !== '');
function date(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{2})-(\d{2})-(\d{4})(?: (\d{2}):(\d{2}))?$/.exec(value);
  const iso = m ? `${m[3]}-${m[2]}-${m[1]}${m[4] ? `T${m[4]}:${m[5]}` : ''}` : value;
  const d = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(iso);
  if (!d) return null;
  const check = new Date(`${d[1]}-${d[2]}-${d[3]}T00:00:00Z`);
  if (!Number.isFinite(+check) || check.toISOString().slice(0,10)!==iso.slice(0,10) || +(d[4]||0)>23 || +(d[5]||0)>59 || +(d[6]||0)>59) return null;
  return iso;
}
export function mapApiEvent(record) {
  const title = pick(record,['nome','title','name','titolo']);
  const start = date(pick(record,['inizio','startDate','start_date','start','data_inizio']));
  if (typeof title !== 'string' || !title.trim() || !start) return null;
  const end = date(pick(record,['fine','endDate','end_date','end','data_fine']));
  const venue = pick(record,['sede','venue','location']) ?? {};
  const images = [record.card_images,record.hero_images,record.images,record.image].flat().filter(v=>typeof v==='string').filter(v=>{try {const u=new URL(v);return u.protocol==='https:' && !u.username && !u.password;}catch{return false;}});
  const categories = [record.categories,record.category].flat().map(v=>typeof v==='string'?v:v?.name).filter(v=>typeof v==='string');
  return {externalId:record.id == null ? null : String(record.id),title:title.trim(),start,end,timeNeedsReview:!start.includes('T') || /T00:00/.test(start) || (end && start.slice(0,10)!==end.slice(0,10)) || false,venue:typeof venue==='string'?venue:pick(venue,['nome','name']),city:pick(venue,['citta','city']),address:pick(venue,['indirizzo','address']),categories:[...new Set(categories)],imageCandidates:[...new Set(images)],descriptionHtml:typeof record.descrizione==='string'?record.descrizione:null};
}

const UNSAFE_PATH_KEYS = new Set([
 '__proto__',
 'constructor',
 'prototype'
]);

export function readApiField(record, path) {
 if (!Array.isArray(path) || !path.length || path.length > 12) {
  return undefined;
 }

 let value = record;

 for (const key of path) {
  if (
   typeof key !== 'string' ||
   !/^[a-zA-Z0-9_-]{1,80}$/.test(key) ||
   UNSAFE_PATH_KEYS.has(key) ||
   value == null ||
   typeof value !== 'object' ||
   !Object.hasOwn(value, key)
  ) {
   return undefined;
  }

  value = value[key];
 }

 return value;
}

function normalizeCoordinate(value, max) {
 if (
  !['string', 'number'].includes(typeof value) ||
  String(value).trim() === ''
 ) {
  return null;
 }

 const n = Number(value);

 return Number.isFinite(n) && Math.abs(n) <= max
  ? n
  : null;
}

function normalizeText(value) {
 return typeof value === 'string' && value.trim()
  ? value.trim()
  : null;
}

export function mapConfiguredApiEvent(record, fieldMapping) {
 if (!record || typeof record !== 'object') {
  return null;
 }

 const fields = fieldMapping?.fields;

 if (!fields || typeof fields !== 'object') {
  return mapApiEvent(record);
 }

 const get = field => readApiField(record, fields[field]);

 const title = normalizeText(get('title'));
 const start = date(get('start'));
 const end = date(get('end'));

 if (!title || !start) {
  return null;
 }

 const fallback = mapApiEvent(record);
 const rawId = get('externalId');

 const externalId =
  typeof rawId === 'string' && rawId.trim()
   ? rawId.trim()
   : Number.isSafeInteger(rawId)
    ? String(rawId)
    : null;

 const latitude = normalizeCoordinate(
  get('latitude'), 90
 );

 const longitude = normalizeCoordinate(
  get('longitude'), 180
 );

 const categories = [get('category')]
  .flat()
  .map(value =>
   typeof value === 'string'
    ? value.trim()
    : normalizeText(value?.name)
  )
  .filter(Boolean);

 return {
  externalId,
  title,
  start,
  end,

  timeNeedsReview:
   !start.includes('T') ||
   /T00:00/.test(start) ||
   Boolean(end && start.slice(0, 10) !== end.slice(0, 10)),

  venue: normalizeText(get('venue')),
  city: normalizeText(get('city')),
  address: normalizeText(get('address')),

  latitude: latitude !== null && longitude !== null
   ? latitude : null,

  longitude: latitude !== null && longitude !== null
   ? longitude : null,

  categories: [...new Set(categories)],

  imageCandidates: fallback?.imageCandidates ?? [],

  descriptionHtml: normalizeText(get('description'))
 };
}
