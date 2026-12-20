// TEST-ONLY clock for an isolated server (docs/gohan/61 step 0): `node --import tsx --import ./tests/e2e/fixed_now.mjs ...`
// with GOHAN_TEST_NOW=<ISO time> makes `new Date()` / `Date.now()` start from that moment (the clock still runs), so a
// Sunday or Monday home page can be checked on any day. Never imported by the product; without the variable it does nothing.
const target = process.env.GOHAN_TEST_NOW;
if (target) {
  const Real = Date;
  const off = Real.parse(target) - Real.now();
  if (!Number.isFinite(off)) throw new Error(`GOHAN_TEST_NOW is not a time: ${target}`);
  globalThis.Date = class extends Real {
    constructor(...a) {
      if (a.length) super(...a);
      else super(Real.now() + off);
    }
    static now() { return Real.now() + off; }
  };
}
