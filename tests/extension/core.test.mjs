import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import vm from "node:vm";
import {localBaseUrl, validateConfig, validateOverrides, isCartUrl, navigationStatus, leaseValid, jsonByteLength} from "../../extension/common.mjs";

const source = await readFile(new URL("../../extension/extractor.js", import.meta.url), "utf8");
const sandbox = {URL}; vm.createContext(sandbox); vm.runInContext(source, sandbox);
const p = sandbox.CartWatchExtractor;

test("local pairing accepts only loopback root URLs", () => {
  assert.equal(localBaseUrl("http://127.0.0.1:8766/"), "http://127.0.0.1:8766");
  assert.equal(localBaseUrl("http://localhost:8766"), "http://localhost:8766");
  for (const value of ["https://example.com", "http://127.0.0.1.evil.test:8766", "http://user:pw@localhost:8766", "http://localhost:8766/a", "http://localhost:8766/?token=x", "file:///tmp/api", "http://192.168.1.1:8766"]) {
    assert.throws(() => localBaseUrl(value), undefined, value);
  }
});
test("configuration rejects executable/unknown override fields and malformed identities", () => {
  assert.throws(() => validateOverrides({script: ["alert(1)"]}));
  assert.throws(() => validateOverrides({rows: ".row"}));
  assert.throws(() => validateOverrides({skuAttributes: ["onclick"]}));
  assert.throws(() => validateConfig({token: "secret", accountKey: "default"}));
  assert.throws(() => validateConfig({accountKey: "../another-account"}));
  assert.deepEqual(validateOverrides({rows: [".row"], countIsDistinctLines: true}), {rows: [".row"], countIsDistinctLines: true});
});
test("cart and login URLs cannot be confused with arbitrary websites", () => {
  assert.equal(isCartUrl("https://cart.jd.com/cart_index?x=1", "jd"), true);
  assert.equal(isCartUrl("https://cart.jd.hk/cart_index", "jd"), true);
  assert.equal(isCartUrl("https://cart.jd.hk/cart_index", "taobao"), false);
  assert.equal(isCartUrl("https://cart.jd.hk/checkout", "jd"), false);
  assert.equal(isCartUrl("https://cart.jd.hk.example.invalid/cart_index", "jd"), false);
  assert.equal(isCartUrl("https://cart.taobao.com/cart.htm", "taobao"), true);
  assert.equal(isCartUrl("https://cart.jd.com.evil.test/cart_index", "jd"), false);
  assert.equal(isCartUrl("https://user@cart.jd.com/cart_index", "jd"), false);
  assert.equal(isCartUrl("https://cart.jd.com/checkout", "jd"), false);
  assert.equal(navigationStatus("https://passport.jd.com/new/login.aspx", "jd"), "needs_login");
  assert.equal(navigationStatus("https://login.taobao.com/member/login.jhtml", "taobao"), "needs_login");
  assert.equal(navigationStatus("https://sec.jd.com/verify", "jd"), "verification_required");
  assert.equal(navigationStatus("https://evil.test/login", "jd"), "failed");
});
test("money conversion uses integer fen and rejects conditional/ambiguous amounts", () => {
  for (const [text, fen] of [["¥123.00", 12300], ["￥1,299.90", 129990], ["99.9元", 9990], ["CNY 0.01", 1], [" 123 . 00 ", 12300]]) {
    assert.equal(p.parsePrice(text), fen, text);
  }
  for (const text of ["0", "-9.99", "1.001", "1,00", "99-199", "99～199", "99起", "定金¥10", "¥12/月", "满199减30", "券后99", "预计到手99", "100 200", "1e4", "NaN", "Infinity", "¥99 / 件"]) {
    assert.equal(p.parsePrice(text), null, text);
  }
  for (const context of ["定金", "分期 每期", "每月99.00", "99.00/月", "预计到手", "参考价", "满200减30", "预售尾款", "小计", "合计", "共2件", "优惠金额", "优惠￥99", "USD 99", "99USD", "港币99元"]) assert.equal(p.parsePrice("99.00", context), null, context);
  assert.equal(p.parseQuantity("2"), 2);
  for (const value of ["", "0", "2件", "-1", "1.5"]) assert.equal(p.parseQuantity(value), null);
});
test("canonical product identity rejects cross-platform or hostile URLs", () => {
  assert.equal(p.canonicalProductLink("https://item.jd.com/123.html?utm=x", "jd").id, "123");
  assert.equal(p.canonicalProductLink("https://detail.tmall.com/item.htm?id=456&spm=x", "taobao").url, "https://item.taobao.com/item.htm?id=456");
  for (const href of ["javascript:alert(1)", "http://item.jd.com/123.html", "https://evil.test/123.html", "https://item.jd.com.evil.test/123.html"]) assert.equal(p.canonicalProductLink(href, "jd"), null);
  assert.equal(p.canonicalProductLink("https://item.taobao.com/item.htm?id=123", "jd"), null);
});
test("Taobao variant labels without actual values are not specific variants", () => {
  for (const value of ["", "商品规格", "颜色：", "颜色：；尺码：", "请选择颜色", "默认规格", "颜色：－－", "规格：ｓｋｕ"]) assert.equal(p.hasSpecificSpec(value), false, value);
  for (const value of ["颜色：白色；尺码：L", "L", "256GB", "红色"]) assert.equal(p.hasSpecificSpec(value), true, value);
});
test("scroll dedup rejects a changing price/quantity instead of producing a false drop", () => {
  const map = new Map(), rejected = new Set();
  const first = {product_id: "1", sku_id: "1", price_fen: 10000, quantity: 1, region_key: "default"};
  assert.equal(p.mergeItem(map, rejected, first), true);
  assert.equal(p.mergeItem(map, rejected, {...first}), false);
  assert.equal(map.size, 1);
  p.mergeItem(map, rejected, {...first, price_fen: 8000});
  assert.equal(map.size, 0); assert.equal(rejected.size, 1);
  p.mergeItem(map, rejected, first); assert.equal(map.size, 0);
});
test("scrolling to bottom alone does not claim complete coverage", () => {
  const args = {items: [{product_id: "1"}], errors: [], expectedCount: null, empty: false, reachedEnd: true, sawRows: true};
  assert.equal(p.finishCoverage(args).coverage, "unknown");
  assert.equal(p.finishCoverage({...args, expectedCount: 2}).coverage, "partial");
  assert.equal(p.finishCoverage({...args, expectedCount: 1}).coverage, "complete");
  assert.equal(p.finishCoverage({...args, expectedCount: 1, errors: ["missing row"]}).coverage, "partial");
  assert.equal(p.finishCoverage({...args, items: [], sawRows: false}).status, "adapter_unmatched");
  assert.equal(p.finishCoverage({...args, items: [], sawRows: false, empty: true}).expected_count, 0);
});
test("lease validation rejects missing and expired jobs", () => {
  assert.equal(leaseValid({lease_until: new Date(Date.now() + 1000).toISOString()}), true);
  assert.equal(leaseValid({lease_until: new Date(Date.now() - 1000).toISOString()}), false);
  assert.equal(leaseValid({lease_until: "nonsense"}), false);
});

test("snapshot limit counts UTF-8 bytes rather than JavaScript characters", () => {
  const value = {title: "商品😀"};
  assert.equal(jsonByteLength(value), Buffer.byteLength(JSON.stringify(value), "utf8"));
  assert.ok(jsonByteLength(value) > JSON.stringify(value).length);
});
