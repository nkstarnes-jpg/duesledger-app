/**
 * Natural ordering for unit labels: "Unit 2" sorts before "Unit 10".
 * Plain text ordering puts 1, 10, 11, … 2, 20 — wrong for every
 * screen that lists units. Compare chunk by chunk, numbers as numbers.
 */
export function naturalUnitCompare(a: string, b: string): number {
  const chunks = (s: string) => s.match(/\d+|\D+/g) ?? [];
  const ac = chunks(a);
  const bc = chunks(b);
  for (let i = 0; i < Math.min(ac.length, bc.length); i++) {
    const x = ac[i];
    const y = bc[i];
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return ac.length - bc.length;
}
