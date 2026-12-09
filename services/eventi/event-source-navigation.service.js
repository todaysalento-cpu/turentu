
import {
 normalizeDynamicRenderUrl
} from './event-dynamic-url.service.js';

export function resolveEventSourceNavigation(
 value,
 {
  base,
  allowedHosts = null
 } = {}
) {

 if (
  typeof value !== 'string' ||
  !value.trim() ||
  value.length > 4096
 ) {
  return null;
 }

 try {

  const resolved = base
   ? new URL(value, base)
   : new URL(value);

  const navigationUrl = normalizeDynamicRenderUrl(
   resolved.href,
   { preserveFragment: true }
  );

  const parsed = new URL(navigationUrl);

  if (allowedHosts !== null) {

   const hosts = new Set(
    Array.from(allowedHosts)
     .filter(host => typeof host === 'string')
     .map(host => host.trim().toLowerCase())
   );

   if (!hosts.has(parsed.hostname)) {
    return null;
   }

  }

  const fragment = parsed.hash || null;

  parsed.hash = '';

  return {
   httpUrl: parsed.href,
   navigationUrl,
   hostname: parsed.hostname,
   fragment,
   hasFragment: fragment !== null
  };

 } catch {

  return null;

 }

}
