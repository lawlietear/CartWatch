import {validateOverrides} from "./common.mjs";
export function validateSample(raw) {
  if (!raw || raw.schema !== 1 || !["jd", "taobao"].includes(raw.platform) || !Array.isArray(raw.frames) || raw.frames.length > 2) throw new Error("异常样本格式不正确");
  return {platform: raw.platform, selectors: validateOverrides(raw.selectors || {}),
    frames: raw.frames.map(CartWatchEvidence.sanitizeTree), code: String(raw.code || "unknown").slice(0, 60),
    id: String(raw.id || "sample").slice(0, 100), truncated: Boolean(raw.truncated)};
}
export async function replaySample(raw, overrides = null, hostDocument = document) {
  const sample = validateSample(raw), selectors = overrides === null ? sample.selectors : validateOverrides(overrides);
  const observations = [];
  for (const tree of sample.frames) {
    if (!tree) { observations.push(null); continue; }
    const frame = hostDocument.createElement("iframe");
    frame.setAttribute("sandbox", "allow-same-origin");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.style.cssText = "position:absolute;left:-10000px;width:1000px;height:900px;pointer-events:none;border:0";
    try {
      const loaded = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("离线样本框架未加载")), 5000);
        frame.addEventListener("load", () => { clearTimeout(timeout); resolve(); }, {once: true});
      });
      // Rebuild only validated tags/attributes. Even imported samples cannot
      // run scripts, load resources, submit forms or navigate the parent.
      frame.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><style>body{font:16px sans-serif}input{width:80px}</style>' + CartWatchEvidence.html(tree);
      hostDocument.body.append(frame); await loaded;
      const parsed = CartWatchExtractor.extractPage(frame.contentDocument, sample.platform, selectors, "replay");
      observations.push(parsed);
    } finally { frame.remove(); }
  }
  const pair = observations.length === 2 && observations.every(Boolean) ? CartWatchStability.compare(...observations) : null;
  return {id: sample.id, originalReason: sample.code, truncated: sample.truncated,
    frames: observations.map(x => x ? {rows: x.rows, unavailable: x.unavailable || 0, items: x.items, errors: x.errors} : null),
    stableItems: pair?.stable || [], uncertain: pair?.uncertain || [],
    pairAvailable: Boolean(pair), note: sample.code === "adapter_unmatched"
      ? "此样本仅保留部分页面结构。若未包含商品容器，就无法校准选择器。规格和单价仍需在采集检查中核验。"
      : "仅对脱敏结构离线重放；不会保存价格、访问购物网站或自动批准规则。"};
}
