
import test from 'node:test';
import assert from 'node:assert/strict';

import {
 validateRenderedHtml
} from '../services/eventi/event-rendered-html.service.js';

const MAX_BYTES = 2 * 1024 * 1024;

function document(body, title = 'Eventi Puglia') {
 return `<html><head><title>${title}</title></head><body>${body}</body></html>`;
}

const validHtml = document(
 '<article><h2>Concerto a Lecce</h2></article>'
);

const cases = [

 ['accepts ordinary HTML', validHtml, 'VALID'],

 ['accepts uppercase HTML',
  '<HTML><BODY>Eventi</BODY></HTML>',
  'VALID'],

 ['accepts HTML attributes',
  '<html lang="it"><body>Eventi</body></html>',
  'VALID'],

 ['accepts doctype',
  '<!DOCTYPE html>' + validHtml,
  'VALID'],

 ['rejects null', null, 'INVALID_HTML_TYPE'],

 ['rejects undefined', undefined, 'INVALID_HTML_TYPE'],

 ['rejects object', {}, 'INVALID_HTML_TYPE'],

 ['rejects array', [], 'INVALID_HTML_TYPE'],

 ['rejects Buffer',
  Buffer.from(validHtml),
  'INVALID_HTML_TYPE'],

 ['rejects empty string', '', 'EMPTY_HTML'],

 ['rejects whitespace', '   \n\t', 'EMPTY_HTML'],

 ['rejects plain text',
  'Calendario eventi',
  'INVALID_HTML_DOCUMENT'],

 ['rejects HTML fragment',
  '<article>Concerto</article>',
  'INVALID_HTML_DOCUMENT'],

 ['rejects JSON response',
  '{"events":[]}',
  'INVALID_HTML_DOCUMENT'],

 ['rejects null character',
  document('Evento\u0000'),
  'INVALID_HTML_CONTENT'],

 ['rejects oversized ASCII HTML',
  document('a'.repeat(MAX_BYTES)),
  'HTML_TOO_LARGE'],

 ['rejects oversized UTF-8 HTML',
  document('è'.repeat(MAX_BYTES / 2)),
  'HTML_TOO_LARGE'],

 ['rejects empty body',
  document(''),
  'EMPTY_RENDERED_CONTENT'],

 ['rejects whitespace body',
  document(' \n\t '),
  'EMPTY_RENDERED_CONTENT'],

 ['rejects script-only body',
  document('<script src="/app.js"></script>'),
  'EMPTY_RENDERED_CONTENT'],

 ['rejects style-only body',
  document('<style>body{color:red}</style>'),
  'EMPTY_RENDERED_CONTENT'],

 ['rejects empty application root',
  document('<div id="app"></div>'),
  'EMPTY_RENDERED_CONTENT'],

 ['rejects access denied',
  document('Access blocked', 'Access Denied'),
  'BLOCKED_PAGE'],

 ['rejects forbidden',
  document('Blocked', 'Forbidden'),
  'BLOCKED_PAGE'],

 ['rejects Cloudflare waiting page',
  document('Please wait', 'Just a moment...'),
  'BLOCKED_PAGE'],

 ['rejects attention required',
  document('Challenge', 'Attention Required!'),
  'BLOCKED_PAGE'],

 ['rejects HTTP 403 title',
  document('Blocked', '403 Forbidden'),
  'BLOCKED_PAGE'],

 ['rejects HTTP 429 title',
  document('Retry later', '429 Too Many Requests'),
  'BLOCKED_PAGE'],

 ['rejects challenge form',
  document('<form id="challenge-form"></form>'),
  'CHALLENGE_PAGE'],

 ['rejects Cloudflare challenge running',
  document('<div id="cf-challenge-running"></div>'),
  'CHALLENGE_PAGE'],

 ['rejects Cloudflare challenge stage',
  document('<div id="cf-challenge-stage"></div>'),
  'CHALLENGE_PAGE'],

 ['preserves JSON-LD',
  document(
   '<script type="application/ld+json">' +
   '{"@type":"Event","name":"Concerto"}' +
   '</script>'
  ),
  'VALID'],

 ['preserves Next.js structured data',
  document(
   '<script id="__NEXT_DATA__" type="application/json">' +
   '{"props":{}}</script>'
  ),
  'VALID'],

 ['preserves microdata',
  document(
   '<div itemscope itemtype="https://schema.org/Event">' +
   '<meta itemprop="name" content="Concerto">' +
   '</div>'
  ),
  'VALID'],

 ['accepts semantic time element',
  document('<time datetime="2099-12-20"></time>'),
  'VALID'],

 ['accepts semantic startDate',
  document('<meta itemprop="startDate" content="2099-12-20">'),
  'VALID'],

 ['accepts ordinary visible content',
  document('<div>Programmazione culturale</div>'),
  'VALID'],

 ['accepts Italian Unicode content',
  document('<article>Musica, città e società</article>'),
  'VALID']

];

for (const [name, input, expected] of cases) {

 test(name, () => {

  const result = validateRenderedHtml(input);

  assert.equal(result.status, expected);

  assert.equal(
   result.valid,
   expected === 'VALID'
  );

  if (result.valid) {

   assert.equal(result.html, input);

   assert.equal(
    result.bytes,
    Buffer.byteLength(input, 'utf8')
   );

  } else {

   assert.equal(result.html, null);
   assert.equal(result.bytes, 0);

  }

 });

}

test('accepts document at exact byte limit', () => {

 const empty = document('');

 const html = document(
  'a'.repeat(MAX_BYTES - Buffer.byteLength(empty))
 );

 assert.equal(Buffer.byteLength(html), MAX_BYTES);

 const result = validateRenderedHtml(html);

 assert.equal(result.valid, true);
 assert.equal(result.bytes, MAX_BYTES);

});

test('rejects document one byte above limit', () => {

 const empty = document('');

 const html = document(
  'a'.repeat(MAX_BYTES - Buffer.byteLength(empty) + 1)
 );

 assert.equal(
  validateRenderedHtml(html).status,
  'HTML_TOO_LARGE'
 );

});

test('does not execute embedded JavaScript', () => {

 const html = document(
  '<article>Concerto</article>' +
  '<script>throw new Error("EXECUTED")</script>'
 );

 const result = validateRenderedHtml(html);

 assert.equal(result.valid, true);
 assert.equal(result.html, html);

});

test('preserves original HTML without rewriting', () => {

 const html = document(
  '<article data-event="42">' +
  '<h2>Concerto &amp; spettacolo</h2>' +
  '<time datetime="2099-12-20T21:00:00"></time>' +
  '</article>'
 );

 assert.equal(
  validateRenderedHtml(html).html,
  html
 );

});
