// Seeded pseudo-random numbers for reproducible test interleavings (randomized interleaving tests).
// seededRandom(seed) is a raw mulberry32 stream in [0, 1); createRng(seed) wraps one with the
// helpers a randomized test needs. A string seed is hashed, so any printed seed can be re-run.

// mulberry32: small, fast, good enough for test interleavings.
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// FNV-1a, 32 bit.
export function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function createRng(seed) {
  const next = seededRandom(typeof seed === 'number' ? seed : hashString(String(seed)));
  const rng = {
    next,
    // Integer in [min, max], both inclusive.
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    chance: (p) => next() < p,
    pick: (list) => list[Math.floor(next() * list.length)],
    shuffle(list) {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
    // Picks a key of `weights` ({ name: weight }) with probability proportional to its weight.
    weighted(weights) {
      const entries = Object.entries(weights).filter(([, w]) => w > 0);
      let r = next() * entries.reduce((sum, [, w]) => sum + w, 0);
      for (const [name, w] of entries) {
        r -= w;
        if (r < 0) return name;
      }
      return entries[entries.length - 1][0];
    },
  };
  return rng;
}
