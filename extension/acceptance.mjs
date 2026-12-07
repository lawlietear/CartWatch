import {validateConfig} from "./common.mjs";
import {RULESET_DIGEST, RULESET_VERSION} from "./ruleset.mjs";
export {RULESET_VERSION};
export const PREVIEW_TTL_MS = 30 * 60 * 1000;
const JD_ADAPTER_RELEASE = "f9e567477a3c269018a3dd09bdb23829fa500efe4ccab8cef669fb91cdeb3649";
// The batch fix only defers newly loaded JD rows until a full pair exists.
// Preserve approvals for these exact releases; future rule changes use their own digest.
const JD_BATCH_RELEASE = "1264e89c1f2018de0a6fb625f26d01c369caf39db5ae6ee0293636ddd9270534";
// Navigation, progress checkpoints and diagnostics changed; price recognition is identical.
const JD_FOREGROUND_RELEASE = "671a9e3b28a8754c37102084662dbedf2cf86349fd39cdc5bebb88b489739d9e";
const JD_DELAYED_BATCH_RELEASE = "a8d6f76ffda8aa15533cf1014b795397c0ed19015781616724d5880d64f22abb";
// Batch pacing affects navigation only. Existing price and coverage acceptance remain valid.
const JD_BATCH_PACING_RELEASE = "e6cb15e338918c37ac576b7196e9fd4f629b6677392b6cd4e2189da1b7c11113";
const JD_BATCH_ADVANCE_RELEASE = "5c37fe52f20510f52059898a6ff88ba883e08c0ef136e0b1cc25916a56d65d5e";
// Cart bounds, completion and scroll behavior changed without changing the accepted price rules.
const CART_SCOPE_RELEASE = "390960da736fcefd7bc537668d88b8369fef80c0ccd6ec29f37233c956c1876c";
// The new member price label changes JD only.
const JD_LV1_MEMBER_RELEASE = "ed257020836058250c33eb7fbd87c14ebb50788e7108cb3501dd1920100ab875";
// Only the scroll destination changed in this release.
const JD_LIST_GROWTH_RELEASE = "44e23583079547e859eb87398312c3461a887c1a70e9c9305d1e643241926a57";
const JD_RELOAD_RELEASE = "bc0d4d38213cb181d78f848e523af0fee40a3ae48fc62304cee5380fde4e603d";
// The flash-sale label changes JD only.
const JD_FLASH_SALE_RELEASE = "b4b848b9897fd6927a17de21847eb8ad0fe40e876a716406e0ffdcb32bdf3cc8";
const PRIOR_TAOBAO_DIGEST = "0be2ce9fe2d98f4ff459aef4ada6c0558525976d821ed101b5cc8be43d0f4d33";
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
export async function acceptanceKey(raw, platform) {
  const cfg = validateConfig(raw);
  if (!["jd", "taobao"].includes(platform)) throw new Error("平台无效");
  const sameRules = [JD_ADAPTER_RELEASE, JD_BATCH_RELEASE, JD_FOREGROUND_RELEASE, JD_DELAYED_BATCH_RELEASE,
    JD_BATCH_PACING_RELEASE, JD_BATCH_ADVANCE_RELEASE, CART_SCOPE_RELEASE].includes(RULESET_DIGEST);
  const priceDigest = [JD_LIST_GROWTH_RELEASE, JD_RELOAD_RELEASE].includes(RULESET_DIGEST) ? JD_LV1_MEMBER_RELEASE : RULESET_DIGEST;
  const taobaoRulesUnchanged = platform === "taobao" && (sameRules ||
    [JD_LV1_MEMBER_RELEASE, JD_FLASH_SALE_RELEASE].includes(priceDigest));
  const rules = taobaoRulesUnchanged ? PRIOR_TAOBAO_DIGEST : sameRules ? JD_ADAPTER_RELEASE : priceDigest;
  const scope = {platform, service: cfg.baseUrl, token: cfg.token, account: cfg.accountKey, region: cfg.regionKey,
    selectors: cfg.selectors[platform], rules};
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(scope)));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(x => x.toString(16).padStart(2, "0")).join("");
}
export function previewEligible(preview, key, now = Date.now()) {
  const age = now - Date.parse(preview?.capturedAt);
  return Boolean(preview && preview.key === key && preview.canApprove && preview.samples?.length > 0
    && Number.isFinite(age) && age >= 0 && age <= PREVIEW_TTL_MS);
}
