export const CART_URLS = Object.freeze({
  jd: "https://cart.jd.com/cart_index",
  taobao: "https://cart.taobao.com/cart.htm",
});
export const DEFAULT_CONFIG = Object.freeze({
  baseUrl: "http://127.0.0.1:8766", token: "", accountKey: "default",
  regionKey: "default", selectors: {jd: {}, taobao: {}},
});
export const ALARM_NAME = "cartwatch-poll";
export const PAIRING_RESOURCE = "cartwatch-pairing.local.json";
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const STORAGE = Object.freeze({config: "cw_config", active: "cw_active_job", last: "cw_last_status", worker: "cw_worker_id", approvals: "cw_approvals", previews: "cw_previews", checkRequest: "cw_check_request", evidence: "cw_evidence", readyPlatforms: "cw_ready_platforms"});

export function jsonByteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export async function configurationKey(config) {
  // The fingerprint binds an in-flight run to its original service, account,
  // region and selectors without duplicating the pairing token in the job.
  const bytes = new TextEncoder().encode(JSON.stringify(validateConfig(config)));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(x => x.toString(16).padStart(2, "0")).join("");
}

export function localBaseUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw new Error("本地服务地址不是有效 URL"); }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("只允许 http://127.0.0.1:端口 或 http://localhost:端口，不含路径、查询或登录信息");
  }
  const port = url.port ? Number(url.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("本地服务端口无效");
  return url.origin;
}

const SELECTOR_FIELDS = new Set(["rows", "title", "price", "priceContext", "spec", "quantity", "shop", "link", "expectedCount", "empty", "loading", "scrollContainer", "verification", "login"]);
const ATTRIBUTE_FIELDS = new Set(["productAttributes", "skuAttributes", "quantityAttributes"]);
export function validateOverrides(overrides = {}) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) throw new Error("选择器覆盖应为 JSON 对象");
  const result = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (key === "countIsDistinctLines") {
      if (typeof value !== "boolean") throw new Error("countIsDistinctLines 必须是布尔值");
      result[key] = value;
      continue;
    }
    if (!SELECTOR_FIELDS.has(key) && !ATTRIBUTE_FIELDS.has(key)) throw new Error(`不支持的选择器字段：${key}`);
    if (!Array.isArray(value) || value.length > 16 || value.some(x => typeof x !== "string" || !x.trim() || x.length > 500)) {
      throw new Error(`${key} 必须是最多 16 个非空字符串组成的数组`);
    }
    if (ATTRIBUTE_FIELDS.has(key) && value.some(x => !/^data-[a-z0-9_-]+$/.test(x))) throw new Error(`${key} 仅允许 data-* 属性名称`);
    result[key] = value.slice();
  }
  return result;
}

export function validateConfig(raw) {
  const baseUrl = localBaseUrl(raw?.baseUrl || DEFAULT_CONFIG.baseUrl);
  const token = String(raw?.token || "").trim();
  if (token && !/^[A-Za-z0-9_\-]{24,256}$/.test(token)) throw new Error("配对 token 格式无效，请原样复制本地程序给出的 token");
  const accountKey = String(raw?.accountKey || "default").trim();
  const regionKey = String(raw?.regionKey || "default").trim();
  for (const [name, value] of [["账号标识", accountKey], ["地区标识", regionKey]]) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) throw new Error(`${name} 需为 1—64 位字母、数字、点、下划线或连字符`);
  }
  return {baseUrl, token, accountKey, regionKey, selectors: {
    jd: validateOverrides(raw?.selectors?.jd || {}), taobao: validateOverrides(raw?.selectors?.taobao || {}),
  }};
}

export function isCartUrl(value, platform) {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
    return platform === "jd" ? (u.hostname === "cart.jd.com" && /^\/cart_index(?:\.action)?\/?$/.test(u.pathname)
      || u.hostname === "cart.jd.hk" && /^\/cart_index\/?$/.test(u.pathname))
      : platform === "taobao" && u.hostname === "cart.taobao.com" && /^\/cart\.htm\/?$/.test(u.pathname);
  } catch { return false; }
}

export function navigationStatus(value, platform) {
  if (isCartUrl(value, platform)) return null;
  try {
    const u = new URL(value);
    const allowed = platform === "jd" ? /(^|\.)jd\.com$/.test(u.hostname) || u.hostname === "cart.jd.hk"
      : /(^|\.)(taobao|tmall)\.com$/.test(u.hostname);
    if (u.protocol !== "https:" || !allowed) return "failed";
    if (platform === "jd" && u.hostname === "cfe.m.jd.com" && u.pathname.startsWith("/privatedomain/risk_handler/")) return "verification_required";
    if (/captcha|verify|verification|punish|challenge|sec(?:urity)?[./-]/i.test(u.hostname + u.pathname)) return "verification_required";
    if (/login|passport|signin|member\/login/i.test(u.hostname + u.pathname)) return "needs_login";
  } catch { /* invalid or blank navigation */ }
  return "failed";
}

export function makeFailure(active, config, status, error) {
  return {schema_version: 1, run_id: active.runId, platform: active.job.platform,
    account_key: config.accountKey, captured_at: new Date().toISOString(),
    source_url: CART_URLS[active.job.platform], status, coverage: "unknown", expected_count: null,
    errors: [String(error).slice(0, 300)], items: []};
}

export function leaseValid(job, now = Date.now()) {
  const expiry = Date.parse(job?.lease_until);
  return Number.isFinite(expiry) && expiry > now;
}

export function safeError(error) {
  // Never include request headers, response bodies, or configuration values.
  return String(error?.message || error || "未知错误").replace(/[\r\n]+/g, " ").slice(0, 240);
}

// Only Retry-After is retained; no cookies, auth headers or request bodies.
export function retryAfterSeconds(value, now = Date.now()) {
  if (typeof value !== "string" || value.length > 128 || !value.trim()) return 0;
  const raw = value.trim();
  let seconds;
  if (/^\d+$/.test(raw)) seconds = Number(raw);
  else if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), /i.test(raw)) seconds = Math.ceil((Date.parse(raw) - now) / 1000);
  else return 0;
  if (!Number.isFinite(seconds) || seconds > 31536000) return null; // Stop for manual review, never shorten a long limit.
  return Math.max(0, seconds);
}
