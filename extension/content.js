(() => {
  if (globalThis.__cartwatchContentInstalled) return;
  globalThis.__cartwatchContentInstalled = true;
  let current = null;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function validLocation(platform) {
    return location.protocol === "https:" && (platform === "jd" ? (location.hostname === "cart.jd.com" && /^\/cart_index(?:\.action)?\/?$/.test(location.pathname)
      || location.hostname === "cart.jd.hk" && /^\/cart_index\/?$/.test(location.pathname))
      : platform === "taobao" && location.hostname === "cart.taobao.com" && /^\/cart\.htm\/?$/.test(location.pathname));
  }
  function scrollRoots(adapter, discover) {
    const page = document.scrollingElement || document.documentElement;
    const matches = CartWatchExtractor.all(document, adapter.scrollContainer);
    const builtin = Object.values(CartWatchExtractor.DEFAULTS).some(defaults => adapter.scrollContainer === defaults.scrollContainer);
    if (discover && builtin) {
      const firstRow = adapter.rows.length ? document.querySelector(adapter.rows.join(",")) : null;
      for (let node = firstRow?.parentElement; node && node !== page; node = node.parentElement) matches.push(node);
    }
    const usable = [...new Set(matches)].filter(node => node !== page && node.scrollHeight > node.clientHeight + 10
      && (!builtin || /auto|scroll|overlay/.test(getComputedStyle(node).overflowY)));
    return [...usable, page];
  }
  async function deliver(job) {
    try { await chrome.runtime.sendMessage({type: "CW_RESULT", jobId: job.jobId, runId: job.runId, pageEpoch: performance.timeOrigin, payload: job.payload}); }
    catch { /* Service worker suspension: CW_COLLECT with the same run id resends the cached result. */ }
  }
  async function collect(job) {
    const parser = CartWatchExtractor;
    const items = new Map(), rejected = new Set(), errors = new Set();
    let diagnostics = [];
    let unrecognizedRows = false;
    const sampleLimit = CartWatchEvidence.LIMITS[job.mode];
    const fullTaobaoScan = job.platform === "taobao" && job.mode === "scan";
    const fullJdScan = job.platform === "jd" && job.mode === "scan";
    const auditCoverage = fullTaobaoScan || fullJdScan;
    const priorSamples = new Map();
    const listedProducts = new Set();
    const observedCartRows = new Set();
    function evidence(code, key, first, second, group = code) {
      if ((!first?.tree && !second?.tree) || diagnostics.some(x => x.code === code && x.key === key)) return;
      diagnostics.push({code, key, group, frames: [first?.tree || null, second?.tree || null],
        truncated: Boolean(first?.truncated || second?.truncated || !first?.tree || !second?.tree)});
      if (diagnostics.length > sampleLimit) diagnostics = CartWatchEvidence.selectSamples(diagnostics, sampleLimit, fullTaobaoScan);
    }
    function block(key, code, first, second) {
      if (items.has(key)) errors.add("本轮已读取商品后来出现不确定价格或字段，已移除该行等待下轮确认");
      items.delete(key); rejected.add(key);
      evidence(code, key, first, second);
      errors.add("商品行未通过连续两次稳定核验；不确定观察不进入价格历史或提醒");
    }
    let expectedCount = null, sawRows = false, empty = false, reachedEnd = false, stableEnd = 0;
    try {
      const adapter = parser.adapterFor(job.platform, job.selectors);
      let maxObservedRows = 0, maxUnavailable = 0, displayedTotal = null, loadingAtEnd = false;
      let availabilityAudit, auditMatched = 0, auditCount = 0, confirmedRowCount = null;
      let cartOrder = new Map();
      const seenProducts = new Set(), visitedRoots = new Set(), finishedRoots = new Map(), revealedBatches = new Map();
      function observe() {
        const result = parser.extractPage(document, job.platform, job.selectors, job.regionKey, {
          limit: sampleLimit, skip: new Set(diagnostics.map(sample => sample.key)), includeUnavailable: fullTaobaoScan,
        });
        maxObservedRows = Math.max(maxObservedRows, result.rows);
        maxUnavailable = Math.max(maxUnavailable, result.unavailable || 0);
        loadingAtEnd = result.loading;
        return result;
      }
      let root = null, waitingForMoreRows = false;
      let couponSince = null;
      let previousSignature = "";
      let lastCheckpoint = null;
      let lastDiagnostic = "";
      const startedAt = Date.now();
      const timingStart = job.jobDiagnostics ? performance.now() : 0;
      const deadline = Math.min(job.deadline, startedAt + (auditCoverage ? 155000 : 95000));
      const stabilityDelay = 450;
      // A later JD batch can make a previously exhausted list scrollable again.
      const availableRoots = () => scrollRoots(adapter, auditCoverage).filter(node =>
        !finishedRoots.has(node) || (fullJdScan && maxObservedRows > finishedRoots.get(node)));
      let lastBatchSize = 0, batchWaits = 0;
      let initialJdRows = null, recordedJdAdvance = false, recordedJdArrival = false;
      function recordDiagnostic(phase, expected = displayedTotal) {
        if (!job.jobDiagnostics) return;
        const scroller = !root ? "unknown" : root === document.scrollingElement ? "document"
          : adapter.scrollContainer.some(selector => root.matches(selector)) ? "list" : "ancestor";
        const position = !root ? "unknown" : root.scrollTop + root.clientHeight >= root.scrollHeight - 4 ? "bottom"
          : root.scrollTop <= 4 ? "top" : "middle";
        const sample = {phase, visibility: document.visibilityState, rows: maxObservedRows, expected,
          verified: items.size, unavailable: maxUnavailable, scroller, position, loading: loadingAtEnd,
          scroll_top: Math.max(0, Math.round(root?.scrollTop ?? 0)),
          scroll_max: Math.max(0, (root?.scrollHeight ?? 0) - (root?.clientHeight ?? 0))};
        const signature = JSON.stringify(sample);
        if (lastDiagnostic === signature) return;
        lastDiagnostic = signature;
        sample.elapsed_ms = Math.min(180000, Math.max(0, Date.now() - startedAt));
        sample.async_requests = performance.getEntriesByType("resource").filter(entry => entry.startTime >= timingStart
          && ["fetch", "xmlhttprequest"].includes(entry.initiatorType)).length;
        chrome.runtime.sendMessage({type: "CW_DIAGNOSTICS", jobId: job.jobId, runId: job.runId, sample}).catch(() => {});
      }
      function advanceJd(target) {
        const before = root.scrollTop;
        if (target <= before + 1) return false;
        // A CSS smooth scroll starts after this frame and cannot confirm the batch here.
        root.scrollTo({top: target, behavior: "instant"});
        if (root.scrollTop <= before + 1) return false;
        if (!recordedJdAdvance) {
          recordedJdAdvance = true;
          recordDiagnostic("first_advance");
        }
        return true;
      }
      function coverageNote() {
        const displayed = displayedTotal === null ? "" : `页面标示全部商品 ${displayedTotal}，`;
        const unavailable = maxUnavailable ? `，不可用判定同屏最多 ${maxUnavailable} 行（含结构推断）` : "";
        const roots = visitedRoots.size > 1 ? `，扫描过 ${visitedRoots.size} 个滚动区域` : "";
        return `${displayed}单次观察最多匹配 ${maxObservedRows} 行${unavailable}，累计读到 ${seenProducts.size} 个不同商品编号，本轮核验通过 ${items.size} 行${roots}`;
      }
      function partialSnapshot(note) {
        const verified = [...items.values()].map(item => {
          const position = cartOrder.get(parser.identity(item));
          return position === undefined ? item : {...item, cart_position: position};
        });
        return {status: verified.length ? "partial" : "failed", coverage: "unknown", expected_count: expectedCount,
          items: verified, errors: [note, coverageNote(), ...errors].filter(Boolean).slice(0, 100), unrecognized_rows: unrecognizedRows};
      }
      function couponBlocksScan() {
        if (!fullJdScan) return false;
        const visibleCoupon = [...document.querySelectorAll('dialog:modal,[aria-modal="true"]')].some(dialog => {
          const heading = dialog.getAttribute("aria-label") || dialog.querySelector('h1,h2,h3,[role="heading"]')?.textContent || "";
          return /优惠券|领券中心|领取优惠/.test(heading) && parser.visible(dialog);
        });
        couponSince = visibleCoupon ? (couponSince ?? Date.now()) : null;
        return visibleCoupon;
      }
      function couponResult() {
        return {...partialSnapshot("优惠券弹窗遮挡购物车，无法继续核验后续商品"), interruption: "coupon_dialog"};
      }
      if (job.earlyFinish) {
        job.finishEarly = () => {
          recordDiagnostic("deadline");
          const state = parser.pageState(document, adapter);
          return state ? {status: state, coverage: "unknown", expected_count: null, items: [],
            errors: ["收尾时页面提示登录、验证或限频，已停止"]} : {
            ...(couponBlocksScan() ? couponResult() : partialSnapshot(items.size
              ? "采集到达收尾时间，保留本轮已通过双帧核验的价格" : "采集到达收尾时间，本轮未取得通过双帧核验的价格")),
            noRowsObserved: maxObservedRows === 0 && !loadingAtEnd, diagnostics, ...(items.size && availabilityAudit ? {availability_audit: availabilityAudit} : {}),
          };
        };
      }
      for (let step = 0; (auditCoverage || step < 60) && Date.now() < deadline; step++) {
        if (!validLocation(job.platform)) throw new Error("采集期间页面离开购物车");
        await sleep(step === 0 ? 1200 : 1200 + Math.floor(Math.random() * 300));
        if (job.cancelled) return;
        if (job.earlyFinish && Date.now() >= deadline) break;
        const currentRoot = availableRoots()[0] || root;
        if (currentRoot !== root) {
          root = currentRoot;
          if (!fullJdScan || !visitedRoots.has(root)) root.scrollTop = 0;
          visitedRoots.add(root); stableEnd = 0; previousSignature = "";
          waitingForMoreRows = false;
        }
        let result = observe();
        if (result.state) {
          job.payload = {status: result.state, coverage: "unknown", expected_count: null, items: [],
            errors: [result.state === "needs_login" ? "请在当前保留标签登录后手动恢复" : result.state === "rate_limited" ? "页面提示访问过频，已停止采集" : "页面要求人工验证，请处理后手动恢复"]};
          await deliver(job); return;
        }
        if (couponBlocksScan()) {
          if (Date.now() - couponSince >= 8000) {
            job.payload = couponResult(); await deliver(job); return;
          }
          continue;
        }
        // A loading placeholder is not an empty cart or a stable price sample.
        if (result.loading) {
          if (step === 0 && job.jobDiagnostics) recordDiagnostic("first_sample", result.expectedCount ?? parser.taobaoCartBadge(document));
          stableEnd = 0; empty = false; continue;
        }
        const first = result;
        // Re-read the already loaded rows before scrolling; no reload or request.
        if (Date.now() + stabilityDelay >= deadline) {
          if (first.rows || first.empty) errors.add("剩余时间不足以稳定核验");
          break;
        }
        const firstTotal = first.expectedCount ?? (fullTaobaoScan ? parser.taobaoCartBadge(document) : null);
        const firstAvailability = auditCoverage && (first.rows >= auditMatched || (fullTaobaoScan && first.rows === firstTotal))
          ? parser.availabilityFrame(first, adapter, job.platform) : null;
        await sleep(stabilityDelay);
        if (job.cancelled) return;
        if (job.earlyFinish && Date.now() >= deadline) break;
        if (!validLocation(job.platform)) throw new Error("核验期间页面离开购物车");
        result = observe();
        if (result.state) {
          job.payload = {status: result.state, coverage: "unknown", expected_count: null, items: [],
            errors: ["核验期间页面要求登录、验证或限频，已停止"]};
          await deliver(job); return;
        }
        if (couponBlocksScan() || result.loading || (availableRoots()[0] || root) !== root) { stableEnd = 0; empty = false; continue; }
        sawRows ||= first.rows > 0 || result.rows > 0;
        if (auditCoverage && displayedTotal === null) displayedTotal = firstTotal ?? (fullTaobaoScan ? parser.taobaoCartBadge(document) : null);
        let secondAvailability;
        if (auditCoverage && (first.unavailable || result.unavailable)) {
          const matched = Math.min(first.rows, result.rows);
          const count = first.unavailable + result.unavailable;
          if (matched > auditMatched || (matched === auditMatched && count > auditCount)) {
            auditMatched = matched;
            auditCount = count;
            secondAvailability = parser.availabilityFrame(result, adapter, job.platform);
            availabilityAudit = {first: firstAvailability, second: secondAvailability};
          }
        }
        empty = first.empty && result.empty;
        for (const observation of [first, result]) {
          if (auditCoverage) for (const product of observation.productIds) seenProducts.add(product);
          if (observation.expectedCount !== null) {
            if (expectedCount !== null && expectedCount !== observation.expectedCount) errors.add("采集期间购物车总行数发生变化");
            expectedCount = observation.expectedCount;
          }
          observation.errors.forEach(error => errors.add(error));
          for (const row of observation.items) {
            if (row.variant_unlisted || job.platform !== "taobao") continue;
            listedProducts.add(row.product_id);
            if (items.delete(row.product_id + "|")) errors.add("同一淘宝商品出现多行，无法区分未显示规格的行");
          }
          for (const failure of observation.failures || []) {
            if (failure.code === "invalid_row") unrecognizedRows = true;
            evidence(failure.code, failure.key, first.rowSamples?.[failure.key], result.rowSamples?.[failure.key], failure.reason);
          }
          for (const {sampleKey} of observation.unavailableRows) {
            if (sampleKey) evidence("unavailable_layout", sampleKey, first.rowSamples?.[sampleKey], result.rowSamples?.[sampleKey]);
          }
        }
        const pair = CartWatchStability.compare(first, result);
        const batchArrived = result.rows > first.rows && (fullTaobaoScan ||
          (fullJdScan && document.querySelector("[class*='_infiniteScroll_center_'] [data-rowgid]")));
        for (const issue of pair.uncertain) {
          // A new row that arrives between frames has had just one reading.
          // Defer it to the next pair; invalid, changed and disappearing rows still fail closed.
          if (batchArrived && issue.code === "row_disappeared" && result.cartPositions.has(issue.key)
              && !first.cartPositions.has(issue.key) && !observedCartRows.has(issue.key)) continue;
          block(issue.key, issue.code, first.rowSamples?.[issue.key], result.rowSamples?.[issue.key]);
        }
        if (auditCoverage) {
          for (const key of first.cartPositions.keys()) observedCartRows.add(key);
          for (const key of result.cartPositions.keys()) observedCartRows.add(key);
        }
        for (const item of pair.stable) {
          if (item.variant_unlisted && listedProducts.has(item.product_id)) {
            errors.add("同一淘宝商品出现多行，无法区分未显示规格的行");
            continue;
          }
          const key = parser.identity(item), previous = items.get(key);
          if (previous && CartWatchStability.signature(previous) !== CartWatchStability.signature(item)) {
            block(key, "changed_during_run", priorSamples.get(key), result.rowSamples?.[key]); continue;
          }
          parser.mergeItem(items, rejected, item);
          if (items.has(key) && priorSamples.size < 24) priorSamples.set(key, result.rowSamples?.[key]);
        }
        if (step === 0 || !lastDiagnostic) recordDiagnostic("first_sample");
        if (fullJdScan && job.jobDiagnostics && result.rows > 0) {
          initialJdRows ??= first.rows || result.rows;
          if (!recordedJdArrival && result.rows > initialJdRows) {
            recordedJdArrival = true;
            recordDiagnostic("batch_arrived");
          }
        }
        const displayedRows = result.expectedCount ?? displayedTotal;
        if (auditCoverage && displayedRows !== null && first.rows === displayedRows && result.rows === displayedRows) {
          const positions = new Map();
          for (const item of pair.stable) {
            const key = parser.identity(item), position = result.cartPositions.get(key);
            if (items.has(key) && first.cartPositions.get(key) === position) positions.set(key, position);
          }
          if (positions.size >= cartOrder.size) cartOrder = positions;
          const stableTotal = displayedRows > 0 && firstTotal === displayedRows &&
            (result.expectedCount ?? (fullTaobaoScan ? parser.taobaoCartBadge(document) : null)) === displayedRows;
          if (fullTaobaoScan && stableTotal) {
            // The cart is fully rendered. Only retain prices tied to the current double-read positions.
            for (const key of items.keys()) if (!positions.has(key)) items.delete(key);
            cartOrder = positions;
            reachedEnd = true;
            secondAvailability ??= parser.availabilityFrame(result, adapter, job.platform);
            availabilityAudit = {first: firstAvailability, second: secondAvailability};
          }
          // A pair spanning the displayed total can account for all rows
          // before the scroll position reaches a confirmed bottom.
          if (stableTotal && errors.size === 0 && maxObservedRows === displayedRows
              && firstAvailability && (expectedCount === null || expectedCount === displayedRows)
              && positions.size === items.size && positions.size + firstAvailability.rows.length === displayedRows) {
            const accounted = new Set([...positions.values(), ...firstAvailability.rows.map(row => row.position)]);
            secondAvailability ??= parser.availabilityFrame(result, adapter, job.platform);
            if (accounted.size === displayedRows && JSON.stringify(firstAvailability) === JSON.stringify(secondAvailability)) {
              confirmedRowCount = displayedRows;
              cartOrder = positions;
              availabilityAudit = {first: firstAvailability, second: secondAvailability};
              recordDiagnostic("complete", displayedRows);
              break;
            }
          }
          if (fullTaobaoScan && stableTotal) {
            expectedCount = displayedRows;
            errors.add("已读到购物车标示的全部商品行，部分行未通过价格或可用性核验");
            break;
          }
        }
        if (job.earlyFinish && (items.size || unrecognizedRows || lastCheckpoint !== null)) {
          const checkpoint = partialSnapshot();
          const signature = JSON.stringify([checkpoint.items, checkpoint.unrecognized_rows]);
          if (signature !== lastCheckpoint) {
            try {
              const reply = await chrome.runtime.sendMessage({type: "CW_PROGRESS", jobId: job.jobId, runId: job.runId, pageEpoch: performance.timeOrigin, payload: checkpoint});
              if (reply?.ok) lastCheckpoint = signature;
            } catch { /* The next stable pair can retry the latest full set. */ }
            if (job.cancelled) return;
          }
        }
        if (job.mode === "check" && (items.size > 0 || diagnostics.length > 0)) {
          // Explicit small-sample check, not a full scan or a confirmed empty cart.
          job.payload = {status: "partial", coverage: "unknown", expected_count: null,
            items: [...items.values()].slice(0, 10), errors: [...errors].slice(0, 100), diagnostics};
          await deliver(job); return;
        }
        if (items.size >= 1000) { errors.add("本轮达到 1000 条上限，未确认后续商品"); break; }
        let scrollEnd = root.scrollHeight - root.clientHeight;
        if (fullTaobaoScan && result.cartBoundary && root.contains(result.cartBoundary)) {
          const viewportBottom = root === document.scrollingElement ? window.innerHeight
            : root.getBoundingClientRect().top + root.clientTop + root.clientHeight;
          const cartEnd = root.scrollTop + result.cartBoundary.getBoundingClientRect().top - viewportBottom;
          scrollEnd = Math.min(scrollEnd, Math.max(0, cartEnd));
        }
        const atBottom = root.scrollTop >= scrollEnd - 4;
        const signature = `${root.scrollHeight}:${items.size}:${result.rows}:${result.items.map(x => parser.identity(x)).join(",")}`;
        if (atBottom && !result.loading && signature === previousSignature) stableEnd++; else stableEnd = 0;
        previousSignature = signature;
        // Give dynamic pages time to populate before treating an unmatched DOM as final.
        const shortOfBadge = auditCoverage && displayedTotal > Math.max(maxObservedRows, items.size + maxUnavailable);
        waitingForMoreRows = waitingForMoreRows && atBottom && shortOfBadge;
        const endSamples = shortOfBadge ? 7 : 3;
        if (stableEnd >= endSamples && (sawRows || (result.empty && Date.now() - startedAt >= 3000) || Date.now() - startedAt > 12000)) {
          const builtinScroller = auditCoverage && adapter.scrollContainer === parser.DEFAULTS[job.platform].scrollContainer;
          const alternative = builtinScroller && shortOfBadge && Date.now() + 12000 < deadline
            && availableRoots().find(node => node !== root && node.scrollHeight > node.clientHeight + 10);
          if (shortOfBadge) recordDiagnostic("waiting_more");
          if (alternative) {
            finishedRoots.set(root, maxObservedRows);
            continue;
          }
          if (shortOfBadge) {
            // A temporary bottom of the loaded list is not the end of a
            // larger cart. Let the page render its next batch within this run.
            waitingForMoreRows = true;
            continue;
          }
          reachedEnd = true;
          break;
        }
        // The current JD cart appends batches to the same list. Each
        // loaded row was already read above, so advance to its load trigger.
        const jdList = fullJdScan && displayedTotal > result.rows &&
          document.querySelector("[class*='_infiniteScroll_center_'] [data-rowgid]")?.closest("[class*='_infiniteScroll_center_']");
        if (jdList) {
          batchWaits = result.rows === lastBatchSize ? batchWaits + 1 : 0;
          lastBatchSize = result.rows;
          const viewportBottom = root === document.scrollingElement ? window.innerHeight
            : root.getBoundingClientRect().top + root.clientTop + root.clientHeight;
          const listEnd = root.scrollTop + jdList.getBoundingClientRect().bottom - viewportBottom + root.clientHeight / 4;
          const bottom = root.scrollHeight - root.clientHeight;
          const target = root === jdList ? bottom : Math.min(listEnd, bottom);
          const previous = revealedBatches.get(root);
          // Rows can grow after being read. Follow the list end only when it leaves view again.
          const endBelowView = root === jdList ? bottom - root.scrollTop > 4
            : jdList.getBoundingClientRect().bottom > viewportBottom + 4;
          if ((!previous || previous.rows !== result.rows || (endBelowView && target > previous.target + 4))
              && advanceJd(target)) {
            revealedBatches.set(root, {rows: result.rows, target});
          }
          if (batchWaits === 3) recordDiagnostic("waiting_more");
        } else if (!fullJdScan || !atBottom) {
          // Keep overlap for layouts that recycle rows as they scroll.
          const target = Math.min(root.scrollTop + Math.max(1, Math.floor(root.clientHeight * 0.75)),
            fullTaobaoScan && result.cartBoundary ? scrollEnd : root.scrollHeight);
          if (fullJdScan) advanceJd(target);
          else if (!fullTaobaoScan || target > root.scrollTop) root.scrollTop = target;
        }
      }
      if (waitingForMoreRows && displayedTotal > Math.max(maxObservedRows, items.size + maxUnavailable)) {
        errors.add("已在当前列表末端等待至采集时限，页面仍未加载到标示数量");
      }
      if (job.earlyFinish && Date.now() + stabilityDelay >= deadline && confirmedRowCount === null && !reachedEnd) {
        job.payload = job.finishEarly();
        await deliver(job);
        return;
      }
      if (fullJdScan && confirmedRowCount === null && expectedCount > 0 && !empty) {
        errors.add("本轮未取得覆盖京东标示总数的两次稳定观察");
      }
      job.payload = confirmedRowCount === null
        ? parser.finishCoverage({items: [...items.values()], errors: [...errors], expectedCount, empty, reachedEnd, sawRows, maxObservedRows, loadingAtEnd})
        : {status: "ok", coverage: "complete", expected_count: confirmedRowCount, errors: [], items: [...items.values()]};
      if (fullTaobaoScan && !cartOrder.size && job.payload.coverage === "complete" && visitedRoots.size === 1) {
        cartOrder = new Map([...items.keys()].map((key, index) => [key, index + 1]));
      }
      job.payload.items = job.payload.items.map(item => {
        const position = cartOrder.get(parser.identity(item));
        return position === undefined ? item : {...item, cart_position: position};
      });
      if (availabilityAudit) job.payload.availability_audit = availabilityAudit;
      if (auditCoverage && sawRows && job.payload.coverage !== "complete") {
        job.payload.errors = [coverageNote(), ...job.payload.errors].slice(0, 100);
      }
      if (job.payload.status === "adapter_unmatched" && globalThis.CartWatchEvidence) {
        job.payload.noRowsObserved = maxObservedRows === 0 && !loadingAtEnd;
        evidence("adapter_unmatched", "structure", CartWatchEvidence.capture(document.body, adapter, job.platform, true), null);
      }
      job.payload.diagnostics = diagnostics;
      job.payload.unrecognized_rows = unrecognizedRows;
    } catch (e) {
      job.payload = {status: "failed", coverage: "unknown", expected_count: null, items: [],
        errors: [parser.clean(e?.message || "页面解析失败", 240)]};
    }
    if (!job.cancelled) await deliver(job);
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (message?.type === "CW_STOP") {
      if (current?.runId === message.runId) current.cancelled = true;
      respond({stopped: true}); return false;
    }
    if (message?.type === "CW_FINALIZE") {
      if (current?.runId !== message.runId || !current.earlyFinish || !validLocation(current.platform)) return false;
      current.payload ??= current.finishEarly?.();
      current.cancelled = true;
      respond({payload: current.payload, pageEpoch: performance.timeOrigin});
      return false;
    }
    if (message?.type !== "CW_COLLECT") return false;
    if (!validLocation(message.platform) || typeof message.jobId !== "string" || typeof message.runId !== "string"
      || !Number.isFinite(message.deadline) || message.deadline < Date.now()) {
      respond({accepted: false}); return false;
    }
    if (current?.runId === message.runId) {
      if (current.payload) deliver(current);
      respond({accepted: true, cached: Boolean(current.payload)}); return false;
    }
    if (current && !current.payload && !current.cancelled) { respond({accepted: false, busy: true}); return false; }
    current = {jobId: message.jobId, runId: message.runId, platform: message.platform, deadline: message.deadline,
      selectors: message.selectors || {}, regionKey: message.regionKey || "default", mode: message.mode === "check" ? "check" : "scan",
      earlyFinish: message.earlyFinish === true && message.mode === "scan",
      jobDiagnostics: message.jobDiagnostics === true && message.mode === "scan", payload: null};
    collect(current);
    respond({accepted: true});
    return false;
  });
})();
