
const MAX_URL_LENGTH = 4096;
const MAX_FRAGMENT_LENGTH = 256;

const SENSITIVE_FRAGMENT =
 /auth|login|token|secret|password|credential|api[_-]?key|session|signature|email|oauth/i;

export function normalizeDynamicRenderUrl(
 value,
 { preserveFragment = false } = {}
) {
 if (
  typeof value !== 'string' ||
  !value.trim() ||
  value.length > MAX_URL_LENGTH
 ) {
  throw new Error('RENDER_URL_INVALID');
 }

 let url;

 try {
  url = new URL(value);
 } catch {
  throw new Error('RENDER_URL_INVALID');
 }

 if (
  url.protocol !== 'https:' ||
  url.username ||
  url.password ||
  url.port
 ) {
  throw new Error('RENDER_URL_INVALID');
 }

 if (preserveFragment !== true) {
  url.hash = '';
 } else if (url.hash) {

  const fragment = url.hash.slice(1);

  if (fragment.length > MAX_FRAGMENT_LENGTH) {
   throw new Error('RENDER_FRAGMENT_TOO_LONG');
  }

  if (
   !/^[a-zA-Z0-9_./-]+$/.test(fragment) ||
   SENSITIVE_FRAGMENT.test(fragment) ||
   fragment.split('/').some(
    part => part === '.' || part === '..'
   )
  ) {
   throw new Error('RENDER_FRAGMENT_INVALID');
  }
 }

 if (url.href.length > MAX_URL_LENGTH) {
  throw new Error('RENDER_URL_TOO_LONG');
 }

 return url.href;
}
