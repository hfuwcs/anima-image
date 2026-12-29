import { getWorkflowsCache, nextFieldId } from "./state.js";

let toastTimer = null;

function hexToRgba(hex, alpha) {
  const clean = String(hex || "").trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return "";
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === "className") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "value") node.value = v;
    else if (k === "checked") node.checked = Boolean(v);
    else if (k === "disabled") node.disabled = Boolean(v);
    else if (k === "selected") node.selected = Boolean(v);
    else if (k === "hidden") node.hidden = Boolean(v);
    else if (k === "multiple") node.multiple = Boolean(v);
    else if (k === "open") node.open = Boolean(v);
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child) node.appendChild(child);
  }
  return node;
}

export function makeField(labelText, control, className = "anima-field") {
  const id = control.id || nextFieldId();
  control.id = id;
  return el("div", { className }, [
    el("label", { for: id, text: labelText }),
    control,
  ]);
}

export function makeCheckboxRow(labelText, checkbox) {
  const id = checkbox.id || nextFieldId();
  checkbox.id = id;
  return el("div", { className: "anima-checkbox-row" }, [
    checkbox,
    el("label", { for: id, text: labelText }),
  ]);
}

export function makeAccordion(
  title,
  badgeNode,
  contentNodes,
  openByDefault = false,
) {
  const details = el("details", {
    className: "anima-accordion",
    open: openByDefault,
  });
  const summary = el("summary", { className: "anima-accordion-summary" }, [
    el("span", { className: "anima-accordion-title-wrap" }, [
      el("span", { className: "anima-accordion-title", text: title }),
    ]),
    badgeNode || null,
  ]);
  details.appendChild(summary);
  details.appendChild(
    el("div", { className: "anima-accordion-content" }, contentNodes),
  );
  return details;
}

export function makeWfPill(workflowType, extraClass = "") {
  const wf = getWorkflowsCache()?.workflows?.[workflowType];
  const isSnapRef = workflowType === "anima_snapref_v3";
  const label = wf?.short_label || (isSnapRef ? "SnapRef" : "T2I");
  const pill = el("span", {
    className: `anima-wf-pill${isSnapRef ? " is-snapref" : ""}${extraClass ? ` ${extraClass}` : ""}`,
    text: label,
  });
  const badgeColor = wf?.badge_color;
  if (badgeColor && workflowType !== "anima_t2i" && !isSnapRef) {
    const bg = hexToRgba(badgeColor, 0.16);
    const border = hexToRgba(badgeColor, 0.45);
    if (bg) pill.style.backgroundColor = bg;
    if (border) pill.style.borderColor = border;
    pill.style.color = badgeColor;
  } else if (badgeColor) {
    const bg = hexToRgba(badgeColor, 0.16);
    const border = hexToRgba(badgeColor, 0.45);
    if (bg) pill.style.backgroundColor = bg;
    if (border) pill.style.borderColor = border;
  }
  return pill;
}

export function showToast(message, type = "") {
  clearTimeout(toastTimer);
  document.querySelector(".anima-toast")?.remove();
  const cls = type === "ok" ? " is-ok" : type === "err" ? " is-err" : "";
  const toast = el("div", {
    className: `anima-toast${cls}`,
    role: "status",
    "aria-live": "polite",
    text: message,
  });
  document.body.appendChild(toast);
  toastTimer = setTimeout(() => toast.remove(), 3000);
}

export async function copyToClipboard(text, okMessage = "Đã copy!") {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(okMessage, "ok");
      return true;
    }
  } catch {
    // Fallback for non-HTTPS LAN environments
  }
  try {
    const ta = el("textarea", {
      value: text,
      style: "position:fixed;opacity:0;pointer-events:none;top:0;left:0",
    });
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    if (ok) {
      showToast(okMessage, "ok");
      return true;
    }
  } catch {
    // Ignore fallback error
  }
  return false;
}

export function syncBodyScrollLock() {
  const hasOverlay = Boolean(
    document.querySelector(
      ".anima-modal-backdrop:not([hidden]), .anima-lightbox-backdrop:not([hidden]), .anima-job-drawer-backdrop:not([hidden]), .anima-dialog-backdrop:not([hidden])",
    ),
  );
  document.body.classList.toggle("anima-modal-open", hasOverlay);
}

export function showConfirmDialog({
  title = "Xác nhận",
  message = "",
  confirmText = "Xác nhận",
  cancelText = "Hủy",
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    const backdrop = el("div", {
      className: "anima-dialog-backdrop",
      role: "presentation",
    });

    const finish = (result) => {
      document.removeEventListener("keydown", onKeyDown, true);
      backdrop.remove();
      syncBodyScrollLock();
      resolve(result);
    };

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    };

    const cancelBtn = el("button", {
      type: "button",
      className: "menu_button",
      text: cancelText,
      onClick: () => finish(false),
    });
    const okBtn = el("button", {
      type: "button",
      className: `menu_button ${danger ? "anima-stop-btn" : "anima-primary"}`,
      text: confirmText,
      onClick: () => finish(true),
    });

    const dialog = el(
      "div",
      {
        className: "anima-modal anima-dialog",
        role: "alertdialog",
        "aria-modal": "true",
        "aria-label": title,
      },
      [
        el("div", { className: "anima-modal-header" }, [
          el("div", { className: "anima-modal-title" }, [
            el("strong", { text: title }),
          ]),
          el("button", {
            type: "button",
            className: "anima-icon-close",
            text: "×",
            "aria-label": "Đóng",
            onClick: () => finish(false),
          }),
        ]),
        el("div", { className: "anima-modal-body" }, [
          el("div", { className: "anima-dialog-msg", text: message }),
        ]),
        el("div", { className: "anima-modal-footer" }, [cancelBtn, okBtn]),
      ],
    );

    backdrop.appendChild(dialog);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) finish(false);
    });
    document.body.appendChild(backdrop);
    document.addEventListener("keydown", onKeyDown, true);
    syncBodyScrollLock();
    okBtn.focus();
  });
}

export function showPromptDialog({
  title = "Nhập thông tin",
  message = "",
  defaultValue = "",
  placeholder = "",
  confirmText = "Xác nhận",
  cancelText = "Hủy",
} = {}) {
  return new Promise((resolve) => {
    const backdrop = el("div", {
      className: "anima-dialog-backdrop",
      role: "presentation",
    });

    const input = el("input", {
      type: "text",
      className: "text_pole",
      value: defaultValue,
      placeholder,
    });

    const finish = (result) => {
      document.removeEventListener("keydown", onKeyDown, true);
      backdrop.remove();
      syncBodyScrollLock();
      resolve(result);
    };

    const submit = () => finish(input.value);

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      } else if (e.key === "Enter" && document.activeElement === input) {
        e.preventDefault();
        submit();
      }
    };

    const cancelBtn = el("button", {
      type: "button",
      className: "menu_button",
      text: cancelText,
      onClick: () => finish(null),
    });
    const okBtn = el("button", {
      type: "button",
      className: "menu_button anima-primary",
      text: confirmText,
      onClick: submit,
    });

    const dialog = el(
      "div",
      {
        className: "anima-modal anima-dialog",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": title,
      },
      [
        el("div", { className: "anima-modal-header" }, [
          el("div", { className: "anima-modal-title" }, [
            el("strong", { text: title }),
          ]),
          el("button", {
            type: "button",
            className: "anima-icon-close",
            text: "×",
            "aria-label": "Đóng",
            onClick: () => finish(null),
          }),
        ]),
        el("div", { className: "anima-modal-body" }, [
          message
            ? el("div", { className: "anima-dialog-msg", text: message })
            : null,
          input,
        ]),
        el("div", { className: "anima-modal-footer" }, [cancelBtn, okBtn]),
      ],
    );

    backdrop.appendChild(dialog);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) finish(null);
    });
    document.body.appendChild(backdrop);
    document.addEventListener("keydown", onKeyDown, true);
    syncBodyScrollLock();
    input.focus();
    input.select();
  });
}

function formatDebugProfile(profile) {
  if (!profile || typeof profile !== "object") return "(không rõ)";
  const parts = [];
  if (profile.profile_name) parts.push(profile.profile_name);
  if (profile.model) parts.push(profile.model);
  if (profile.api) parts.push(`[${profile.api}]`);
  return parts.length > 0 ? parts.join(" · ") : profile.profile_id || "(không rõ)";
}

export function renderDebugInfoBox({
  title = "Debug · Models & LLM Responses",
  debugInfo = null,
  checkpoint = "",
  jobId = "",
  promptId = "",
  usedTemplate = undefined,
} = {}) {
  const info = debugInfo && typeof debugInfo === "object" ? debugInfo : {};
  const orch = info.orchestrator || null;
  const worker = info.worker || null;
  const resolvedCkpt = checkpoint || info.checkpoint_name || "";

  const bodyChildren = [];
  const metaParts = [];
  if (jobId) metaParts.push(`Job: ${jobId}`);
  if (promptId) metaParts.push(`PromptID: ${promptId}`);
  if (resolvedCkpt) metaParts.push(`Checkpoint: ${resolvedCkpt}`);
  if (usedTemplate !== undefined) {
    metaParts.push(`Template: ${usedTemplate ? "ComfyUI JSON" : "Mock"}`);
  }
  if (metaParts.length > 0) {
    bodyChildren.push(
      el("div", {
        className: "anima-debug-meta anima-mono",
        text: metaParts.join(" · "),
      }),
    );
  }

  if (orch) {
    const dur = Number.isFinite(Number(orch.duration_ms))
      ? ` · ${(Number(orch.duration_ms) / 1000).toFixed(1)}s`
      : "";
    const att = orch.attempts > 1 ? ` · ${orch.attempts} lần thử` : "";
    bodyChildren.push(
      el("div", { className: "anima-lightbox-block-head" }, [
        el("strong", {
          className: "anima-debug-meta",
          text: `Orchestrator (Tầng 1): ${formatDebugProfile(orch.profile)}${att}${dur}`,
        }),
        orch.raw_response
          ? el("button", {
              type: "button",
              className: "anima-mini-btn",
              text: "Copy",
              onClick: () =>
                copyToClipboard(orch.raw_response, "Đã copy Orchestrator response."),
            })
          : null,
      ]),
      el("pre", {
        className: "anima-dryrun-box anima-debug-pre",
        text: orch.raw_response || "(trống)",
      }),
    );
  }

  if (worker) {
    const dur = Number.isFinite(Number(worker.duration_ms))
      ? ` · ${(Number(worker.duration_ms) / 1000).toFixed(1)}s`
      : "";
    const stripped = [
      ...(Array.isArray(worker.stripped_score_tags) ? worker.stripped_score_tags : []),
      ...(Array.isArray(worker.stripped_style_conflicts)
        ? worker.stripped_style_conflicts
        : []),
    ];
    bodyChildren.push(
      el("div", { className: "anima-lightbox-block-head" }, [
        el("strong", {
          className: "anima-debug-meta",
          text: `Worker (Tầng 3): ${formatDebugProfile(worker.profile)}${dur}`,
        }),
        worker.raw_response
          ? el("button", {
              type: "button",
              className: "anima-mini-btn",
              text: "Copy",
              onClick: () =>
                copyToClipboard(worker.raw_response, "Đã copy Worker response."),
            })
          : null,
      ]),
      stripped.length > 0
        ? el("div", {
            className: "anima-debug-meta",
            text: `Đã lọc: ${stripped.join(", ")}`,
          })
        : null,
      el("pre", {
        className: "anima-dryrun-box anima-debug-pre",
        text: worker.raw_response || "(trống)",
      }),
    );
  }

  if (!orch && !worker) {
    bodyChildren.push(
      el("div", {
        className: "anima-muted",
        text: "Không có LLM response (chạy thủ công / Re-roll hoặc Debug đang tắt khi gửi job).",
      }),
    );
  }

  const badgeParts = [];
  if (orch?.profile?.model || orch?.profile?.profile_name) badgeParts.push("Orch");
  if (worker?.profile?.model || worker?.profile?.profile_name) badgeParts.push("Worker");
  if (resolvedCkpt) badgeParts.push("Ckpt");

  return el("details", { className: "anima-debug-box" }, [
    el("summary", { className: "anima-debug-summary" }, [
      el("span", { text: title }),
      el("span", {
        className: "anima-accordion-badge",
        text: badgeParts.length > 0 ? badgeParts.join(" + ") : "Meta",
      }),
    ]),
    el("div", { className: "anima-debug-body" }, bodyChildren),
  ]);
}

