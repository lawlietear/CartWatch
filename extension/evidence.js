/* Minimal structural samples, never full-page HTML. Also used to validate imports.
   No cookies, browser storage, scripts, resource URLs, or authentication fields. */
(() => {
  if (globalThis.CartWatchEvidence) return;
  const LIMITS = Object.freeze({check: 8, scan: 32, unavailable: 96, records: 128, bytes: 4 * 1024 * 1024});
  const TAGS = new Set(["div", "span", "a", "p", "strong", "em", "b", "i", "small", "label", "input", "ul", "ol", "li", "section", "article", "header", "main", "del", "s", "strike"]);
  const PAGE_NAVIGATION = "header, nav, footer, [role='navigation'], #J_SiteNav, #J_MiniCart";
  const DATA_ATTRIBUTES = new Set(["data-sku", "data-sku-id", "data-skuid", "data-itemid", "data-item-id", "data-product-id", "data-quantity", "data-unit-price", "data-spec"]);
  const FORBIDDEN = /cookie|token|session|password|passwd|authorization|csrf|secret|phone|mobile|address|account|member|user[-_]?id/i;
  const PRICE_LABEL_WORDS = /^(?:88VIP|官方|超级|百亿|大促|活动|购物车|消费券|平台|跨店|限时|特惠|会员|专享|预估|预计|领取|立减|红包|淘金币|优惠券|优惠|满减|券后|折后|抵后|抵扣|补贴|到手|实付|实付后|应付|现价|售价|单价|成交|原价|划线|一口|复购|合计|小计|低至|最低|分期|首付|定金|订金|尾款|后|约|价|降|省|券)+[:：]?$/;
  const escape = text => String(text).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const clean = value => String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
  function safeText(raw) {
    const value = clean(raw);
    if (FORBIDDEN.test(value) || /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(value)) return "[已脱敏]";
    if (/^\s*(?:到手价|优惠价|现价|活动价|限时价|距加入降|领(?:取)?政府补贴后约|政府补贴后约|领取)\s*[:：]?\s*$/.test(value)) return value;
    // Preserve price grammar and labels; unrelated free text is not retained.
    const allowed = /分期|每|月供|首付|定金|订金|尾款|预售|预计|预估|估算|到手|券后价|券后|领券|满|减|优惠金额|优惠|已省|节省|抵扣|补贴|返现|返利|返|起售|起购|起|最低|参考|折后|小计|合计|总计|总额|实付|应付|共|件|约|元|期|月|天|日|周|年|至|港币|港幣|港元|美元|欧元|歐元|日元|英镑|美金|CNY|RMB|USD|HKD|EUR|JPY|AUD|GBP|CAD|US|HK|[0-9¥￥$.,:：;；\s~～—–+\-\/／()%％]|\[已脱敏\]/g;
    const filtered = value.replace(allowed, "");
    if (filtered.length) return "[已脱敏]";
    return value.replace(/\b1[3-9]\d{9}\b/g, "[已脱敏]");
  }
  function safePriceLabel(raw) {
    const value = clean(raw).trim();
    if (!value) return "";
    const normalized = value.normalize("NFKC");
    if (value.length > 24 || normalized.length > 24 || FORBIDDEN.test(normalized)
        || /姓名|收[货件]|地址|手机|电话|验证码|账号|订单号|身份证|微信|银行卡|\d(?:[\s-]*\d){5,}/.test(normalized)) return "[已脱敏]";
    const plain = normalized.replace(/(?:88VIP|VIP|PLUS|CNY|RMB|APP)/gi, "");
    const priceWording = /价|券|补贴|国补|到手|实付|应付|立减|直降|优惠|会员|定金|尾款|分期|预售|满减|预估|预计|红包|金币|折|活动|促销|秒杀|拼团|降|省|领取/;
    if (normalized === "Lv1会员到手价" || PRICE_LABEL_WORDS.test(normalized)
        || (priceWording.test(normalized) && /^[\p{Script=Han}\d .:%+¥￥()·/\-]+$/u.test(plain))) return value;
    return "[已脱敏]";
  }
  function safeAttributes(attrs = {}) {
    const out = {};
    if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) return out;
    for (const [key, raw] of Object.entries(attrs).slice(0, 24)) {
      if (typeof raw !== "string" || FORBIDDEN.test(key)) continue;
      if (key === "class" || key === "id") {
        const names = raw.split(/\s+/).filter(s => /^[A-Za-z_][A-Za-z0-9_-]{0,79}$/.test(s) && !FORBIDDEN.test(s)).slice(0, 12);
        if (names.length) out[key] = names.join(" ");
      } else if (key === "href") {
        if (/^https:\/\/item\.jd\.com\/\d{1,30}\.html$/.test(raw) || /^https:\/\/item\.taobao\.com\/item\.htm\?id=\d{1,30}$/.test(raw)) out[key] = raw;
      } else if (key === "value" && /^\d{1,4}$/.test(raw)) out[key] = raw;
      else if (key === "data-spec") out[key] = "[已脱敏]";
      // The JD row marker matters for replay; its runtime value does not.
      else if (key === "data-rowgid") out[key] = "1";
      else if (DATA_ATTRIBUTES.has(key) && /^(?:\d{1,30}|\d{1,8}\.\d{1,2})$/.test(raw)) out[key] = raw;
    }
    return out;
  }
  function sanitizeTree(raw) {
    let count = 0;
    function walk(node, depth, priceLabel = false) {
      if (++count > 220 || depth > 18 || !node || typeof node !== "object" || Array.isArray(node)) return null;
      if (Object.hasOwn(node, "text")) return {text: priceLabel ? safePriceLabel(node.text) : safeText(node.text)};
      if (!TAGS.has(node.tag)) return null;
      const attrs = safeAttributes(node.attrs);
      const inPriceLabel = priceLabel || attrs.class?.split(/\s+/).some(name => name === "trade-price-label" || name.startsWith("_price-icon_"));
      return {tag: node.tag, attrs, children: (Array.isArray(node.children) ? node.children : []).slice(0, 80)
        .map(child => walk(child, depth + 1, inPriceLabel)).filter(Boolean)};
    }
    const tree = walk(raw, 0);
    if (!tree || new TextEncoder().encode(JSON.stringify(tree)).length > 16384) return null;
    return tree;
  }
  function capture(row, adapter, platform, structureOnly = false) {
    const p = CartWatchExtractor;
    const sets = {};
    for (const field of ["title", "spec", "shop", "price", "priceContext", "quantity", "link"]) {
      sets[field] = new Set(structureOnly ? [] : p.all(row, adapter[field]));
    }
    const attrs = structureOnly ? ["class", "id"] : new Set(["class", "id", "data-unit-price", "data-spec",
      ...(platform === "jd" ? ["data-rowgid"] : []), ...(adapter.productAttributes || []),
      ...(adapter.skuAttributes || []), ...(adapter.quantityAttributes || [])]);
    let count = 0, truncated = false;
    function build(node, kind = "structure", depth = 0, shallow = false) {
      if (++count > 180 || depth > 12) { truncated = true; return null; }
      if (node.nodeType === 3) {
        if (kind === "price-label") return {text: safePriceLabel(node.nodeValue)};
        const candidate = kind === "structure" && /^\s*[¥￥]\s*\d[\d.,\s~～—–至-]*(?:元)?\s*$/.test(node.nodeValue || "");
        return {text: kind === "price" || kind === "quantity" || candidate ? safeText(node.nodeValue) : "[已脱敏]"};
      }
      const tag = node.localName;
      if (!TAGS.has(tag) || (structureOnly && node.matches(PAGE_NAVIGATION)) || !p.visible(node)) return null;
      if (sets.price.has(node) || sets.priceContext.has(node)) kind = "price";
      if (sets.quantity.has(node)) kind = "quantity";
      if (sets.title.has(node) || sets.spec.has(node) || sets.shop.has(node)) kind = "redacted";
      if (kind === "price" && node.classList.contains("trade-price-label")
          || platform === "jd" && [...node.classList].some(name => name.startsWith("_price-icon_"))) kind = "price-label";
      const attributes = {};
      for (const key of attrs) if (node.hasAttribute(key)) attributes[key] = node.getAttribute(key);
      if (tag === "a" && (sets.link.has(node) || sets.title.has(node))) {
        const link = p.canonicalProductLink(node.getAttribute("href"), platform);
        if (link) attributes.href = link.url;
      }
      if (tag === "input" && kind === "quantity") attributes.value = String(node.value || "");
      const children = structureOnly ? node.children : node.childNodes;
      return {tag, attrs: safeAttributes(attributes), children: shallow ? [] : [...children].slice(0, 80).map(child => build(child, kind, depth + 1)).filter(Boolean)};
    }
    let tree;
    let focus = row;
    if (structureOnly) {
      // A product link locates a small structural subtree. Its URL is never
      // retained. Without a product link, only a visible main region is useful.
      const main = p.all(row, ["main", "[role='main']"]).find(node => !node.closest(PAGE_NAVIGATION));
      const link = [...(main || row).querySelectorAll("a[href]")].find(node =>
        p.canonicalProductLink(node.getAttribute("href"), platform) && !node.closest(PAGE_NAVIGATION) && p.visible(node));
      focus = link || main;
      for (let level = 0; link && level < 3 && focus !== main && focus.parentElement !== row; level++) {
        focus = focus.parentElement;
      }
      truncated = true;
    }
    if (focus) {
      tree = build(focus);
      // Keep ancestor selectors such as #J_OrderList .item-content, but no siblings.
      for (let parent = focus.parentElement, level = 0; parent && parent !== row.ownerDocument.body && level < 6; parent = parent.parentElement, level++) {
        if (!TAGS.has(parent.localName)) continue;
        const wrapper = build(parent, "structure", 0, true);
        if (wrapper) { wrapper.children = tree ? [tree] : []; tree = wrapper; }
      }
    }
    return {tree: sanitizeTree(tree), truncated};
  }
  function html(tree) {
    const safe = sanitizeTree(tree);
    function render(node) {
      if (Object.hasOwn(node, "text")) return escape(node.text);
      const attrs = Object.entries(node.attrs).map(([k, v]) => ` ${k}="${escape(v)}"`).join("");
      if (node.tag === "input") return `<input type="text" readonly${attrs}>`;
      return `<${node.tag}${attrs}>${node.children.map(render).join("")}</${node.tag}>`;
    }
    return safe ? render(safe) : "";
  }
  function priceLabels(tree) {
    const labels = new Set();
    function nodeText(node) {
      return node.text ?? (node.children || []).map(nodeText).join("");
    }
    function walk(node) {
      if (!node) return;
      if (node.attrs?.class?.split(/\s+/).includes("trade-price-label")) {
        const label = safePriceLabel(nodeText(node));
        if (label && label !== "[已脱敏]" && !/^距加入降[:：]?$/.test(label)) labels.add(label);
      }
      for (const child of node.children || []) walk(child);
    }
    walk(tree);
    return [...labels];
  }
  function sanitizeSelectors(overrides = {}) {
    const result = {};
    for (const [key, value] of Object.entries(overrides)) {
      if (typeof value === "boolean") result[key] = value;
      else if (Array.isArray(value)) result[key] = value.filter(x => typeof x === "string" && x.length <= 500
        && !FORBIDDEN.test(x) && !/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(x));
    }
    return result;
  }
  function diverse(entries, limit) {
    const groups = new Map();
    for (const entry of entries) {
      if (!groups.has(entry.group)) groups.set(entry.group, []);
      groups.get(entry.group).push(entry);
    }
    const selected = [];
    for (let index = 0; selected.length < limit; index++) {
      let found = false;
      for (const group of groups.values()) {
        if (!group[index]) continue;
        found = true;
        selected.push(group[index]);
        if (selected.length === limit) break;
      }
      if (!found) break;
    }
    return selected;
  }
  function selectSamples(entries, limit, includeUnavailable) {
    if (!includeUnavailable) return diverse(entries, limit);
    const unavailable = entry => entry?.code === "unavailable_layout" || entry?.group === "unavailable_layout";
    return [...entries.filter(unavailable).slice(0, LIMITS.unavailable),
      ...diverse(entries.filter(entry => !unavailable(entry)), limit)];
  }
  function prune(records, now = Date.now()) {
    const valid = (Array.isArray(records) ? records : []).filter(x => Number.isFinite(Date.parse(x.createdAt)) && Date.parse(x.createdAt) <= now && now - Date.parse(x.createdAt) <= 14 * 86400000)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const out = []; let bytes = 2;
    for (const record of valid) {
      const size = new TextEncoder().encode(JSON.stringify(record)).length;
      if (out.length >= LIMITS.records || bytes + size + 1 > LIMITS.bytes) continue;
      out.push(record); bytes += size + 1;
    }
    return out;
  }
  globalThis.CartWatchEvidence = Object.freeze({capture, sanitizeTree, sanitizeSelectors, safeText, html, priceLabels, prune, diverse, selectSamples, LIMITS});
})();
