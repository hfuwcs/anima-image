import { getCtx, getMessageStore, isSafeImageUrl } from "./modules/context.js";
import { showToast } from "./modules/dom.js";
import {
  jumpToMessage,
  openGalleryDrawer,
  openLightbox,
  registerGalleryCallbacks,
  renderMessageGallery,
  scheduleDecorate,
} from "./modules/gallery.js";
import {
  configureJobCallbacks,
  fetchJobs,
  initJobSync,
  openJobDrawer,
  restoreMinimizedModal,
  syncUnattachedJobsForCurrentChat,
} from "./modules/jobs.js";
import {
  buildOrchestratorMessages,
  extractJsonObject,
  getConnectionProfiles,
  parseWorkerOutput,
  routeScene,
  runFullPipeline,
  runOrchestrator,
  runWorkerForScene,
  validateOrchestratorOutput,
} from "./modules/pipeline.js";
import {
  openPreviewModal,
  quickGenerateForMessage,
} from "./modules/preview-modal.js";
import { mountSettingsPanel } from "./modules/settings.js";
import { getActiveGalleryNav } from "./modules/state.js";
import { refreshWorkflows } from "./modules/workflows.js";

let initialized = false;

// Keep debug handle for console diagnostics
globalThis.__animaDebug = {
  extractJsonObject,
  validateOrchestratorOutput,
  routeScene,
  parseWorkerOutput,
  getConnectionProfiles,
  buildOrchestratorMessages,
  runOrchestrator,
  runWorkerForScene,
  runFullPipeline,
  refreshWorkflows,
  openJobDrawer,
  fetchJobs,
};

function handleDelegatedClick(e) {
  const quickTrigger = e.target?.closest?.(".anima-quickgen-btn");
  if (quickTrigger) {
    e.preventDefault();
    e.stopPropagation();

    const mesEl = quickTrigger.closest(".mes");
    const mesId = Number(mesEl?.getAttribute("mesid"));
    if (!mesEl || !Number.isInteger(mesId) || mesId < 0) {
      showToast("Không đọc được mesid của tin nhắn.", "err");
      return;
    }
    void quickGenerateForMessage(mesId);
    return;
  }

  const trigger = e.target?.closest?.(".anima-trigger-btn");
  if (trigger) {
    e.preventDefault();
    e.stopPropagation();

    const mesEl = trigger.closest(".mes");
    const mesId = Number(mesEl?.getAttribute("mesid"));
    if (!mesEl || !Number.isInteger(mesId) || mesId < 0) {
      showToast("Không đọc được mesid của tin nhắn.", "err");
      return;
    }
    openPreviewModal(mesId, mesEl);
    return;
  }

  const actionEl = e.target?.closest?.("[data-anima-action]");
  if (!actionEl) return;
  const action = actionEl.getAttribute("data-anima-action");

  if (action === "restore-minimized") {
    e.preventDefault();
    e.stopPropagation();
    try {
      restoreMinimizedModal();
    } catch (err) {
      console.error("[anima-image] restoreMinimizedModal failed:", err);
      showToast(`Không mở lại được modal: ${err.message || err}`, "err");
    }
    return;
  }

  if (action === "open-jobs") {
    e.preventDefault();
    e.stopPropagation();
    try {
      openJobDrawer();
    } catch (err) {
      console.error("[anima-image] openJobDrawer failed:", err);
      showToast(`Không mở được Hàng đợi Jobs: ${err.message || err}`, "err");
    }
    return;
  }

  if (action === "open-gallery") {
    e.preventDefault();
    e.stopPropagation();
    try {
      openGalleryDrawer();
    } catch (err) {
      console.error("[anima-image] openGalleryDrawer failed:", err);
      showToast(`Không mở được Gallery: ${err.message || err}`, "err");
    }
    return;
  }

  if (action === "open-lightbox-gallery") {
    e.preventDefault();
    e.stopPropagation();
    try {
      const navList = getActiveGalleryNav();
      const idx = Number(actionEl.getAttribute("data-anima-idx"));
      const entry = Number.isInteger(idx) && idx >= 0 ? navList[idx] : null;
      if (!entry) {
        showToast("Không tìm thấy dữ liệu ảnh trong Gallery.", "err");
        return;
      }
      openLightbox(entry.item, entry.mesId, navList, idx);
    } catch (err) {
      console.error("[anima-image] openLightbox (gallery) failed:", err);
      showToast(`Không mở được ảnh: ${err.message || err}`, "err");
    }
    return;
  }

  if (action === "open-lightbox") {
    e.preventDefault();
    e.stopPropagation();
    try {
      const mesId = Number(actionEl.getAttribute("data-anima-mesid"));
      const itemId = actionEl.getAttribute("data-anima-itemid") || "";
      const fallbackIdx = Number(actionEl.getAttribute("data-anima-idx"));
      const msg = getCtx()?.chat?.[mesId];
      const store = getMessageStore(msg, false);
      const validItems = (store?.items || []).filter((x) =>
        isSafeImageUrl(x.image_url),
      );
      const navList = validItems.map((item) => ({ item, mesId }));
      let navIdx = itemId
        ? validItems.findIndex((x) => String(x.item_id ?? "") === itemId)
        : -1;
      if (
        navIdx < 0 &&
        Number.isInteger(fallbackIdx) &&
        fallbackIdx >= 0 &&
        fallbackIdx < validItems.length
      ) {
        navIdx = fallbackIdx;
      }
      if (navIdx < 0) {
        showToast("Không tìm thấy dữ liệu ảnh trong tin nhắn.", "err");
        return;
      }
      openLightbox(validItems[navIdx], mesId, navList, navIdx);
    } catch (err) {
      console.error("[anima-image] openLightbox failed:", err);
      showToast(`Không mở được ảnh: ${err.message || err}`, "err");
    }
  }
}

function init() {
  const ctx = getCtx();
  if (!ctx) {
    setTimeout(init, 250);
    return;
  }
  if (initialized) return;
  initialized = true;

  // Register cross-module callbacks BEFORE starting job sync
  registerGalleryCallbacks({
    onOpenPreviewModal: openPreviewModal,
  });

  configureJobCallbacks({
    onMessageUpdated: (mesId) => {
      const el = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
      if (el) renderMessageGallery(el, mesId);
    },
    onOpenLightbox: (item, mesId, navList, idx) =>
      openLightbox(item, mesId, navList, idx),
    onJumpToMessage: (mesId) => jumpToMessage(mesId),
  });

  refreshWorkflows().finally(() => {
    mountSettingsPanel();
    scheduleDecorate();
  });

  initJobSync();

  document.addEventListener("click", handleDelegatedClick, true);
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const trigger = e.target?.closest?.(
        ".anima-trigger-btn, .anima-quickgen-btn",
      );
      if (!trigger) return;
      e.preventDefault();
      trigger.click();
    },
    true,
  );

  const ev = ctx.eventSource;
  const types = ctx.eventTypes || ctx.event_types || {};
  const eventsToBind = [
    types.CHAT_CHANGED,
    types.CHARACTER_MESSAGE_RENDERED,
    types.MESSAGE_UPDATED,
    types.MESSAGE_EDITED,
    types.MESSAGE_SWIPED,
    types.MESSAGE_DELETED,
    types.MORE_MESSAGES_LOADED,
    types.APP_READY,
  ].filter(Boolean);

  if (ev?.on) {
    for (const eventName of eventsToBind) {
      ev.on(eventName, () => {
        mountSettingsPanel();
        scheduleDecorate();
        if (eventName === types.CHAT_CHANGED) {
          syncUnattachedJobsForCurrentChat();
        }
      });
    }
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
