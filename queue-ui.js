(() => {
  if (globalThis.__eagleMediaQueueUiLoaded) return;
  globalThis.__eagleMediaQueueUiLoaded = true;

  const shared = globalThis.EagleShared;
  const settings = globalThis.EagleSettings;
  const localJobs = new Set();
  const previousStates = new Map();
  const itemNodes = new Map();
  let latestQueue = [];
  let collapsed = false;
  let dismissed = false;
  let queueInitialized = false;
  let expiryTimer = null;
  let panelHideTimer = null;
  let lastHeaderIcon = "";
  let lastBadgeCount = -1;
  const knownJobIds = new Set();

  const prepareFeedbackAudio = () => shared.prepareFeedbackAudio();
  const playFeedbackSound = (state) => shared.playFeedbackSound(state);

  document.addEventListener("click", (event) => {
    const button = event.target.closest?.([
      ".tweet-eagle-button",
      ".weibo-eagle-button",
      ".xiaohongshu-eagle-button",
      ".bilibili-eagle-button",
      ".hpoi-eagle-button"
    ].join(","));
    if (button) shared.playSaveBurst?.(button);
  }, true);

  const ICONS = {
    busy: shared.statusMarkup("busy", "eagle-queue-status"),
    success: shared.statusMarkup("success", "eagle-queue-status"),
    error: shared.statusMarkup("error", "eagle-queue-status"),
    idle: shared.statusMarkup("idle", "eagle-queue-status")
  };
  const THUMB_PLACEHOLDER = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10m0 0 4-4m-4 4L8 10M5 16v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function showFeedback(message, state = "success", duration = 4000) {
    document.querySelectorAll(".eagle-media-toast").forEach((toast) => toast.remove());
    const toast = document.createElement("div");
    toast.className = "eagle-media-toast";
    toast.dataset.state = state;
    toast.setAttribute("role", state === "error" ? "alert" : "status");
    toast.setAttribute("aria-live", state === "error" ? "assertive" : "polite");
    const statusIcon = shared.createStatusMark(state === "error" ? "error" : "success", "eagle-toast-icon");
    const copy = document.createElement("span");
    copy.textContent = message;
    toast.append(statusIcon, copy);
    document.body.append(toast);
    requestAnimationFrame(() => toast.classList.add("is-visible"));
    setTimeout(() => {
      toast.classList.remove("is-visible");
      setTimeout(() => toast.remove(), 180);
    }, duration);
  }

  function replayAnimation(element, className) {
    element.classList.remove(className);
    void element.offsetWidth;
    element.classList.add(className);
  }

  // 采集面板是否正在占用右侧；面板可能晚于它创建，所以状态存在这里。
  let isYielding = false;

  function ensurePanel() {
    let panel = document.querySelector(".eagle-media-queue");
    if (panel) return panel;

    panel = document.createElement("section");
    panel.className = "eagle-media-queue";
    panel.setAttribute("aria-label", `${shared.saveTargetLabel()}保存队列`);
    panel.hidden = true;
    // 采集面板可能先于队列面板打开，这里补上当时记录的让位状态。
    if (isYielding) panel.classList.add("is-yielding");

    const header = document.createElement("div");
    header.className = "eagle-media-queue-header";

    const toggle = document.createElement("button");
    toggle.className = "eagle-media-queue-toggle";
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "true");
    const state = document.createElement("span");
    state.className = "eagle-media-queue-state";
    state.dataset.icon = "idle";
    state.innerHTML = ICONS.idle;
    const title = document.createElement("span");
    title.className = "eagle-media-queue-title";
    title.setAttribute("aria-live", "polite");
    title.textContent = "保存队列";
    const count = document.createElement("span");
    count.className = "eagle-media-queue-count";
    count.hidden = true;
    const chevron = document.createElement("span");
    chevron.className = "eagle-media-queue-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 10l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    toggle.append(state, title, count, chevron);

    const close = document.createElement("button");
    close.className = "eagle-media-queue-close";
    close.type = "button";
    close.title = "关闭保存队列";
    close.setAttribute("aria-label", "关闭保存队列");
    close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

    header.append(toggle, close);
    const body = document.createElement("div");
    body.className = "eagle-media-queue-body";
    const list = document.createElement("div");
    list.className = "eagle-media-queue-list";
    body.append(list);
    panel.append(header, body);

    toggle.addEventListener("click", () => {
      collapsed = !collapsed;
      panel.classList.toggle("is-collapsed", collapsed);
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
    });
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      dismissed = true;
      setPanelVisible(panel, false);
    });
    document.body.append(panel);
    return panel;
  }

  function setPanelVisible(panel, show) {
    if (panelHideTimer) {
      clearTimeout(panelHideTimer);
      panelHideTimer = null;
    }
    if (show) {
      if (!panel.hidden && panel.classList.contains("is-open")) return;
      panel.hidden = false;
      // 强制 reflow 提交初始状态后再开启过渡:rAF 在后台标签页会被暂停。
      void panel.offsetWidth;
      panel.classList.add("is-open");
      return;
    }
    if (panel.hidden) return;
    panel.classList.remove("is-open");
    panelHideTimer = setTimeout(() => {
      panelHideTimer = null;
      if (!panel.classList.contains("is-open")) panel.hidden = true;
    }, 420);
  }

  function stateText(job) {
    if (job.state === "queued" && job.retrying) return job.stage || "即将自动重试";
    if (job.state === "queued") return job.position > 1 ? `等待中 · 前面 ${job.position - 1} 项` : "等待处理";
    if (job.state === "running") return `${job.stage || "处理中"} · ${job.progress || 0}%`;
    if (job.state === "success") return job.resultMessage || "保存完成";
    if (job.state === "cancelled") return "已取消";
    return friendlyError(job.error);
  }

  function friendlyError(message) {
    const text = message || "保存失败";
    // 后台自动重试过的会带上这句，换成友好文案时别把它丢了——否则用户会再手动点好几次。
    const retried = text.match(/（已自动重试 \d+ 次）$/)?.[0] || "";
    if (/Failed to fetch/i.test(text)) return `媒体下载失败，请检查网络后重试${retried}`;
    if (/HTTP\s*403|\b403\b/.test(text)) return "媒体服务器拒绝访问，请重试或检查防盗链设置";
    if (/超时|timeout|AbortError/i.test(text)) return `网络请求超时，请稍后重试${retried}`;
    return text;
  }

  function handleActionClick(refs) {
    const job = refs.job;
    if (!job) return;
    if (["queued", "running"].includes(job.state)) {
      refs.action.disabled = true;
      chrome.runtime.sendMessage({ type: "CANCEL_JOB", jobId: job.id }).catch(() => {});
      return;
    }
    if (!["error", "cancelled"].includes(job.state)) return;
    prepareFeedbackAudio();
    refs.action.disabled = true;
    const newJobId = crypto.randomUUID();
    localJobs.add(newJobId);
    previousStates.set(newJobId, "creating");
    chrome.runtime.sendMessage({ type: "RETRY_JOB", jobId: job.id, newJobId })
      .then((response) => {
        if (response?.ok || previousStates.get(newJobId) !== "creating") return;
        localJobs.delete(newJobId);
        refs.action.disabled = false;
        showFeedback(response?.error || "重试失败。", "error", 6000);
      })
      .catch((error) => showFeedback(error.message || String(error), "error", 6000));
  }

  function handleDismissClick(refs) {
    const job = refs.job;
    if (!job || !["error", "cancelled"].includes(job.state)) return;
    refs.deleteAction.disabled = true;
    chrome.runtime.sendMessage({ type: "DISMISS_JOB", jobId: job.id })
      .then((response) => {
        if (!response?.ok) throw new Error(response?.error || "删除失败。");
      })
      .catch((error) => {
        refs.deleteAction.disabled = false;
        showFeedback(error.message || String(error), "error", 6000);
      });
  }

  function handleOpenClick(refs, event) {
    event.stopPropagation();
    const itemId = refs.job?.eagleItemIds?.[0] || "";
    if (!itemId || refs.openAction.disabled) return;
    refs.openAction.disabled = true;
    chrome.runtime.sendMessage({ type: "OPEN_EAGLE_ITEM", itemId })
      .then((response) => {
        if (response?.ok) {
          showFeedback("已在 Eagle 中打开素材。", "success", 2600);
          playFeedbackSound("success");
          return;
        }
        if (response?.protocolUrl) {
          window.location.assign(response.protocolUrl);
          return;
        }
        throw new Error(response?.error || "无法在 Eagle 中打开素材。");
      })
      .catch((error) => {
        showFeedback(error.message || String(error), "error", 6000);
        playFeedbackSound("error");
      })
      .finally(() => {
        refs.openAction.disabled = false;
      });
  }

  function buildItem(job) {
    const cell = document.createElement("div");
    cell.className = "eagle-media-queue-cell";
    const item = document.createElement("div");
    item.className = "eagle-media-queue-item";

    const thumb = document.createElement("span");
    thumb.className = "eagle-media-queue-thumb";
    thumb.innerHTML = THUMB_PLACEHOLDER;
    const img = document.createElement("img");
    img.alt = "";
    img.hidden = true;
    img.addEventListener("load", () => { img.hidden = false; });
    img.addEventListener("error", () => { img.hidden = true; });
    thumb.append(img);

    const main = document.createElement("span");
    main.className = "eagle-media-queue-main";
    const name = document.createElement("span");
    name.className = "eagle-media-queue-name";
    const status = document.createElement("span");
    status.className = "eagle-media-queue-status";
    const track = document.createElement("span");
    track.className = "eagle-media-progress-track";
    const bar = document.createElement("span");
    bar.className = "eagle-media-progress-bar";
    track.append(bar);
    main.append(name, status, track);

    const action = document.createElement("button");
    action.type = "button";
    action.className = "eagle-media-queue-action";

    const openAction = document.createElement("button");
    openAction.type = "button";
    openAction.className = "eagle-media-queue-action eagle-media-queue-open";
    openAction.textContent = "在 Eagle 中打开";
    openAction.title = "在 Eagle 中定位这项素材";
    openAction.hidden = true;

    const deleteAction = document.createElement("button");
    deleteAction.type = "button";
    deleteAction.className = "eagle-media-queue-action eagle-media-queue-delete";
    deleteAction.textContent = "删除";
    deleteAction.title = "删除这条队列记录";
    deleteAction.hidden = true;

    const actions = document.createElement("span");
    actions.className = "eagle-media-queue-actions";
    actions.append(action, deleteAction, openAction);

    item.append(thumb, main, actions);
    cell.append(item);

    const refs = {
      cell,
      item,
      img,
      name,
      status,
      bar,
      action,
      deleteAction,
      openAction,
      job: null,
      lastState: "",
      thumbSrc: ""
    };
    action.addEventListener("click", () => handleActionClick(refs));
    deleteAction.addEventListener("click", () => handleDismissClick(refs));
    openAction.addEventListener("click", (event) => handleOpenClick(refs, event));
    return refs;
  }

  function patchItem(refs, job) {
    refs.job = job;
    const stateChanged = refs.lastState !== job.state;
    refs.lastState = job.state;

    refs.item.dataset.state = job.state;
    const displayName = job.name || "媒体素材";
    if (refs.name.textContent !== displayName) {
      refs.name.textContent = displayName;
      refs.name.title = displayName;
    }
    const text = stateText(job);
    if (refs.status.textContent !== text) refs.status.textContent = text;
    refs.bar.style.width = `${Math.max(0, Math.min(100, job.state === "success" ? 100 : job.progress || 0))}%`;

    if (job.thumbnail && refs.thumbSrc !== job.thumbnail) {
      refs.thumbSrc = job.thumbnail;
      refs.img.src = job.thumbnail;
    }

    if (stateChanged) {
      refs.action.disabled = false;
      if (["queued", "running"].includes(job.state)) {
        refs.action.hidden = false;
        refs.action.dataset.kind = "cancel";
        refs.action.textContent = "取消";
      } else if (["error", "cancelled"].includes(job.state)) {
        refs.action.hidden = false;
        refs.action.dataset.kind = "retry";
        refs.action.textContent = "重试";
      } else {
        refs.action.hidden = true;
      }
      if (job.state === "success") replayAnimation(refs.item, "is-celebrating");
      if (job.state === "error") replayAnimation(refs.item, "is-rejected");
    }

    const itemId = job.eagleItemIds?.[0] || "";
    refs.openAction.hidden = job.state !== "success" || !itemId;
    refs.deleteAction.hidden = !["error", "cancelled"].includes(job.state);
  }

  function renderList(panel, visible) {
    const list = panel.querySelector(".eagle-media-queue-list");
    const animate = !panel.hidden;
    const seen = new Set();

    const firstRects = new Map();
    if (animate) {
      for (const [id, refs] of itemNodes) firstRects.set(id, refs.cell.getBoundingClientRect());
    }

    let previous = null;
    for (const job of visible) {
      seen.add(job.id);
      let refs = itemNodes.get(job.id);
      if (!refs) {
        refs = buildItem(job);
        itemNodes.set(job.id, refs);
        if (animate) refs.cell.classList.add("is-entering");
        if (previous) previous.after(refs.cell);
        else list.prepend(refs.cell);
        if (animate) {
          void refs.cell.offsetWidth;
          refs.cell.classList.remove("is-entering");
        }
      } else {
        const expected = previous ? previous.nextElementSibling : list.firstElementChild;
        if (expected !== refs.cell) {
          if (previous) previous.after(refs.cell);
          else list.prepend(refs.cell);
        }
      }
      patchItem(refs, job);
      previous = refs.cell;
    }

    for (const [id, refs] of Array.from(itemNodes)) {
      if (seen.has(id)) continue;
      itemNodes.delete(id);
      if (!animate) {
        refs.cell.remove();
        continue;
      }
      refs.cell.classList.add("is-leaving");
      setTimeout(() => refs.cell.remove(), 420);
    }

    if (animate) {
      // FLIP：位置变化的条目从旧位置平滑滑到新位置。
      for (const [id, refs] of itemNodes) {
        const first = firstRects.get(id);
        if (!first) continue;
        const last = refs.cell.getBoundingClientRect();
        const dy = first.top - last.top;
        if (Math.abs(dy) < 2) continue;
        const cell = refs.cell;
        cell.style.transition = "none";
        cell.style.transform = `translateY(${dy}px)`;
        void cell.offsetWidth;
        cell.style.transition = "";
        cell.style.transform = "";
      }
    }
  }

  function updateHeader(panel, visible, activeCount) {
    let icon = "idle";
    let titleText = "保存队列";
    if (activeCount > 0) {
      icon = "busy";
      titleText = "正在保存";
    } else if (visible.some((job) => job.state === "error")) {
      icon = "error";
      titleText = "保存失败";
    } else if (visible.some((job) => job.state === "success")) {
      icon = "success";
      titleText = "已保存";
    }

    const state = panel.querySelector(".eagle-media-queue-state");
    const title = panel.querySelector(".eagle-media-queue-title");
    const count = panel.querySelector(".eagle-media-queue-count");

    if (lastHeaderIcon !== icon) {
      lastHeaderIcon = icon;
      state.dataset.icon = icon;
      state.innerHTML = ICONS[icon];
      replayAnimation(state, "is-popping");
    }
    if (title.textContent !== titleText) title.textContent = titleText;

    if (activeCount > 0) {
      count.hidden = false;
      const value = String(activeCount);
      if (count.textContent !== value) count.textContent = value;
      if (lastBadgeCount !== activeCount) replayAnimation(count, "is-popping");
    } else {
      count.hidden = true;
    }
    lastBadgeCount = activeCount;
  }

  function applyQueueToButtons(queue) {
    document.querySelectorAll("[data-eagle-source-key]").forEach((button) => {
      const sourceKey = button.dataset.eagleSourceKey;
      const isPrefix = sourceKey.endsWith("*");
      const keyValue = isPrefix ? sourceKey.slice(0, -1) : sourceKey;
      const jobs = queue.filter((job) => isPrefix
        ? job.sourceKey.startsWith(keyValue)
        : job.sourceKey === keyValue);
      const active = jobs.find((job) => job.state === "running")
        || jobs.find((job) => job.state === "queued")
        || jobs[0];
      if (!active) {
        delete button.dataset.queueState;
        button.disabled = false;
        button.querySelector(".eagle-save-mark")?.setAttribute("data-save-state", "idle");
        const idleLabel = button.querySelector(".tweet-eagle-label, .weibo-eagle-label, .xiaohongshu-eagle-label, .bilibili-eagle-label, .hpoi-eagle-label");
        if (idleLabel && button.dataset.idleLabel) idleLabel.textContent = button.dataset.idleLabel;
        return;
      }

      button.dataset.queueState = active.state;
      const iconState = ["queued", "running"].includes(active.state)
        ? "busy"
        : active.state === "success"
          ? "success"
          : active.state === "error" || active.state === "cancelled" ? "error" : "idle";
      button.querySelector(".eagle-save-mark")?.setAttribute("data-save-state", iconState);
      button.disabled = active.state === "queued" || active.state === "running";
      button.title = stateText(active);
      button.setAttribute("aria-label", stateText(active));
      const label = button.querySelector(".tweet-eagle-label, .weibo-eagle-label, .xiaohongshu-eagle-label, .bilibili-eagle-label, .hpoi-eagle-label");
      if (!label) return;
      if (active.state === "queued") label.textContent = `排队 ${active.position || ""}`.trim();
      else if (active.state === "running") label.textContent = `${active.progress || 0}%`;
      else if (active.state === "success") label.textContent = "已保存";
      else if (active.state === "cancelled") label.textContent = "已取消";
      else label.textContent = "失败";

      if (["success", "error", "cancelled"].includes(active.state)) {
        const terminalState = active.state;
        setTimeout(() => {
          if (button.dataset.queueState !== terminalState) return;
          delete button.dataset.queueState;
          button.disabled = false;
          button.title = button.dataset.idleLabel || (settings.get().saveDestination === "browser" ? "下载到浏览器" : "保存到 Eagle");
          button.setAttribute("aria-label", button.title);
          button.querySelector(".eagle-save-mark")?.setAttribute("data-save-state", "idle");
          label.textContent = button.dataset.idleLabel || "保存";
        }, terminalState === "success" ? 3500 : 6000);
      }
    });
  }

  function handleLocalFeedback(queue, panelShown) {
    for (const job of queue) {
      const previous = previousStates.get(job.id);
      previousStates.set(job.id, job.state);
      if (!localJobs.has(job.id) || previous === job.state) continue;

      if (job.state === "success") {
        // 队列面板可见时它已展示结果,不再重复弹 toast。
        if (!panelShown) showFeedback(job.resultMessage || "媒体已保存");
        playFeedbackSound("success");
        localJobs.delete(job.id);
      } else if (job.state === "error") {
        if (!panelShown) showFeedback(`保存失败：${job.error || "未知错误"}`, "error", 6000);
        playFeedbackSound("error");
        localJobs.delete(job.id);
      } else if (job.state === "cancelled") {
        if (!panelShown) showFeedback("已取消保存任务", "error");
        localJobs.delete(job.id);
      }
    }
  }

  function renderQueue(queue) {
    latestQueue = Array.isArray(queue) ? queue : [];
    if (queueInitialized && latestQueue.some((job) => !knownJobIds.has(job.id)
      && ["queued", "running"].includes(job.state))) {
      dismissed = false;
    }
    latestQueue.forEach((job) => knownJobIds.add(job.id));
    queueInitialized = true;
    applyQueueToButtons(latestQueue);

    // data-eagle-motion 由 shared.js 在设置就绪时统一写（plan 026）。
    // 这里曾经也写一次，但队列不渲染就不会执行，等于让全局开关依赖某个面板。
    const preferences = settings?.get?.() || {};
    const retentionMs = (preferences.completedRetentionSeconds || 15) * 1000;
    const now = Date.now();
    const visible = latestQueue
      .filter((job) => ["queued", "running"].includes(job.state)
        || now - (job.updatedAt || 0) < retentionMs)
      .slice(0, 6);
    const activeCount = latestQueue
      .filter((job) => ["queued", "running"].includes(job.state)).length;

    const panel = ensurePanel();
    panel.classList.toggle("eagle-theme-dark", shared.themeClass() === "eagle-theme-dark");
    panel.classList.toggle("eagle-queue-left", preferences.panelPosition === "bottom-left");
    panel.classList.toggle("eagle-queue-no-thumbnails", preferences.showThumbnails === false);
    panel.classList.toggle("eagle-motion-reduced", preferences.motionMode === "reduced");
    panel.classList.toggle("eagle-motion-system", preferences.motionMode === "system");
    const show = !dismissed && visible.length > 0;
    updateHeader(panel, visible, activeCount);
    renderList(panel, visible);
    setPanelVisible(panel, show);

    handleLocalFeedback(latestQueue, show);

    // 已完成条目 15 秒后过期,主动安排一次重渲染,不依赖下一条队列广播。
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
    const pendingExpiries = latestQueue
      .filter((job) => !["queued", "running"].includes(job.state))
      .map((job) => retentionMs - (now - (job.updatedAt || 0)))
      .filter((ms) => ms > 0);
    if (pendingExpiries.length) {
      expiryTimer = setTimeout(() => renderQueue(latestQueue), Math.min(...pendingExpiries) + 250);
    }
  }

  function registerButton(button, sourceKey) {
    button.dataset.eagleSourceKey = sourceKey;
    applyQueueToButtons(latestQueue);
  }

  async function enqueue(payload, options = {}) {
    await settings.ready;
    let preparedPayload = structuredClone(payload);
    preparedPayload.destination = settings.get().saveDestination === "browser" ? "browser" : "eagle";
    const shouldStitch = Array.isArray(preparedPayload.imageUrls)
      && preparedPayload.imageUrls.length > 1
      && preparedPayload.imageMode !== "separate";
    if (shouldStitch) {
      preparedPayload.stitchOptions = {
        ...globalThis.EagleSaveConfirm.globalStitchOptions(),
        ...(preparedPayload.stitchOptions || {})
      };
    }
    if (settings.get().confirmBeforeSave && options.skipConfirm !== true) {
      preparedPayload = await globalThis.EagleSaveConfirm.open(preparedPayload);
      if (!preparedPayload) return { ok: true, cancelled: true };
    }
    const notify = options.notify !== false;
    if (notify) prepareFeedbackAudio();
    const jobId = crypto.randomUUID();
    dismissed = false;
    if (notify) localJobs.add(jobId);
    previousStates.set(jobId, "creating");
    const response = await chrome.runtime.sendMessage({
      type: options.waitForCompletion === false ? "ENQUEUE_SAVE_NOWAIT" : "ENQUEUE_SAVE",
      jobId,
      payload: preparedPayload
    });
    if (!response?.ok) {
      // 任务从未进入队列(如重复入队被拒),不会有队列广播,这里直接提示。
      if (notify && previousStates.get(jobId) === "creating") {
        showFeedback(response?.error || "保存任务失败。", "error", 6000);
      }
      localJobs.delete(jobId);
      const error = new Error(response?.error || "保存任务失败。");
      error.queueNotified = true;
      throw error;
    }
    // 「这条存过吗」：只提示不拦截，保存照常执行。
    if (notify && response.previouslySavedAt) {
      showFeedback(`提醒：${relativeDayLabel(response.previouslySavedAt)}保存过这条内容`, "success", 4200);
    }
    return response;
  }

  function relativeDayLabel(timestamp) {
    const diff = Date.now() - timestamp;
    if (diff < 3600000) return "不久前";
    if (diff < 86400000) return `${Math.max(1, Math.floor(diff / 3600000))} 小时前`;
    return `${Math.floor(diff / 86400000)} 天前`;
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "QUEUE_UPDATED") renderQueue(message.queue);
  });

  chrome.runtime.sendMessage({ type: "GET_QUEUE" })
    .then((response) => renderQueue(response?.queue || []))
    .catch(() => {});

  settings?.subscribe?.(() => renderQueue(latestQueue));

  // 采集面板占满整个右侧，打开时让队列面板平移到另一侧，避免保存进度被它遮挡。
  function setYielding(yielding) {
    isYielding = Boolean(yielding);
    document.querySelector(".eagle-media-queue")
      ?.classList.toggle("is-yielding", isYielding);
  }

  globalThis.EagleMediaQueueUI = {
    enqueue,
    registerButton,
    renderQueue,
    showFeedback,
    prepareFeedbackAudio,
    playFeedbackSound,
    setYielding
  };
})();
