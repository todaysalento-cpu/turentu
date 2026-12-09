
import {
 resolveEventSourceNavigation
} from './event-source-navigation.service.js';

const MAX_QUERY_PARAMETERS = 24;
const MAX_QUERY_VALUE_LENGTH = 256;

const SENSITIVE_PARAMETER =
 /auth|token|secret|password|passwd|credential|api[_-]?key|session|signature|email|oauth|cookie|jwt|access[_-]?key/i;

const SENSITIVE_VALUE =
 /(?:bearer\s+|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.)/i;

export function validateDynamicJobUrl(
 value,
 { allowedHosts = null } = {}
) {

 const navigation = resolveEventSourceNavigation(
  value,
  { allowedHosts }
 );

 if (!navigation) {

  return {
   valid: false,
   status: 'INVALID_NAVIGATION_URL',
   navigationUrl: null
  };

 }

 function reject(status) {

  return {
   valid: false,
   status,
   navigationUrl: null
  };

 }

 const url = new URL(navigation.navigationUrl);

 const parameters = [...url.searchParams.entries()];

 if (parameters.length > MAX_QUERY_PARAMETERS) {
  return reject('TOO_MANY_QUERY_PARAMETERS');
 }

 const seen = new Set();

 for (const [name, value] of parameters) {

  if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(name)) {
   return reject('INVALID_QUERY_PARAMETER');
  }

  if (SENSITIVE_PARAMETER.test(name)) {
   return reject('SENSITIVE_QUERY_PARAMETER');
  }

  const normalizedName = name.toLowerCase();

  if (seen.has(normalizedName)) {
   return reject('DUPLICATE_QUERY_PARAMETER');
  }

  seen.add(normalizedName);

  if (value.length > MAX_QUERY_VALUE_LENGTH) {
   return reject('QUERY_VALUE_TOO_LONG');
  }

  if (
   SENSITIVE_VALUE.test(value) ||
   /[\u0000-\u001f\u007f]/.test(value)
  ) {
   return reject('SENSITIVE_QUERY_VALUE');
  }

 }

 return {
  valid: true,
  status: 'VALID',
  navigationUrl: navigation.navigationUrl
 };

}
