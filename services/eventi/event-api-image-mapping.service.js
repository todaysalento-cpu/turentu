
import { readApiField } from './event-api-mapping.service.js';

const IMAGE_KEYS = new Set([
 'image',
 'images',
 'cardimages',
 'heroimages',
 'cover',
 'coverimage',
 'poster',
 'locandina',
 'gallery',
 'thumbnail',
 'featuredimage',
 'banner',
 'photo',
 'photos',
 'immagine',
 'immagini',
 'copertina'
]);

const URL_KEYS = new Set([
 'url', 'src', 'href', 'original',
 'large', 'medium', 'full', 'thumbnail'
]);

const BLOCKED_KEYS = new Set([
 '__proto__', 'constructor', 'prototype'
]);

const normalize = key =>
 String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

function validKey(key) {
 return typeof key === 'string'
  && /^[a-zA-Z0-9_-]{1,80}$/.test(key)
  && !BLOCKED_KEYS.has(key);
}

function normalizeImageUrl(value) {
 if (
  typeof value !== 'string' ||
  value.length > 2048
 ) return null;

 try {
  const u = new URL(value);

  if (
   u.protocol !== 'https:' ||
   u.username ||
   u.password ||
   u.port
  ) return null;

  u.hash = '';

  return u.href;
 } catch {
  return null;
 }
}

function collectImageUrls(value) {
 const urls = new Set();
 let visited = 0;

 function walk(node, depth) {
  if (
   node == null ||
   depth > 5 ||
   visited >= 200 ||
   urls.size >= 30
  ) return;

  visited++;

  if (typeof node === 'string') {
   const url = normalizeImageUrl(node);
   if (url) urls.add(url);
   return;
  }

  if (Array.isArray(node)) {
   for (const child of node.slice(0, 30)) {
    walk(child, depth + 1);
   }
   return;
  }

  if (typeof node === 'object') {
   for (const [key, child] of Object.entries(node).slice(0, 40)) {
    if (!validKey(key)) continue;

    const name = normalize(key);

    if (URL_KEYS.has(name) || IMAGE_KEYS.has(name)) {
     walk(child, depth + 1);
    }
   }
  }
 }

 walk(value, 0);

 return [...urls];
}

export function inferImageMapping(records) {
 if (!Array.isArray(records) || !records.length) {
  return { paths: [] };
 }

 const sample = records.slice(0, 30);
 const votes = new Map();

 for (const record of sample) {
  let visited = 0;

  function walk(node, path, depth) {
   if (
    !node ||
    typeof node !== 'object' ||
    Array.isArray(node) ||
    depth > 4 ||
    visited >= 200
   ) return;

   visited++;

   for (const [key, value] of Object.entries(node).slice(0, 60)) {
    if (!validKey(key)) continue;

    const next = [...path, key];

    if (IMAGE_KEYS.has(normalize(key))) {
     if (collectImageUrls(value).length) {
      const id = JSON.stringify(next);

      const vote = votes.get(id) ?? {
       path: next,
       hits: 0
      };

      vote.hits++;
      votes.set(id, vote);
     }
    }

    if (value && typeof value === 'object') {
     walk(value, next, depth + 1);
    }
   }
  }

  walk(record, [], 0);
 }

 const paths = [...votes.values()]
  .filter(v => v.hits / sample.length >= 0.3)
  .sort((a, b) =>
   b.hits - a.hits ||
   a.path.length - b.path.length
  )
  .slice(0, 12)
  .map(v => v.path);

 return { paths };
}

export function extractMappedImages(record, imageMapping) {
 const urls = new Set();

 if (!Array.isArray(imageMapping?.paths)) {
  return [];
 }

 for (const path of imageMapping.paths.slice(0, 12)) {
  const value = readApiField(record, path);

  for (const url of collectImageUrls(value)) {
   urls.add(url);

   if (urls.size >= 30) {
    return [...urls];
   }
  }
 }

 return [...urls];
}
