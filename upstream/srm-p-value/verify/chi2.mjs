// Pearson chi-square p-value, written independently of Flagsmith's stats.py (no shared code).

// Regularised upper incomplete gamma Q(a, x) by series / continued fraction (Numerical Recipes),
// so the chi-square survival function works for any degrees of freedom.
export function lnGamma(z) {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let x = z, y = z, tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (const c of g) ser += c / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}
export function gammaQ(a, x) {
  if (x <= 0) return 1;
  if (x < a + 1) {
    let sum = 1 / a, del = sum, ap = a;
    for (let i = 0; i < 1000; i++) { ap += 1; del *= x / ap; sum += del; if (Math.abs(del) < Math.abs(sum) * 1e-15) break; }
    return 1 - sum * Math.exp(-x + a * Math.log(x) - lnGamma(a));
  }
  let b = x + 1 - a, c = 1 / 1e-300, d = 1 / b, h = d;
  for (let i = 1; i < 1000; i++) {
    const an = -i * (i - a); b += 2;
    d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d; const del = d * c; h *= del; if (Math.abs(del - 1) < 1e-15) break;
  }
  return Math.exp(-x + a * Math.log(x) - lnGamma(a)) * h;
}
/** Pearson chi-square p-value of observed counts against expected shares (arms with share > 0). */
export function chiSquareP(observed, shares) {
  const keys = Object.keys(shares).filter((k) => shares[k] > 0);
  const outside = Object.entries(observed).some(([k, n]) => !keys.includes(k) && n > 0);
  if (outside) return { p: 0, stat: Infinity, df: keys.length - 1, note: 'exposures in a variant with no share' };
  const total = keys.reduce((s, k) => s + (observed[k] ?? 0), 0);
  const stat = keys.reduce((s, k) => s + ((observed[k] ?? 0) - total * shares[k]) ** 2 / (total * shares[k]), 0);
  return { p: gammaQ((keys.length - 1) / 2, stat / 2), stat, df: keys.length - 1 };
}

