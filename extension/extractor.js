/* No network, no cookies, no extension storage. This file reads only visible DOM. */
(() => {
  if (globalThis.CartWatchExtractor) return;
  const TAOBAO_SPEC = [".trade-cart-item-sku-old", ".item-props", ".sku-info", "[data-spec]"];
  const JD_CART_ROW = "[data-rowgid][class*='_row_'][class*='_good_']";
  const JD_PRICE = "[class*='_price-container_'] [class*='_p-price-cont_'] > [class*='_price-normal_']";
  const JD_PRICE_LABEL = "[class*='_price-icon_']";
  const JD_PROMOTION_KINDS = new Map([
    ["到手价", "coupon_estimate"],
    ["PLUS到手价", "jd_plus_estimate"],
    ["政府补贴价", "jd_government_estimate"],
    ["新人到手价", "jd_newcomer_estimate"],
    ["补贴到手价", "jd_subsidy_estimate"],
    ["补贴领后价", "jd_claimed_subsidy_estimate"],
    ["补贴价", "jd_subsidized_display"],
    ["会员到手价", "jd_member_estimate"],
    ["Lv1会员到手价", "jd_lv1_member_estimate"],
    ["秒杀价", "jd_flash_sale_display"],
    ["套装价", "jd_bundle_display"],
    ["套装到手价", "jd_bundle_estimate"],
  ]);
  const COMMON = {
    shop: [".shop-name", ".shop-info .shop-name", "[data-shop-name]"],
    empty: [".cart-empty", ".cart-empty-tip", ".empty-cart"],
    loading: ["[aria-busy='true']", ".loading:not([style*='display: none'])"],
    expectedCount: ["[data-cart-total-items]"], countIsDistinctLines: false,
    scrollContainer: [],
    verification: ["#nocaptcha", "#nc_1_wrapper", "#captcha", "[id*='baxia']", ".J_MIDDLEWARE_FRAME_WIDGET"],
    login: ["form[action*='login']", "input[type='password']"],
    quantityAttributes: ["data-quantity"],
  };
  const DEFAULTS = {
    jd: {...COMMON,
      rows: [JD_CART_ROW, ".cart-item-list .item-item", ".item-list .item-item", ".item-item[data-sku]"],
      title: ["a[class*='_goodTitle_']", ".p-name a", ".goods-name a", "a[href*='item.jd.com/']"],
      price: [JD_PRICE, ".p-price .jd-price", ".p-price strong", ".p-price .price", "[data-unit-price]"],
      priceContext: [".p-price", "[data-price-context]"],
      spec: ["[class*='_extra-select_'] > [class*='_txt_']", ".p-props .props-txt", ".p-props", "[data-spec]"],
      quantity: ["[class*='_cart-number_'] input", ".p-quantity input", ".quantity-form input", "input.itxt", "[data-quantity]"],
      link: ["a[class*='_goodTitle_'][href]", ".p-name a[href]", "a[href*='item.jd.com/']"],
      expectedCount: [...COMMON.expectedCount, "[class*='_cartNum_'] > .number"],
      countIsDistinctLines: true,
      productAttributes: ["data-sku", "data-sku-id", "data-skuid"],
      skuAttributes: ["data-sku", "data-sku-id", "data-skuid"],
    },
    taobao: {...COMMON,
      rows: [".trade-cart-item-info", "#J_OrderList .item-content", ".order-content .item-content", ".J_ItemHolder .item-content", "[data-itemid].cart-item", "[data-item-id].cart-item"],
      title: [".trade-cart-item-detail a", ".item-title", ".item-basic-info a", "a[href*='item.taobao.com/item.htm']", "a[href*='detail.tmall.com/item.htm']"],
      price: [".trade-cart-item-price .trade-price-container", ".item-price .price-now", ".item-price .J_Price", ".price-content .price-now", "[data-unit-price]"],
      priceContext: [".trade-cart-item-price", ".item-price", ".price-content", "[data-price-context]"],
      spec: [...TAOBAO_SPEC, ".trade-cart-item-sku", ".trade-cart-item-d-p-q-container [class^='sku--']"],
      quantity: [".trade-cart-item-quantity input", ".trade-cart-item-quantity [role='spinbutton']", ".trade-cart-item-quantity [class^='inputWrapper--']", ".item-amount input", ".amount-wrapper input", "input.J_ItemAmount", "[data-quantity]"],
      link: [".trade-cart-item-detail a[href]", ".trade-cart-item-image a[href]", ".item-title[href]", ".item-basic-info a[href]", "a[href*='item.taobao.com/item.htm']", "a[href*='detail.tmall.com/item.htm']"],
      productAttributes: ["data-itemid", "data-item-id"],
      skuAttributes: ["data-skuid", "data-sku-id"],
      scrollContainer: ["#listContainer_1", ".type-of-doc-infinite"],
    },
  };
  const PRICE_UNCERTAIN = /(?:分期|每(?:期|月|天|日|周|年)|[\/／]\s*(?:期|月|天|日|周|年)|月供|首付|定金|订金|尾款|预售|预计|预估|估算|到手|券后|领券|满\s*\d|减\s*\d|优惠金额|优惠\s*[¥￥]?\s*\d|已省|节省|抵扣|补贴|返现|返利|返\s*\d|起(?:售|购)?|最低|参考|折后|小计|合计|总计|总额|实付|应付|共\s*\d+\s*件|约\s*\d|\d\s*[~～—–至-]\s*\d)/i;
  const NON_CNY = /(?:(?:^|[^A-Z])(?:USD|HKD|EUR|JPY|AUD|GBP|CAD)(?:$|[^A-Z])|US\$|HK\$|\$|港[币幣元]|美元|欧元|歐元|日元|英镑|美金)/i;
  const GENERIC_SPEC = /^(?:规格|商品规格|颜色|尺码|默认|默认规格|请选择|选择规格|选择颜色|请选择规格|多规格|sku|unknown|未知|无|暂无|--?)$/i;
  const TAOBAO_PRICE_LABELS = ["券后价", "到手价", "优惠价", "补贴券后", "秒杀券后"];
  const TAOBAO_DISPLAY_LABELS = ["现价", "售价", "单价", "价格"];
  const SUBSIDY_PRICE = /^(?:领(?:取)?)?((?:政府|国家|平台)?补贴后(?:价|约)?)\s*[:：]?\s*(?:领取\s*[>＞›]?\s*)?([¥￥]\s*[\d,.]+(?:元)?)(?:\s*领取\s*[>＞›]?)?$/;
  const UNAVAILABLE = /^(?:商品)?(?:已失效|失效|已下架|已售罄|售罄|已售完|暂时缺货|无货)$/;
  const TAOBAO_INVALID_PRICE = ".trade-cart-item-price:is([class^='priceInvalid--'],[class*=' priceInvalid--'])";
  const TAOBAO_READONLY_QUANTITY = ".trade-cart-item-quantity :is([class^='quantityNumWrapper--'],[class*=' quantityNumWrapper--'])";
  const DISABLED_CONTROL = ":disabled, [aria-disabled='true'], .ant-checkbox-disabled, .ant-checkbox-wrapper-disabled, [class^='quantityNumDisabled--'], [class*=' quantityNumDisabled--']";
  const clean = (value, max = 500) => String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  const numericId = x => /^\d{1,30}$/.test(String(x || "")) && /[1-9]/.test(String(x)) ? String(x) : "";

  function parsePrice(text, context = "") {
    const raw = clean(text, 100);
    const combined = raw + " " + clean(context, 300);
    if (!raw || /\d\s+\d/.test(raw) || PRICE_UNCERTAIN.test(combined) || NON_CNY.test(combined)) return null;
    const compact = raw.replace(/\s+/g, "");
    const match = compact.match(/^(?:[¥￥]|CNY|RMB)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?:元)?$/i);
    if (!match) return null;
    const [whole, decimal = ""] = match[1].replace(/,/g, "").split(".");
    if (whole.length > 1 && whole.startsWith("0")) return null;
    const fen = Number(whole) * 100 + Number(decimal.padEnd(2, "0"));
    return Number.isSafeInteger(fen) && fen > 0 && fen <= 10000000000 ? fen : null;
  }

  function parseQuantity(value) {
    const s = clean(value, 20);
    return /^\d{1,4}$/.test(s) && Number(s) >= 1 && Number(s) <= 9999 ? Number(s) : null;
  }

  function hasSpecificSpec(value) {
    const raw = clean(value, 500).normalize("NFKC");
    if (!raw || GENERIC_SPEC.test(raw) || /请选择|未选择|默认规格/.test(raw)) return false;
    const values = raw.replace(/(?:颜色分类|商品规格|规格分类|颜色|色号|尺码|尺寸|型号|款式|版本|容量|套装|套餐|规格)\s*[:：]\s*/g, "")
      .replace(/[\s;；,，|/：:]+/g, "");
    return Boolean(values) && !GENERIC_SPEC.test(values);
  }

  function visible(element) {
    if (!element || element.hidden || element.getAttribute?.("aria-hidden") === "true") return false;
    if (element.closest?.("[hidden], [aria-hidden='true']")) return false;
    if (typeof globalThis.getComputedStyle === "function") {
      // Opacity is not inherited by computedStyle(child); an invisible parent
      // must also be checked to avoid reading hidden placeholder prices.
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
      }
      if (element.getClientRects && element.getClientRects().length === 0) return false;
    }
    return true;
  }

  function all(root, selectors) {
    const result = new Set();
    for (const selector of selectors || []) {
      // Invalid CSS is an adapter error, never silently fall back to broad page text.
      for (const node of root.querySelectorAll(selector)) if (visible(node)) result.add(node);
    }
    return [...result];
  }
  const text = node => clean(node?.innerText || node?.textContent || "");
  const firstText = (root, selectors) => all(root, selectors).map(text).find(Boolean) || "";
  const specs = nodes => [...new Set(nodes.map(node => clean(node.getAttribute("data-spec") || text(node), 300)).filter(Boolean))].join("; ").slice(0, 500);

  function canonicalProductLink(href, platform) {
    let url;
    try { url = new URL(href, globalThis.location?.href || "https://invalid.local/"); } catch { return null; }
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    if (platform === "jd") {
      let id = "";
      if (url.hostname === "item.jd.com") id = url.pathname.match(/^\/(\d+)\.html$/)?.[1] || "";
      if (url.hostname === "item.m.jd.com") id = url.pathname.match(/^\/product\/(\d+)\.html$/)?.[1] || "";
      return numericId(id) ? {id, url: `https://item.jd.com/${id}.html`} : null;
    }
    if (["item.taobao.com", "detail.tmall.com"].includes(url.hostname) && url.pathname === "/item.htm") {
      const id = url.searchParams.get("id");
      const skus = [...new Set([...url.searchParams.getAll("skuId"), ...url.searchParams.getAll("sku_id")].map(numericId).filter(Boolean))];
      return numericId(id) ? {id, skus, url: `https://item.taobao.com/item.htm?id=${id}`} : null;
    }
    return null;
  }

  function attributeIds(row, attrs) {
    const ids = new Set();
    for (const name of attrs || []) {
      // A row may carry its identity itself or be wrapped by the exact attribute holder.
      const node = row.hasAttribute(name) ? row : row.closest(`[${name}]`);
      const id = numericId(node?.getAttribute(name));
      if (id) ids.add(id);
    }
    return [...ids];
  }

  function readDisplayedPrice(nodes, context, label = "") {
    const prices = new Map();
    let priceIssue = "";
    for (const node of nodes) {
      const shown = text(node);
      const attribute = node.getAttribute("data-unit-price");
      const raw = clean(label && shown.startsWith(label) ? shown.slice(label.length).trim().replace(/^[:：]\s*/, "") : shown || attribute, 100);
      // A stale attribute must not override a different price actually shown.
      if (attribute && shown && parsePrice(attribute, context) !== parsePrice(raw, context)) {
        priceIssue ||= "价格属性与页面显示金额不一致，已跳过";
        continue;
      }
      const combined = raw + " " + context;
      if (PRICE_UNCERTAIN.test(combined)) {
        priceIssue ||= "单价或价格区域含促销、区间、定金等条件，已跳过";
        continue;
      }
      if (NON_CNY.test(combined)) {
        priceIssue ||= "价格区域标示为非人民币，已跳过";
        continue;
      }
      const fen = parsePrice(raw, context);
      if (fen !== null) {
        const amount = raw.replace(/\s+/g, "");
        prices.set(fen, label ? label + " " + amount : amount);
      } else if (label) {
        priceIssue ||= label + "字段没有可解析的金额，已跳过";
      }
    }
    if (priceIssue) return {error: priceIssue};
    if (!prices.size) return {error: "单价字段没有可解析的现价金额，已跳过"};
    if (prices.size > 1) return {error: "同一商品匹配到多个不同的" + (label || "现价金额") + "，已跳过"};
    const [priceFen, priceText] = [...prices][0];
    const promotional = TAOBAO_PRICE_LABELS.includes(label);
    return {priceFen, priceText, priceKind: promotional ? "coupon_estimate" : "cart_display",
      promotionText: promotional ? "购物车" + label : ""};
  }

  function currentPriceNode(node) {
    if (node.closest("del, s, strike, .price-original, .original-price, .price-origin, .price-old")) return false;
    return typeof globalThis.getComputedStyle !== "function" || !getComputedStyle(node).textDecorationLine?.includes("line-through");
  }

  function readRowPrice(row, platform, adapter) {
    const candidates = all(row, adapter.price);
    const current = candidates.filter(currentPriceNode);
    const contexts = all(row, adapter.priceContext);
    const missing = {error: "未匹配到可见的单价字段，已跳过"};
    if (platform === "jd" && row.matches(JD_CART_ROW) && adapter.price === DEFAULTS.jd.price) {
      const amounts = current.filter(node => node.matches(JD_PRICE));
      const probed = readDisplayedPrice(amounts, "");
      if (probed.error || !amounts.length) return probed;
      const labels = new Set(amounts.map(node => firstText(node.parentElement, [JD_PRICE_LABEL])));
      if (labels.size !== 1) return {error: "同一京东商品行的价格标签不一致，已跳过"};
      const [label] = labels;
      if (!label) return probed;
      const priceKind = JD_PROMOTION_KINDS.get(label);
      if (!priceKind || !/^[¥￥]/.test(probed.priceText)) return {error: "京东价格标签或币种无法确认，已跳过"};
      return {...probed, priceKind, priceText: label + " " + probed.priceText, promotionText: "京东" + label + "（适用时）"};
    }
    if (platform !== "taobao") {
      return candidates.length ? readDisplayedPrice(current, contexts.map(text).join(" ")) : missing;
    }
    const labeled = new Map(), priceChanges = new Set();
    let hasUnknownPriceLabel = false;
    for (const node of current.filter(node => node.matches(".trade-price-container"))) {
      const label = firstText(node, [".trade-price-label"]);
      if (!label) continue;
      if (label === "距加入降") {
        const shown = text(node);
        if (shown.startsWith(label) && parsePrice(shown.slice(label.length).replace(/^\s*[:：]\s*/, "")) !== null) {
          priceChanges.add(node);
          continue;
        }
      }
      if (!TAOBAO_PRICE_LABELS.includes(label) && !TAOBAO_DISPLAY_LABELS.includes(label)) {
        hasUnknownPriceLabel = true;
        continue;
      }
      if (!labeled.has(label)) labeled.set(label, []);
      labeled.get(label).push(node);
    }
    const subsidyTexts = new Set();
    let lowestSubsidy;
    const priceArea = ".trade-cart-item-p-q-container";
    const areas = [...new Set([...contexts, ...row.querySelectorAll(priceArea)])];
    const subsidyNodes = new Set(areas.flatMap(area => [area, ...area.querySelectorAll("div, span, p, a, button, label, strong")]));
    for (const node of subsidyNodes) {
      const raw = clean(node.textContent, 110);
      if (!SUBSIDY_PRICE.test(raw) || !visible(node) || !currentPriceNode(node)) continue;
      const shown = clean(node.innerText ?? node.textContent, 110);
      const match = shown.match(SUBSIDY_PRICE);
      if (!match) continue;
      const [, label, amount] = match;
      const priceFen = parsePrice(amount);
      if (priceFen === null) continue;
      subsidyTexts.add(shown);
      if (!lowestSubsidy || priceFen < lowestSubsidy.priceFen) {
        lowestSubsidy = {priceFen, priceText: label + " " + amount.replace(/\s+/g, ""),
          priceKind: "coupon_estimate", promotionText: label + "（适用时）"};
      }
    }
    let context = labeled.size ? "" : contexts.map(text).join(" ");
    for (const node of priceChanges) context = context.replaceAll(text(node), "");
    for (const label of subsidyTexts) context = context.replaceAll(label, "");
    const ordinary = current.filter(node => !priceChanges.has(node) && (!subsidyTexts.size || !subsidyTexts.has(text(node))));
    const labeledPrices = Array.from(labeled, ([label, nodes]) => readDisplayedPrice(nodes, "", label));
    let displayed = missing;
    if (labeledPrices.length) {
      displayed = labeledPrices.filter(price => !price.error).sort((a, b) => a.priceFen - b.priceFen)[0] || labeledPrices[0];
    } else if (hasUnknownPriceLabel) {
      displayed = {error: "淘宝价格标签无法确认，已跳过"};
    } else if (candidates.length) {
      displayed = readDisplayedPrice(ordinary, context);
    }
    return lowestSubsidy && (displayed.error || lowestSubsidy.priceFen < displayed.priceFen) ? lowestSubsidy : displayed;
  }

  function productImage(row, platform, productId, adapter) {
    const zone = platform === "jd" ? ".p-img img,.goods-img img,[class*='_good-img_'] img" : ".trade-cart-item-image img,.item-pic img";
    const candidates = new Set(row.querySelectorAll(zone));
    for (const link of row.querySelectorAll(adapter.link.join(",") || "a[href]")) {
      if (canonicalProductLink(link.getAttribute("href"), platform)?.id === productId) {
        for (const image of link.querySelectorAll("img")) candidates.add(image);
      }
    }
    const hosts = platform === "jd" ? /^img[0-9]{1,2}\.360buyimg\.com$/ : /^(img|gw|imgextra)\.alicdn\.com$/;
    for (const image of candidates) {
      const owner = image.closest("a[href]");
      const linked = owner && canonicalProductLink(owner.getAttribute("href"), platform);
      if (linked && linked.id !== productId) continue;
      for (const attr of ["data-src", "data-original", "data-lazy-img", "data-ks-lazyload", "currentSrc", "src"]) {
        const raw = attr === "currentSrc" ? image.currentSrc : image.getAttribute(attr);
        if (!raw || raw.length > 2048) continue;
        try {
          const url = new URL(raw, platform === "jd" ? "https://cart.jd.com/" : "https://cart.taobao.com/");
          if (url.protocol === "https:" && hosts.test(url.host) && !url.username && !url.password) return url.href;
        } catch { /* A broken optional image does not invalidate the price. */ }
      }
    }
    return "";
  }

  function parseRow(row, platform, adapter, regionKey = "default") {
    if (platform === "taobao") {
      const unavailableStatus = all(row, [".trade-cart-item-status"]).map(text).find(label => UNAVAILABLE.test(label));
      if (unavailableStatus) return {unavailable: true, unavailableReason: unavailableStatus};
      if (all(row, [TAOBAO_INVALID_PRICE]).length && all(row, [TAOBAO_READONLY_QUANTITY]).length && !all(row, adapter.quantity).length) {
        return {unavailable: true, unavailableReason: "invalid_price_read_only"};
      }
    }
    const modernJd = platform === "jd" && row.matches(JD_CART_ROW);
    if (modernJd) {
      const reason = firstText(row, ["[class*='_flexPriceAndPromotion_']"]);
      const checkboxes = row.querySelectorAll("input[type='checkbox']");
      if (["暂不支持购买", "商品补货中"].includes(reason) && checkboxes.length === 1 && checkboxes[0].disabled
          && !all(row, adapter.quantity).length && !all(row, adapter.price).length) {
        return {unavailable: true, unavailableReason: reason};
      }
    }
    const links = productLinks(row, platform, adapter);
    const linkIds = [...new Set(links.map(x => x.id))];
    const attrIds = attributeIds(row, adapter.productAttributes);
    if (linkIds.length > 1 || attrIds.length > 1) return {error: "同一商品行出现多个商品编号"};
    const productId = linkIds[0] || attrIds[0];
    if (!productId) return {error: "商品编号或商品链接无法确认"};
    if (linkIds[0] && attrIds[0] && linkIds[0] !== attrIds[0]) return {error: "商品链接与行编号不一致"};
    const skuIds = attributeIds(row, adapter.skuAttributes);
    const moreSkus = platform === "taobao" ? attributeIds(row, ["data-sku"]) : [];
    const linkSkus = [...new Set([...moreSkus, ...links.flatMap(link => link.skus || [])])];
    if (skuIds.length > 1 || linkSkus.length > 1 || (skuIds[0] && linkSkus[0] && skuIds[0] !== linkSkus[0])
        || (platform === "jd" && skuIds[0] && skuIds[0] !== productId)) return {error: "商品规格编号不一致", productId};
    const specNodes = all(row, adapter.spec);
    const oldSpec = adapter.spec === DEFAULTS.taobao.spec ? specs(specNodes.filter(node => node.matches(TAOBAO_SPEC.join(",")))) : "";
    const specText = hasSpecificSpec(oldSpec) ? oldSpec : specs(specNodes);
    // Preserve the existing spec-based identity when a usable spec was already present.
    const skuId = platform === "jd" ? productId : skuIds[0] || (hasSpecificSpec(specText) ? "" : linkSkus[0]) || "";
    const unlisted = platform === "taobao" && !skuId && !specText;
    if (platform === "taobao" && !skuId && !unlisted && !hasSpecificSpec(specText)) {
      return {error: "淘宝商品显示了规格字段，但未能确认具体规格或 SKU，已跳过", productId};
    }
    const invalid = error => ({error, invalidKey: `${productId}|${skuId || clean(specText).toLowerCase()}`});
    const title = firstText(row, modernJd && adapter.title === DEFAULTS.jd.title ? ["a[class*='_goodTitle_']"] : adapter.title);
    if (!title) return invalid("商品名称无法确认");
    const quantityNodes = all(row, adapter.quantity);
    if (!quantityNodes.length) return invalid("未匹配到可见的商品数量字段，已跳过");
    const quantities = new Set();
    for (const node of quantityNodes) {
      let value = node.value;
      if (value == null || value === "") value = node.getAttribute("aria-valuenow")
        || (adapter.quantityAttributes || []).map(name => node.getAttribute(name)).find(Boolean) || text(node);
      const q = parseQuantity(value); if (q !== null) quantities.add(q);
    }
    if (!quantities.size) return invalid("商品数量字段没有有效整数，已跳过");
    if (quantities.size > 1) return invalid("商品数量字段给出不同数值，已跳过");
    const {priceFen, priceText, priceKind, promotionText, error} = readRowPrice(row, platform, adapter);
    if (error) return invalid(error);
    const imageUrl = productImage(row, platform, productId, adapter);
    return {item: {
      ...(imageUrl ? {image_url: imageUrl} : {}),
      product_id: productId, sku_id: skuId, spec_text: specText, title, shop: firstText(row, adapter.shop).slice(0, 256),
      ...(unlisted ? {variant_unlisted: true} : {}),
      url: platform === "jd" ? `https://item.jd.com/${productId}.html` : `https://item.taobao.com/item.htm?id=${productId}`,
      quantity: [...quantities][0], price_fen: priceFen, price_kind: priceKind, price_text: priceText,
      promotion_text: promotionText, region_key: regionKey, confidence: "high",
    }};
  }

  function productLinks(row, platform, adapter) {
    // Gift links in the adjacent specification cell belong to a different SKU.
    const selectors = platform === "jd" && row.matches(JD_CART_ROW) && adapter.link === DEFAULTS.jd.link
      ? ["a[class*='_goodTitle_'][href]"] : adapter.link;
    return all(row, selectors).map(node => canonicalProductLink(node.getAttribute("href"), platform)).filter(Boolean);
  }

  function adapterFor(platform, overrides = {}) {
    if (!DEFAULTS[platform]) throw new Error("未知平台");
    return {...DEFAULTS[platform], ...overrides};
  }

  function pageState(document, adapter) {
    if (all(document, adapter.verification).length) return "verification_required";
    if (all(document, adapter.login).length) return "needs_login";
    const bodyText = clean(document.body?.innerText || "", 5000);
    if (/(?:访问过于频繁|访问太频繁|请求过于频繁|操作过于频繁|稍后再试.*频繁)/.test(bodyText)) return "rate_limited";
    if (/(?:请完成安全验证|请拖动滑块|请点击下方按钮进行验证|验证后继续访问)/.test(bodyText)) return "verification_required";
    if (/(?:请先登录后查看|登录后查看购物车|登录后同步购物车|您还没有登录)/.test(bodyText)) return "needs_login";
    return null;
  }

  function precedes(node, boundary) {
    return Boolean(node.compareDocumentPosition(boundary) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  function taobaoRecommendationStart(document, rows, emptyMarker) {
    if (!rows.length && !emptyMarker) return null;
    const headings = document.querySelectorAll("h1,h2,h3,h4,[role='heading'],[class*='recommend' i],[id*='recommend' i]");
    return [...headings].find(node => /^(?:猜你喜欢|为你推荐|你可能喜欢|推荐商品)$/.test(clean(node.textContent, 40))
      && ((rows.length && precedes(rows[0], node)) || (emptyMarker && precedes(emptyMarker, node)))
      && !rows.some(row => row.contains(node)) && visible(node)) ?? null;
  }

  function extractPage(document, platform, overrides = {}, regionKey = "default", capture = false) {
    const adapter = adapterFor(platform, overrides);
    const state = pageState(document, adapter);
    if (state) return {state, rows: 0, items: [], errors: [], expectedCount: null, empty: false, loading: false};
    const rows = adapter.rows.length ? all(document, [adapter.rows.join(",")]) : [];
    // Prefer the innermost matching row; do not parse both a card and its wrapper.
    const leaves = rows.filter(row => !rows.some(other => other !== row && row.contains(other)));
    const emptyMarker = all(document, adapter.empty).find(node => /购物车.{0,15}(?:空|没有商品)|(?:空空如也|购物车还是空的)/.test(text(node)));
    const cartBoundary = platform === "taobao" ? taobaoRecommendationStart(document, leaves, emptyMarker) : null;
    const cartRows = cartBoundary ? leaves.filter(row => precedes(row, cartBoundary)) : leaves;
    const items = [], errors = [], invalidKeys = [], rowSamples = {}, failures = [];
    const rowCountByProduct = new Map(), cartPositions = new Map();
    const unavailableRows = [], diagnosticRows = [], stableRows = [];
    const captureEvidence = capture && globalThis.CartWatchEvidence;
    const skipSample = key => capture.skip?.has(key);
    for (const [index, row] of cartRows.slice(0, 1000).entries()) {
      const result = parseRow(row, platform, adapter, regionKey);
      if (result.unavailable) {
        const unavailable = {row, position: index + 1, reason: result.unavailableReason};
        unavailableRows.push(unavailable);
        if (captureEvidence && capture.includeUnavailable && result.unavailableReason === "invalid_price_read_only") {
          const link = adapter.link.length ? row.querySelector(adapter.link.join(",")) : null;
          const product = canonicalProductLink(link?.getAttribute("href"), "taobao");
          unavailable.sampleKey = `unavailable-${product?.id || ""}-${product?.skus[0] || (index + 1)}`;
          if (!skipSample(unavailable.sampleKey)) diagnosticRows.push({row, key: unavailable.sampleKey, group: "unavailable_layout"});
        }
        continue;
      }
      if (result.item) items.push(result.item);
      else { errors.push(result.error); if (result.invalidKey) invalidKeys.push(result.invalidKey); }
      const product = result.item?.product_id || result.productId || result.invalidKey?.split("|")[0];
      if (product) rowCountByProduct.set(product, (rowCountByProduct.get(product) || 0) + 1);
      const key = result.item ? identity(result.item) : result.invalidKey || `unknown-row-${index + 1}`;
      if (result.item && !cartPositions.has(key)) cartPositions.set(key, index + 1);
      if (captureEvidence && !skipSample(key)) {
        if (!result.item) diagnosticRows.push({row, key, group: result.error});
        else if (stableRows.length < 8) stableRows.push({row, key});
      }
      if (!result.item) failures.push({key, code: "invalid_row", reason: result.error});
    }
    if (captureEvidence) {
      const chosen = CartWatchEvidence.selectSamples(diagnosticRows, capture.limit ?? CartWatchEvidence.LIMITS.check, capture.includeUnavailable);
      for (const {row, key} of [...chosen, ...stableRows]) rowSamples[key] ??= CartWatchEvidence.capture(row, adapter, platform);
    }
    for (const item of items) {
      if (item.variant_unlisted && rowCountByProduct.get(item.product_id) > 1) {
        invalidKeys.push(identity(item));
        errors.push("同一淘宝商品出现多行，无法区分未显示规格的行");
      }
    }
    if (cartRows.length > 1000) errors.push("商品行超过 1000 条，本轮未全部读取");
    let expectedCount = null;
    if (adapter.countIsDistinctLines) {
      const counts = all(document, adapter.expectedCount).map(node => {
        const raw = clean(node.getAttribute("data-cart-total-items") || text(node), 100);
        if (/已选|选中|selected/i.test(raw)) return null;
        const matches = raw.match(/\d+/g);
        return matches?.length === 1 && Number(matches[0]) <= 1000 ? Number(matches[0]) : null;
      }).filter(x => x !== null);
      const unique = [...new Set(counts)];
      if (unique.length === 1) expectedCount = unique[0];
    }
    const empty = cartRows.length === 0 && Boolean(emptyMarker);
    const loading = all(document, adapter.loading).some(node => !cartBoundary || precedes(node, cartBoundary));
    return {state: null, rows: cartRows.length, unavailable: unavailableRows.length, unavailableRows, items, errors, invalidKeys, rowSamples, failures, expectedCount, empty,
      cartPositions, cartBoundary, productIds: [...rowCountByProduct.keys()], loading};
  }

  function availabilityFrame(observation, adapter, platform = "taobao") {
    return {matched_rows: observation.rows, rows: observation.unavailableRows.map(({row, position, reason}) => {
      const links = productLinks(row, platform, adapter);
      const products = new Set([...attributeIds(row, adapter.productAttributes), ...links.map(link => link.id)]);
      const skus = platform === "jd" ? products : new Set([...attributeIds(row, adapter.skuAttributes), ...links.flatMap(link => link.skus || [])]);
      const checkboxes = platform === "jd" ? [...row.querySelectorAll("input[type='checkbox']")]
        : all(row, ["input[type='checkbox']", "[role='checkbox']", ".ant-checkbox-wrapper"]);
      const disabled = node => Boolean(node.closest(DISABLED_CONTROL) || node.querySelector(DISABLED_CONTROL));
      const checkbox = checkboxes.some(node => !disabled(node)) ? "enabled" : checkboxes.length ? "disabled" : "missing";
      const quantities = all(row, adapter.quantity);
      const readOnly = platform === "taobao" ? all(row, [TAOBAO_READONLY_QUANTITY]) : [];
      const quantity = quantities.some(node => !disabled(node) && !node.matches("[readonly], [aria-readonly='true']"))
        ? "editable" : [...quantities, ...readOnly].some(disabled) ? "disabled"
          : quantities.length || readOnly.length ? "readonly" : "missing";
      const price = platform === "taobao" && all(row, [TAOBAO_INVALID_PRICE]).length ? "marked_invalid"
        : all(row, adapter.price).some(currentPriceNode) ? "visible" : "missing";
      return {position, reason, product_id: products.size === 1 ? [...products][0] : "",
        sku_id: products.size === 1 && skus.size === 1 ? [...skus][0] : "", controls: {checkbox, quantity, price}};
    })};
  }

  const identity = item => `${item.product_id}|${item.sku_id || clean(item.spec_text).toLowerCase()}`;
  function taobaoCartBadge(document) {
    const pattern = /^全部商品\s*[（(]\s*(\d{1,4})\s*[）)]$/;
    for (const node of document.querySelectorAll("[role='tab'], button, a, span, div")) {
      if (!pattern.test(clean(node.textContent, 40)) || !visible(node)) continue;
      const count = text(node).match(pattern)?.[1];
      if (count) return Number(count);
    }
    return null;
  }
  function mergeItem(map, rejected, item) {
    const key = identity(item);
    if (rejected.has(key)) return false;
    const previous = map.get(key);
    if (previous && (previous.price_fen !== item.price_fen || previous.quantity !== item.quantity || previous.region_key !== item.region_key
      || previous.price_kind !== item.price_kind || (previous.spec_text && item.spec_text && clean(previous.spec_text) !== clean(item.spec_text)))) {
      map.delete(key); rejected.add(key); return false;
    }
    map.set(key, previous?.image_url && !item.image_url ? {...item, image_url: previous.image_url} : item); return !previous;
  }
  function finishCoverage({items, errors, expectedCount, empty, reachedEnd, sawRows, maxObservedRows = 0, loadingAtEnd = false}) {
    const uniqueErrors = [...new Set(errors)].slice(0, 98);
    if (empty && !sawRows && items.length === 0 && uniqueErrors.length === 0) return {status: "ok", coverage: "complete", expected_count: 0, errors: [], items: []};
    if (!sawRows && !items.length) {
      let reason = "未匹配购物车商品行。请确认页面已显示商品，再导出异常样本校准选择器";
      if (maxObservedRows || loadingAtEnd) {
        reason = `单次观察最多匹配 ${maxObservedRows} 条商品行，未取得可核验的连续观察。`;
        if (loadingAtEnd) reason += "最后一次观察仍检测到加载标记。";
      }
      return {status: "adapter_unmatched", coverage: "unknown", expected_count: expectedCount,
        errors: [...uniqueErrors, reason], items: []};
    }
    if (reachedEnd && expectedCount !== null && items.length === expectedCount && uniqueErrors.length === 0) {
      return {status: "ok", coverage: "complete", expected_count: expectedCount, errors: [], items};
    }
    if (expectedCount === null) uniqueErrors.push("未确认购物车总行数，本轮不能证明完整覆盖");
    else if (items.length !== expectedCount) uniqueErrors.push(`已确认 ${items.length} 行，总行数提示 ${expectedCount}，存在遗漏或无效行`);
    if (!reachedEnd) uniqueErrors.push("本轮未确认滚动结束");
    return {status: "partial", coverage: expectedCount === null ? "unknown" : "partial", expected_count: expectedCount, errors: uniqueErrors.slice(0, 100), items};
  }
  globalThis.CartWatchExtractor = Object.freeze({DEFAULTS, clean, parsePrice, parseQuantity, hasSpecificSpec, canonicalProductLink, parseRow,
    adapterFor, all, visible, pageState, extractPage, identity, mergeItem, finishCoverage, taobaoCartBadge, availabilityFrame});
})();
