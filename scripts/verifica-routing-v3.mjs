import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
const env = process.env;
const config = {
  google: Boolean(env.GOOGLE_MAPS_API_KEY?.trim()),
  geoapify: Boolean(env.GEOAPIFY_API_KEY?.trim()),
  fallback: env.GEO_FALLBACK_ENABLED === 'true',
  redisConfigurato: Boolean(env.REDIS_URL),
};
console.log(config);
if (!process.argv.includes('--live')) process.exit(0);
const { getDurataDistanza } = await import('../utils/maps.util.js');
const { livelloPerKm } = await import('../services/search/popbus-livelli.js');
const pairs = [
  [8, 7],
  [8, 5],
  [8, 4],
  [8, 508],
  [8, 618],
  [618, 8],
];
async function run() {
  const rows = JSON.parse(
    readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''),
  );
  const nodes = new Map(rows.map((n) => [Number(n.id), n]));
  const results = [];
  for (const [a, b] of pairs) {
    const from = nodes.get(a),
      to = nodes.get(b);
    if (!from || !to) {
      results.push({ verso: a + '>' + b, esito: 'NODO ASSENTE' });
      continue;
    }
    const ev = from.evento ? from : to.evento ? to : null;
    if (
      ev &&
      (!(Date.parse(ev.inizio) > Date.now()) ||
        (from.evento && !(Date.parse(ev.fine) > Date.parse(ev.inizio))))
    )
      continue;
    const r = await getDurataDistanza(from, to);
    results.push({
      verso: a + '>' + b,
      provider: r.provider ?? '-',
      km: r.distanzaKm || '-',
      minuti: Math.ceil(r.durataMs / 60000) || '-',
      livello: livelloPerKm(r.distanzaKm) ?? '-',
      esito: r.provider ? 'DA VALIDARE' : (r.code ?? 'ROUTING ASSENTE'),
    });
    if (!r.provider || !process.argv.includes('--tutte')) break;
    await pause(1100);
  }
  console.table(results);
  return results.length &&
    results.every((r) => r.provider && r.provider !== '-')
    ? 0
    : 1;
}
const timeout = setTimeout(() => {
  console.log('Timeout diagnostica');
  process.exit(1);
}, 100000);
console.error = () => {};
try {
  process.exitCode = await run();
} catch {
  console.log('Verificare il file nodi.json e la configurazione locale');
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
  if (config.fallback && config.redisConfigurato) {
    const { redisClient } = await import('../redis.js');
    if (redisClient?.isOpen) redisClient.destroy();
  }
}
