import {
  apiFetch,
  createSceneDraft,
  deleteImageOnServer,
  fileToDataUrl,
  getCtx,
  getMessageStore,
  getSafeChatId,
  getSettings,
  isSafeImageUrl,
  persistChat,
  saveSettings,
  slugify,
} from "./context.js";
import {
  copyToClipboard,
  el,
  makeCheckboxRow,
  makeField,
  makeWfPill,
  renderDebugInfoBox,
  showConfirmDialog,
  showToast,
  syncBodyScrollLock,
} from "./dom.js";
import { enqueueJobs } from "./jobs.js";
import { setActiveGalleryNav } from "./state.js";
import { getEnabledWorkflows, getWorkflowList } from "./workflows.js";

const PAGE_SIZE = 24;

let decorateTimer = null;
let galleryDrawerRefreshFn = null;
let galleryCallbacks = {
  onOpenPreviewModal: null,
};

export function registerGalleryCallbacks({ onOpenPreviewModal } = {}) {
  if (typeof onOpenPreviewModal === "function") {
    galleryCallbacks.onOpenPreviewModal = onOpenPreviewModal;
  }
}

export async function deleteMessageImage(mesId, item, mesEl = null) {
  if (!item) return false;
  if (getSettings().confirm_delete_image !== false) {
    const confirmed = await showConfirmDialog({
      title: "Xóa ảnh?",
      message: "Xóa ảnh này khỏi tin nhắn VÀ xóa file PNG trên ổ cứng?",
      confirmText: "Xóa ảnh",
      danger: true,
    });
    if (!confirmed) return false;
  }

  const ctx = getCtx();
  const msg = Number.isInteger(mesId) ? ctx?.chat?.[mesId] : null;
  const store = getMessageStore(msg, false);
  if (!store) return false;

  store.items = store.items.filter((x) => {
    if (x === item) return false;
    if (
      item.item_id !== undefined &&
      item.item_id !== null &&
      x.item_id !== undefined &&
      x.item_id !== null
    ) {
      return x.item_id !== item.item_id;
    }
    if (
      item.id !== undefined &&
      item.id !== null &&
      x.id !== undefined &&
      x.id !== null
    ) {
      return x.id !== item.id;
    }
    return x.image_url !== item.image_url;
  });

  await persistChat();

  let delRes = { ok: false, notFound: false };
  try {
    delRes = await deleteImageOnServer(item.image_url);
  } catch (err) {
    console.warn("[anima-image] deleteImageOnServer error:", err);
  }

  const targetEl =
    mesEl ||
    (Number.isInteger(mesId)
      ? document.querySelector(`#chat .mes[mesid="${mesId}"]`)
      : null);
  if (targetEl) {
    renderMessageGallery(targetEl, mesId);
  }
  galleryDrawerRefreshFn?.();

  if (delRes?.ok && !delRes.notFound) {
    showToast("Đã xóa ảnh khỏi tin nhắn và ổ cứng.", "ok");
  } else if (delRes?.notFound) {
    showToast("Đã xóa khỏi tin nhắn (file PNG không còn trên ổ cứng).", "");
  } else {
    showToast(
      "Đã xóa khỏi tin nhắn (không xóa được file PNG trên ổ cứng).",
      "",
    );
  }

  return true;
}

export function renderMessageGallery(mesEl, mesId) {
  const ctx = getCtx();
  const msg = ctx?.chat?.[mesId];
  const mesBlock = mesEl.querySelector(".mes_block");
  if (!mesBlock || !msg) return;

  const old = mesBlock.querySelector(".anima-msg-gallery");
  const store = getMessageStore(msg, false);
  if (!store || store.items.length === 0) {
    if (old) old.remove();
    return;
  }

  const settings = getSettings();
  const isHidden = Boolean(settings.global_hide_images || store.collapsed);
  const validItems = store.items.filter((x) => isSafeImageUrl(x.image_url));

  const container = el("div", {
    className: `anima-msg-gallery${isHidden ? " is-collapsed" : ""}`,
    "data-anima-mesid": String(mesId),
  });

  const labelText = settings.global_hide_images
    ? `${store.items.length} ảnh (ẩn toàn cục)`
    : `${store.items.length} ảnh`;

  const toggleBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: store.collapsed ? "Hiện" : "Ẩn",
    disabled: Boolean(settings.global_hide_images),
    onClick: async () => {
      store.collapsed = !store.collapsed;
      await persistChat();
      renderMessageGallery(mesEl, mesId);
    },
  });
  const jobsBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Jobs",
    title: "Mở hàng đợi render & lịch sử job",
    "data-anima-action": "open-jobs",
  });
  const galleryBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Gallery",
    "data-anima-action": "open-gallery",
  });

  container.appendChild(
    el("div", { className: "anima-msg-bar" }, [
      el("span", { className: "anima-badge", text: `Anima · ${labelText}` }),
      el("div", { className: "anima-bar-actions" }, [
        jobsBtn,
        galleryBtn,
        toggleBtn,
      ]),
    ]),
  );

  if (!isHidden) {
    const grid = el("div", {
      className: `anima-img-grid${validItems.length === 1 ? " is-single" : ""}`,
    });
    validItems.forEach((item, navIdx) => {
      const itemIdStr =
        item.item_id !== undefined && item.item_id !== null
          ? String(item.item_id)
          : item.id !== undefined && item.id !== null
            ? String(item.id)
            : "";
      const outputLabel = String(item.output_label || "").trim();
      const captionText = outputLabel
        ? `seed ${item.seed} · ${outputLabel}`
        : `seed ${item.seed}`;
      const mediaTitle = outputLabel
        ? `${outputLabel} — Nhấn để xem chi tiết & metadata`
        : "Nhấn để xem chi tiết & metadata";

      const mediaBtn = el(
        "button",
        {
          type: "button",
          className: "anima-img-media-btn",
          title: mediaTitle,
          "aria-label": `Xem ảnh ${item.workflow_type || "anima"} seed ${item.seed}`,
          "data-anima-action": "open-lightbox",
          "data-anima-mesid": String(mesId),
          "data-anima-itemid": itemIdStr,
          "data-anima-idx": String(navIdx),
        },
        [
          el("img", {
            src: item.image_url,
            alt: outputLabel || item.workflow_type || "anima image",
            loading: "lazy",
          }),
          makeWfPill(item.workflow_type, "anima-img-corner-pill"),
        ],
      );

      const delBtn = el("button", {
        type: "button",
        className: "anima-mini-btn anima-danger anima-card-del-btn",
        text: "×",
        title: "Xóa ảnh khỏi tin nhắn và ổ cứng",
        "aria-label": "Xóa ảnh",
        onClick: async () => {
          await deleteMessageImage(mesId, item, mesEl);
        },
      });

      grid.appendChild(
        el("div", { className: "anima-img-card" }, [
          mediaBtn,
          el("div", { className: "anima-img-meta" }, [
            el("span", {
              className: "anima-img-caption",
              text: captionText,
              title: captionText,
            }),
            el("div", { className: "anima-img-actions" }, [delBtn]),
          ]),
        ]),
      );
    });
    container.appendChild(grid);
  }

  if (old) old.replaceWith(container);
  else mesBlock.appendChild(container);
}

export function decorateMessageEl(mesEl) {
  if (!mesEl) return;
  const mesIdAttr = mesEl.getAttribute("mesid");
  if (mesIdAttr === null || mesIdAttr === "") return;
  const mesId = Number(mesIdAttr);
  if (!Number.isInteger(mesId) || mesId < 0) return;
  if (
    mesEl.getAttribute("is_user") === "true" ||
    mesEl.getAttribute("is_system") === "true"
  )
    return;

  const mesButtons = mesEl.querySelector(".mes_buttons");
  if (mesButtons) {
    if (!mesButtons.querySelector(".anima-trigger-btn")) {
      mesButtons.prepend(
        el("div", {
          className:
            "mes_button fa-solid fa-wand-magic-sparkles interactable anima-trigger-btn",
          title: "Anima Image",
          tabindex: "0",
          role: "button",
          "aria-label": "Mở Anima Image",
        }),
      );
    }
    const existingQuick = mesButtons.querySelector(".anima-quickgen-btn");
    const showQuick = getSettings().show_quick_generate !== false;
    if (showQuick && !existingQuick) {
      const quickBtn = el("div", {
        className:
          "mes_button fa-solid fa-bolt interactable anima-quickgen-btn",
        title: "Anima Quick Generate (Run AI → Gửi chạy nền)",
        tabindex: "0",
        role: "button",
        "aria-label": "Quick Generate ảnh Anima",
      });
      const triggerBtn = mesButtons.querySelector(".anima-trigger-btn");
      if (triggerBtn) triggerBtn.after(quickBtn);
      else mesButtons.prepend(quickBtn);
    } else if (!showQuick && existingQuick) {
      existingQuick.remove();
    }
  }
  renderMessageGallery(mesEl, mesId);
}

export function decorateAllMessages() {
  document.querySelectorAll("#chat .mes").forEach(decorateMessageEl);
}

export function scheduleDecorate() {
  clearTimeout(decorateTimer);
  decorateTimer = setTimeout(decorateAllMessages, 80);
}

export function jumpToMessage(mesId) {
  galleryDrawerRefreshFn = null;
  document.querySelector(".anima-lightbox-backdrop")?.remove();
  document.querySelector(".anima-gallery-backdrop")?.remove();
  syncBodyScrollLock();
  const target = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  if (!target) {
    showToast(`Không tìm thấy tin nhắn #${mesId} trong DOM hiện tại.`, "err");
    return;
  }
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.classList.add("anima-jump-highlight");
  setTimeout(() => target.classList.remove("anima-jump-highlight"), 1800);
}

function buildRerollPayload(item, mesId) {
  const settings = getSettings();
  const refs = Array.isArray(item.refs)
    ? [...item.refs]
    : Array.isArray(item.refs_used)
      ? [...item.refs_used]
      : undefined;

  return {
    chat_id: getSafeChatId(),
    mes_id: Number.isInteger(mesId) ? mesId : 0,
    scene_index: item.scene_index ?? 1,
    workflow_type: item.workflow_type || "anima_t2i",
    positive_prompt: item.positive_prompt || "",
    negative_prompt: item.negative_prompt || "",
    seed: -1,
    width: item.width ?? undefined,
    height: item.height ?? undefined,
    aspect_ratio: item.aspect_ratio || undefined,
    megapixels: item.megapixels ?? undefined,
    multiple: item.multiple ?? undefined,
    cfg: item.cfg ?? undefined,
    steps: item.steps ?? undefined,
    sampler: item.sampler || undefined,
    scheduler: item.scheduler || undefined,
    checkpoint_name:
      item.checkpoint_name ||
      item.checkpoint ||
      settings.active_checkpoint ||
      undefined,
    refs,
    snapref_params: item.snapref_params
      ? { ...item.snapref_params }
      : undefined,
    group1_loras: item.group1_loras ? { ...item.group1_loras } : undefined,
    extra_params:
      item.extra_params && typeof item.extra_params === "object"
        ? { ...item.extra_params }
        : undefined,
    init_image: item.init_image || undefined,
  };
}

function buildReuseDraft(item) {
  const refs = Array.isArray(item.refs)
    ? item.refs
    : Array.isArray(item.refs_used)
      ? item.refs_used
      : [];
  const sp = item.snapref_params || {};
  const overrides = {
    positive_prompt: item.positive_prompt || "",
    negative_prompt: item.negative_prompt || "",
    seed: item.seed ?? -1,
  };

  if (item.width) overrides.width = Number(item.width);
  if (item.height) overrides.height = Number(item.height);
  if (item.aspect_ratio) overrides.aspect_ratio = item.aspect_ratio;
  if (item.megapixels !== undefined && item.megapixels !== null) {
    overrides.megapixels = Number(item.megapixels);
  }
  if (item.multiple !== undefined && item.multiple !== null) {
    overrides.multiple = Number(item.multiple);
  }
  if (item.cfg !== undefined && item.cfg !== null) {
    overrides.cfg = Number(item.cfg);
  }
  if (item.steps !== undefined && item.steps !== null) {
    overrides.steps = Number(item.steps);
  }
  if (item.sampler) overrides.sampler = item.sampler;
  if (item.scheduler) overrides.scheduler = item.scheduler;
  if (item.init_image) overrides.init_image = item.init_image;
  if (refs[0]) overrides.ref_1 = refs[0];
  if (refs[1]) overrides.ref_2 = refs[1];
  if (sp.mode) overrides.mode = sp.mode;
  else if (item.mode) overrides.mode = item.mode;
  if (sp.two_characters !== undefined) {
    overrides.two_characters = Boolean(sp.two_characters);
  } else if (item.two_characters !== undefined) {
    overrides.two_characters = Boolean(item.two_characters);
  }
  if (sp.fidelity !== undefined && sp.fidelity !== null) {
    overrides.fidelity = Number(sp.fidelity);
  } else if (item.fidelity !== undefined && item.fidelity !== null) {
    overrides.fidelity = Number(item.fidelity);
  }
  if (item.extra_params && typeof item.extra_params === "object") {
    overrides.extra_params = { ...item.extra_params };
  }
  if (item.group1_loras && typeof item.group1_loras === "object") {
    overrides.group1_loras = { ...item.group1_loras };
    overrides.group1_lora_manual = true;
  }

  return createSceneDraft(
    item.scene_index ?? 1,
    "",
    item.workflow_type || "anima_t2i",
    overrides,
  );
}

export function openLightbox(item, mesId, navList = null, navIndex = 0) {
  document.querySelector(".anima-lightbox-backdrop")?.remove();
  if (!isSafeImageUrl(item?.image_url)) {
    console.warn("[anima-image] Rejected image_url in lightbox:", item?.image_url);
    showToast("URL ảnh không hợp lệ hoặc không được hỗ trợ.", "err");
    syncBodyScrollLock();
    return;
  }

  const hasNav = Array.isArray(navList) && navList.length > 1;
  const backdrop = el("div", { className: "anima-lightbox-backdrop" });
  const close = () => {
    document.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
    syncBodyScrollLock();
  };
  const goTo = (nextIdx) => {
    if (!hasNav || nextIdx < 0 || nextIdx >= navList.length) return;
    const next = navList[nextIdx];
    document.removeEventListener("keydown", onKeyDown);
    openLightbox(next.item, next.mesId, navList, nextIdx);
  };
  const onKeyDown = (e) => {
    if (document.querySelector(".anima-dialog-backdrop")) return;
    if (e.key === "Escape") close();
    else if (hasNav && e.key === "ArrowLeft") goTo(navIndex - 1);
    else if (hasNav && e.key === "ArrowRight") goTo(navIndex + 1);
  };
  document.addEventListener("keydown", onKeyDown);

  const sp = item.snapref_params;
  const sizeText =
    item.width && item.height ? `${item.width}×${item.height}` : "—";
  const refsList =
    Array.isArray(item.refs_used) && item.refs_used.length > 0
      ? item.refs_used
      : Array.isArray(item.refs) && item.refs.length > 0
        ? item.refs
        : [];
  const charsList = Array.isArray(item.characters) ? item.characters : [];
  const hasExtraParams =
    item.extra_params &&
    typeof item.extra_params === "object" &&
    Object.keys(item.extra_params).length > 0;

  const makeMetaChip = (label, value, { full = false, copyValue = null } = {}) => {
    if (copyValue !== null) {
      return el(
        "button",
        {
          type: "button",
          className: `anima-meta-chip is-copyable${full ? " is-full" : ""}`,
          title: `Nhấn để copy ${label}`,
          onClick: () => copyToClipboard(String(copyValue), `Đã copy ${label}!`),
        },
        [
          el("span", { className: "anima-meta-k", text: label }),
          el("span", { className: "anima-meta-v", text: `${value} ⧉` }),
        ],
      );
    }
    return el("div", { className: `anima-meta-chip${full ? " is-full" : ""}` }, [
      el("span", { className: "anima-meta-k", text: label }),
      el("span", { className: "anima-meta-v", text: String(value) }),
    ]);
  };

  const metaChips = [
    makeMetaChip(
      "Vị trí",
      `#${mesId ?? "?"} · Scene ${item.scene_index ?? 1}${hasNav ? ` (${navIndex + 1}/${navList.length})` : ""}`,
    ),
    makeMetaChip("Seed", item.seed ?? "—", {
      copyValue: item.seed !== undefined && item.seed !== null ? item.seed : null,
    }),
    makeMetaChip("Kích thước", sizeText),
    makeMetaChip(
      "Steps / CFG",
      `${item.steps ?? "?"} steps · CFG ${item.cfg ?? "—"}`,
    ),
    makeMetaChip(
      "Sampler",
      `${item.sampler || "-"} / ${item.scheduler || "-"}`,
      { full: true },
    ),
  ];

  if (item.output_label) {
    metaChips.push(makeMetaChip("Nhánh Output", item.output_label, { full: true }));
  }
  if (sp) {
    metaChips.push(
      makeMetaChip(
        "SnapRef",
        `${sp.mode} · 2ch=${sp.two_characters ? "yes" : "no"} · fid=${Number(sp.fidelity).toFixed(2)}`,
        { full: true },
      ),
    );
  }
  if (item.group1_loras && typeof item.group1_loras === "object") {
    const activeEntries = Object.entries(item.group1_loras)
      .filter(([, v]) => v && v.on)
      .map(([k, v]) => `${k}:${v.strength}`);
    if (activeEntries.length > 0) {
      metaChips.push(
        makeMetaChip("Group 1 LoRAs", activeEntries.join(", "), { full: true }),
      );
    }
  }
  if (refsList.length > 0) {
    metaChips.push(makeMetaChip("Refs", refsList.join(", "), { full: true }));
  }
  if (charsList.length > 0) {
    metaChips.push(
      makeMetaChip("Nhân vật", charsList.join(", "), { full: true }),
    );
  }
  if (item.init_image) {
    metaChips.push(makeMetaChip("Init Image", item.init_image, { full: true }));
  }
  if (hasExtraParams) {
    metaChips.push(
      makeMetaChip(
        "Extra Params",
        Object.entries(item.extra_params)
          .map(([k, v]) => `${k}=${v}`)
          .join(", "),
        { full: true },
      ),
    );
  }
  const metaGrid = el("div", { className: "anima-meta-grid" }, metaChips);

  const mediaChildren = [
    el("img", {
      src: item.image_url,
      alt: item.output_label || item.workflow_type || "anima image",
    }),
  ];
  if (hasNav) {
    mediaChildren.push(
      el("button", {
        type: "button",
        className: "anima-lightbox-nav is-prev",
        text: "‹",
        "aria-label": "Ảnh trước",
        disabled: navIndex <= 0,
        onClick: () => goTo(navIndex - 1),
      }),
      el("button", {
        type: "button",
        className: "anima-lightbox-nav is-next",
        text: "›",
        "aria-label": "Ảnh sau",
        disabled: navIndex >= navList.length - 1,
        onClick: () => goTo(navIndex + 1),
      }),
    );
  }

  const mediaContainer = el("div", { className: "anima-lightbox-media" }, mediaChildren);

  // Mobile swipe gestures for lightbox navigation
  let touchStartX = 0;
  let touchStartY = 0;
  mediaContainer.addEventListener(
    "touchstart",
    (e) => {
      const t = e.changedTouches?.[0];
      if (!t) return;
      touchStartX = t.clientX;
      touchStartY = t.clientY;
    },
    { passive: true },
  );
  mediaContainer.addEventListener(
    "touchend",
    (e) => {
      if (!hasNav) return;
      const t = e.changedTouches?.[0];
      if (!t) return;
      const dx = t.clientX - touchStartX;
      const dy = t.clientY - touchStartY;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        if (dx < 0) goTo(navIndex + 1);
        else goTo(navIndex - 1);
      }
    },
    { passive: true },
  );

  // Quick Actions bar
  const mesEl = Number.isInteger(mesId)
    ? document.querySelector(`#chat .mes[mesid="${mesId}"]`)
    : null;

  const rerollBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Re-roll",
    title: "Tạo lại ảnh với seed ngẫu nhiên chạy nền",
    onClick: async () => {
      rerollBtn.disabled = true;
      try {
        const payload = buildRerollPayload(item, mesId);
        await enqueueJobs([payload]);
        showToast("Đã gửi Re-roll chạy nền!", "ok");
      } catch (err) {
        showToast(`Re-roll thất bại: ${err?.message || err}`, "err");
      } finally {
        rerollBtn.disabled = false;
      }
    },
  });

  const reuseBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Reuse Params",
    title: "Mở Preview Modal với thông số của ảnh này",
    onClick: () => {
      const draft = buildReuseDraft(item);
      close();
      galleryCallbacks.onOpenPreviewModal?.(mesId, mesEl, {
        initialDrafts: [draft],
      });
    },
  });

  const initImageWorkflows = getEnabledWorkflows().filter(
    (wf) => wf?.capabilities?.supports_init_image === true,
  );
  let sendToWfSelect = null;
  if (initImageWorkflows.length > 0) {
    sendToWfSelect = el(
      "select",
      {
        className: "text_pole anima-mini-select",
        "aria-label": "Gửi ảnh sang Workflow khác",
        onChange: () => {
          const wfId = sendToWfSelect.value;
          if (!wfId) return;
          close();
          galleryCallbacks.onOpenPreviewModal?.(mesId, mesEl, {
            workflowId: wfId,
            initImage: item.image_url,
          });
        },
      },
      [
        el("option", { value: "", text: "Gửi sang Workflow ▸", selected: true }),
        ...initImageWorkflows.map((wf) =>
          el("option", {
            value: wf.id,
            text: wf.short_label || wf.name || wf.id,
          }),
        ),
      ],
    );
  }

  // Inline "Thêm làm Ref" form (auto pre-selects item.characters[0])
  const addRefForm = el("div", {
    className: "anima-add-ref-form",
    hidden: true,
  });

  const buildAddRefFormContent = () => {
    addRefForm.textContent = "";
    const chars = getSettings().characters || [];
    if (chars.length === 0) {
      addRefForm.appendChild(
        el("div", {
          className: "anima-muted",
          text: "Chưa có nhân vật nào trong cài đặt. Hãy tạo nhân vật trước khi lưu Ref.",
        }),
      );
      return;
    }

    const preselectedCharId = charsList.find((cid) =>
      chars.some((c) => c.id === cid),
    );
    const charSelect = el(
      "select",
      { className: "text_pole" },
      chars.map((c) =>
        el("option", {
          value: c.id,
          text: c.name || c.id,
          selected: preselectedCharId ? c.id === preselectedCharId : false,
        }),
      ),
    );
    const wearingInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "Ghi chú trang phục / bối cảnh...",
    });
    const styleCheck = el("input", {
      type: "checkbox",
      checked: true,
    });
    const saveBtn = el("button", {
      type: "button",
      className: "anima-mini-btn anima-primary",
      text: "Lưu Ref",
      onClick: async () => {
        const selectedId = charSelect.value;
        const targetChar = (getSettings().characters || []).find(
          (c) => c.id === selectedId,
        );
        if (!targetChar) {
          showToast("Không tìm thấy nhân vật đã chọn.", "err");
          return;
        }
        saveBtn.disabled = true;
        try {
          const resp = await fetch(item.image_url);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          const dataUrl = await fileToDataUrl(blob);
          const uploadRes = await apiFetch("/refs/upload", {
            method: "POST",
            json: {
              prefix: slugify(targetChar.id),
              data_url: dataUrl,
            },
          });
          if (!Array.isArray(targetChar.refs)) targetChar.refs = [];
          targetChar.refs.push({
            ref_id: uploadRes.ref_id || uploadRes.filename,
            filename: uploadRes.filename,
            wearing_note: wearingInput.value.trim(),
            has_target_style: Boolean(styleCheck.checked),
          });
          saveSettings();
          showToast(
            `Đã thêm ảnh làm Ref cho ${targetChar.name || targetChar.id}!`,
            "ok",
          );
          wearingInput.value = "";
          addRefForm.hidden = true;
        } catch (err) {
          showToast(`Lưu Ref thất bại: ${err?.message || err}`, "err");
        } finally {
          saveBtn.disabled = false;
        }
      },
    });
    const cancelBtn = el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Hủy",
      onClick: () => {
        addRefForm.hidden = true;
      },
    });

    addRefForm.appendChild(makeField("Nhân vật", charSelect));
    addRefForm.appendChild(makeField("Wearing note", wearingInput));
    addRefForm.appendChild(
      makeCheckboxRow("Có sẵn target style", styleCheck),
    );
    addRefForm.appendChild(
      el("div", { className: "anima-bar-actions" }, [saveBtn, cancelBtn]),
    );
  };

  const addRefBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Thêm làm Ref",
    onClick: () => {
      const nextHidden = !addRefForm.hidden;
      if (!nextHidden) {
        buildAddRefFormContent();
      }
      addRefForm.hidden = nextHidden;
    },
  });

  const deleteBtn = el("button", {
    type: "button",
    className: "anima-mini-btn anima-danger",
    text: "Xóa",
    onClick: async () => {
      const deleted = await deleteMessageImage(mesId, item, mesEl);
      if (!deleted) return;
      if (hasNav) {
        const remaining = navList.filter((_, i) => i !== navIndex);
        if (remaining.length === 0) {
          close();
          return;
        }
        const nextIdx = Math.min(navIndex, remaining.length - 1);
        document.removeEventListener("keydown", onKeyDown);
        openLightbox(
          remaining[nextIdx].item,
          remaining[nextIdx].mesId,
          remaining,
          nextIdx,
        );
      } else {
        close();
      }
    },
  });

  const quickActionsBar = el("div", { className: "anima-quick-actions" }, [
    rerollBtn,
    reuseBtn,
    sendToWfSelect,
    addRefBtn,
    deleteBtn,
  ]);

  const footerButtons = [
    el("a", {
      href: item.image_url,
      target: "_blank",
      rel: "noopener noreferrer",
      className: "menu_button",
      text: "Mở ảnh gốc",
    }),
  ];
  if (Number.isInteger(mesId)) {
    footerButtons.push(
      el("button", {
        type: "button",
        className: "menu_button",
        text: "Tới tin nhắn",
        onClick: () => jumpToMessage(mesId),
      }),
    );
  }
  footerButtons.push(
    el("button", {
      type: "button",
      className: "menu_button anima-primary",
      text: "Đóng",
      onClick: close,
    }),
  );

  const sideChildren = [
    el("div", { className: "anima-lightbox-block-head" }, [
      el("strong", { text: "Metadata" }),
      makeWfPill(item.workflow_type),
    ]),
    metaGrid,
    quickActionsBar,
    addRefForm,
    el("div", { className: "anima-lightbox-block-head" }, [
      el("strong", { text: "POSITIVE" }),
      el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "Copy",
        onClick: () =>
          copyToClipboard(
            item.positive_prompt || "",
            "Đã copy POSITIVE prompt.",
          ),
      }),
    ]),
    el("pre", {
      className: "anima-dryrun-box anima-lightbox-prompt",
      text: item.positive_prompt || "",
    }),
  ];

  const negPrompt = String(item.negative_prompt || "").trim();
  if (negPrompt) {
    sideChildren.push(
      el("div", { className: "anima-lightbox-block-head" }, [
        el("strong", { text: "NEGATIVE" }),
        el("button", {
          type: "button",
          className: "anima-mini-btn",
          text: "Copy",
          onClick: () =>
            copyToClipboard(
              item.negative_prompt || "",
              "Đã copy NEGATIVE prompt.",
            ),
        }),
      ]),
      el("pre", {
        className: "anima-dryrun-box anima-lightbox-prompt",
        text: item.negative_prompt || "",
      }),
    );
  }

  if (getSettings().debug_mode) {
    sideChildren.push(
      renderDebugInfoBox({
        title: "Debug · Models & LLM Responses",
        debugInfo: item.debug_info || null,
        checkpoint: item.checkpoint_name || "",
        jobId: item.job_id || "",
      }),
    );
  }

  sideChildren.push(
    el("div", { className: "anima-lightbox-footer" }, footerButtons),
  );

  backdrop.appendChild(
    el(
      "div",
      {
        className: "anima-lightbox",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "Xem chi tiết ảnh Anima",
      },
      [
        el("button", {
          type: "button",
          className: "anima-icon-close anima-lightbox-close",
          text: "×",
          "aria-label": "Đóng",
          onClick: close,
        }),
        mediaContainer,
        el("div", { className: "anima-lightbox-side" }, sideChildren),
      ],
    ),
  );
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  document.body.appendChild(backdrop);
  syncBodyScrollLock();
}

export function openGalleryDrawer() {
  document.querySelector(".anima-gallery-backdrop")?.remove();

  const collectAllItems = () => {
    const ctx = getCtx();
    const out = [];
    (ctx?.chat || []).forEach((msg, mesId) => {
      const store = getMessageStore(msg, false);
      if (!store) return;
      for (const item of store.items) {
        if (isSafeImageUrl(item.image_url)) out.push({ item, mesId });
      }
    });
    return out;
  };

  const chars = getSettings().characters || [];
  const charFilter = el("select", { className: "text_pole" }, [
    el("option", { value: "all", text: "Tất cả nhân vật", selected: true }),
    ...chars.map((c) => el("option", { value: c.id, text: c.name || c.id })),
    el("option", { value: "other", text: "Other / Chưa gán" }),
  ]);
  charFilter.value = "all";

  const searchInput = el("input", {
    type: "text",
    className: "text_pole",
    placeholder: "Tìm theo prompt, seed, hoặc #tin nhắn...",
    "aria-label": "Tìm kiếm ảnh trong Gallery",
  });

  let wfValue = "all";
  let sortDesc = true;
  let shownCount = PAGE_SIZE;

  const sortToggleBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "↓ Mới nhất",
    title: "Đổi thứ tự sắp xếp",
    onClick: () => {
      sortDesc = !sortDesc;
      sortToggleBtn.textContent = sortDesc ? "↓ Mới nhất" : "↑ Cũ nhất";
      shownCount = PAGE_SIZE;
      renderGrid();
    },
  });

  const wfChips = [
    { value: "all", label: "Tất cả" },
    ...getWorkflowList().map((wf) => ({
      value: wf.id,
      label: wf.short_label || wf.name || wf.id,
    })),
  ];

  const headerCountBadge = el("span", {
    className: "anima-accordion-badge",
    text: "0 ảnh",
  });
  const chipBar = el("div", { className: "anima-chip-group" });
  const countLabel = el("span", { className: "anima-muted", text: "" });
  const grid = el("div", { className: "anima-gallery-grid" });
  const loadMoreWrap = el("div", { className: "anima-load-more-wrap" });

  const renderChips = () => {
    chipBar.textContent = "";
    for (const c of wfChips) {
      chipBar.appendChild(
        el("button", {
          type: "button",
          className: `anima-chip${wfValue === c.value ? " is-active" : ""}`,
          text: c.label,
          onClick: () => {
            wfValue = c.value;
            shownCount = PAGE_SIZE;
            renderChips();
            renderGrid();
          },
        }),
      );
    }
  };

  const renderGrid = () => {
    grid.textContent = "";
    loadMoreWrap.textContent = "";

    const allItems = collectAllItems();
    headerCountBadge.textContent = `${allItems.length} ảnh`;

    const ordered = sortDesc ? [...allItems].reverse() : allItems;
    const cv = charFilter.value || "all";
    const q = searchInput.value.trim().toLowerCase();

    const filtered = ordered.filter(({ item, mesId }) => {
      if (wfValue !== "all" && item.workflow_type !== wfValue) return false;
      if (cv !== "all") {
        const list = Array.isArray(item.characters) ? item.characters : [];
        if (cv === "other") {
          if (list.length !== 0) return false;
        } else if (!list.includes(cv)) {
          return false;
        }
      }
      if (q) {
        const haystack = [
          `#${mesId}`,
          String(item.seed ?? ""),
          item.positive_prompt || "",
          item.output_label || "",
          ...(Array.isArray(item.characters) ? item.characters : []),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    const visible = filtered.slice(0, shownCount);
    countLabel.textContent = `Hiển thị ${visible.length} / ${filtered.length} ảnh (${allItems.length} tổng)`;
    setActiveGalleryNav(filtered);

    if (filtered.length === 0) {
      grid.appendChild(
        el("div", {
          className: "anima-muted",
          text:
            allItems.length === 0
              ? "Chưa có ảnh Anima nào trong cuộc trò chuyện này."
              : "Không có ảnh khớp bộ lọc.",
        }),
      );
      return;
    }

    visible.forEach(({ item, mesId }, idx) => {
      const outputLabel = String(item.output_label || "").trim();
      const mediaBtn = el(
        "button",
        {
          type: "button",
          className: "anima-img-media-btn",
          title: outputLabel || undefined,
          "aria-label": `Xem ảnh #${mesId} seed ${item.seed}`,
          "data-anima-action": "open-lightbox-gallery",
          "data-anima-idx": String(idx),
        },
        [
          el("img", {
            src: item.image_url,
            alt: outputLabel || item.workflow_type || "anima image",
            loading: "lazy",
          }),
          makeWfPill(item.workflow_type, "anima-img-corner-pill"),
        ],
      );
      grid.appendChild(
        el("div", { className: "anima-gallery-card" }, [
          mediaBtn,
          el("div", { className: "anima-img-meta" }, [
            el("span", {
              className: "anima-img-caption",
              text: outputLabel
                ? `#${mesId} · ${item.seed} · ${outputLabel}`
                : `#${mesId} · ${item.seed}`,
            }),
            el("button", {
              type: "button",
              className: "anima-mini-btn",
              text: "Tới tin",
              onClick: () => jumpToMessage(mesId),
            }),
          ]),
        ]),
      );
    });

    const remaining = filtered.length - visible.length;
    if (remaining > 0) {
      loadMoreWrap.appendChild(
        el("button", {
          type: "button",
          className: "menu_button",
          text: `Tải thêm (${remaining} còn lại)`,
          onClick: () => {
            shownCount += PAGE_SIZE;
            renderGrid();
          },
        }),
      );
    }
  };

  charFilter.addEventListener("change", () => {
    shownCount = PAGE_SIZE;
    renderGrid();
  });
  searchInput.addEventListener("input", () => {
    shownCount = PAGE_SIZE;
    renderGrid();
  });
  renderChips();
  renderGrid();

  const backdrop = el("div", {
    className: "anima-gallery-backdrop anima-modal-backdrop",
  });
  const close = () => {
    galleryDrawerRefreshFn = null;
    document.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
    syncBodyScrollLock();
  };
  const onKeyDown = (e) => {
    if (
      e.key === "Escape" &&
      !document.querySelector(".anima-dialog-backdrop") &&
      !document.querySelector(".anima-lightbox-backdrop")
    ) {
      close();
    }
  };
  document.addEventListener("keydown", onKeyDown);
  galleryDrawerRefreshFn = renderGrid;

  backdrop.appendChild(
    el(
      "div",
      {
        className: "anima-modal anima-modal-wide",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "Anima Gallery",
      },
      [
        el("div", { className: "anima-modal-header" }, [
          el("div", { className: "anima-modal-title" }, [
            el("strong", { text: "Anima Gallery" }),
            headerCountBadge,
          ]),
          el("div", { className: "anima-modal-header-actions" }, [
            sortToggleBtn,
            el("button", {
              type: "button",
              className: "anima-icon-close",
              text: "×",
              "aria-label": "Đóng Gallery",
              onClick: close,
            }),
          ]),
        ]),
        el("div", { className: "anima-modal-body" }, [
          el("div", { className: "anima-toolbar" }, [chipBar, countLabel]),
          el("div", { className: "anima-row anima-row-stack-mobile" }, [
            makeField("Lọc nhân vật", charFilter),
            makeField("Tìm kiếm", searchInput),
          ]),
          grid,
          loadMoreWrap,
        ]),
      ],
    ),
  );
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  document.body.appendChild(backdrop);
  syncBodyScrollLock();
}
