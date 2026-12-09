
import { load } from 'cheerio';

const MAX_HTML_BYTES = 2 * 1024 * 1024;

export function validateRenderedHtml(html) {

 function reject(status) {

  return {
   valid: false,
   status,
   html: null,
   bytes: 0
  };

 }

 if (typeof html !== 'string') {
  return reject('INVALID_HTML_TYPE');
 }

 const bytes = Buffer.byteLength(html, 'utf8');

 if (bytes > MAX_HTML_BYTES) {
  return reject('HTML_TOO_LARGE');
 }

 if (!html.trim()) {
  return reject('EMPTY_HTML');
 }

 if (html.includes('\u0000')) {
  return reject('INVALID_HTML_CONTENT');
 }

 if (!/<html(?:\s|>)/i.test(html)) {
  return reject('INVALID_HTML_DOCUMENT');
 }

 try {

  const $ = load(html);

  const title = $('title')
   .first()
   .text()
   .trim()
   .toLowerCase();

  if (
   /^(access denied|forbidden|just a moment\.{0,3}|attention required!?|403 forbidden|429 too many requests)$/i
    .test(title)
  ) {
   return reject('BLOCKED_PAGE');
  }

  if (
   $('#challenge-form, #cf-challenge-running, #cf-challenge-stage')
    .length
  ) {
   return reject('CHALLENGE_PAGE');
  }

  const body = $('body').clone();

  body.find(
   'script, style, noscript, template, svg'
  ).remove();

  const visibleText = body
   .text()
   .replace(/\s+/g, ' ')
   .trim();

  const structuredData = $(
   'script[type="application/ld+json"],' +
   'script#__NEXT_DATA__[type="application/json"],' +
   '[itemscope][itemtype]'
  ).length > 0;

  const semanticContent = $(
   'article, time[datetime], [itemprop="startDate"]'
  ).length > 0;

  if (
   !visibleText &&
   !structuredData &&
   !semanticContent
  ) {
   return reject('EMPTY_RENDERED_CONTENT');
  }

  return {
   valid: true,
   status: 'VALID',
   html,
   bytes
  };

 } catch {

  return reject('HTML_PARSE_FAILED');

 }

}
