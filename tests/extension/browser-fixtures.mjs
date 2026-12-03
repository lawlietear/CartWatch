// Optional real-browser DOM fixture test. Does not visit or authenticate to JD/Taobao.
import {createRequire} from "node:module";
import {existsSync, readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import path from "node:path";
const require = createRequire(import.meta.url);
let playwright;
try { playwright = require("playwright"); }
catch {
  try { playwright = require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES || "", "playwright")); }
  catch { console.error("NOT RUN: Playwright is not installed. Install it before running DOM fixtures."); process.exit(2); }
}
const executablePath = process.env.CARTWATCH_CHROMIUM || playwright.chromium.executablePath();
if (!existsSync(executablePath)) {
  console.error("NOT RUN: Chromium is unavailable. Set CARTWATCH_CHROMIUM to an installed executable."); process.exit(2);
}
const browser = await playwright.chromium.launch({headless: true, executablePath});
try {
  const page = await browser.newPage();
  const script = fileURLToPath(new URL("../../extension/extractor.js", import.meta.url));
  async function extract(html, platform, overrides = {}) {
    await page.setContent(html);
    await page.addScriptTag({path: script});
    return page.evaluate(({platform, overrides}) => CartWatchExtractor.extractPage(document, platform, overrides), {platform, overrides});
  }
  const jd = (price = "¥123.00", extra = "", quantity = "2") => `<div class="cart-item-list"><div class="item-item" data-sku="123"><div class="p-name"><a href="https://item.jd.com/123.html">示例商品</a></div><div class="p-props">黑色</div><div class="p-price"><strong>${price}</strong>${extra}</div><div class="p-quantity"><input value="${quantity}"></div></div></div>`;
  let result = await extract(jd(), "jd");
  assert.equal(result.items.length, 1); assert.equal(result.items[0].price_fen, 12300); assert.equal(result.items[0].quantity, 2);
  result = await extract(jd().replace('<div class="p-name">', '<div class="p-img"><img data-lazy-img="https://img10.360buyimg.com/n7/jfs/synthetic-headphones.jpg"></div><div class="p-name">'), "jd");
  assert.equal(result.items[0].image_url, "https://img10.360buyimg.com/n7/jfs/synthetic-headphones.jpg", "京东懒加载图片应随商品行提取");
  result = await extract(jd().replace('<div class="p-name">', '<div class="p-img"><img data-src="https://outside.example.invalid/product.jpg"></div><div class="p-name">'), "jd");
  assert.equal(result.items.length, 1); assert.equal("image_url" in result.items[0], false, "未允许的商品图来源不能影响有效价格行");
  for (const [price, extra] of [["¥99—199", ""], ["¥20", "定金"], ["¥99", "分期每期"], ["¥99", "预计到手"], ["¥99", "/月"], ["99", "USD"], ["99", "优惠金额"]]) {
    result = await extract(jd(price, extra), "jd"); assert.equal(result.items.length, 0, price + extra);
  }
  result = await extract(jd("¥99", "", ""), "jd"); assert.equal(result.items.length, 0);
  const tb = (spec = "", sku = "") => `<div id="J_OrderList"><div class="item-content" data-itemid="456" ${sku ? `data-skuid="${sku}"` : ""}><a class="item-title" href="https://item.taobao.com/item.htm?id=456">淘宝示例</a><div class="item-price"><strong class="price-now">¥50.00</strong></div><div class="item-props">${spec}</div><div class="item-amount"><input value="1"></div></div></div>`;
  result = await extract(tb(), "taobao"); assert.equal(result.items.length, 1); assert.equal(result.items[0].variant_unlisted, true, "单行未显示规格商品使用独立身份");
  result = await extract(tb("商品规格"), "taobao"); assert.equal(result.items.length, 0);
  result = await extract(tb("颜色：白色；尺码：L"), "taobao"); assert.equal(result.items.length, 1);
  result = await extract(tb("颜色：白色；尺码：L").replace('<a class="item-title"', '<div class="item-pic"><img data-ks-lazyload="https://img.alicdn.com/imgextra/synthetic-coffee.jpg"></div><a class="item-title"'), "taobao");
  assert.equal(result.items[0].image_url, "https://img.alicdn.com/imgextra/synthetic-coffee.jpg", "淘宝懒加载图片应随商品行提取");
  result = await extract(tb("", "789"), "taobao"); assert.equal(result.items[0].sku_id, "789");
  result = await extract(jd() + '<div class="p-price"><strong>¥1.00</strong></div>', "jd");
  assert.equal(result.items[0].price_fen, 12300, "outside-row price must not contaminate item");
  result = await extract('<div id="captcha">请完成安全验证</div>' + jd(), "jd");
  assert.equal(result.state, "verification_required"); assert.equal(result.items.length, 0);
  result = await extract(jd().replace('<strong>¥123.00</strong>', '<strong data-unit-price="99.00">¥123.00</strong>'), "jd");
  assert.equal(result.items.length, 0, "stale data-unit-price must not override the visible price");
  assert.equal(result.invalidKeys[0], "123|123");
  result = await extract('<div style="opacity:0">' + jd("¥1.00") + '</div>' + jd("¥123.00"), "jd");
  assert.equal(result.items.length, 1); assert.equal(result.items[0].price_fen, 12300, "invisible ancestor must exclude hidden placeholder rows");

  const jdModern = (label = "PLUS到手价", state = "", id = "123") => `<div class="_row_hash_40 _good_hash_6" data-rowgid="opaque-marker">
    <input type="checkbox" ${state ? "disabled" : ""}><a class="_goodTitle_hash_1" href="https://item.jd.com/${id}.html">示例产品</a>
    <div class="_extra-select_hash_1"><span class="_label_hash_13">商品</span><span class="_txt_hash_20">黑色</span></div>
    <a class="_extraLink_hash_19" href="https://item.jd.com/456.html">赠品</a>
    <div class="_flexPriceAndPromotion_hash_61">${state || `<div class="_price-container_hash_5">
      <span class="_p-price-cont_hash_12"><span class="_price-normal_hash_18">¥123.00</span>${label ? `<span class="_price-icon_hash_46">${label}</span>` : ""}</span>
      <span class="_price-prim_hash_36">¥149.00</span></div><span>满199减30</span>`}</div>
    ${state ? "" : '<div class="_cart-number_hash_1"><input value="2"></div>'}
    </div>`;
  result = await extract(jdModern(), "jd");
  assert.equal(result.items.length, 1, "gift SKU is separate from the cart line");
  assert.equal(result.items[0].sku_id, "123");
  assert.equal(result.items[0].spec_text, "黑色");
  assert.equal(result.items[0].quantity, 2);
  assert.equal(result.items[0].price_fen, 12300, "do not use the original amount or savings");
  assert.equal(result.items[0].price_kind, "jd_plus_estimate");
  result = await extract(jdModern("分期每月价"), "jd");
  assert.equal(result.items.length, 0, "an unrecognized price label has no trusted unit price");

  // Exercise the actual content collector with real layout, scroll events and
  // delayed DOM changes in an isolated document with a synthetic location input.
  // No shopping site is contacted and no account session is used.
  const contentScript = fileURLToPath(new URL("../../extension/content.js", import.meta.url));
  async function collect(html, setup, selectors = {}, cartUrl = "https://cart.jd.com/cart_index") {
    // Managed test browsers can prohibit navigation even to loopback. Render
    // the fixture in about:blank; inject only the collector's location input.
    await page.goto("about:blank");
    await page.setContent(html);
    await page.evaluate(() => {
      window.__cwResult = null;
      window.chrome = {runtime: {id: "fixture", onMessage: {addListener(fn) { window.__cwListener = fn; }},
        async sendMessage(message) { window.__cwResult = message.payload; return {ok: true}; }}};
    });
    await page.addScriptTag({path: script});
    await page.addScriptTag({path: fileURLToPath(new URL("../../extension/stability.js", import.meta.url))});
    await page.addScriptTag({path: fileURLToPath(new URL("../../extension/evidence.js", import.meta.url))});
    await page.addScriptTag({content: "(function(location){"+readFileSync(contentScript,"utf8")+"})(new URL("+JSON.stringify(cartUrl)+"));"});
    if (setup) await setup(page);
    await page.evaluate(selectors => {
      window.__cwListener({type: "CW_COLLECT", platform: "jd", jobId: "fixture-job", runId: "fixture-run", deadline: Date.now() + 20000, selectors, regionKey: "default"}, {id: "fixture"}, response => { window.__cwAccepted = response; });
    }, selectors);
    await page.waitForFunction(() => window.__cwResult !== null, null, {timeout: 25000});
    return page.evaluate(() => ({payload: window.__cwResult, accepted: window.__cwAccepted, scrollTop: document.querySelector("#inner")?.scrollTop}));
  }

  let collected = await collect('<div class="cart-empty">购物车还是空的</div>', async page => {
    await page.evaluate(html => { setTimeout(() => { document.body.innerHTML = html; }, 1800); }, jd());
  });
  assert.equal(collected.accepted.accepted, true);
  assert.equal(collected.payload.items.length, 1, "a transient empty placeholder must not end the scan before the cart loads");

  collected = await collect('<div id="mount"></div>', async page => {
    await page.evaluate(() => {
      setTimeout(() => {
        document.querySelector("#mount").innerHTML = '<div id="inner" style="height:100px;overflow:auto;position:relative"><div style="height:600px"></div><div id="card" style="position:absolute;left:0;right:0;top:0"></div></div>';
        const scroller = document.querySelector("#inner"), card = document.querySelector("#card");
        const render = () => {
          const id = String(Math.min(6, Math.floor(scroller.scrollTop / 100) + 1));
          card.style.top = scroller.scrollTop + "px";
          card.innerHTML = `<div class="item-item" data-sku="${id}"><div class="p-name"><a href="https://item.jd.com/${id}.html">商品${id}</a></div><div class="p-price"><strong>¥99.00</strong></div><div class="p-quantity"><input value="1"></div></div>`;
        };
        scroller.addEventListener("scroll", render); render();
      }, 1500);
    });
  }, {rows: [".item-item"], scrollContainer: ["#inner"]});
  assert.deepEqual(collected.payload.items.map(row => row.product_id).sort(), ["1", "2", "3", "4", "5", "6"], "late-mounted short virtual scroller must cover every row without jumping");
  assert.ok(collected.scrollTop >= 500);
  assert.equal(collected.payload.coverage, "unknown", "fixture scrolling still cannot prove site cart totals");

  collected = await collect(jd("¥99.00"), async page => {
    await page.evaluate(() => { setTimeout(() => { document.querySelector(".p-price strong").textContent = "¥99—199"; }, 1800); });
  });
  assert.equal(collected.payload.items.length, 0, "a previously read price that becomes ambiguous must not survive in the snapshot");
  assert.ok(collected.payload.errors.some(message => message.includes("本轮已读取商品")), JSON.stringify(collected));
  collected = await collect('<div class="_cartNum_hash_29"><span class="number">(2)</span></div>'
    + '<div class="_infiniteScroll_center_hash" style="min-height:1800px">' + jdModern() + '</div>', async page => {
    await page.evaluate(secondRow => {
      const scroller = document.scrollingElement;
      const appendAtBottom = () => {
        if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 4) return;
        window.removeEventListener("scroll", appendAtBottom);
        document.querySelector('[class*="_infiniteScroll_center_"]').insertAdjacentHTML("beforeend", secondRow);
      };
      window.addEventListener("scroll", appendAtBottom);
    }, jdModern("", "商品补货中", "789"));
  }, {}, "https://cart.jd.hk/cart_index");
  assert.equal(collected.payload.coverage, "complete");
  assert.equal(collected.payload.expected_count, 2);
  assert.equal(collected.payload.items.length, 1);
  assert.equal(collected.payload.items[0].cart_position, 1);
  const audit = collected.payload.availability_audit;
  assert.deepEqual(audit.first, audit.second);
  assert.deepEqual(audit.first.rows[0].controls, {checkbox: "disabled", quantity: "missing", price: "missing"});
  console.log("PASS: real Chromium DOM fixtures plus 4 collector scenarios (synthetic pages only; no live account acceptance).");
} finally { await browser.close(); }
