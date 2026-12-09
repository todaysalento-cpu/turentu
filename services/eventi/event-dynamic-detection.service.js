
import { load } from 'cheerio';

const MAX_HTML_BYTES = 2097152;
const DETECTION_THRESHOLD = 45;

export function detectDynamicEventPage(
 html,
 {
  url = '',
  eventCount = 0
 } = {}
) {

 const reasons = [];

 let score = 0;

 function add(reason, weight) {

  reasons.push(reason);
  score += weight;

 }

 function result() {

  return {
   dynamic: score >= DETECTION_THRESHOLD,
   score: Math.min(score, 100),
   reasons
  };

 }

 if (
  typeof html !== 'string' ||
  !html.trim() ||
  Buffer.byteLength(html) > MAX_HTML_BYTES
 ) {
  return result();
 }

 if (eventCount > 0) {

  return {
   dynamic: false,
   score: 0,
   reasons: ['EVENTS_ALREADY_AVAILABLE']
  };

 }

 const $ = load(html);

 const scripts = $('script[src]');

 const inlineScripts = $('script:not([src])')
  .toArray()
  .slice(0, 30)
  .map(node => $(node).text().slice(0, 20000))
  .join('\n');

 const roots = $(
  '#root, #app, #__next, #__nuxt, ' +
  '[ng-version], app-root, [data-reactroot]'
 );

 const frameworkDetected =
  roots.length > 0 ||
  $('#__NEXT_DATA__, #__NUXT_DATA__').length > 0;

 const emptyRoot = roots.toArray().some(node =>
  $(node).text().trim().length < 80 &&
  !$(node).find('article, time[datetime]').length
 );

 if (emptyRoot) {
  add('EMPTY_APPLICATION_ROOT', 35);
 }

 if (frameworkDetected) {
  add('JAVASCRIPT_FRAMEWORK', 20);
 }

 if (
  /\bfetch\s*\(|\baxios\s*[.(]|\bXMLHttpRequest\b|\bajax\s*\(/i
   .test(inlineScripts)
 ) {
  add('INLINE_API_REQUESTS', 30);
 }

 const eventContainers = $(
  '[id*="event" i], [class*="event-list" i], ' +
  '[class*="event-grid" i], ' +
  '[id*="calendar" i], [id*="calendario" i], ' +
  '[id*="agenda" i], [class*="lista-eventi" i]'
 );

 const emptyEventContainer =
  eventContainers.toArray().some(node => {

   const container = $(node);

   return container.text().trim().length < 80 &&
    !container.find('article, time[datetime]').length;

  });

 if (emptyEventContainer) {
  add('EMPTY_EVENT_CONTAINER', 25);
 }

 const noScriptText = $('noscript').text();

 if (
  /javascript|enable scripts|abilita gli script/i
   .test(noScriptText)
 ) {
  add('JAVASCRIPT_REQUIRED', 25);
 }

 try {

  const page = new URL(url);

  if (page.hash.length > 1) {
   add('NAVIGATION_FRAGMENT', 20);
  }

 } catch {
  // URL non disponibile.
 }

 if (scripts.length > 0) {
  add('EXTERNAL_SCRIPTS', 15);
 }

 if ($('script[type="module"]').length > 0) {
  add('MODULE_SCRIPTS', 10);
 }

 const body = $('body').clone();

 body.find(
  'script, style, noscript, nav, header, footer, template'
 ).remove();

 const visibleText = body.text()
  .replace(/\s+/g, ' ')
  .trim();

 if (visibleText.length < 300) {
  add('LOW_STATIC_CONTENT', 15);
 }

 const javascriptEvidence =
  scripts.length > 0 ||
  frameworkDetected ||
  reasons.includes('INLINE_API_REQUESTS') ||
  reasons.includes('JAVASCRIPT_REQUIRED') ||
  reasons.includes('MODULE_SCRIPTS');

 if (!javascriptEvidence) {

  return {
   dynamic: false,
   score: Math.min(score, 100),
   reasons
  };

 }

 return result();

}
