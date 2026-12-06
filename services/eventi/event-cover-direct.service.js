import { load } from 'cheerio';

const normalize = value => String(value ?? '').normalize('NFD')
  .replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const italianDate = new Intl.DateTimeFormat('it-IT', {
  timeZone: 'Europe/Rome', day: 'numeric', month: 'long', year: 'numeric'
});

const detailPath = /\/(?:event[io]?|events|concert[io]|spettacol[io])\/[^/]+(?:\/[^/]+)*\/?$/iu;

function eventTitleMatches(value, event) {
  const title = normalize(event.titolo);
  const text = normalize(value);
  if (!title) return false;
  if (text === title || (title.length >= 8 && text.startsWith(title+' '))) return true;
  const [artist, edition] = String(event.titolo).split(/\s+[-–—]\s+/u, 2);
  const year = edition?.match(/\b20\d{2}\b/u)?.[0];
  const artistName = normalize(artist);
  return Boolean(year && artistName.length >= 3 && text.startsWith(artistName+' ') &&
    text.split(' ').includes(year));
}

export function isEventCoverDetail(page, event, resultTitle = '') {
  if (!detailPath.test(page.pathname)) return false;
  return eventTitleMatches(page.pathname.split('/').filter(Boolean).at(-1), event) ||
    eventTitleMatches(resultTitle, event);
}

export function extractOfficialEventCovers(html, page, event, authorizeHost) {
  const candidates = new Map();
  if (!detailPath.test(page.pathname)) return candidates;
  const title = normalize(event.titolo);
  const city = normalize(event.citta);
  const date = new Date(event.data_inizio);
  if (!title || !city || !event.data_inizio || !Number.isFinite(date.getTime())) return candidates;

  const $ = load(html);
  $('nav, footer, aside, script, style, [role="navigation"]').remove();
  const heading = $('h1, h2').filter((_, node) => eventTitleMatches($(node).text(), event)).first();
  if (!heading.length) return candidates;

  const eventDate = normalize(italianDate.format(date));
  const hasText = (content, term) => (' '+content+' ').includes(' '+term+' ');
  const pageSlug = normalize(page.pathname.split('/').filter(Boolean).at(-1));
  if (!eventTitleMatches(pageSlug, event) && !pageSlug.replaceAll(' ', '').includes(title.replaceAll(' ', ''))) return candidates;
  const main = heading.closest('main, [role="main"], article');
  const scope = main.length ? main : $('body');
  const eventNodes = [];
  for (const node of scope.find('h1,h2,h3,h4,h5,h6,p,div,time,img,picture source,[style]').toArray()) {
    const element = $(node);
    if (/^h[1-6]$/u.test(node.name) && /^(?:scopri gli altri eventi|eventi correlati|altri eventi)\b/u.test(normalize(element.text()))) break;
    eventNodes.push(node);
  }
  const content = normalize(eventNodes.filter(node => !$(node).children().length)
    .map(node => $(node).text()).join(' '));
  if (!hasText(content, eventDate) || !hasText(normalize(scope.text()+' '+$('title').text()), city)) return candidates;

  function add(raw, evidence, score) {
    if (!raw || !URL.canParse(raw, page.href)) return;
    const url = new URL(raw, page.href);
    url.hash = '';
    if (!authorizeHost(url.href, page.href, page.hostname)) return;
    let filename;
    try { filename = normalize(decodeURIComponent(url.pathname.split('/').at(-1))); }
    catch { return; }
    if (/\b(?:logo|default|placeholder|banner|avatar|favicon|sponsor|advertisement)\b/u.test(filename+' '+evidence)) return;
    const distinctive = title.split(' ').filter(token => token.length >= 5 && !/^\d+$/u.test(token));
    if (!eventTitleMatches(evidence, event) && !distinctive.some(token => (hasText(filename, token) || hasText(filename, 'd'+token)))) return;
    candidates.set(url.href, Math.max(score, candidates.get(url.href) ?? 0));
  }

  for (const node of eventNodes) {
    const element = $(node);
    const evidence = normalize(element.attr('alt') ?? element.closest('picture').find('img').attr('alt'));
    for (const attr of ['src', 'data-src', 'data-lazy-src', 'data-original']) {
      if (node.name === 'img') add(element.attr(attr), evidence, 78);
    }
    for (const attr of ['srcset', 'data-srcset']) {
      if (!['img', 'source'].includes(node.name)) continue;
      for (const item of String(element.attr(attr) ?? '').split(/,\s*/u).slice(0, 8)) add(item.trim().split(/\s+/u)[0], evidence, 78);
    }
    for (const match of String(element.attr('style') ?? '').matchAll(/background-image\s*:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/giu)) {
      add(match[1].trim(), evidence, 74);
    }
  }
  for (const key of ['og:image', 'og:image:secure_url', 'twitter:image']) {
    add($(`meta[property="${key}"], meta[name="${key}"]`).first().attr('content'), normalize($('meta[property="og:image:alt"]').attr('content')), 74);
  }
  return candidates;
}
