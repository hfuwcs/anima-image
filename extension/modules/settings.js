import { renderCharacterRegistry } from "./characters.js";
import { CHECKPOINTS, EXT_VERSION, PLUGIN_BASE } from "./constants.js";
import {
  apiFetch,
  getAuthHeaders,
  getAvailableCheckpoints,
  getSettings,
  saveSettings,
  slugify,
} from "./context.js";
import {
  el,
  makeAccordion,
  makeCheckboxRow,
  makeField,
  showConfirmDialog,
  showPromptDialog,
  showToast,
} from "./dom.js";
import { decorateAllMessages } from "./gallery.js";
import { getConnectionProfiles } from "./pipeline.js";
import { nextFieldId } from "./state.js";
import {
  createWorkflow,
  deleteWorkflow,
  getWorkflowList,
  refreshWorkflows,
  updateWorkflow,
  uploadWorkflowFile,
  validateWorkflow,
} from "./workflows.js";

const CORE_NODE_MAP_SLOTS = [
  ["positive_prompt", "Positive Prompt"],
  ["negative_prompt", "Negative Prompt"],
  ["seed", "Seed"],
  ["steps", "Steps"],
  ["cfg", "CFG"],
  ["sampler_name", "Sampler Name"],
  ["scheduler", "Scheduler"],
  ["split_step", "Split Step"],
  ["width", "Width"],
  ["height", "Height"],
  ["checkpoint_name", "Checkpoint / UNET"],
  ["aspect_ratio", "Aspect Ratio"],
  ["megapixels", "Megapixels"],
  ["multiple", "Multiple"],
  ["init_image", "Init Image"],
  ["ref_image_1", "Ref Image 1"],
  ["ref_image_2", "Ref Image 2"],
  ["snapref_mode", "SnapRef Mode"],
  ["snapref_two_char", "SnapRef 2-Char"],
  ["snapref_fidelity", "SnapRef Fidelity"],
];

const WF_CATEGORIES = [
  ["t2i", "T2I (Text to Image)"],
  ["ref", "Reference (SnapRef / IP)"],
  ["image_edit", "Image Edit (Img2Img)"],
  ["upscale", "Upscale"],
  ["custom", "Custom / Khác"],
];

const WF_MODEL_FAMILIES = [
  ["anima", "Anima"],
  ["minimax_h3", "MiniMax H3"],
  ["custom", "Custom / Khác"],
];

const WF_SIZE_MODES = [
  ["width_height", "Width × Height"],
  ["resolution_selector", "Resolution Selector"],
  ["auto_from_image", "Auto from Image (Img2Img)"],
];

const WF_PROMPT_FORMATS = [
  ["tags", "Tags (Danbooru)"],
  ["natural_language", "Natural Language"],
];

const EXTRA_PARAM_TYPES = [
  "text",
  "textarea",
  "number",
  "range",
  "boolean",
  "select",
];

function deepClone(obj) {
  try {
    return JSON.parse(JSON.stringify(obj ?? {}));
  } catch {
    return {};
  }
}

function getOwnInputKeys(nodesSummary, nodeId) {
  if (!nodeId || !nodesSummary || typeof nodesSummary !== "object") return [];
  const info = Object.prototype.hasOwnProperty.call(nodesSummary, nodeId)
    ? nodesSummary[nodeId]
    : null;
  if (!info || !Array.isArray(info.input_keys)) return [];
  return info.input_keys.map((k) => String(k));
}

function buildNodeIdOptions(nodesSummary, selectedId) {
  const opts = [
    el("option", { value: "", text: "(Không map)", selected: !selectedId }),
  ];
  const entries = Object.entries(nodesSummary || {});
  let foundSelected = !selectedId;
  for (const [id, info] of entries) {
    const classType = info?.class_type || "unknown";
    const title = info?.title ? ` · ${info.title}` : "";
    const isSel = String(id) === String(selectedId || "");
    if (isSel) foundSelected = true;
    opts.push(
      el("option", {
        value: id,
        text: `${id} — ${classType}${title}`,
        selected: isSel,
      }),
    );
  }
  if (!foundSelected && selectedId) {
    opts.push(
      el("option", {
        value: String(selectedId),
        text: `${selectedId} — (không có trong JSON)`,
        selected: true,
      }),
    );
  }
  return opts;
}

function buildInputKeyOptions(nodesSummary, nodeId, selectedKey) {
  const keys = getOwnInputKeys(nodesSummary, nodeId);
  const opts = [
    el("option", { value: "", text: "(input key)", selected: !selectedKey }),
  ];
  let foundSelected = !selectedKey;
  for (const key of keys) {
    const isSel = key === selectedKey;
    if (isSel) foundSelected = true;
    opts.push(el("option", { value: key, text: key, selected: isSel }));
  }
  if (!foundSelected && selectedKey) {
    opts.push(
      el("option", {
        value: String(selectedKey),
        text: `${selectedKey} (custom)`,
        selected: true,
      }),
    );
  }
  return opts;
}

function makeSelectFromPairs(pairs, selectedValue, onChange) {
  const select = el(
    "select",
    {
      className: "text_pole",
      onChange: () => onChange?.(select.value),
    },
    pairs.map(([value, label]) =>
      el("option", {
        value,
        text: label,
        selected: String(selectedValue ?? "") === String(value),
      }),
    ),
  );
  return select;
}

function sanitizeBackupWorkflowProfile(wf) {
  if (!wf || typeof wf !== "object" || !wf.id) return null;
  const copy = deepClone(wf);
  // Remove server-only runtime metadata if present
  delete copy.nodes_summary;
  delete copy.exists;
  delete copy.node_count;
  return copy;
}

export async function mountSettingsPanel() {
  const host =
    document.querySelector("#extensions_settings2") ||
    document.querySelector("#extensions_settings");
  if (!host || host.querySelector("#anima-image-settings")) return;

  const settings = getSettings();
  let pluginReady = null; // null | true | false
  let comfyReady = null; // null | true | false
  let syncReadiness = () => {};

  // --- Section 1: Connection & Cloudflare ---
  const connDot = el("span", { className: "anima-status-dot" });
  const connBadge = el("span", {
    className: "anima-accordion-badge",
    text: "Chưa kiểm tra",
  });
  const setConnState = (state, label) => {
    connDot.className = `anima-status-dot${state ? ` is-${state}` : ""}`;
    connBadge.className = `anima-accordion-badge${state ? ` is-${state}` : ""}`;
    connBadge.textContent = label;
    if (label === "Online") {
      pluginReady = true;
      comfyReady = true;
    } else if (label === "Offline") {
      comfyReady = false;
    } else if (label === "No Plugin") {
      pluginReady = false;
      comfyReady = false;
    }
    syncReadiness();
  };

  const urlInput = el("input", {
    type: "text",
    className: "text_pole",
    placeholder: "http://127.0.0.1:8188",
    value: "http://127.0.0.1:8188",
  });
  const cfIdInput = el("input", {
    type: "text",
    className: "text_pole",
    placeholder: "CF-Access-Client-Id (bỏ trống khi dùng Mock)",
  });
  const cfSecretInput = el("input", {
    type: "password",
    className: "text_pole",
    placeholder: "CF-Access-Client-Secret (để trống nếu giữ secret cũ)",
  });
  const maxConcurrentInput = el("input", {
    type: "number",
    className: "text_pole",
    min: "1",
    max: "20",
    value: "1",
  });
  const timeoutSecInput = el("input", {
    type: "number",
    className: "text_pole",
    min: "10",
    max: "3600",
    step: "10",
    value: "180",
  });
  const notifCheckbox = el("input", {
    type: "checkbox",
    checked: Boolean(settings.enable_notifications),
    onChange: async () => {
      const enabled = notifCheckbox.checked;
      if (enabled && typeof Notification !== "undefined") {
        if (Notification.permission === "default") {
          try {
            const perm = await Notification.requestPermission();
            if (perm !== "granted") {
              showToast(
                "Trình duyệt chưa cấp quyền thông báo (có thể bật lại trong Site Settings).",
                "err",
              );
            }
          } catch {
            // Ignore permission prompt errors
          }
        } else if (Notification.permission === "denied") {
          showToast("Quyền thông báo đang bị chặn trong trình duyệt.", "err");
        }
      }
      settings.enable_notifications = enabled;
      saveSettings();
    },
  });

  const cfBadge = el("span", {
    className: "anima-muted",
    text: "CF Token: chưa kiểm tra",
  });
  const updateCfBadge = (cfg) => {
    cfBadge.textContent = cfg?.has_cf_token
      ? `CF Token: Đã lưu (${cfg.cf_client_id_preview || "OK"})`
      : "CF Token: Chưa cấu hình";
  };

  const statusEl = el("div", {
    className: "anima-status",
    text: "Chưa kiểm tra kết nối.",
  });

  const clearCfBtn = el("button", {
    type: "button",
    className: "anima-mini-btn anima-danger",
    text: "Xóa CF Token",
    onClick: async () => {
      const ok = await showConfirmDialog({
        title: "Xóa CF Token?",
        message: "Xóa Cloudflare Access Service Token đã lưu trên server?",
        confirmText: "Xóa Token",
        danger: true,
      });
      if (!ok) return;
      try {
        const data = await apiFetch("/config/credentials", {
          method: "POST",
          json: { clear_cf_token: true },
        });
        cfIdInput.value = "";
        cfSecretInput.value = "";
        updateCfBadge(data);
        statusEl.className = "anima-status is-ok";
        statusEl.textContent = "Đã xóa CF Token.";
      } catch (err) {
        statusEl.className = "anima-status is-err";
        statusEl.textContent = `Xóa thất bại: ${err.message}`;
      }
    },
  });

  const saveBtn = el("button", {
    type: "button",
    className: "menu_button anima-primary",
    text: "Lưu kết nối",
    onClick: async () => {
      statusEl.className = "anima-status";
      statusEl.textContent = "Đang lưu...";
      try {
        const maxJobs = Math.min(
          20,
          Math.max(1, Number(maxConcurrentInput.value) || 1),
        );
        maxConcurrentInput.value = String(maxJobs);
        const timeoutSec = Math.min(
          3600,
          Math.max(10, Math.round(Number(timeoutSecInput.value) || 180)),
        );
        timeoutSecInput.value = String(timeoutSec);
        const payload = {
          target_url: urlInput.value.trim(),
          max_concurrent_jobs: maxJobs,
          timeout_ms: timeoutSec * 1000,
        };
        if (cfIdInput.value.trim()) {
          payload.cf_access_client_id = cfIdInput.value.trim();
        }
        if (cfSecretInput.value.trim()) {
          payload.cf_access_client_secret = cfSecretInput.value.trim();
        }
        const data = await apiFetch("/config/credentials", {
          method: "POST",
          json: payload,
        });
        urlInput.value = data.target_url;
        if (data.max_concurrent_jobs !== undefined) {
          maxConcurrentInput.value = String(data.max_concurrent_jobs);
        }
        if (data.timeout_ms !== undefined && Number.isFinite(Number(data.timeout_ms))) {
          timeoutSecInput.value = String(
            Math.max(10, Math.round(Number(data.timeout_ms) / 1000)),
          );
        }
        cfSecretInput.value = "";
        updateCfBadge(data);
        statusEl.className = "anima-status is-ok";
        statusEl.textContent = `Đã lưu: ${data.target_url} (max jobs: ${data.max_concurrent_jobs ?? maxJobs} · timeout: ${timeoutSecInput.value}s)`;
        showToast("Đã lưu cấu hình kết nối.", "ok");
      } catch (err) {
        statusEl.className = "anima-status is-err";
        statusEl.textContent = `Lưu thất bại: ${err.message}`;
      }
    },
  });

  const testBtn = el("button", {
    type: "button",
    className: "menu_button",
    text: "Test Connection",
    onClick: async () => {
      statusEl.className = "anima-status";
      statusEl.textContent = "Đang gọi /health ...";
      try {
        const data = await apiFetch("/health");
        const devName = data.system_stats?.devices?.[0]?.name || "OK";
        statusEl.className = "anima-status is-ok";
        statusEl.textContent = `Kết nối OK (${data.status}) · ${devName}`;
        setConnState("ok", "Online");
      } catch (err) {
        statusEl.className = "anima-status is-err";
        statusEl.textContent = `Lỗi kết nối: ${err.message}`;
        setConnState("err", "Offline");
      }
    },
  });

  const openGalBtn = el("button", {
    type: "button",
    className: "menu_button",
    text: "Mở Gallery",
    "data-anima-action": "open-gallery",
  });

  const openJobsBtn = el("button", {
    type: "button",
    className: "menu_button",
    text: "Mở Hàng đợi (Jobs)",
    "data-anima-action": "open-jobs",
  });

  // --- Section 2: Model & Display ---
  const ckptShort = (name) => name.replace(/\.safetensors$/i, "").slice(0, 18);
  const modelBadge = el("span", {
    className: "anima-accordion-badge",
    text: ckptShort(settings.active_checkpoint),
  });

  const ckptSelect = el("select", {
    className: "text_pole",
    onChange: () => {
      settings.active_checkpoint = ckptSelect.value;
      modelBadge.textContent = ckptShort(settings.active_checkpoint);
      saveSettings();
    },
  });

  const customCkptInput = el("input", {
    type: "text",
    className: "text_pole",
    placeholder: "vd: anima-gem-29b-v3.safetensors (khớp tên file trên ComfyUI)",
  });
  const customCkptChips = el("div", { className: "anima-chip-group" });
  const ckptSyncStatus = el("span", { className: "anima-muted", text: "" });

  const refreshCkptOptions = () => {
    const builtinSet = new Set(CHECKPOINTS);
    const available = getAvailableCheckpoints();
    ckptSelect.textContent = "";
    for (const name of available) {
      ckptSelect.appendChild(
        el("option", {
          value: name,
          text: builtinSet.has(name) ? name : `${name} (custom)`,
          selected: settings.active_checkpoint === name,
        }),
      );
    }
    ckptSelect.value = settings.active_checkpoint;
    modelBadge.textContent = ckptShort(settings.active_checkpoint);

    customCkptChips.textContent = "";
    const customs = Array.isArray(settings.custom_checkpoints)
      ? settings.custom_checkpoints
      : [];
    customCkptChips.hidden = customs.length === 0;
    for (const name of customs) {
      if (builtinSet.has(name)) continue;
      customCkptChips.appendChild(
        el("span", { className: "anima-chip anima-chip-removable" }, [
          el("span", {
            text: ckptShort(name),
            title: `${name} (bấm để chọn)`,
            onClick: () => {
              settings.active_checkpoint = name;
              saveSettings();
              refreshCkptOptions();
            },
          }),
          el("button", {
            type: "button",
            className: "anima-tab-close",
            text: "×",
            title: `Xóa "${name}" khỏi danh sách custom`,
            onClick: () => {
              settings.custom_checkpoints = (settings.custom_checkpoints || []).filter(
                (c) => c !== name,
              );
              if (settings.active_checkpoint === name) {
                settings.active_checkpoint = CHECKPOINTS[0];
              }
              saveSettings();
              refreshCkptOptions();
            },
          }),
        ]),
      );
    }
  };
  refreshCkptOptions();

  const addCustomCkpt = () => {
    const name = customCkptInput.value.trim();
    if (!name) return;
    if (!Array.isArray(settings.custom_checkpoints)) {
      settings.custom_checkpoints = [];
    }
    if (!CHECKPOINTS.includes(name) && !settings.custom_checkpoints.includes(name)) {
      settings.custom_checkpoints.push(name);
    }
    settings.active_checkpoint = name;
    customCkptInput.value = "";
    ckptSyncStatus.textContent = `Đã thêm & chọn: ${name}`;
    saveSettings();
    refreshCkptOptions();
    showToast(`Đã thêm checkpoint "${name}".`, "ok");
  };

  customCkptInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addCustomCkpt();
    }
  });

  const addCustomCkptBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "+ Thêm",
    onClick: addCustomCkpt,
  });

  const syncCkptsBtn = el("button", {
    type: "button",
    className: "anima-mini-btn anima-primary",
    text: "↻ Lấy từ ComfyUI",
    title: "Đồng bộ danh sách model từ AnimaUniversalModelLoader, UNETLoader & CheckpointLoaderSimple trên ComfyUI",
    onClick: async () => {
      syncCkptsBtn.disabled = true;
      ckptSyncStatus.textContent = "Đang lấy danh sách từ ComfyUI...";
      try {
        const data = await apiFetch("/models");
        const found = Array.isArray(data?.all) ? data.all : [];
        if (!Array.isArray(settings.custom_checkpoints)) {
          settings.custom_checkpoints = [];
        }
        let added = 0;
        for (const name of found) {
          const clean = String(name || "").trim();
          if (!clean) continue;
          if (
            !CHECKPOINTS.includes(clean) &&
            !settings.custom_checkpoints.includes(clean)
          ) {
            settings.custom_checkpoints.push(clean);
            added++;
          }
        }
        saveSettings();
        refreshCkptOptions();
        ckptSyncStatus.textContent = `Đã đồng bộ ${found.length} model (${added} mới).`;
        showToast(
          `Tìm thấy ${found.length} checkpoint trên ComfyUI (${added} mới).`,
          "ok",
        );
      } catch (err) {
        const hint =
          err?.status === 404
            ? " (Chưa có route /models — hãy cập nhật server-plugin/anima-bridge vào plugins/ của SillyTavern và restart SillyTavern)"
            : "";
        ckptSyncStatus.textContent = `Lỗi đồng bộ: ${err.message}${hint}`;
        showToast(
          `Không lấy được danh sách model: ${err.message}${hint}`,
          "err",
        );
      } finally {
        syncCkptsBtn.disabled = false;
      }
    },
  });

  const negInput = el("textarea", {
    className: "text_pole",
    rows: "2",
    onChange: () => {
      settings.default_negative_prompt = negInput.value.trim();
      saveSettings();
    },
  });
  negInput.value = settings.default_negative_prompt;

  const defaultArtistInput = el("textarea", {
    className: "text_pole",
    rows: "2",
    placeholder:
      "vd: ((@hews:1.1), (@dishwasher1910:0.75), (@momoko \\(momopoco\\):0.8):2.0)",
    onChange: () => {
      settings.default_artist_style = defaultArtistInput.value.trim();
      saveSettings();
    },
  });
  defaultArtistInput.value = settings.default_artist_style || "";

  const defaultSnapRefModeSelect = el(
    "select",
    {
      className: "text_pole",
      onChange: () => {
        settings.default_snapref_mode =
          defaultSnapRefModeSelect.value === "Character"
            ? "Character"
            : "Character & Style";
        saveSettings();
      },
    },
    [
      el("option", {
        value: "Character & Style",
        text: "Character & Style — Lấy nhân vật & style từ ảnh ref (bỏ qua artist name)",
        selected: settings.default_snapref_mode !== "Character",
      }),
      el("option", {
        value: "Character",
        text: "Character — Chỉ lấy nhân vật từ ảnh ref (giữ artist name)",
        selected: settings.default_snapref_mode === "Character",
      }),
    ],
  );

  const globalHideCheckbox = el("input", {
    type: "checkbox",
    checked: Boolean(settings.global_hide_images),
    onChange: () => {
      settings.global_hide_images = globalHideCheckbox.checked;
      saveSettings();
      decorateAllMessages();
    },
  });

  const confirmRunAiCb = el("input", {
    type: "checkbox",
    checked: settings.confirm_run_ai !== false,
    onChange: () => {
      settings.confirm_run_ai = confirmRunAiCb.checked;
      saveSettings();
    },
  });

  const autoExpandOocCb = el("input", {
    type: "checkbox",
    checked: Boolean(settings.auto_expand_ooc),
    onChange: () => {
      settings.auto_expand_ooc = autoExpandOocCb.checked;
      saveSettings();
    },
  });

  const autoMinimizeRunAiCb = el("input", {
    type: "checkbox",
    checked: Boolean(settings.auto_minimize_on_run_ai),
    onChange: () => {
      settings.auto_minimize_on_run_ai = autoMinimizeRunAiCb.checked;
      saveSettings();
    },
  });

  const autoEnqueueAfterRunAiCb = el("input", {
    type: "checkbox",
    checked: Boolean(settings.auto_enqueue_after_run_ai),
    onChange: () => {
      settings.auto_enqueue_after_run_ai = autoEnqueueAfterRunAiCb.checked;
      saveSettings();
    },
  });

  const showQuickGenCb = el("input", {
    type: "checkbox",
    checked: settings.show_quick_generate !== false,
    onChange: () => {
      settings.show_quick_generate = showQuickGenCb.checked;
      saveSettings();
      decorateAllMessages();
    },
  });

  const autoSaveDraftsCb = el("input", {
    type: "checkbox",
    checked: settings.auto_save_drafts !== false,
    onChange: () => {
      settings.auto_save_drafts = autoSaveDraftsCb.checked;
      saveSettings();
    },
  });

  const confirmDeleteImgCb = el("input", {
    type: "checkbox",
    checked: settings.confirm_delete_image !== false,
    onChange: () => {
      settings.confirm_delete_image = confirmDeleteImgCb.checked;
      saveSettings();
    },
  });

  const debugModeCb = el("input", {
    type: "checkbox",
    checked: Boolean(settings.debug_mode),
    onChange: () => {
      settings.debug_mode = debugModeCb.checked;
      saveSettings();
    },
  });

  const getGroup1SelectValue = () => {
    if (
      settings.group1_lora_mode === "preset" &&
      settings.default_group1_lora_preset_id
    ) {
      const exists = (settings.group1_lora_presets || []).some(
        (p) => p?.id === settings.default_group1_lora_preset_id,
      );
      if (exists) return `preset:${settings.default_group1_lora_preset_id}`;
    }
    return settings.group1_lora_mode === "off" ? "off" : "auto";
  };

  const group1LoraModeSelect = el("select", {
    className: "text_pole",
    onChange: () => {
      const val = group1LoraModeSelect.value;
      if (val.startsWith("preset:")) {
        settings.group1_lora_mode = "preset";
        settings.default_group1_lora_preset_id = val.slice(7);
      } else if (val === "off") {
        settings.group1_lora_mode = "off";
        settings.default_group1_lora_preset_id = "";
      } else {
        settings.group1_lora_mode = "auto";
        settings.default_group1_lora_preset_id = "";
      }
      saveSettings();
      renderLoraPresetsSettings();
    },
  });

  const refreshGroup1ModeOptions = () => {
    const curVal = getGroup1SelectValue();
    group1LoraModeSelect.textContent = "";
    const presets = Array.isArray(settings.group1_lora_presets)
      ? settings.group1_lora_presets
      : [];
    const options = [
      ["auto", "Auto — Tự động cân chỉnh theo Checkpoint / Mode / Rating"],
      ["off", "Off — Tắt mặc định (chỉnh tay khi cần)"],
      ...presets
        .filter((p) => p?.id && p?.name)
        .map((p) => [`preset:${p.id}`, `Preset mặc định: ${p.name}`]),
    ];
    for (const [value, label] of options) {
      group1LoraModeSelect.appendChild(
        el("option", {
          value,
          text: label,
          selected: value === curVal,
        }),
      );
    }
    group1LoraModeSelect.value = curVal;
  };

  // Group 1 LoRA Presets Manager
  const loraPresetsHost = el("div", { className: "anima-char-section" });
  const renderLoraPresetsSettings = () => {
    refreshGroup1ModeOptions();
    loraPresetsHost.textContent = "";
    const presets = Array.isArray(settings.group1_lora_presets)
      ? settings.group1_lora_presets
      : [];
    if (presets.length === 0) {
      loraPresetsHost.appendChild(
        el("span", {
          className: "anima-muted",
          text: "Chưa có preset combo LoRA nào (bấm + Lưu preset trong Preview Modal).",
        }),
      );
      return;
    }
    presets.forEach((preset, idx) => {
      const isDefault =
        settings.group1_lora_mode === "preset" &&
        settings.default_group1_lora_preset_id === preset.id;
      const summary = Object.entries(preset.loras || {})
        .filter(([, v]) => v && v.on)
        .map(([k, v]) => `${k}=${v.strength}`)
        .join(", ");
      loraPresetsHost.appendChild(
        el("div", { className: "anima-guide-card" }, [
          el("div", { className: "anima-section-header" }, [
            el("strong", {
              text: `${preset.name || `Combo #${idx + 1}`}${isDefault ? " ★" : ""}`,
            }),
            el("div", { className: "anima-bar-actions" }, [
              el("button", {
                type: "button",
                className: `anima-mini-btn${isDefault ? " is-active" : ""}`,
                text: isDefault ? "Đang mặc định" : "Đặt mặc định",
                onClick: () => {
                  if (isDefault) {
                    settings.group1_lora_mode = "auto";
                    settings.default_group1_lora_preset_id = "";
                  } else {
                    settings.group1_lora_mode = "preset";
                    settings.default_group1_lora_preset_id = preset.id;
                  }
                  saveSettings();
                  renderLoraPresetsSettings();
                },
              }),
              el("button", {
                type: "button",
                className: "anima-mini-btn",
                text: "Đổi tên",
                onClick: async () => {
                  const nextName = await showPromptDialog({
                    title: "Đổi tên Preset LoRA",
                    defaultValue: preset.name || "",
                    placeholder: "combo_custom",
                    confirmText: "Lưu",
                  });
                  const clean = String(nextName || "").trim();
                  if (!clean) return;
                  preset.name = clean;
                  saveSettings();
                  renderLoraPresetsSettings();
                },
              }),
              el("button", {
                type: "button",
                className: "anima-mini-btn anima-danger",
                text: "Xóa",
                onClick: async () => {
                  const ok = await showConfirmDialog({
                    title: "Xóa Preset LoRA?",
                    message: `Xóa preset "${preset.name || idx + 1}"?`,
                    confirmText: "Xóa",
                    danger: true,
                  });
                  if (!ok) return;
                  if (settings.default_group1_lora_preset_id === preset.id) {
                    settings.default_group1_lora_preset_id = "";
                    settings.group1_lora_mode = "auto";
                  }
                  settings.group1_lora_presets.splice(idx, 1);
                  saveSettings();
                  renderLoraPresetsSettings();
                },
              }),
            ]),
          ]),
          el("span", {
            className: "anima-muted anima-mono",
            text: summary || "(Tắt tất cả LoRA)",
          }),
        ]),
      );
    });
  };
  renderLoraPresetsSettings();

  // --- Section 3: Multi-Workflow Manager ---
  const wfBadge = el("span", {
    className: "anima-accordion-badge",
    text: "Đang tải...",
  });
  const wfListHost = el("div", { className: "anima-char-section" });
  const wfAddForm = el("div", {
    className: "anima-wf-add-form",
    hidden: true,
  });

  const buildWfAddForm = () => {
    wfAddForm.textContent = "";
    const list = getWorkflowList();
    const idInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "vd: minimax_h3_edit",
    });
    const nameInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "vd: MiniMax H3 Edit",
    });
    const shortInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "vd: H3 Edit",
    });
    const catSelect = makeSelectFromPairs(WF_CATEGORIES, "t2i");
    const familySelect = makeSelectFromPairs(WF_MODEL_FAMILIES, "anima");
    const sizeModeSelect = makeSelectFromPairs(WF_SIZE_MODES, "width_height");
    const cloneSelect = el(
      "select",
      { className: "text_pole" },
      [
        el("option", { value: "", text: "(Tạo mới trống)", selected: true }),
        ...list.map((w) =>
          el("option", { value: w.id, text: `${w.name || w.id} (${w.id})` }),
        ),
      ],
    );
    const addStatus = el("div", { className: "anima-status", text: "" });

    const createBtn = el("button", {
      type: "button",
      className: "anima-mini-btn anima-primary",
      text: "Tạo Workflow",
      onClick: async () => {
        const cleanId = slugify(idInput.value.trim() || nameInput.value.trim());
        if (!cleanId) {
          addStatus.className = "anima-status is-err";
          addStatus.textContent = "Vui lòng nhập ID workflow hợp lệ.";
          return;
        }
        try {
          const cloneId = cloneSelect.value;
          const source = cloneId ? list.find((w) => w.id === cloneId) : null;
          const body = source
            ? {
                ...deepClone(source),
                id: cleanId,
                clone_from: cloneId,
                name: nameInput.value.trim() || `${source.name || source.id} Copy`,
                short_label:
                  shortInput.value.trim() || source.short_label || cleanId,
                category: catSelect.value || source.category || "t2i",
                model_family:
                  familySelect.value || source.model_family || "anima",
                size_mode:
                  sizeModeSelect.value || source.size_mode || "width_height",
              }
            : {
                id: cleanId,
                name: nameInput.value.trim() || cleanId,
                short_label: shortInput.value.trim() || cleanId.slice(0, 12),
                category: catSelect.value,
                model_family: familySelect.value,
                size_mode: sizeModeSelect.value,
                enabled: true,
              };
          delete body.nodes_summary;
          delete body.exists;
          delete body.node_count;
          delete body.validation;
          await createWorkflow(body);
          wfAddForm.hidden = true;
          showToast(`Đã tạo workflow "${cleanId}".`, "ok");
          await loadWorkflowsPanel(false);
        } catch (err) {
          addStatus.className = "anima-status is-err";
          addStatus.textContent = `Lỗi tạo workflow: ${err.message}`;
        }
      },
    });

    const cancelBtn = el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Hủy",
      onClick: () => {
        wfAddForm.hidden = true;
      },
    });

    wfAddForm.appendChild(
      el("div", { className: "anima-row-2" }, [
        makeField("ID (slug)", idInput),
        makeField("Tên hiển thị", nameInput),
      ]),
    );
    wfAddForm.appendChild(
      el("div", { className: "anima-row-2" }, [
        makeField("Short Label", shortInput),
        makeField("Category", catSelect),
      ]),
    );
    wfAddForm.appendChild(
      el("div", { className: "anima-row-2" }, [
        makeField("Model Family", familySelect),
        makeField("Size Mode", sizeModeSelect),
      ]),
    );
    wfAddForm.appendChild(makeField("Clone từ workflow có sẵn", cloneSelect));
    wfAddForm.appendChild(
      el("div", { className: "anima-bar-actions" }, [createBtn, cancelBtn]),
    );
    wfAddForm.appendChild(addStatus);
  };

  const normalizeExtraParamEntry = (ep) => {
    const copy = deepClone(ep || {});
    const nodeId = copy.target?.node_id ?? copy.node_id ?? "";
    const inputKey = copy.target?.input_key ?? copy.input_key ?? "";
    delete copy.node_id;
    delete copy.input_key;
    copy.target = {
      node_id: nodeId ? String(nodeId) : "",
      input_key: inputKey ? String(inputKey) : "",
    };
    return copy;
  };

  const buildWorkflowCard = (wf) => {
    const id = wf.id;
    let nodesSummary = wf.nodes_summary || {};
    let currentNodeMap = deepClone(wf.node_map || {});
    let outputNodes = Array.isArray(wf.output_nodes)
      ? deepClone(wf.output_nodes)
      : Array.isArray(currentNodeMap.output_nodes)
        ? deepClone(currentNodeMap.output_nodes)
        : [];
    let extraParams = (
      Array.isArray(wf.extra_params) && wf.extra_params.length > 0
        ? wf.extra_params
        : Array.isArray(currentNodeMap.extra_params)
          ? currentNodeMap.extra_params
          : []
    ).map(normalizeExtraParamEntry);
    let rawMode = false;

    const caps = wf.capabilities || {};
    const promptCfg = wf.prompt || {};
    const routingCfg = wf.routing || {};
    const defaultsCfg = wf.defaults || {};

    const initialValid = wf.exists
      ? wf.validation?.valid === true
        ? "ok"
        : wf.validation?.valid === false
          ? "err"
          : ""
      : "";
    const validDot = el("span", {
      className: `anima-status-dot${initialValid ? ` is-${initialValid}` : ""}`,
      title:
        initialValid === "ok"
          ? "Node map hợp lệ"
          : initialValid === "err"
            ? `${wf.validation?.issues?.length || 1} lỗi node_map`
            : "Chưa nạp hoặc chưa validate node_map",
    });
    const nodeCountBadge = el("span", {
      className: `anima-accordion-badge${wf.exists ? " is-ok" : ""}`,
      text: wf.exists ? `${wf.node_count || 0} nodes` : "Chưa nạp",
    });
    const shortBadge = el("span", {
      className: "anima-wf-pill",
      text: wf.short_label || id,
    });
    if (wf.badge_color) {
      shortBadge.style.borderColor = wf.badge_color;
      shortBadge.style.color = wf.badge_color;
    }

    const statusWf = el("div", { className: "anima-status", text: "" });
    const validationBox = el("div", { hidden: true });

    // Basic metadata
    const enabledCb = el("input", {
      type: "checkbox",
      checked: wf.enabled !== false,
    });
    const nameInput = el("input", {
      type: "text",
      className: "text_pole",
      value: wf.name || id,
    });
    const shortInput = el("input", {
      type: "text",
      className: "text_pole",
      value: wf.short_label || id,
    });
    const initialColor = /^#[0-9a-fA-F]{6}$/.test(String(wf.badge_color || ""))
      ? wf.badge_color
      : "#38bdf8";
    const colorSwatch = el("input", {
      type: "color",
      className: "anima-color-swatch",
      value: initialColor,
      "aria-label": "Chọn màu badge",
    });
    const colorInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "#38bdf8",
      value: wf.badge_color || initialColor,
    });
    colorSwatch.addEventListener("input", () => {
      colorInput.value = colorSwatch.value;
    });
    colorInput.addEventListener("input", () => {
      const val = colorInput.value.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(val)) colorSwatch.value = val;
    });
    const colorFieldWrap = el("div", { className: "anima-color-row" }, [
      colorSwatch,
      colorInput,
    ]);
    const normalizedCategory =
      wf.category === "other" ? "custom" : wf.category || "t2i";
    const categorySelect = makeSelectFromPairs(
      WF_CATEGORIES,
      normalizedCategory,
    );
    const normalizedFamily =
      wf.model_family === "minimax"
        ? "minimax_h3"
        : ["anima", "minimax_h3", "custom"].includes(wf.model_family)
          ? wf.model_family
          : "custom";
    const familySelect = makeSelectFromPairs(
      WF_MODEL_FAMILIES,
      normalizedFamily,
    );
    const normalizedSizeMode =
      wf.size_mode === "wh"
        ? "width_height"
        : ["width_height", "resolution_selector", "auto_from_image"].includes(
              wf.size_mode,
            )
          ? wf.size_mode
          : "width_height";
    const sizeModeSelect = makeSelectFromPairs(
      WF_SIZE_MODES,
      normalizedSizeMode,
    );

    // Prompt config
    const promptFormatSelect = makeSelectFromPairs(
      WF_PROMPT_FORMATS,
      promptCfg.format === "natural_language" ? "natural_language" : "tags",
    );
    const guideKeyInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "vd: t2i_guide_text",
      value: promptCfg.guide_key || "",
    });
    const tagLimitInput = el("input", {
      type: "number",
      className: "text_pole",
      min: "0",
      max: "500",
      value: String(promptCfg.tag_limit ?? 48),
    });

    // Routing config
    const autoRouteCb = el("input", {
      type: "checkbox",
      checked: routingCfg.auto_route !== false,
    });
    const priorityInput = el("input", {
      type: "number",
      className: "text_pole",
      value: String(routingCfg.priority ?? 0),
    });
    const ruleInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "fallback / has_ref_max_2_chars / ...",
      value: routingCfg.rule || routingCfg.condition || "",
    });

    // Capabilities
    const capNegCb = el("input", {
      type: "checkbox",
      checked: caps.supports_negative_prompt !== false,
    });
    const capCfgCb = el("input", {
      type: "checkbox",
      checked: caps.supports_cfg !== false,
    });
    const capRefsCb = el("input", {
      type: "checkbox",
      checked: Boolean(caps.supports_refs),
    });
    const maxRefsInput = el("input", {
      type: "number",
      className: "text_pole",
      min: "0",
      max: "8",
      value: String(caps.max_refs ?? 0),
    });
    const capInitCb = el("input", {
      type: "checkbox",
      checked: Boolean(caps.supports_init_image),
    });
    const capSnapRefCb = el("input", {
      type: "checkbox",
      checked: Boolean(caps.supports_snapref || caps.supports_snapref_controls),
    });
    const capAiPromptCb = el("input", {
      type: "checkbox",
      checked: caps.requires_ai_prompt !== false,
    });

    // Defaults
    const defWidthInput = el("input", {
      type: "number",
      className: "text_pole",
      value: String(defaultsCfg.width ?? 832),
    });
    const defHeightInput = el("input", {
      type: "number",
      className: "text_pole",
      value: String(defaultsCfg.height ?? 1216),
    });
    const testWidthInput = el("input", {
      type: "number",
      className: "text_pole",
      value: String(defaultsCfg.test_width ?? 512),
    });
    const testHeightInput = el("input", {
      type: "number",
      className: "text_pole",
      value: String(defaultsCfg.test_height ?? 320),
    });
    const arListId = nextFieldId("anima-ar-list");
    const samplerListId = nextFieldId("anima-sampler-list");
    const schedulerListId = nextFieldId("anima-scheduler-list");

    const defArInput = el("input", {
      type: "text",
      className: "text_pole",
      list: arListId,
      value: defaultsCfg.aspect_ratio || "2:3 (Portrait)",
    });
    const arDatalist = el(
      "datalist",
      { id: arListId },
      [
        "1:1 (Square)",
        "2:3 (Portrait)",
        "3:4 (Portrait)",
        "9:16 (Portrait)",
        "3:2 (Landscape)",
        "4:3 (Landscape)",
        "16:9 (Landscape)",
      ].map((v) => el("option", { value: v })),
    );
    const defMpInput = el("input", {
      type: "number",
      className: "text_pole",
      step: "0.1",
      value: String(defaultsCfg.megapixels ?? 1.0),
    });
    const testMpInput = el("input", {
      type: "number",
      className: "text_pole",
      step: "0.1",
      value: String(defaultsCfg.test_megapixels ?? 0.5),
    });
    const defStepsInput = el("input", {
      type: "number",
      className: "text_pole",
      value: String(defaultsCfg.steps ?? 30),
    });
    const testStepsInput = el("input", {
      type: "number",
      className: "text_pole",
      value: String(defaultsCfg.test_steps ?? 12),
    });
    const defCfgInput = el("input", {
      type: "number",
      className: "text_pole",
      step: "0.1",
      value: String(defaultsCfg.cfg ?? 4.0),
    });
    const defSamplerInput = el("input", {
      type: "text",
      className: "text_pole",
      list: samplerListId,
      value: defaultsCfg.sampler || "hybrid",
    });
    const samplerDatalist = el(
      "datalist",
      { id: samplerListId },
      [
        "hybrid",
        "workflow_default",
        "euler",
        "euler_ancestral",
        "euler_ancestral_cfg_pp",
        "res_multistep",
        "er_sde",
        "lcm",
        "dpmpp_2m",
        "dpmpp_2m_sde",
      ].map((v) => el("option", { value: v })),
    );
    const defSchedulerInput = el("input", {
      type: "text",
      className: "text_pole",
      list: schedulerListId,
      value: defaultsCfg.scheduler || "beta",
    });
    const schedulerDatalist = el(
      "datalist",
      { id: schedulerListId },
      ["beta", "beta57", "simple", "normal", "karras", "exponential", "sgm_uniform", "workflow_default"].map(
        (v) => el("option", { value: v }),
      ),
    );

    // Visual Node Mapper + Raw JSON
    const mapperBox = el("div", { className: "anima-node-mapper" });
    const rawMapArea = el("textarea", {
      className: "text_pole anima-mono",
      rows: "8",
      hidden: true,
    });

    const renderOutputNodesEditor = () => {
      const wrap = el("div", { className: "anima-char-section" });
      wrap.appendChild(
        el("div", { className: "anima-section-header" }, [
          el("strong", { text: "Output Nodes" }),
          el("button", {
            type: "button",
            className: "anima-mini-btn",
            text: "+ Thêm Output",
            onClick: () => {
              outputNodes.push({ node_id: "", label: "" });
              renderVisualMapper();
            },
          }),
        ]),
      );
      if (outputNodes.length === 0) {
        wrap.appendChild(
          el("span", {
            className: "anima-muted",
            text: "Tự động lấy node có images nếu để trống.",
          }),
        );
      } else {
        outputNodes.forEach((outItem, idx) => {
          const nidSel = el(
            "select",
            {
              className: "text_pole",
              onChange: () => {
                outputNodes[idx].node_id = nidSel.value;
              },
            },
            buildNodeIdOptions(nodesSummary, outItem.node_id),
          );
          const lblInput = el("input", {
            type: "text",
            className: "text_pole",
            placeholder: "Nhãn (vd: Final)",
            value: outItem.label || "",
            onChange: () => {
              outputNodes[idx].label = lblInput.value.trim();
            },
          });
          wrap.appendChild(
            el("div", { className: "anima-wf-mapper-row" }, [
              el("span", { className: "anima-muted", text: `#${idx + 1}` }),
              nidSel,
              lblInput,
              el("button", {
                type: "button",
                className: "anima-mini-btn anima-danger",
                text: "×",
                title: "Xóa output node",
                onClick: () => {
                  outputNodes.splice(idx, 1);
                  renderVisualMapper();
                },
              }),
            ]),
          );
        });
      }
      return wrap;
    };

    const renderExtraParamsEditor = () => {
      const wrap = el("div", { className: "anima-char-section" });
      wrap.appendChild(
        el("div", { className: "anima-section-header" }, [
          el("strong", { text: "Extra Params" }),
          el("button", {
            type: "button",
            className: "anima-mini-btn",
            text: "+ Thêm Param",
            onClick: () => {
              extraParams.push({
                key: "",
                label: "",
                type: "text",
                default: "",
                target: { node_id: "", input_key: "" },
              });
              renderVisualMapper();
            },
          }),
        ]),
      );
      if (extraParams.length === 0) {
        wrap.appendChild(
          el("span", { className: "anima-muted", text: "Chưa có extra param." }),
        );
      } else {
        extraParams.forEach((param, idx) => {
          if (!param.target || typeof param.target !== "object") {
            param.target = {
              node_id: param.node_id ? String(param.node_id) : "",
              input_key: param.input_key ? String(param.input_key) : "",
            };
          }
          const keyIn = el("input", {
            type: "text",
            className: "text_pole",
            placeholder: "key",
            value: param.key || "",
            onChange: () => {
              extraParams[idx].key = keyIn.value.trim();
            },
          });
          const labelIn = el("input", {
            type: "text",
            className: "text_pole",
            placeholder: "label",
            value: param.label || "",
            onChange: () => {
              extraParams[idx].label = labelIn.value.trim();
            },
          });
          const typeSel = el(
            "select",
            {
              className: "text_pole",
              onChange: () => {
                extraParams[idx].type = typeSel.value;
              },
            },
            EXTRA_PARAM_TYPES.map((t) =>
              el("option", {
                value: t,
                text: t,
                selected: (param.type || "text") === t,
              }),
            ),
          );
          const defIn = el("input", {
            type: "text",
            className: "text_pole",
            placeholder: "default",
            value:
              param.default === undefined || param.default === null
                ? ""
                : String(param.default),
            onChange: () => {
              const raw = defIn.value;
              if (
                extraParams[idx].type === "number" ||
                extraParams[idx].type === "range"
              ) {
                extraParams[idx].default = Number(raw);
              } else if (extraParams[idx].type === "boolean") {
                extraParams[idx].default = raw === "true" || raw === "1";
              } else {
                extraParams[idx].default = raw;
              }
            },
          });
          const keySel = el("select", {
            className: "text_pole",
            onChange: () => {
              extraParams[idx].target.input_key = keySel.value;
            },
          });
          const nidSel = el(
            "select",
            {
              className: "text_pole",
              onChange: () => {
                const nid = nidSel.value;
                extraParams[idx].target.node_id = nid;
                const avail = getOwnInputKeys(nodesSummary, nid);
                const prevKey = extraParams[idx].target.input_key || "";
                const nextKey = avail.includes(prevKey)
                  ? prevKey
                  : avail[0] || "";
                extraParams[idx].target.input_key = nextKey;
                keySel.textContent = "";
                buildInputKeyOptions(nodesSummary, nid, nextKey).forEach((o) =>
                  keySel.appendChild(o),
                );
              },
            },
            buildNodeIdOptions(nodesSummary, param.target.node_id),
          );
          buildInputKeyOptions(
            nodesSummary,
            param.target.node_id,
            param.target.input_key,
          ).forEach((o) => keySel.appendChild(o));

          wrap.appendChild(
            el("div", { className: "anima-char-editor" }, [
              el("div", { className: "anima-row-2" }, [
                makeField("Key", keyIn),
                makeField("Label", labelIn),
              ]),
              el("div", { className: "anima-row-2" }, [
                makeField("Type", typeSel),
                makeField("Default", defIn),
              ]),
              el("div", { className: "anima-wf-mapper-row" }, [
                el("span", { className: "anima-muted", text: "Target" }),
                nidSel,
                keySel,
                el("button", {
                  type: "button",
                  className: "anima-mini-btn anima-danger",
                  text: "×",
                  onClick: () => {
                    extraParams.splice(idx, 1);
                    renderVisualMapper();
                  },
                }),
              ]),
            ]),
          );
        });
      }
      return wrap;
    };

    const renderVisualMapper = () => {
      mapperBox.textContent = "";
      for (const [slotKey, slotLabel] of CORE_NODE_MAP_SLOTS) {
        const entry =
          currentNodeMap[slotKey] && typeof currentNodeMap[slotKey] === "object"
            ? currentNodeMap[slotKey]
            : { node_id: "", input_key: "" };
        const keySel = el("select", {
          className: "text_pole",
          onChange: () => {
            currentNodeMap[slotKey] = {
              node_id: nidSel.value,
              input_key: keySel.value,
            };
          },
        });
        const nidSel = el(
          "select",
          {
            className: "text_pole",
            onChange: () => {
              const nid = nidSel.value;
              const prevKey = currentNodeMap[slotKey]?.input_key || "";
              const available = getOwnInputKeys(nodesSummary, nid);
              const nextKey = available.includes(prevKey)
                ? prevKey
                : available[0] || "";
              currentNodeMap[slotKey] = { node_id: nid, input_key: nextKey };
              keySel.textContent = "";
              buildInputKeyOptions(nodesSummary, nid, nextKey).forEach((o) =>
                keySel.appendChild(o),
              );
            },
          },
          buildNodeIdOptions(nodesSummary, entry.node_id),
        );
        buildInputKeyOptions(
          nodesSummary,
          entry.node_id,
          entry.input_key,
        ).forEach((o) => keySel.appendChild(o));

        mapperBox.appendChild(
          el("div", { className: "anima-wf-mapper-row" }, [
            el("label", { className: "anima-muted", text: slotLabel }),
            nidSel,
            keySel,
          ]),
        );
      }
      mapperBox.appendChild(el("hr", { className: "anima-divider" }));
      mapperBox.appendChild(renderOutputNodesEditor());
      mapperBox.appendChild(el("hr", { className: "anima-divider" }));
      mapperBox.appendChild(renderExtraParamsEditor());
    };

    const syncNodeMapFromUi = () => {
      if (rawMode) {
        const parsed = JSON.parse(rawMapArea.value || "{}");
        currentNodeMap = parsed;
        if (Array.isArray(parsed.output_nodes)) outputNodes = parsed.output_nodes;
        if (Array.isArray(parsed.extra_params)) extraParams = parsed.extra_params;
      } else {
        currentNodeMap.output_nodes = outputNodes.filter((o) => o?.node_id);
        currentNodeMap.extra_params = extraParams.filter((p) => p?.key);
      }
      return currentNodeMap;
    };

    const fileInput = el("input", {
      type: "file",
      accept: ".json,application/json",
      onChange: async () => {
        const f = fileInput.files?.[0];
        fileInput.value = "";
        if (!f) return;
        try {
          const parsed = JSON.parse(await f.text());
          const data = await uploadWorkflowFile(id, { workflow_json: parsed });
          nodesSummary = data.nodes_summary || {};
          currentNodeMap = deepClone(data.node_map || {});
          outputNodes = Array.isArray(currentNodeMap.output_nodes)
            ? deepClone(currentNodeMap.output_nodes)
            : [];
          extraParams = Array.isArray(currentNodeMap.extra_params)
            ? deepClone(currentNodeMap.extra_params)
            : [];
          rawMapArea.value = JSON.stringify(currentNodeMap, null, 2);
          const removedNote =
            data.removed_count > 0 ? ` (bỏ ${data.removed_count} node)` : "";
          nodeCountBadge.textContent = `${data.node_count || 0} nodes`;
          nodeCountBadge.className = "anima-accordion-badge is-ok";
          statusWf.className = "anima-status is-ok";
          statusWf.textContent = `Đã nạp ${f.name} (${data.node_count || 0} nodes${removedNote}) và tự gợi ý node_map.`;
          renderVisualMapper();
          showToast(`Đã nạp JSON cho ${id}.`, "ok");
        } catch (err) {
          statusWf.className = "anima-status is-err";
          statusWf.textContent = `Lỗi upload JSON: ${err.message}`;
        }
      },
    });

    const saveWfBtn = el("button", {
      type: "button",
      className: "anima-mini-btn anima-primary",
      text: "Lưu Workflow",
      onClick: async () => {
        try {
          const nodeMap = syncNodeMapFromUi();
          const cleanedOutputs = outputNodes.filter((o) => o?.node_id);
          const cleanedExtras = extraParams.filter((p) => p?.key);
          const payload = {
            id,
            name: nameInput.value.trim() || id,
            short_label: shortInput.value.trim() || id,
            badge_color: colorInput.value.trim() || "#4a9eff",
            category: categorySelect.value,
            model_family: familySelect.value,
            size_mode: sizeModeSelect.value,
            enabled: enabledCb.checked,
            prompt: {
              ...(wf.prompt || {}),
              format: promptFormatSelect.value,
              guide_key: guideKeyInput.value.trim(),
              tag_limit: Math.max(0, Number(tagLimitInput.value) || 0),
            },
            routing: {
              ...(wf.routing || {}),
              auto_route: autoRouteCb.checked,
              priority: Number(priorityInput.value) || 0,
              rule: ruleInput.value.trim(),
              condition: ruleInput.value.trim(),
            },
            capabilities: {
              ...(wf.capabilities || {}),
              supports_negative_prompt: capNegCb.checked,
              supports_cfg: capCfgCb.checked,
              supports_refs: capRefsCb.checked,
              max_refs: Math.max(0, Number(maxRefsInput.value) || 0),
              supports_init_image: capInitCb.checked,
              supports_snapref: capSnapRefCb.checked,
              supports_snapref_controls: capSnapRefCb.checked,
              requires_ai_prompt: capAiPromptCb.checked,
            },
            defaults: {
              ...(wf.defaults || {}),
              width: Math.max(64, Number(defWidthInput.value) || 832),
              height: Math.max(64, Number(defHeightInput.value) || 1216),
              test_width: Math.max(64, Number(testWidthInput.value) || 512),
              test_height: Math.max(64, Number(testHeightInput.value) || 320),
              aspect_ratio: defArInput.value.trim() || "2:3 (Portrait)",
              megapixels: Math.max(0.1, Number(defMpInput.value) || 1.0),
              test_megapixels: Math.max(0.1, Number(testMpInput.value) || 0.5),
              steps: Math.max(1, Number(defStepsInput.value) || 30),
              test_steps: Math.max(1, Number(testStepsInput.value) || 12),
              cfg: Number.isFinite(Number(defCfgInput.value))
                ? Number(defCfgInput.value)
                : 4.0,
              sampler: defSamplerInput.value.trim() || "hybrid",
              scheduler: defSchedulerInput.value.trim() || "beta",
            },
            output_nodes: cleanedOutputs,
            extra_params: cleanedExtras,
            node_map: nodeMap,
          };
          await updateWorkflow(id, payload);
          shortBadge.textContent = payload.short_label;
          if (payload.badge_color) {
            shortBadge.style.borderColor = payload.badge_color;
            shortBadge.style.color = payload.badge_color;
          }
          statusWf.className = "anima-status is-ok";
          statusWf.textContent = "Đã lưu workflow và node_map.";
          showToast(`Đã lưu workflow ${payload.name}.`, "ok");
        } catch (err) {
          statusWf.className = "anima-status is-err";
          statusWf.textContent = `Lỗi lưu: ${err.message}`;
        }
      },
    });

    const validateBtn = el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Validate Map",
      onClick: async () => {
        try {
          const res = await validateWorkflow(id);
          validationBox.hidden = false;
          validationBox.textContent = "";
          if (res?.valid) {
            validDot.className = "anima-status-dot is-ok";
            validDot.title = "Node map hợp lệ";
            validationBox.className = "anima-validation-ok";
            validationBox.textContent = "✓ Node map hợp lệ — sẵn sàng chạy.";
          } else {
            const issues = Array.isArray(res?.issues) ? res.issues : [];
            validDot.className = "anima-status-dot is-err";
            validDot.title = `${issues.length} lỗi node_map`;
            validationBox.className = "anima-validation-issues";
            const ul = el("ul");
            for (const issue of issues) {
              ul.appendChild(
                el("li", {
                  text: issue?.field
                    ? `${issue.field}: ${issue.message || issue}`
                    : String(issue?.message || issue),
                }),
              );
            }
            validationBox.appendChild(ul);
          }
        } catch (err) {
          validDot.className = "anima-status-dot is-err";
          validationBox.hidden = false;
          validationBox.className = "anima-validation-issues";
          validationBox.textContent = `Lỗi validate: ${err.message}`;
        }
      },
    });

    const rawToggleBtn = el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Raw JSON",
      onClick: () => {
        if (!rawMode) {
          currentNodeMap.output_nodes = outputNodes.filter((o) => o?.node_id);
          currentNodeMap.extra_params = extraParams.filter((p) => p?.key);
          rawMapArea.value = JSON.stringify(currentNodeMap, null, 2);
          rawMode = true;
          mapperBox.hidden = true;
          rawMapArea.hidden = false;
          rawToggleBtn.classList.add("is-active");
        } else {
          try {
            const parsed = JSON.parse(rawMapArea.value || "{}");
            currentNodeMap = parsed;
            if (Array.isArray(parsed.output_nodes)) {
              outputNodes = deepClone(parsed.output_nodes);
            }
            if (Array.isArray(parsed.extra_params)) {
              extraParams = parsed.extra_params.map(normalizeExtraParamEntry);
            }
            rawMode = false;
            rawMapArea.hidden = true;
            mapperBox.hidden = false;
            rawToggleBtn.classList.remove("is-active");
            renderVisualMapper();
          } catch (err) {
            statusWf.className = "anima-status is-err";
            statusWf.textContent = `JSON không hợp lệ: ${err.message}`;
          }
        }
      },
    });

    const cloneBtn = el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Clone",
      onClick: async () => {
        const nextId = await showPromptDialog({
          title: "Clone Workflow",
          message: `Nhập ID (slug) cho bản sao của "${wf.name || id}":`,
          defaultValue: `${id}_copy`,
          placeholder: "vd: anima_t2i_copy",
          confirmText: "Tạo bản sao",
        });
        if (!nextId) return;
        const cleanId = slugify(nextId);
        if (!cleanId) return;
        try {
          const cloneBody = sanitizeBackupWorkflowProfile(wf);
          cloneBody.id = cleanId;
          cloneBody.clone_from = id;
          cloneBody.name = `${wf.name || id} (Copy)`;
          delete cloneBody.validation;
          await createWorkflow(cloneBody);
          showToast(`Đã clone thành "${cleanId}".`, "ok");
          await loadWorkflowsPanel(false);
        } catch (err) {
          statusWf.className = "anima-status is-err";
          statusWf.textContent = `Lỗi clone: ${err.message}`;
        }
      },
    });

    const deleteBtn = el("button", {
      type: "button",
      className: "anima-mini-btn anima-danger",
      text: "Xóa",
      onClick: async () => {
        const ok = await showConfirmDialog({
          title: "Xóa Workflow?",
          message: `Xóa workflow "${wf.name || id}" (${id}) và file JSON/node_map đi kèm?`,
          confirmText: "Xóa Workflow",
          danger: true,
        });
        if (!ok) return;
        try {
          await deleteWorkflow(id);
          showToast(`Đã xóa workflow "${id}".`, "ok");
          await loadWorkflowsPanel(false);
        } catch (err) {
          statusWf.className = "anima-status is-err";
          statusWf.textContent = `Lỗi xóa: ${err.message}`;
        }
      },
    });

    const whDefaultsRow = el("div", { className: "anima-row-2" }, [
      makeField("Width", defWidthInput),
      makeField("Height", defHeightInput),
      makeField("Test Width", testWidthInput),
      makeField("Test Height", testHeightInput),
    ]);
    const resDefaultsRow = el("div", { className: "anima-row" }, [
      makeField("Aspect Ratio", defArInput),
      makeField("Megapixels", defMpInput),
      makeField("Test MP", testMpInput),
    ]);
    const syncDefaultsVisibility = () => {
      const mode = sizeModeSelect.value;
      whDefaultsRow.hidden = mode !== "width_height";
      resDefaultsRow.hidden = mode === "width_height";
    };
    sizeModeSelect.addEventListener("change", syncDefaultsVisibility);
    syncDefaultsVisibility();

    renderVisualMapper();

    const makeSubSection = (title, children, open = false) =>
      el("details", { className: "anima-wf-sub", open }, [
        el("summary", { className: "anima-wf-sub-summary", text: title }),
        el("div", { className: "anima-wf-sub-body" }, children),
      ]);

    return el("details", { className: "anima-wf-card" }, [
      el("summary", { className: "anima-wf-card-summary" }, [
        el("span", { className: "anima-accordion-title-wrap" }, [
          validDot,
          shortBadge,
          el("span", {
            className: "anima-accordion-title",
            text: wf.name || id,
          }),
        ]),
        nodeCountBadge,
      ]),
      el("div", { className: "anima-wf-card-body" }, [
        makeCheckboxRow(`Kích hoạt workflow (${id})`, enabledCb),
        makeField("Nạp file ComfyUI Export (API) JSON", fileInput),
        makeSubSection(
          "Thông tin, Prompt & Routing",
          [
            el("div", { className: "anima-row-2" }, [
              makeField("Tên hiển thị", nameInput),
              makeField("Short Label", shortInput),
            ]),
            el("div", { className: "anima-row-2" }, [
              el("div", { className: "anima-field" }, [
                el("label", { text: "Badge Color" }),
                colorFieldWrap,
              ]),
              makeField("Category", categorySelect),
            ]),
            el("div", { className: "anima-row-2" }, [
              makeField("Model Family", familySelect),
              makeField("Size Mode", sizeModeSelect),
            ]),
            el("div", { className: "anima-row" }, [
              makeField("Prompt Format", promptFormatSelect),
              makeField("Guide Key", guideKeyInput),
              makeField("Tag Limit", tagLimitInput),
            ]),
            el("div", { className: "anima-row" }, [
              makeCheckboxRow("Auto-route", autoRouteCb),
              makeField("Priority", priorityInput),
              makeField("Rule / Condition", ruleInput),
            ]),
          ],
          !wf.exists,
        ),
        makeSubSection("Capabilities & Defaults", [
          el("div", { className: "anima-row-2" }, [
            makeCheckboxRow("Negative Prompt", capNegCb),
            makeCheckboxRow("Supports CFG", capCfgCb),
            makeCheckboxRow("Supports Refs", capRefsCb),
            makeField("Max Refs", maxRefsInput),
            makeCheckboxRow("Init Image (Img2Img)", capInitCb),
            makeCheckboxRow("SnapRef Controls", capSnapRefCb),
            makeCheckboxRow("Requires AI Prompt", capAiPromptCb),
          ]),
          el("hr", { className: "anima-divider" }),
          whDefaultsRow,
          resDefaultsRow,
          arDatalist,
          samplerDatalist,
          schedulerDatalist,
          el("div", { className: "anima-row-2" }, [
            makeField("Steps", defStepsInput),
            makeField("Test Steps", testStepsInput),
            makeField("CFG", defCfgInput),
            makeField("Sampler", defSamplerInput),
            makeField("Scheduler", defSchedulerInput),
          ]),
        ]),
        makeSubSection(
          "Node Map, Outputs & Extra Params",
          [
            el("div", { className: "anima-section-header" }, [
              el("span", {
                className: "anima-muted",
                text: "Ánh xạ node JSON cho ComfyUI",
              }),
              rawToggleBtn,
            ]),
            mapperBox,
            rawMapArea,
          ],
          Boolean(wf.exists),
        ),
        el("div", { className: "anima-bar-actions" }, [
          saveWfBtn,
          validateBtn,
          cloneBtn,
          deleteBtn,
        ]),
        statusWf,
        validationBox,
      ]),
    ]);
  };

  const loadWorkflowsPanel = async (shouldFetch = true) => {
    wfListHost.textContent = "";
    try {
      if (shouldFetch) await refreshWorkflows();
      const list = getWorkflowList();
      const loadedCount = list.filter((w) => w?.exists).length;
      wfBadge.textContent = `${loadedCount}/${list.length} loaded`;
      wfBadge.className = `anima-accordion-badge${loadedCount > 0 ? " is-ok" : ""}`;
      for (const wf of list) {
        wfListHost.appendChild(buildWorkflowCard(wf));
      }
      if (!wfAddForm.hidden) buildWfAddForm();
      syncReadiness();
    } catch (err) {
      console.error("[anima-image] loadWorkflowsPanel failed:", err);
      wfBadge.textContent = "Lỗi tải";
      wfBadge.className = "anima-accordion-badge is-err";
      wfListHost.appendChild(
        el("span", {
          className: "anima-muted",
          text: `Không tải được danh sách workflow: ${err?.message || err}`,
        }),
      );
      syncReadiness();
    }
  };

  const wfToolbar = el("div", { className: "anima-section-header" }, [
    el("button", {
      type: "button",
      className: "anima-mini-btn anima-primary",
      text: "+ Thêm Workflow",
      onClick: () => {
        wfAddForm.hidden = !wfAddForm.hidden;
        if (!wfAddForm.hidden) buildWfAddForm();
      },
    }),
    el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Làm mới",
      onClick: () => loadWorkflowsPanel(true),
    }),
  ]);

  // --- Section 4: LLM Pipeline & Guides ---
  const llmBadge = el("span", { className: "anima-accordion-badge" });
  const updateLlmBadge = () => {
    const configured = [
      settings.orchestrator_profile_id,
      settings.worker_profile_id,
    ].filter(Boolean).length;
    llmBadge.textContent = `${configured}/2 profiles`;
    llmBadge.className = `anima-accordion-badge${configured === 2 ? " is-ok" : ""}`;
    syncReadiness();
  };
  updateLlmBadge();

  const buildProfileOptions = (selectedId) => [
    el("option", {
      value: "",
      text: "(Chưa chọn profile)",
      selected: !selectedId,
    }),
    ...getConnectionProfiles().map((p) =>
      el("option", {
        value: p.id,
        text: p.name || p.id,
        selected: p.id === selectedId,
      }),
    ),
  ];

  const orchSelect = el(
    "select",
    {
      className: "text_pole",
      onChange: () => {
        settings.orchestrator_profile_id = orchSelect.value;
        updateLlmBadge();
        saveSettings();
      },
    },
    buildProfileOptions(settings.orchestrator_profile_id),
  );

  const workerSelect = el(
    "select",
    {
      className: "text_pole",
      onChange: () => {
        settings.worker_profile_id = workerSelect.value;
        updateLlmBadge();
        saveSettings();
      },
    },
    buildProfileOptions(settings.worker_profile_id),
  );

  const refreshProfilesBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Làm mới Profile",
    onClick: () => {
      orchSelect.textContent = "";
      workerSelect.textContent = "";
      buildProfileOptions(settings.orchestrator_profile_id).forEach((o) =>
        orchSelect.appendChild(o),
      );
      buildProfileOptions(settings.worker_profile_id).forEach((o) =>
        workerSelect.appendChild(o),
      );
      showToast("Đã làm mới danh sách Connection Profile.", "ok");
    },
  });

  const ctxWindowInput = el("input", {
    type: "number",
    className: "text_pole",
    min: "0",
    max: "20",
    value: String(settings.context_window_messages),
    onChange: () => {
      settings.context_window_messages = Math.max(
        0,
        Math.min(20, Number(ctxWindowInput.value) || 0),
      );
      ctxWindowInput.value = String(settings.context_window_messages);
      saveSettings();
    },
  });

  const avoidProtagCb = el("input", {
    type: "checkbox",
    checked: settings.avoid_draw_protagonist !== false,
    onChange: () => {
      settings.avoid_draw_protagonist = avoidProtagCb.checked;
      saveSettings();
    },
  });

  const excludeNamesInput = el("input", {
    type: "text",
    className: "text_pole",
    placeholder: "vd: Phúc (cách nhau dấu phẩy)",
    value: settings.exclude_character_names || "",
    onChange: () => {
      settings.exclude_character_names = excludeNamesInput.value.trim();
      saveSettings();
    },
  });

  const orchNoteInput = el("textarea", {
    className: "text_pole",
    rows: "2",
    placeholder:
      "VD: [OOC: Model tạo ảnh hãy mô tả chính xác về chiếc túi màu đen]",
    onChange: () => {
      settings.orchestrator_custom_note = orchNoteInput.value.trim();
      saveSettings();
    },
  });
  orchNoteInput.value = settings.orchestrator_custom_note || "";

  // Orchestrator OOC Note Presets Manager
  const orchPresetsHost = el("div", { className: "anima-char-section" });
  const renderOrchPresetsSettings = () => {
    orchPresetsHost.textContent = "";
    const presets = Array.isArray(settings.orchestrator_note_presets)
      ? settings.orchestrator_note_presets
      : [];
    if (presets.length === 0) {
      orchPresetsHost.appendChild(
        el("span", {
          className: "anima-muted",
          text: "Chưa có preset lời nhắc nào.",
        }),
      );
      return;
    }
    presets.forEach((preset, idx) => {
      const area = el("textarea", {
        className: "text_pole",
        rows: "2",
        placeholder: "Nội dung lời nhắc OOC cho Điều phối...",
        onChange: () => {
          preset.text = area.value.trim();
          saveSettings();
        },
      });
      area.value = String(preset.text || "");
      orchPresetsHost.appendChild(
        el("div", { className: "anima-guide-card" }, [
          el("div", { className: "anima-section-header" }, [
            el("strong", { text: preset.name || `Preset #${idx + 1}` }),
            el("div", { className: "anima-bar-actions" }, [
              el("button", {
                type: "button",
                className: "anima-mini-btn",
                text: "Đổi tên",
                onClick: async () => {
                  const nextName = await showPromptDialog({
                    title: "Đổi tên Preset",
                    defaultValue: preset.name || "",
                    placeholder: "VD: Mô tả A",
                    confirmText: "Lưu",
                  });
                  const clean = String(nextName || "").trim();
                  if (!clean) return;
                  preset.name = clean;
                  saveSettings();
                  renderOrchPresetsSettings();
                  showToast(`Đã đổi tên preset thành "${clean}".`, "ok");
                },
              }),
              el("button", {
                type: "button",
                className: "anima-mini-btn anima-danger",
                text: "Xóa",
                onClick: async () => {
                  const ok = await showConfirmDialog({
                    title: "Xóa Preset?",
                    message: `Xóa preset "${preset.name || idx + 1}"?`,
                    confirmText: "Xóa",
                    danger: true,
                  });
                  if (!ok) return;
                  settings.orchestrator_note_presets.splice(idx, 1);
                  saveSettings();
                  renderOrchPresetsSettings();
                },
              }),
            ]),
          ]),
          area,
        ]),
      );
    });
  };
  renderOrchPresetsSettings();

  const addOrchPresetBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "+ Thêm Preset",
    onClick: async () => {
      const rawName = await showPromptDialog({
        title: "Thêm Preset Lời nhắc Điều phối",
        message: "Nhập tên ngắn gọn cho preset (vd: Mô tả A):",
        placeholder: "Mô tả A",
        confirmText: "Thêm Preset",
      });
      const name = String(rawName || "").trim();
      if (!name) return;
      if (!Array.isArray(settings.orchestrator_note_presets)) {
        settings.orchestrator_note_presets = [];
      }
      settings.orchestrator_note_presets.push({
        id: `ooc_${slugify(name) || "preset"}_${Date.now().toString(36)}`,
        name,
        text: "",
      });
      saveSettings();
      renderOrchPresetsSettings();
      showToast(`Đã thêm preset "${name}".`, "ok");
    },
  });

  const makeGuideControl = (labelText, settingKey) => {
    const info = el("span", { className: "anima-muted" });
    const area = el("textarea", {
      className: "text_pole",
      rows: "3",
      placeholder: "Paste nội dung hoặc nạp file .txt bên dưới",
      onChange: () => {
        settings[settingKey] = area.value;
        sync();
        saveSettings();
        syncReadiness();
      },
    });
    const sync = () => {
      const val = String(settings[settingKey] || "");
      area.value = val;
      info.textContent = val
        ? `Đã lưu ${val.length} ký tự`
        : "Chưa có nội dung";
    };
    sync();
    const fileBtn = el("input", {
      type: "file",
      accept: ".txt,.md,text/plain",
      onChange: async () => {
        const f = fileBtn.files?.[0];
        fileBtn.value = "";
        if (!f) return;
        const text = await f.text();
        area.value = text;
        settings[settingKey] = text;
        info.textContent = `Đã nạp ${f.name} (${text.length} ký tự)`;
        saveSettings();
        syncReadiness();
      },
    });
    return {
      node: el("div", { className: "anima-field" }, [
        makeField(labelText, area),
        makeField("Nạp từ file .txt", fileBtn),
        info,
      ]),
      sync,
    };
  };

  const t2iGuideCtrl = makeGuideControl(
    "T2I Guide (anima-t2i-en.txt)",
    "t2i_guide_text",
  );
  const snaprefGuideCtrl = makeGuideControl(
    "SnapRef Guide (anima-snapref-en.txt)",
    "snapref_guide_text",
  );

  // Custom Guides Manager
  const customGuidesHost = el("div", { className: "anima-char-section" });
  const renderCustomGuides = () => {
    customGuidesHost.textContent = "";
    const guides = settings.custom_guides || {};
    const keys = Object.keys(guides);
    if (keys.length === 0) {
      customGuidesHost.appendChild(
        el("span", { className: "anima-muted", text: "Chưa có custom guide." }),
      );
      return;
    }
    for (const key of keys) {
      const info = el("span", {
        className: "anima-muted",
        text: guides[key]
          ? `Đã lưu ${String(guides[key]).length} ký tự`
          : "Trống",
      });
      const area = el("textarea", {
        className: "text_pole",
        rows: "3",
        placeholder: "Nội dung guide...",
        onChange: () => {
          settings.custom_guides[key] = area.value;
          info.textContent = area.value
            ? `Đã lưu ${area.value.length} ký tự`
            : "Trống";
          saveSettings();
          syncReadiness();
        },
      });
      area.value = String(guides[key] || "");
      const fileBtn = el("input", {
        type: "file",
        accept: ".txt,.md,text/plain",
        onChange: async () => {
          const f = fileBtn.files?.[0];
          fileBtn.value = "";
          if (!f) return;
          const text = await f.text();
          area.value = text;
          settings.custom_guides[key] = text;
          info.textContent = `Đã nạp ${f.name} (${text.length} ký tự)`;
          saveSettings();
          syncReadiness();
        },
      });
      customGuidesHost.appendChild(
        el("div", { className: "anima-guide-card" }, [
          el("div", { className: "anima-section-header" }, [
            el("strong", { className: "anima-mono", text: key }),
            el("button", {
              type: "button",
              className: "anima-mini-btn anima-danger",
              text: "Xóa Guide",
              onClick: async () => {
                const ok = await showConfirmDialog({
                  title: "Xóa Custom Guide?",
                  message: `Xóa custom guide "${key}"?`,
                  confirmText: "Xóa Guide",
                  danger: true,
                });
                if (!ok) return;
                delete settings.custom_guides[key];
                saveSettings();
                renderCustomGuides();
                syncReadiness();
              },
            }),
          ]),
          area,
          makeField("Nạp từ file .txt", fileBtn),
          info,
        ]),
      );
    }
  };
  renderCustomGuides();

  const addGuideBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "+ Thêm Guide",
    onClick: async () => {
      const rawKey = await showPromptDialog({
        title: "Thêm Custom Guide",
        message: "Nhập guide_key (slug, vd: minimax_h3_edit_guide):",
        placeholder: "minimax_h3_edit_guide",
        confirmText: "Thêm Guide",
      });
      if (!rawKey) return;
      const key = slugify(rawKey);
      if (!key) return;
      if (!settings.custom_guides) settings.custom_guides = {};
      if (settings.custom_guides[key] === undefined) {
        settings.custom_guides[key] = "";
        saveSettings();
        renderCustomGuides();
        showToast(`Đã thêm guide "${key}".`, "ok");
      } else {
        showToast(`Guide "${key}" đã tồn tại.`, "err");
      }
    },
  });

  // --- Section 5: Character Registry ---
  const charBadge = el("span", {
    className: "anima-accordion-badge",
    text: `${settings.characters.length}`,
  });
  const charHost = el("div", { className: "anima-char-section" });
  renderCharacterRegistry(charHost, (list) => {
    charBadge.textContent = `${list.length}`;
  });

  // --- Section 6: Backup & Restore JSON ---
  const backupStatus = el("div", { className: "anima-status", text: "" });
  const importModeSelect = makeSelectFromPairs(
    [
      ["merge", "Merge (gộp vào cấu hình hiện tại)"],
      ["replace", "Replace (ghi đè toàn bộ)"],
    ],
    "merge",
  );

  const exportBackupBtn = el("button", {
    type: "button",
    className: "menu_button anima-primary",
    text: "Export Backup JSON",
    onClick: async () => {
      try {
        await refreshWorkflows();
        const wfProfiles = getWorkflowList()
          .map(sanitizeBackupWorkflowProfile)
          .filter(Boolean);
        // Intentionally NEVER export CF Access Token or credentials!
        const backup = {
          version: EXT_VERSION,
          exported_at: new Date().toISOString(),
          characters: deepClone(settings.characters || []),
          custom_guides: deepClone(settings.custom_guides || {}),
          t2i_guide_text: settings.t2i_guide_text || "",
          snapref_guide_text: settings.snapref_guide_text || "",
          orchestrator_custom_note: settings.orchestrator_custom_note || "",
          orchestrator_note_presets: deepClone(
            settings.orchestrator_note_presets || [],
          ),
          group1_lora_presets: deepClone(settings.group1_lora_presets || []),
          ux_settings: {
            confirm_run_ai: settings.confirm_run_ai !== false,
            auto_expand_ooc: Boolean(settings.auto_expand_ooc),
            auto_minimize_on_run_ai: Boolean(settings.auto_minimize_on_run_ai),
            auto_enqueue_after_run_ai: Boolean(settings.auto_enqueue_after_run_ai),
            show_quick_generate: settings.show_quick_generate !== false,
            auto_save_drafts: settings.auto_save_drafts !== false,
            confirm_delete_image: settings.confirm_delete_image !== false,
            debug_mode: Boolean(settings.debug_mode),
            group1_lora_mode: settings.group1_lora_mode || "auto",
            default_group1_lora_preset_id:
              settings.default_group1_lora_preset_id || "",
            default_snapref_mode:
              settings.default_snapref_mode === "Character"
                ? "Character"
                : "Character & Style",
            avoid_draw_protagonist: settings.avoid_draw_protagonist !== false,
            exclude_character_names: settings.exclude_character_names || "",
          },
          default_negative_prompt: settings.default_negative_prompt || "",
          default_artist_style: settings.default_artist_style || "",
          active_checkpoint: settings.active_checkpoint || "",
          custom_checkpoints: deepClone(settings.custom_checkpoints || []),
          workflows: wfProfiles,
        };
        const blob = new Blob([JSON.stringify(backup, null, 2)], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const a = el("a", {
          href: url,
          download: `anima-image-backup-${new Date().toISOString().slice(0, 10)}.json`,
        });
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        backupStatus.className = "anima-status is-ok";
        backupStatus.textContent = `Đã export ${wfProfiles.length} workflows, ${backup.characters.length} characters (không kèm credentials).`;
        showToast("Đã tải file Backup JSON.", "ok");
      } catch (err) {
        backupStatus.className = "anima-status is-err";
        backupStatus.textContent = `Export lỗi: ${err.message}`;
      }
    },
  });

  const importFileInput = el("input", {
    type: "file",
    accept: ".json,application/json",
    onChange: async () => {
      const f = importFileInput.files?.[0];
      importFileInput.value = "";
      if (!f) return;
      const mode = importModeSelect.value || "merge";
      try {
        const data = JSON.parse(await f.text());
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new Error("File JSON không hợp lệ (phải là object).");
        }
        const hasKnownKey = [
          "characters",
          "custom_guides",
          "t2i_guide_text",
          "snapref_guide_text",
          "orchestrator_custom_note",
          "orchestrator_note_presets",
          "group1_lora_presets",
          "ux_settings",
          "default_negative_prompt",
          "default_artist_style",
          "active_checkpoint",
          "custom_checkpoints",
          "workflows",
        ].some((k) => Object.prototype.hasOwnProperty.call(data, k));
        if (!hasKnownKey) {
          throw new Error("Không tìm thấy trường backup Anima Image hợp lệ.");
        }

        if (Array.isArray(data.characters)) {
          if (mode === "replace") {
            settings.characters = deepClone(data.characters);
          } else {
            const byId = new Map(
              (settings.characters || []).map((c) => [c.id, c]),
            );
            for (const ch of data.characters) {
              if (ch?.id) byId.set(ch.id, ch);
            }
            settings.characters = Array.from(byId.values());
          }
          renderCharacterRegistry(charHost, (list) => {
            charBadge.textContent = `${list.length}`;
          });
          charBadge.textContent = `${settings.characters.length}`;
        }

        if (
          data.custom_guides &&
          typeof data.custom_guides === "object" &&
          !Array.isArray(data.custom_guides)
        ) {
          settings.custom_guides =
            mode === "replace"
              ? deepClone(data.custom_guides)
              : { ...(settings.custom_guides || {}), ...data.custom_guides };
          renderCustomGuides();
        }

        if (typeof data.t2i_guide_text === "string") {
          settings.t2i_guide_text = data.t2i_guide_text;
          t2iGuideCtrl.sync();
        }
        if (typeof data.snapref_guide_text === "string") {
          settings.snapref_guide_text = data.snapref_guide_text;
          snaprefGuideCtrl.sync();
        }
        if (typeof data.orchestrator_custom_note === "string") {
          settings.orchestrator_custom_note = data.orchestrator_custom_note;
          orchNoteInput.value = data.orchestrator_custom_note;
        }
        if (Array.isArray(data.orchestrator_note_presets)) {
          const cleanIncoming = data.orchestrator_note_presets
            .filter((p) => p && typeof p === "object" && p.name)
            .map((p) => ({
              id: String(
                p.id || `ooc_${slugify(p.name) || "preset"}_${Date.now().toString(36)}`,
              ),
              name: String(p.name).trim(),
              text: String(p.text || "").trim(),
            }));
          if (mode === "replace") {
            settings.orchestrator_note_presets = cleanIncoming;
          } else {
            const byId = new Map(
              (settings.orchestrator_note_presets || []).map((p) => [p.id, p]),
            );
            for (const p of cleanIncoming) byId.set(p.id, p);
            settings.orchestrator_note_presets = Array.from(byId.values());
          }
          renderOrchPresetsSettings();
        }
        if (Array.isArray(data.group1_lora_presets)) {
          const cleanIncoming = data.group1_lora_presets
            .filter((p) => p && typeof p === "object" && p.name && p.loras)
            .map((p) => ({
              id: String(
                p.id || `lora_${slugify(p.name) || "combo"}_${Date.now().toString(36)}`,
              ),
              name: String(p.name).trim(),
              loras: deepClone(p.loras),
            }));
          if (mode === "replace") {
            settings.group1_lora_presets = cleanIncoming;
          } else {
            const byId = new Map(
              (settings.group1_lora_presets || []).map((p) => [p.id, p]),
            );
            for (const p of cleanIncoming) byId.set(p.id, p);
            settings.group1_lora_presets = Array.from(byId.values());
          }
          renderLoraPresetsSettings();
        }
        if (data.ux_settings && typeof data.ux_settings === "object") {
          const ux = data.ux_settings;
          if (typeof ux.confirm_run_ai === "boolean") {
            settings.confirm_run_ai = ux.confirm_run_ai;
            confirmRunAiCb.checked = ux.confirm_run_ai;
          }
          if (typeof ux.auto_expand_ooc === "boolean") {
            settings.auto_expand_ooc = ux.auto_expand_ooc;
            autoExpandOocCb.checked = ux.auto_expand_ooc;
          }
          if (typeof ux.auto_minimize_on_run_ai === "boolean") {
            settings.auto_minimize_on_run_ai = ux.auto_minimize_on_run_ai;
            autoMinimizeRunAiCb.checked = ux.auto_minimize_on_run_ai;
          }
          if (typeof ux.auto_enqueue_after_run_ai === "boolean") {
            settings.auto_enqueue_after_run_ai = ux.auto_enqueue_after_run_ai;
            autoEnqueueAfterRunAiCb.checked = ux.auto_enqueue_after_run_ai;
          }
          if (typeof ux.show_quick_generate === "boolean") {
            settings.show_quick_generate = ux.show_quick_generate;
            showQuickGenCb.checked = ux.show_quick_generate;
            decorateAllMessages();
          }
          if (typeof ux.auto_save_drafts === "boolean") {
            settings.auto_save_drafts = ux.auto_save_drafts;
            autoSaveDraftsCb.checked = ux.auto_save_drafts;
          }
          if (typeof ux.confirm_delete_image === "boolean") {
            settings.confirm_delete_image = ux.confirm_delete_image;
            confirmDeleteImgCb.checked = ux.confirm_delete_image;
          }
          if (typeof ux.debug_mode === "boolean") {
            settings.debug_mode = ux.debug_mode;
            debugModeCb.checked = ux.debug_mode;
          }
          if (
            typeof ux.default_group1_lora_preset_id === "string"
          ) {
            settings.default_group1_lora_preset_id =
              ux.default_group1_lora_preset_id;
          }
          if (
            ux.group1_lora_mode === "auto" ||
            ux.group1_lora_mode === "off" ||
            ux.group1_lora_mode === "preset"
          ) {
            settings.group1_lora_mode = ux.group1_lora_mode;
          }
          if (
            ux.default_snapref_mode === "Character & Style" ||
            ux.default_snapref_mode === "Character"
          ) {
            settings.default_snapref_mode = ux.default_snapref_mode;
            defaultSnapRefModeSelect.value = ux.default_snapref_mode;
          }
          if (typeof ux.avoid_draw_protagonist === "boolean") {
            settings.avoid_draw_protagonist = ux.avoid_draw_protagonist;
            avoidProtagCb.checked = ux.avoid_draw_protagonist;
          }
          if (typeof ux.exclude_character_names === "string") {
            settings.exclude_character_names = ux.exclude_character_names;
            excludeNamesInput.value = ux.exclude_character_names;
          }
          renderLoraPresetsSettings();
        }
        if (typeof data.default_negative_prompt === "string") {
          settings.default_negative_prompt = data.default_negative_prompt;
          negInput.value = data.default_negative_prompt;
        }
        if (typeof data.default_artist_style === "string") {
          settings.default_artist_style = data.default_artist_style;
          defaultArtistInput.value = data.default_artist_style;
        }
        if (Array.isArray(data.custom_checkpoints)) {
          const clean = Array.from(
            new Set(
              data.custom_checkpoints
                .map((c) => String(c || "").trim())
                .filter((c) => c && !CHECKPOINTS.includes(c)),
            ),
          );
          if (mode === "replace") {
            settings.custom_checkpoints = clean;
          } else {
            settings.custom_checkpoints = Array.from(
              new Set([...(settings.custom_checkpoints || []), ...clean]),
            );
          }
          refreshCkptOptions();
        }
        if (
          typeof data.active_checkpoint === "string" &&
          data.active_checkpoint.trim()
        ) {
          const nextCkpt = data.active_checkpoint.trim();
          settings.active_checkpoint = nextCkpt;
          if (
            !CHECKPOINTS.includes(nextCkpt) &&
            !(settings.custom_checkpoints || []).includes(nextCkpt)
          ) {
            settings.custom_checkpoints = [
              ...(settings.custom_checkpoints || []),
              nextCkpt,
            ];
          }
          refreshCkptOptions();
        }
        saveSettings();
        syncReadiness();

        let wfImported = 0;
        if (Array.isArray(data.workflows)) {
          await refreshWorkflows();
          const existingIds = new Set(getWorkflowList().map((w) => w.id));
          for (const wf of data.workflows) {
            const cleanWf = sanitizeBackupWorkflowProfile(wf);
            if (!cleanWf) continue;
            delete cleanWf.validation;
            if (existingIds.has(cleanWf.id)) {
              await updateWorkflow(cleanWf.id, cleanWf);
            } else {
              await createWorkflow(cleanWf);
              existingIds.add(cleanWf.id);
            }
            wfImported++;
          }
          await loadWorkflowsPanel(true);
        }

        backupStatus.className = "anima-status is-ok";
        backupStatus.textContent = `Đã restore (${mode}) từ ${f.name} · ${wfImported} workflows.`;
        showToast("Restore Backup JSON thành công.", "ok");
      } catch (err) {
        backupStatus.className = "anima-status is-err";
        backupStatus.textContent = `Import lỗi: ${err.message}`;
      }
    },
  });

  // --- Assemble Accordions ---
  const connAccordion = makeAccordion(
    "Kết nối ComfyUI & Cloudflare",
    connBadge,
    [
      makeField("ComfyUI Target URL (Mock hoặc Colab)", urlInput),
      makeField("CF-Access-Client-Id", cfIdInput),
      makeField("CF-Access-Client-Secret", cfSecretInput),
      el("div", { className: "anima-row-2" }, [
        makeField("Max Concurrent Jobs (1–20)", maxConcurrentInput),
        makeField("Timeout mỗi job đang chạy (giây, 10–3600)", timeoutSecInput),
      ]),
      el("div", {
        className: "anima-muted",
        text: "Timeout chỉ đếm khi job thực sự đang chạy trên ComfyUI (không tính thời gian chờ trong queue_pending). Lưu ý: ComfyUI xử lý GPU tuần tự 1 job/lần dù gửi nhiều job song song.",
      }),
      makeCheckboxRow(
        "Thông báo trình duyệt khi hoàn tất job (khi tab nền)",
        notifCheckbox,
      ),
      el("div", { className: "anima-section-header" }, [cfBadge, clearCfBtn]),
      el("div", { className: "anima-settings-actions" }, [
        saveBtn,
        testBtn,
        openGalBtn,
        openJobsBtn,
      ]),
      statusEl,
    ],
    true,
  );
  connAccordion.querySelector(".anima-accordion-title-wrap").prepend(connDot);

  const modelAccordion = makeAccordion("Model & Hiển thị", modelBadge, [
    makeField("Active Checkpoint", ckptSelect),
    el("div", { className: "anima-section-header" }, [
      syncCkptsBtn,
      ckptSyncStatus,
    ]),
    el("div", { className: "anima-seed-row" }, [
      customCkptInput,
      addCustomCkptBtn,
    ]),
    customCkptChips,
    makeField("Group 1 Enhancer LoRAs (Auto-Remap 28/40/52L)", group1LoraModeSelect),
    loraPresetsHost,
    makeField("Artist name default (Style tags mặc định)", defaultArtistInput),
    el("div", {
      className: "anima-muted",
      text: "Dùng khi nhân vật trong cảnh chưa có Style tags riêng (vẫn ưu tiên Style tags riêng của từng nhân vật nếu có).",
    }),
    makeField(
      "Chế độ SnapRef mặc định (khi có ảnh ref)",
      defaultSnapRefModeSelect,
    ),
    makeField("Default Negative Prompt", negInput),
    makeCheckboxRow(
      "Ẩn toàn bộ ảnh Anima trong khung chat",
      globalHideCheckbox,
    ),
    el("hr", { className: "anima-divider" }),
    el("strong", { text: "Tùy chọn Trải nghiệm (UX)" }),
    makeCheckboxRow(
      "Hỏi xác nhận trước khi bấm Run AI (khi có bản nháp đang sửa)",
      confirmRunAiCb,
    ),
    makeCheckboxRow(
      "Luôn mở sẵn khung Lời nhắc Điều phối (OOC) trong Preview Modal",
      autoExpandOocCb,
    ),
    makeCheckboxRow(
      "Tự động thu nhỏ modal khi bấm Run AI để tiếp tục chat",
      autoMinimizeRunAiCb,
    ),
    makeCheckboxRow(
      "Tự động gửi tạo ảnh chạy nền ngay sau khi Run AI hoàn tất",
      autoEnqueueAfterRunAiCb,
    ),
    makeCheckboxRow(
      "Hiện nút Quick Generate (⚡) cạnh icon đũa phép trên tin nhắn",
      showQuickGenCb,
    ),
    makeCheckboxRow(
      "Tự động lưu tạm bản nháp cảnh khi đóng Preview Modal",
      autoSaveDraftsCb,
    ),
    makeCheckboxRow(
      "Hỏi xác nhận trước khi xóa ảnh (tin nhắn & ổ cứng)",
      confirmDeleteImgCb,
    ),
    makeCheckboxRow(
      "Chế độ Debug (lưu & hiển thị model LLM + raw response của từng job)",
      debugModeCb,
    ),
  ]);

  const wfAccordion = makeAccordion(
    "Multi-Workflow Manager",
    wfBadge,
    [wfToolbar, wfAddForm, wfListHost],
  );

  const llmAccordion = makeAccordion("LLM Pipeline & Guides", llmBadge, [
    el("div", { className: "anima-section-header" }, [
      el("span", { className: "anima-muted", text: "Connection Manager" }),
      refreshProfilesBtn,
    ]),
    makeField("Orchestrator Profile (Tầng 1)", orchSelect),
    makeField("Worker Profile (Tầng 3)", workerSelect),
    makeField("Context Window (số tin liền trước)", ctxWindowInput),
    makeCheckboxRow(
      "Tránh vẽ nhân vật Persona đang chat (nếu bắt buộc sẽ để faceless + đồ hợp bối cảnh)",
      avoidProtagCb,
    ),
    makeField("Tên nhân vật tránh vẽ thêm (cách nhau dấu phẩy)", excludeNamesInput),
    makeField("Lời nhắc mặc định cho Điều phối (OOC)", orchNoteInput),
    el("div", {
      className: "anima-muted",
      text: "Tự động điền sẵn vào ô Lời nhắc kèm Điều phối trong Preview Modal (chỉ gửi cho Orchestrator Tầng 1).",
    }),
    el("div", { className: "anima-section-header" }, [
      el("strong", { text: "Presets Lời nhắc Điều phối" }),
      addOrchPresetBtn,
    ]),
    orchPresetsHost,
    el("hr", { className: "anima-divider" }),
    t2iGuideCtrl.node,
    snaprefGuideCtrl.node,
    el("hr", { className: "anima-divider" }),
    el("div", { className: "anima-section-header" }, [
      el("strong", { text: "Custom Guides" }),
      addGuideBtn,
    ]),
    customGuidesHost,
  ]);

  const charAccordion = makeAccordion("Character Registry", charBadge, [
    charHost,
  ]);

  const backupAccordion = makeAccordion(
    "Backup & Restore JSON",
    el("span", { className: "anima-accordion-badge", text: "No secrets" }),
    [
      el("div", { className: "anima-muted", text: "Xuất/nhập characters, guides, defaults và workflow profiles + node_map (không bao giờ xuất CF Token)." }),
      el("div", { className: "anima-backup-row" }, [exportBackupBtn]),
      el("hr", { className: "anima-divider" }),
      makeField("Chế độ Import", importModeSelect),
      makeField("Chọn file Backup JSON", importFileInput),
      backupStatus,
    ],
  );

  // --- Setup Readiness Strip ---
  const readinessStrip = el("div", {
    className: "anima-readiness-strip",
    role: "status",
    "aria-label": "Trạng thái sẵn sàng Anima Image",
  });
  const focusAccordion = (acc) => {
    if (!acc) return;
    acc.open = true;
    acc.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  syncReadiness = () => {
    readinessStrip.textContent = "";
    const wfList = getWorkflowList();
    const loadedWfs = wfList.filter((w) => w?.exists).length;
    const validWfs = wfList.filter(
      (w) => w?.exists && w?.validation?.valid !== false,
    ).length;
    const llmCount = [
      settings.orchestrator_profile_id,
      settings.worker_profile_id,
    ].filter(Boolean).length;
    const hasGuide = Boolean(
      settings.t2i_guide_text?.trim() ||
        settings.snapref_guide_text?.trim() ||
        Object.values(settings.custom_guides || {}).some((v) =>
          String(v || "").trim(),
        ),
    );

    const items = [
      {
        label: "Plugin",
        state: pluginReady === true ? "ok" : pluginReady === false ? "err" : "warn",
        title:
          pluginReady === true
            ? "Server plugin anima-bridge hoạt động"
            : pluginReady === false
              ? "Chưa phát hiện server plugin anima-bridge"
              : "Đang kiểm tra plugin...",
        target: connAccordion,
      },
      {
        label: "ComfyUI",
        state: comfyReady === true ? "ok" : comfyReady === false ? "err" : "",
        title:
          comfyReady === true
            ? "ComfyUI Online"
            : comfyReady === false
              ? "ComfyUI Offline (bấm Test Connection)"
              : "Chưa bấm Test Connection",
        target: connAccordion,
      },
      {
        label: `WF ${validWfs}/${wfList.length}`,
        state: validWfs > 0 ? "ok" : loadedWfs > 0 ? "err" : "warn",
        title:
          validWfs > 0
            ? `${validWfs} workflow sẵn sàng`
            : "Chưa nạp hoặc chưa hợp lệ workflow JSON",
        target: wfAccordion,
      },
      {
        label: `LLM ${llmCount}/2`,
        state: llmCount === 2 ? "ok" : "warn",
        title: "Orchestrator & Worker Connection Profiles",
        target: llmAccordion,
      },
      {
        label: "Guides",
        state: hasGuide ? "ok" : "warn",
        title: hasGuide
          ? "Đã có prompt guide"
          : "Chưa nạp guide .txt cho Worker LLM",
        target: llmAccordion,
      },
    ];

    for (const item of items) {
      readinessStrip.appendChild(
        el(
          "button",
          {
            type: "button",
            className: `anima-readiness-chip${item.state ? ` is-${item.state}` : ""}`,
            title: item.title,
            onClick: () => focusAccordion(item.target),
          },
          [
            el("span", {
              className: `anima-status-dot${item.state ? ` is-${item.state}` : ""}`,
            }),
            el("span", { text: item.label }),
          ],
        ),
      );
    }
  };
  syncReadiness();

  host.appendChild(
    el(
      "div",
      { id: "anima-image-settings", className: "extension_container" },
      [
        el("div", { className: "inline-drawer" }, [
          el(
            "div",
            { className: "inline-drawer-toggle inline-drawer-header" },
            [
              el("b", { text: `Anima Image (v${EXT_VERSION})` }),
              el("div", {
                className:
                  "inline-drawer-icon fa-solid fa-circle-chevron-down down",
              }),
            ],
          ),
          el("div", { className: "inline-drawer-content anima-settings-body" }, [
            readinessStrip,
            connAccordion,
            modelAccordion,
            wfAccordion,
            llmAccordion,
            charAccordion,
            backupAccordion,
          ]),
        ]),
      ],
    ),
  );

  try {
    const res = await fetch(`${PLUGIN_BASE}/config`, {
      method: "GET",
      headers: getAuthHeaders(false),
    });
    if (res.ok) {
      const cfg = await res.json();
      pluginReady = true;
      if (cfg?.target_url) urlInput.value = cfg.target_url;
      if (cfg?.max_concurrent_jobs !== undefined) {
        maxConcurrentInput.value = String(cfg.max_concurrent_jobs);
      }
      if (
        cfg?.timeout_ms !== undefined &&
        Number.isFinite(Number(cfg.timeout_ms))
      ) {
        timeoutSecInput.value = String(
          Math.max(10, Math.round(Number(cfg.timeout_ms) / 1000)),
        );
      }
      updateCfBadge(cfg);
      syncReadiness();
    } else if (res.status === 404) {
      statusEl.className = "anima-status is-err";
      statusEl.textContent =
        "Chưa thấy /api/plugins/anima-bridge (kiểm tra plugins/ và enableServerPlugins).";
      setConnState("err", "No Plugin");
    }
  } catch {
    pluginReady = false;
    syncReadiness();
  }
  loadWorkflowsPanel(true);
}
