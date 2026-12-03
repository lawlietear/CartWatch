/* Pure two-observation gate. No navigation, timers, storage or network. */
(() => {
  if (globalThis.CartWatchStability) return;
  const fields = ["product_id", "sku_id", "spec_text", "quantity", "price_fen", "price_kind", "region_key", "price_text"];
  const signature = row => JSON.stringify(fields.map(key => row[key] ?? ""));
  function frame(result) {
    const map = new Map(), invalid = new Set(result.invalidKeys || []);
    for (const row of result.items || []) {
      const key = CartWatchExtractor.identity(row), old = map.get(key);
      if (old && signature(old) !== signature(row)) invalid.add(key);
      map.set(key, row);
    }
    for (const key of invalid) map.delete(key);
    return {map, invalid};
  }
  function compare(first, second) {
    const a = frame(first), b = frame(second), stable = [], uncertain = [];
    const keys = new Set([...a.map.keys(), ...b.map.keys(), ...a.invalid, ...b.invalid]);
    for (const key of keys) {
      if (a.invalid.has(key) || b.invalid.has(key)) uncertain.push({key, code: "invalid_row"});
      else if (!a.map.has(key) || !b.map.has(key)) uncertain.push({key, code: "row_disappeared"});
      else if (signature(a.map.get(key)) !== signature(b.map.get(key))) uncertain.push({key, code: "unstable_row"});
      else stable.push(b.map.get(key));
    }
    return {stable, uncertain};
  }
  globalThis.CartWatchStability = Object.freeze({compare, signature});
})();
