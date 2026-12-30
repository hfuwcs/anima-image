import { PLUGIN_BASE } from "./constants.js";
import {
  apiFetch,
  getCtx,
  getMessageStore,
  getSafeChatId,
  getSettings,
  persistChat,
} from "./context.js";
import {
  el,
  makeWfPill,
  renderDebugInfoBox,
  showToast,
  syncBodyScrollLock,
} from "./dom.js";
import {
  getJobsState,
  getMinimizedModal,
  setJobsState,
} from "./state.js";

let jobCallbacks = {
  onMessageUpdated: null,
  onOpenLightbox: null,
  onJumpToMessage: null,
};

let sseSource = null;
let sseReconnectTimer = null;
let sseBackoffMs = 2000;
let pollTimer = null;
let isSyncingUnattached = false;
let activeDrawerFilter = "all";
let drawerRefreshFn = null;

const JOB_STATUS_LABELS = {
  queued: "Đang chờ",
  uploading_refs: "Đang tải ref",
  submitted: "Đã gửi",
  running: "Đang chạy",
  downloading: "Đang lưu ảnh",
  completed: "Hoàn tất",
  failed: "Lỗi",
  cancelled: "Đã hủy",
  interrupted: "Gián đoạn",
};

const ACTIVE_STATUSES = new Set([
  "queued",
  "uploading_refs",
  "submitted",
  "running",
  "downloading",
]);
const FAILED_STATUSES = new Set(["failed", "cancelled", "interrupted"]);

function isJobAttached(job) {
  return Boolean(job?.attached || job?.attached_ack);
}

function buildAttachedItem(job, img) {
  const payload = job?.payload || {};
  const result = job?.result || {};
  const nodeId = img?.output_node_id || "";
  const createdRaw = job?.finished_at || result.created_at;
  const createdAt =
    typeof createdRaw === "string" && createdRaw
      ? createdRaw
      : new Date().toISOString();

  return {
    item_id: `${job.id}${nodeId ? `_${nodeId}` : ""}`,
    job_id: job.id,
    output_node_id: nodeId,
    output_label: img?.output_label || img?.label || "",
    image_url: img?.image_url || "",
    filename: img?.filename || "",
    created_at: createdAt,
    workflow_type:
      img?.workflow_type ||
      job?.workflow_type ||
      result.workflow_type ||
      payload.workflow_type ||
      "anima_t2i",
    scene_index: job?.scene_index ?? payload.scene_index ?? 1,
    characters: Array.isArray(payload.character_ids)
      ? [...payload.character_ids]
      : [],
    refs_used: Array.isArray(result.refs_used)
      ? [...result.refs_used]
      : Array.isArray(payload.refs)
        ? [...payload.refs]
        : [],
    snapref_params: result.snapref_params ?? payload.snapref_params ?? null,
    group1_loras: result.group1_loras ?? payload.group1_loras ?? null,
    extra_params: result.extra_params ?? payload.extra_params ?? {},
    init_image: result.init_image ?? payload.init_image ?? "",
    width: img?.width ?? result.width ?? payload.width ?? null,
    height: img?.height ?? result.height ?? payload.height ?? null,
    steps: result.steps ?? payload.steps ?? null,
    cfg: result.cfg ?? payload.cfg ?? null,
    sampler: result.sampler || payload.sampler || "",
    scheduler: result.scheduler || payload.scheduler || "",
    seed: img?.seed ?? result.seed ?? payload.seed ?? -1,
    positive_prompt:
      img?.positive_prompt ||
      result.positive_prompt ||
      payload.positive_prompt ||
      "",
    negative_prompt:
      img?.negative_prompt ||
      result.negative_prompt ||
      payload.negative_prompt ||
      "",
    checkpoint_name:
      result.checkpoint_name || payload.checkpoint_name || "",
    ...(result.debug_info || payload.debug_info
      ? { debug_info: result.debug_info || payload.debug_info }
      : {}),
  };
}

export function configureJobCallbacks({
  onMessageUpdated,
  onOpenLightbox,
  onJumpToMessage,
} = {}) {
  if (typeof onMessageUpdated === "function")
    jobCallbacks.onMessageUpdated = onMessageUpdated;
  if (typeof onOpenLightbox === "function")
    jobCallbacks.onOpenLightbox = onOpenLightbox;
  if (typeof onJumpToMessage === "function")
    jobCallbacks.onJumpToMessage = onJumpToMessage;
}

function buildJobsQuery(params = {}) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

function formatElapsed(job) {
  const startRaw = job?.started_at || job?.created_at;
  const endRaw = job?.finished_at || job?.completed_at || Date.now();
  const startMs =
    typeof startRaw === "number" ? startRaw : Date.parse(startRaw || "");
  const endMs = typeof endRaw === "number" ? endRaw : Date.parse(endRaw || "");
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "";
  const sec = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function extractJobImages(job) {
  const result = job?.result;
  if (Array.isArray(result?.images) && result.images.length > 0) {
    return result.images.filter((img) => img?.image_url);
  }
  if (result?.image_url) {
    return [result];
  }
  return [];
}

function maybeNotifyCompleted(job, attachedCount) {
  const settings = getSettings();
  if (!settings.enable_notifications) return;
  if (!document.hidden) return;
  if (typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;
  try {
    const title = "Anima Image";
    const sceneLabel = job.scene_index ? `Scene ${job.scene_index}` : "Ảnh mới";
    new Notification(title, {
      body: `Hoàn tất #${job.mes_id} · ${sceneLabel} (${attachedCount} ảnh)`,
    });
  } catch {
    // Ignore browser notification errors
  }
}

export async function fetchJobs(params = {}) {
  const data = await apiFetch(`/jobs${buildJobsQuery(params)}`);
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  setJobsState({
    jobs,
    active_count: data?.active_count,
    queued_count: data?.queued_count,
  });
  renderJobPill();
  drawerRefreshFn?.();

  const chatId = getSafeChatId();
  const hasUnattachedForChat = jobs.some(
    (j) =>
      j &&
      j.status === "completed" &&
      !isJobAttached(j) &&
      String(j.chat_id || "") === chatId,
  );
  if (hasUnattachedForChat) {
    void syncUnattachedJobsForCurrentChat();
  }
  return data;
}

export async function enqueueJobs(jobPayloads) {
  const payloadArray = Array.isArray(jobPayloads) ? jobPayloads : [jobPayloads];
  const res = await apiFetch("/jobs", {
    method: "POST",
    json: { jobs: payloadArray },
  });
  try {
    await fetchJobs();
  } catch {
    if (Array.isArray(res?.jobs)) {
      const prev = getJobsState();
      const merged = [...res.jobs, ...prev.jobs];
      setJobsState({ jobs: merged });
      renderJobPill();
    }
  }
  ensurePolling();
  return res;
}

export async function cancelJob(id) {
  const res = await apiFetch(`/jobs/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
  });
  await fetchJobs().catch(() => {});
  return res;
}

export async function retryJob(id, opts = {}) {
  const res = await apiFetch(`/jobs/${encodeURIComponent(id)}/retry`, {
    method: "POST",
    json: opts,
  });
  await fetchJobs().catch(() => {});
  ensurePolling();
  return res;
}

export async function cleanupJobs() {
  const res = await apiFetch("/jobs/cleanup", { method: "DELETE" });
  await fetchJobs().catch(() => {});
  return res;
}

export async function syncUnattachedJobsForCurrentChat() {
  if (isSyncingUnattached) return 0;
  isSyncingUnattached = true;
  let totalAttached = 0;

  try {
    const ctx = getCtx();
    const chatId = getSafeChatId();
    if (!ctx?.chat || !chatId) return 0;

    let jobs = [];
    try {
      const data = await apiFetch(
        `/jobs${buildJobsQuery({
          chat_id: chatId,
          status: "completed",
          unattached: "true",
        })}`,
      );
      jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    } catch {
      jobs = (getJobsState().jobs || []).filter(
        (j) =>
          j &&
          j.status === "completed" &&
          !isJobAttached(j) &&
          String(j.chat_id || "") === chatId,
      );
    }

    for (const job of jobs) {
      if (!job || job.status !== "completed" || isJobAttached(job)) continue;
      if (job.chat_id && String(job.chat_id) !== chatId) continue;

      const mesId = Number(job.mes_id);
      const msg = Number.isInteger(mesId) ? ctx.chat[mesId] : null;
      if (!msg) continue;

      const images = extractJobImages(job);
      if (images.length === 0) continue;

      const store = getMessageStore(msg, true);
      let addedCount = 0;

      for (const img of images) {
        const nodeId = img.output_node_id || "";
        const alreadyExists = store.items.some(
          (item) =>
            item &&
            item.job_id === job.id &&
            (item.output_node_id || "") === nodeId,
        );
        if (alreadyExists) continue;

        store.items.push(buildAttachedItem(job, img));
        addedCount++;
      }

      if (addedCount > 0) {
        store.collapsed = false;
        await persistChat();
        jobCallbacks.onMessageUpdated?.(mesId);
        totalAttached += addedCount;
        showToast(
          `Đã đính kèm ${addedCount} ảnh mới (#${mesId} · Scene ${job.scene_index || 1})`,
          "ok",
        );
        maybeNotifyCompleted(job, addedCount);
      }

      try {
        await apiFetch(`/jobs/${encodeURIComponent(job.id)}/ack`, {
          method: "POST",
        });
        job.attached = true;
      } catch {
        // Non-fatal: will retry ack on next sync
      }
    }
  } finally {
    isSyncingUnattached = false;
  }

  return totalAttached;
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function ensurePolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    const state = getJobsState();
    const shouldPoll =
      !state.sseConnected || state.active_count > 0 || state.queued_count > 0;
    if (!shouldPoll) {
      stopPolling();
      return;
    }
    void fetchJobs().catch(() => {});
  }, 2500);
}

function connectSSE() {
  if (typeof EventSource === "undefined") {
    setJobsState({ sseConnected: false });
    ensurePolling();
    return;
  }

  if (sseSource) {
    try {
      sseSource.close();
    } catch {
      // Ignore close error
    }
    sseSource = null;
  }
  clearTimeout(sseReconnectTimer);

  try {
    sseSource = new EventSource(`${PLUGIN_BASE}/jobs/stream`);
  } catch {
    setJobsState({ sseConnected: false });
    ensurePolling();
    return;
  }

  sseSource.onopen = () => {
    sseBackoffMs = 2000;
    setJobsState({ sseConnected: true });
    const state = getJobsState();
    if (state.active_count === 0 && state.queued_count === 0) {
      stopPolling();
    }
  };

  sseSource.addEventListener("job_update", () => {
    void fetchJobs().catch(() => {});
  });

  sseSource.onerror = () => {
    setJobsState({ sseConnected: false });
    ensurePolling();
    try {
      sseSource?.close();
    } catch {
      // Ignore close error
    }
    sseSource = null;
    clearTimeout(sseReconnectTimer);
    const delay = sseBackoffMs;
    sseBackoffMs = Math.min(30000, sseBackoffMs * 2);
    sseReconnectTimer = setTimeout(connectSSE, delay);
  };
}

export function initJobSync() {
  connectSSE();
  void fetchJobs().catch(() => {});
  renderJobPill();
  ensurePolling();
}

export function restoreMinimizedModal() {
  const minimized = getMinimizedModal();
  if (!minimized) return false;
  const fn = minimized.onRestore || minimized.restore;
  if (typeof fn === "function") {
    fn();
    return true;
  }
  return false;
}

export function renderJobPill() {
  const state = getJobsState();
  const minimized = getMinimizedModal();
  const allJobs = Array.isArray(state.jobs) ? state.jobs : [];
  const failedCount = allJobs.filter((j) =>
    FAILED_STATUSES.has(j?.status),
  ).length;
  const unattachedCount = allJobs.filter(
    (j) => j?.status === "completed" && !isJobAttached(j),
  ).length;
  const activeCount = state.active_count || 0;
  const queuedCount = state.queued_count || 0;
  const totalLive = activeCount + queuedCount;
  const shouldShowJobPill =
    totalLive > 0 || failedCount > 0 || unattachedCount > 0;

  const existingPill = document.querySelector(".anima-job-pill-wrap");
  if (!minimized && !shouldShowJobPill) {
    existingPill?.remove();
    return;
  }

  let wrap = existingPill;
  if (!wrap) {
    wrap = el("div", {
      className: "anima-job-pill-wrap",
    });
    document.body.appendChild(wrap);
  }

  // Update minimized pill IN PLACE so polling/onProgress never destroys the button mid-tap on mobile
  let minPill = wrap.querySelector('[data-anima-action="restore-minimized"]');
  if (minimized) {
    if (!minPill) {
      minPill = el(
        "button",
        {
          type: "button",
          className: "anima-job-pill is-minimized",
          "data-anima-action": "restore-minimized",
        },
        [
          el("span", { className: "anima-spinner", "aria-hidden": "true" }),
          el("span", {
            className: "anima-job-pill-dot",
            "aria-hidden": "true",
            hidden: true,
          }),
          el("span", { className: "anima-job-pill-label" }),
        ],
      );
      wrap.prepend(minPill);
    }
    const minLabel = minimized.label || "AI Pipeline đang chạy...";
    const minStatus = minimized.status || "running";
    minPill.title = minLabel;
    minPill.setAttribute("aria-label", minLabel);
    minPill.className = `anima-job-pill is-minimized${
      minStatus === "error"
        ? " has-error"
        : minStatus === "done"
          ? " is-done"
          : ""
    }`;
    const spinnerEl = minPill.querySelector(".anima-spinner");
    const statusDotEl = minPill.querySelector(".anima-job-pill-dot");
    const labelEl = minPill.querySelector(".anima-job-pill-label");
    if (minStatus === "running") {
      if (spinnerEl) spinnerEl.hidden = false;
      if (statusDotEl) statusDotEl.hidden = true;
    } else {
      if (spinnerEl) spinnerEl.hidden = true;
      if (statusDotEl) {
        statusDotEl.hidden = false;
        statusDotEl.className = `anima-job-pill-dot ${
          minStatus === "error" ? "is-error" : "is-ok"
        }`;
      }
    }
    if (labelEl && labelEl.textContent !== minLabel) {
      labelEl.textContent = minLabel;
    }
  } else if (minPill) {
    minPill.remove();
  }

  // Update job queue pill IN PLACE so 2.5s polling never drops taps on mobile
  let jobPill = wrap.querySelector('[data-anima-action="open-jobs"]');
  if (shouldShowJobPill) {
    if (!jobPill) {
      jobPill = el(
        "button",
        {
          type: "button",
          className: "anima-job-pill",
          "data-anima-action": "open-jobs",
          title: "Mở hàng đợi render Anima",
          "aria-label": "Mở hàng đợi render Anima",
        },
        [
          el("span", {
            className: "anima-spinner",
            "aria-hidden": "true",
            hidden: true,
          }),
          el("span", {
            className: "anima-job-pill-dot is-ok",
            "data-role": "ok-dot",
            "aria-hidden": "true",
            hidden: true,
          }),
          el("span", { className: "anima-job-pill-label" }),
          el("span", {
            className: "anima-job-pill-dot is-error",
            "data-role": "err-dot",
            hidden: true,
          }),
        ],
      );
      wrap.appendChild(jobPill);
    }

    const parts = [];
    if (activeCount > 0) parts.push(`${activeCount} chạy`);
    if (queuedCount > 0) parts.push(`${queuedCount} chờ`);
    if (parts.length === 0 && unattachedCount > 0) {
      parts.push(`${unattachedCount} ảnh mới`);
    }
    const label =
      parts.length > 0 ? parts.join(" · ") : `${failedCount} lỗi`;

    jobPill.className = `anima-job-pill${totalLive > 0 ? " is-active" : ""}${failedCount > 0 ? " has-error" : ""}`;
    const spinnerEl = jobPill.querySelector(".anima-spinner");
    const okDotEl = jobPill.querySelector('[data-role="ok-dot"]');
    const labelEl = jobPill.querySelector(".anima-job-pill-label");
    const errDotEl = jobPill.querySelector('[data-role="err-dot"]');

    if (spinnerEl) spinnerEl.hidden = totalLive <= 0;
    if (okDotEl) okDotEl.hidden = !(totalLive <= 0 && unattachedCount > 0);
    if (labelEl && labelEl.textContent !== label) {
      labelEl.textContent = label;
    }
    if (errDotEl) {
      errDotEl.hidden = failedCount <= 0;
      if (failedCount > 0) {
        errDotEl.title = `${failedCount} job lỗi`;
        errDotEl.setAttribute("aria-label", `${failedCount} job lỗi`);
      }
    }
  } else if (jobPill) {
    jobPill.remove();
  }
}

function sortJobsForDisplay(jobs) {
  const rank = (j) => {
    const s = j?.status;
    if (s === "running" || s === "downloading" || s === "uploading_refs" || s === "submitted") {
      return 0;
    }
    if (s === "queued") return 1;
    return 2;
  };
  return [...jobs].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 1) {
      return (Number(a.queue_position) || 0) - (Number(b.queue_position) || 0);
    }
    const ta = Date.parse(a?.created_at || "") || 0;
    const tb = Date.parse(b?.created_at || "") || 0;
    return tb - ta;
  });
}

export function openJobDrawer() {
  document.querySelector(".anima-job-drawer-backdrop")?.remove();

  let elapsedTimer = null;

  const onKeyDown = (e) => {
    if (
      e.key === "Escape" &&
      !document.querySelector(".anima-dialog-backdrop") &&
      !document.querySelector(".anima-lightbox-backdrop")
    ) {
      close();
    }
  };

  const close = () => {
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    drawerRefreshFn = null;
    document.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
    syncBodyScrollLock();
  };

  const body = el("div", { className: "anima-job-drawer-body" });
  const filterTabs = el("div", { className: "anima-job-filter-tabs" });
  const totalBadge = el("span", {
    className: "anima-accordion-badge",
    text: "0 jobs",
  });

  const FILTERS = [
    { id: "all", label: "Tất cả" },
    { id: "active", label: "Đang chạy" },
    { id: "completed", label: "Hoàn tất" },
    { id: "failed", label: "Lỗi / Hủy" },
  ];

  const matchFilter = (job, filter) => {
    if (filter === "active") return ACTIVE_STATUSES.has(job.status);
    if (filter === "completed") return job.status === "completed";
    if (filter === "failed") return FAILED_STATUSES.has(job.status);
    return true;
  };

  const tickElapsed = () => {
    const nodes = body.querySelectorAll(".anima-job-elapsed[data-start-ms]");
    const now = Date.now();
    nodes.forEach((node) => {
      const startMs = Number(node.getAttribute("data-start-ms"));
      if (!Number.isFinite(startMs)) return;
      const sec = Math.max(0, Math.round((now - startMs) / 1000));
      node.textContent =
        sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
    });
  };

  const openJobImagesInLightbox = (job, images) => {
    close();
    const mesId = Number(job.mes_id);
    const navList = images.map((img) => ({
      item: buildAttachedItem(job, img),
      mesId: Number.isInteger(mesId) ? mesId : null,
    }));
    jobCallbacks.onOpenLightbox?.(
      navList[0].item,
      Number.isInteger(mesId) ? mesId : null,
      navList,
      0,
    );
  };

  const renderDrawerContent = () => {
    const state = getJobsState();
    const allJobs = Array.isArray(state.jobs) ? state.jobs : [];
    totalBadge.textContent = `${allJobs.length} job${allJobs.length === 1 ? "" : "s"}`;

    filterTabs.textContent = "";
    for (const f of FILTERS) {
      const count = allJobs.filter((j) => matchFilter(j, f.id)).length;
      const btn = el("button", {
        type: "button",
        className: `anima-mini-btn${activeDrawerFilter === f.id ? " is-active" : ""}`,
        text: `${f.label} (${count})`,
        onClick: () => {
          activeDrawerFilter = f.id;
          renderDrawerContent();
        },
      });
      filterTabs.appendChild(btn);
    }

    body.textContent = "";
    const filtered = sortJobsForDisplay(
      allJobs.filter((j) => matchFilter(j, activeDrawerFilter)),
    );
    if (filtered.length === 0) {
      body.appendChild(
        el("div", {
          className: "anima-muted",
          text: "Không có job nào trong mục này.",
        }),
      );
      return;
    }

    for (const job of filtered) {
      const status = job.status || "queued";
      const isLive = ACTIVE_STATUSES.has(status);
      const isRunningActive = isLive && status !== "queued";
      const statusText =
        status === "queued" && Number(job.queue_position) > 0
          ? `Hàng chờ #${job.queue_position}`
          : JOB_STATUS_LABELS[status] || status;
      const elapsed = formatElapsed(job);
      const startMs = Date.parse(job.started_at || job.created_at || "");
      const images = extractJobImages(job);
      const firstImage = images[0]?.image_url || "";
      const wfType =
        job.workflow_type || job.payload?.workflow_type || "anima_t2i";

      const actions = el("div", { className: "anima-job-card-actions" });

      if (isLive) {
        actions.appendChild(
          el("button", {
            type: "button",
            className: "anima-mini-btn anima-danger",
            text: "Hủy",
            onClick: async () => {
              try {
                await cancelJob(job.id);
                showToast("Đã gửi yêu cầu hủy job", "ok");
              } catch (err) {
                showToast(err.message || "Hủy job thất bại", "err");
              }
            },
          }),
        );
      }

      if (FAILED_STATUSES.has(status)) {
        actions.appendChild(
          el("button", {
            type: "button",
            className: "anima-mini-btn",
            text: "Thử lại",
            onClick: async () => {
              try {
                await retryJob(job.id, {});
                showToast("Đã đưa job vào hàng đợi lại", "ok");
              } catch (err) {
                showToast(err.message || "Thử lại thất bại", "err");
              }
            },
          }),
        );
        actions.appendChild(
          el("button", {
            type: "button",
            className: "anima-mini-btn",
            text: "Thử lại (seed mới)",
            onClick: async () => {
              try {
                await retryJob(job.id, { randomize_seed: true });
                showToast("Đã thử lại với seed mới", "ok");
              } catch (err) {
                showToast(err.message || "Thử lại thất bại", "err");
              }
            },
          }),
        );
      }

      if (status === "completed" && firstImage) {
        actions.appendChild(
          el("button", {
            type: "button",
            className: "anima-mini-btn anima-primary",
            text: images.length > 1 ? `Xem ${images.length} ảnh` : "Xem ảnh",
            onClick: () => openJobImagesInLightbox(job, images),
          }),
        );
      }

      if (job.mes_id !== undefined && job.mes_id !== null) {
        actions.appendChild(
          el("button", {
            type: "button",
            className: "anima-mini-btn",
            text: "Tới tin nhắn",
            onClick: () => {
              close();
              jobCallbacks.onJumpToMessage?.(Number(job.mes_id));
            },
          }),
        );
      }

      const elapsedAttrs = {
        className: "anima-job-elapsed",
        text: elapsed,
      };
      if (isLive && Number.isFinite(startMs)) {
        elapsedAttrs["data-start-ms"] = String(startMs);
      }

      const progressPct = Math.max(
        5,
        Math.min(100, Number(job.progress) || (status === "running" ? 45 : 15)),
      );
      const progressNode = isRunningActive
        ? el("div", { className: "anima-job-progress-track" }, [
            el("div", {
              className: "anima-job-progress-fill",
              style: `width:${progressPct}%`,
            }),
          ])
        : null;

      const thumbBtn =
        status === "completed" && firstImage
          ? el(
              "button",
              {
                type: "button",
                className: "anima-job-thumb-btn",
                title: "Nhấn để xem ảnh",
                "aria-label": `Xem ảnh #${job.mes_id ?? "?"} Scene ${job.scene_index ?? 1}`,
                onClick: () => openJobImagesInLightbox(job, images),
              },
              [
                el("img", {
                  src: firstImage,
                  alt: `Scene ${job.scene_index ?? 1}`,
                  loading: "lazy",
                }),
                images.length > 1
                  ? el("span", {
                      className: "anima-job-thumb-count",
                      text: `+${images.length - 1}`,
                    })
                  : null,
              ],
            )
          : null;

      const debugNode = getSettings().debug_mode
        ? renderDebugInfoBox({
            title: "Debug · Job Models & Responses",
            debugInfo: job.result?.debug_info || job.payload?.debug_info || null,
            checkpoint:
              job.result?.checkpoint_name || job.payload?.checkpoint_name || "",
            jobId: job.id || "",
            promptId: job.prompt_id || job.result?.prompt_id || "",
            usedTemplate: job.result?.used_workflow_template,
          })
        : null;

      const cardMain = el("div", { className: "anima-job-card-main" }, [
        el("div", { className: "anima-job-card-head" }, [
          makeWfPill(wfType),
          el("span", {
            className: "anima-job-card-title",
            text: `#${job.mes_id ?? "?"} · Scene ${job.scene_index ?? 1}`,
          }),
          el("span", {
            className: `anima-job-status is-${status}`,
            text: statusText,
          }),
          elapsed ? el("span", elapsedAttrs) : null,
        ]),
        progressNode,
        job.error
          ? el("div", {
              className: "anima-job-error",
              text: String(job.error),
            })
          : null,
        actions,
        debugNode,
      ]);

      const card = el(
        "div",
        {
          className: `anima-job-card is-${status}${thumbBtn ? " has-thumb" : ""}`,
        },
        [thumbBtn, cardMain],
      );

      body.appendChild(card);
    }
  };

  const backdrop = el(
    "div",
    {
      className: "anima-modal-backdrop anima-job-drawer-backdrop",
      onClick: (e) => {
        if (e.target === backdrop) close();
      },
    },
    [
      el(
        "div",
        {
          className: "anima-modal anima-job-drawer",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": "Hàng đợi Render (Jobs)",
        },
        [
          el("div", { className: "anima-modal-header" }, [
            el("div", { className: "anima-modal-title" }, [
              el("strong", { text: "Hàng đợi Render" }),
              totalBadge,
            ]),
            el("div", { className: "anima-modal-header-actions" }, [
              el("button", {
                type: "button",
                className: "anima-mini-btn",
                text: "Dọn lịch sử",
                onClick: async () => {
                  try {
                    const res = await cleanupJobs();
                    const removed = Number(res?.removed_count) || 0;
                    showToast(
                      removed > 0
                        ? `Đã dọn ${removed} job khỏi lịch sử.`
                        : "Không có job đã gắn/lỗi nào để dọn.",
                      "ok",
                    );
                  } catch (err) {
                    showToast(err.message || "Dọn lịch sử thất bại", "err");
                  }
                },
              }),
              el("button", {
                type: "button",
                className: "anima-icon-close",
                text: "×",
                "aria-label": "Đóng Hàng đợi",
                onClick: close,
              }),
            ]),
          ]),
          filterTabs,
          body,
        ],
      ),
    ],
  );

  drawerRefreshFn = renderDrawerContent;
  elapsedTimer = setInterval(tickElapsed, 1000);
  document.body.appendChild(backdrop);
  document.addEventListener("keydown", onKeyDown);
  syncBodyScrollLock();
  renderDrawerContent();
  void fetchJobs().catch(() => {});
}
