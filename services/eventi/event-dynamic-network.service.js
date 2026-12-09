import https from 'node:https';
import dns from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import robotsParser from 'robots-parser';

const UA = 'Turentu-EventImageDiscovery/1.0';
export function validateDynamicUrl(value, domains) {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.port || u.username || u.password || !domains.has(u.hostname) || ipaddr.isValid(u.hostname)) throw new Error('URL_NOT_ALLOWED');
    u.hash = '';
    return u;
}
export function validateDynamicAddresses(addresses) {
    if (!addresses.length || addresses.some(a => !ipaddr.IPv4.isValid(a) || ipaddr.parse(a).range() !== 'unicast')) throw new Error('IP_NOT_ALLOWED');
    return addresses[0];
}
export function createDynamicNetwork({ domains, timeout = 25000, allowRedirects = true } = {}) {
    const allowed = new Set(domains);
    const deadline = Date.now() + Math.min(timeout, 25000);
    let requests = 0, bytes = 0;
    const robots = new Map();
    const last = new Map();
    let serial = Promise.resolve();
    const remaining = () => { const n = deadline - Date.now(); if (n <= 0) throw new Error('NETWORK_TIMEOUT'); return n; };
    async function raw(u, delay = 2000) {
        if (++requests > 30) throw new Error('REQUEST_LIMIT');
        const wait = Math.max(0, delay - (Date.now() - (last.get(u.hostname) || 0)));
        if (wait >= remaining()) throw new Error('NETWORK_TIMEOUT');
        if (wait) await new Promise(r => setTimeout(r, wait));
        last.set(u.hostname, Date.now());
        let timer;
        const address = await Promise.race([dns.resolve4(u.hostname), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), Math.min(5000, remaining())); })]).then(validateDynamicAddresses).finally(() => clearTimeout(timer));
        return new Promise((resolve, reject) => {
            const req = https.get(u, {agent:false, family:4, lookup:(_h,o,cb)=>o?.all ? cb(null,[{address,family:4}]) : cb(null,address,4), headers:{'User-Agent':UA,'Accept-Encoding':'identity'}}, res => {
                const chunks = []; let size = 0;
                res.on('data', chunk => { size += chunk.length; bytes += chunk.length; if (size > 2097152 || bytes > 8388608) req.destroy(new Error('BYTE_LIMIT')); else chunks.push(chunk); });
                res.on('error', reject); res.on('aborted', () => reject(new Error('RESPONSE_ABORTED')));
                res.on('end', () => resolve({status:res.statusCode, headers:res.headers, body:Buffer.concat(chunks)}));
            });
            const t = setTimeout(() => req.destroy(new Error('NETWORK_TIMEOUT')), remaining());
            req.on('error', reject); req.on('close', () => clearTimeout(t));
        });
    }
    async function read(value, method) {
        if (method !== 'GET') throw new Error('METHOD_NOT_ALLOWED');
        let u = validateDynamicUrl(value, allowed);
        for (let hop=0; hop<=3; hop++) {
            if (!robots.has(u.origin)) {
                const ru = new URL('/robots.txt',u);
                const r = await raw(ru);
                if (r.status !== 404 && (r.status !== 200 || !/^text\/plain\b/i.test(r.headers['content-type'] || '') || r.body.length > 524288 || (r.headers['content-encoding'] && r.headers['content-encoding'] !== 'identity'))) throw new Error('ROBOTS_UNAVAILABLE');
                robots.set(u.origin, robotsParser(ru.href,r.status===404?'':r.body.toString('utf8')));
            }
            const policy = robots.get(u.origin);
            if (policy.isAllowed(u.href,UA)!==true) throw new Error('ROBOTS_DENIED');
            const delay = Math.max(2000, Number(policy.getCrawlDelay(UA)||0)*1000);
            const r = await raw(u,delay);if ([301,302,303,307,308].includes(r.status)) {
    if (!allowRedirects) {
        throw new Error('API_REDIRECT_DENIED');
    }
    if (!r.headers.location) {
        throw new Error('REDIRECT_INVALID');
    }
    u = validateDynamicUrl(
        new URL(r.headers.location,u).href,
        allowed
    );
    continue;
}
    if (r.status === 429) {
    throw Object.assign(
        new Error('HTTP_RATE_LIMIT'),
        { code: 'HTTP_RATE_LIMIT' }
    );
}        
if (r.status!==200 || (r.headers['content-encoding'] && r.headers['content-encoding']!=='identity')) throw new Error('RESPONSE_NOT_ALLOWED');
            const type = String(r.headers['content-type']||'');
            if (!/^(text\/(html|javascript|css|plain)|application\/(javascript|x-javascript|json|[\w.+-]+\+json))(;|$)/i.test(type)) throw new Error('TYPE_NOT_ALLOWED');
            return {status:200,contentType:type,body:r.body,url:u.href};
        }
        throw new Error('REDIRECT_LIMIT');
    }
    return {read(value,{method='GET'}={}) { const result=serial.then(()=>read(value,method)); serial=result.catch(()=>{}); return result; }};
}
