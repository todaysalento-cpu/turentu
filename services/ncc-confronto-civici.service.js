export function normalizzaCivicoNcc(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toUpperCase();
  const m = v.match(/^(\d+)\s*([A-Z])?(?:\s*\/\s*([A-Z0-9]+))?$/);
  if (!m) return null;
  return m[1] + (m[2] || '') + (m[3] ? '/' + m[3] : '');
}

export function confrontaCiviciNcc(a, b) {
  const x = normalizzaCivicoNcc(a);
  const y = normalizzaCivicoNcc(b);
  return x !== null && y !== null && x === y;
}
