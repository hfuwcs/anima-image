import {
  BUILTIN_WORKFLOW_FALLBACKS,
  CHECKPOINTS,
  DEFAULT_GROUP1_LORA_PRESETS,
  DEFAULT_NEGATIVE_PROMPT,
  DEFAULT_ORCHESTRATOR_NOTE_PRESETS,
  EXT_KEY,
  PLUGIN_BASE,
  SAMPLER_PRESETS,
} from "./constants.js";
import { getWorkflowsCache } from "./state.js";

const LEGACY_GUIDE_KEYS = new Set(["t2i_guide_text", "snapref_guide_text"]);

export function getCtx() {
  return globalThis.SillyTavern?.getContext?.() || null;
}

export function getAuthHeaders(isJson = false) {
  const ctx = getCtx();
  const headers =
    typeof ctx?.getRequestHeaders === "function"
      ? { ...ctx.getRequestHeaders() }
      : {};
  if (isJson) headers["Content-Type"] = "application/json";
  else delete headers["Content-Type"];
  return headers;
}

export async function apiFetch(path, { method = "GET", json, signal } = {}) {
  const hasBody = json !== undefined;
  const res = await fetch(`${PLUGIN_BASE}${path}`, {
    method,
    headers: getAuthHeaders(hasBody),
    body: hasBody ? JSON.stringify(json) : undefined,
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    const code = data?.error_type ? `[${data.error_type}] ` : "";
    const err = new Error(`${code}${data?.error || `HTTP ${res.status}`}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function getSettings() {
  const ctx = getCtx();
  if (
    !ctx.extensionSettings[EXT_KEY] ||
    typeof ctx.extensionSettings[EXT_KEY] !== "object"
  ) {
    ctx.extensionSettings[EXT_KEY] = {};
  }
  const s = ctx.extensionSettings[EXT_KEY];
  if (typeof s.global_hide_images !== "boolean") s.global_hide_images = false;
  if (!Array.isArray(s.custom_checkpoints)) {
    s.custom_checkpoints = [];
  } else {
    s.custom_checkpoints = Array.from(
      new Set(
        s.custom_checkpoints
          .map((c) => String(c || "").trim())
          .filter(Boolean),
      ),
    );
  }
  if (typeof s.active_checkpoint !== "string" || !s.active_checkpoint.trim()) {
    s.active_checkpoint = CHECKPOINTS[0];
  } else {
    s.active_checkpoint = s.active_checkpoint.trim();
  }
  if (typeof s.default_negative_prompt !== "string")
    s.default_negative_prompt = DEFAULT_NEGATIVE_PROMPT;
  if (typeof s.default_artist_style !== "string")
    s.default_artist_style = "";
  if (
    s.default_snapref_mode !== "Character & Style" &&
    s.default_snapref_mode !== "Character"
  ) {
    s.default_snapref_mode = "Character & Style";
  }
  if (typeof s.avoid_draw_protagonist !== "boolean")
    s.avoid_draw_protagonist = true;
  if (typeof s.exclude_character_names !== "string")
    s.exclude_character_names = "";
  if (!Array.isArray(s.characters)) s.characters = [];
  if (typeof s.orchestrator_profile_id !== "string")
    s.orchestrator_profile_id = "";
  if (typeof s.worker_profile_id !== "string") s.worker_profile_id = "";
  if (
    !Number.isFinite(Number(s.context_window_messages)) ||
    Number(s.context_window_messages) < 0
  ) {
    s.context_window_messages = 4;
  }
  if (typeof s.t2i_guide_text !== "string") s.t2i_guide_text = "";
  if (typeof s.snapref_guide_text !== "string") s.snapref_guide_text = "";
  if (typeof s.orchestrator_custom_note !== "string")
    s.orchestrator_custom_note = "";
  if (!Array.isArray(s.orchestrator_note_presets)) {
    s.orchestrator_note_presets = DEFAULT_ORCHESTRATOR_NOTE_PRESETS.map((p) => ({
      ...p,
    }));
  }
  if (typeof s.confirm_run_ai !== "boolean") s.confirm_run_ai = true;
  if (typeof s.auto_expand_ooc !== "boolean") s.auto_expand_ooc = false;
  if (typeof s.auto_minimize_on_run_ai !== "boolean")
    s.auto_minimize_on_run_ai = false;
  if (typeof s.auto_save_drafts !== "boolean") s.auto_save_drafts = true;
  if (typeof s.confirm_delete_image !== "boolean")
    s.confirm_delete_image = true;
  if (typeof s.debug_mode !== "boolean") s.debug_mode = false;
  if (
    s.group1_lora_mode !== "auto" &&
    s.group1_lora_mode !== "off" &&
    s.group1_lora_mode !== "preset"
  ) {
    s.group1_lora_mode = "auto";
  }
  if (typeof s.default_group1_lora_preset_id !== "string") {
    s.default_group1_lora_preset_id = "";
  }
  if (typeof s.auto_enqueue_after_run_ai !== "boolean") {
    s.auto_enqueue_after_run_ai = false;
  }
  if (typeof s.show_quick_generate !== "boolean") {
    s.show_quick_generate = true;
  }
  if (!Array.isArray(s.group1_lora_presets)) {
    s.group1_lora_presets = DEFAULT_GROUP1_LORA_PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      loras: Object.fromEntries(
        Object.entries(p.loras).map(([k, v]) => [k, { ...v }]),
      ),
    }));
  }
  if (
    !s.custom_guides ||
    typeof s.custom_guides !== "object" ||
    Array.isArray(s.custom_guides)
  ) {
    s.custom_guides = {};
  }
  if (typeof s.enable_notifications !== "boolean")
    s.enable_notifications = false;
  if (typeof s.test_mode !== "boolean") s.test_mode = true;
  return s;
}

export function getAvailableCheckpoints(extraList = []) {
  const s = getSettings();
  const merged = [
    ...CHECKPOINTS,
    ...(Array.isArray(s.custom_checkpoints) ? s.custom_checkpoints : []),
    ...(Array.isArray(extraList) ? extraList : []),
    s.active_checkpoint,
  ];
  return Array.from(
    new Set(merged.map((c) => String(c || "").trim()).filter(Boolean)),
  );
}

export function getGuideText(guideKey) {
  if (!guideKey) return "";
  const s = getSettings();
  if (typeof s[guideKey] === "string" && s[guideKey]) return s[guideKey];
  if (typeof s.custom_guides?.[guideKey] === "string") {
    return s.custom_guides[guideKey];
  }
  return "";
}

export function setGuideText(guideKey, text) {
  if (!guideKey) return;
  const s = getSettings();
  const value = String(text ?? "");
  if (LEGACY_GUIDE_KEYS.has(guideKey)) {
    s[guideKey] = value;
  } else {
    s.custom_guides[guideKey] = value;
  }
}

export function saveSettings() {
  getCtx()?.saveSettingsDebounced?.();
}

export async function persistChat() {
  const ctx = getCtx();
  if (typeof ctx?.saveChat === "function") await ctx.saveChat();
  else if (typeof ctx?.saveChatConditional === "function")
    await ctx.saveChatConditional();
}

export function getSafeChatId() {
  const ctx = getCtx();
  if (typeof ctx?.getCurrentChatId === "function") {
    const id = ctx.getCurrentChatId();
    if (id) return String(id);
  }
  return String(ctx?.chatId || "default_chat");
}

export function slugify(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

export function isSafeImageUrl(url) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith("/user/images/")) return false;
  if (trimmed.includes("..") || trimmed.includes("\\")) return false;
  return /^\/user\/images\/[a-zA-Z0-9_./%+()\- ]+$/.test(trimmed);
}

export function isSafeRefUrl(filename) {
  return (
    typeof filename === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(filename) &&
    !filename.includes("..")
  );
}

export async function deleteImageOnServer(imageUrl) {
  if (!isSafeImageUrl(imageUrl)) {
    return { ok: false, deleted: false, status: 400, error: "Invalid image URL" };
  }
  const match = imageUrl
    .trim()
    .match(/^\/user\/images\/anima_gen\/([^/]+)\/([^/]+)$/);
  if (!match) {
    return {
      ok: false,
      deleted: false,
      status: 400,
      error: "URL does not match /user/images/anima_gen/<chat_id>/<filename>",
    };
  }
  const chatId = encodeURIComponent(decodeURIComponent(match[1]));
  const filename = encodeURIComponent(decodeURIComponent(match[2]));
  try {
    const res = await fetch(`${PLUGIN_BASE}/images/${chatId}/${filename}`, {
      method: "DELETE",
      headers: getAuthHeaders(false),
    });
    if (res.status === 404) {
      return { ok: true, deleted: false, notFound: true, status: 404 };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) {
      return {
        ok: false,
        deleted: false,
        status: res.status,
        error: data?.error || `HTTP ${res.status}`,
      };
    }
    return { ok: true, deleted: data?.deleted !== false, status: res.status };
  } catch (err) {
    return {
      ok: false,
      deleted: false,
      status: 0,
      error: err?.message || String(err),
    };
  }
}

export function getMessageStore(msg, create = false) {
  if (!msg) return null;
  if (create && (!msg.extra || typeof msg.extra !== "object")) msg.extra = {};
  const existing = msg.extra?.[EXT_KEY];
  if (!existing) {
    if (!create) return null;
    msg.extra[EXT_KEY] = { collapsed: false, items: [] };
    return msg.extra[EXT_KEY];
  }
  if (!Array.isArray(existing.items)) existing.items = [];
  return existing;
}

export function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Không đọc được file ảnh"));
    reader.readAsDataURL(file);
  });
}

export function getStCharacters() {
  const list = getCtx()?.characters;
  return Array.isArray(list) ? list : [];
}

export function getStCardByAvatar(avatar) {
  if (!avatar) return null;
  return getStCharacters().find((c) => c?.avatar === avatar) || null;
}

export function getActiveCardAvatar() {
  const rawIdx = getCtx()?.characterId;
  if (rawIdx === undefined || rawIdx === null || rawIdx === "") return null;
  const idx = Number(rawIdx);
  return Number.isInteger(idx) ? getStCharacters()[idx]?.avatar || null : null;
}

export function extractCardDefinition(card) {
  if (!card) return "";
  const desc = String(card.description ?? card.data?.description ?? "").trim();
  const pers = String(card.personality ?? card.data?.personality ?? "").trim();
  return [desc, pers].filter(Boolean).join("\n\n");
}

export function getAllRegisteredRefs() {
  const out = [];
  for (const ch of getSettings().characters || []) {
    for (const r of ch.refs || []) {
      if (!r?.filename) continue;
      out.push({
        char_id: ch.id,
        char_name: ch.name || ch.id,
        ref_id: r.ref_id || r.filename,
        filename: r.filename,
        wearing_note: r.wearing_note || "",
      });
    }
  }
  return out;
}

export function countPromptTags(text) {
  const tagBlock =
    String(text || "")
      .trim()
      .split(/\r?\n\s*\r?\n/)[0] || "";
  return tagBlock
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean).length;
}

function resolveWorkflowProfile(wfOrId) {
  if (wfOrId && typeof wfOrId === "object") return wfOrId;
  const id = String(wfOrId || "anima_t2i");
  const cached = getWorkflowsCache()?.workflows?.[id];
  if (cached) return cached;
  return (
    BUILTIN_WORKFLOW_FALLBACKS.find((w) => w.id === id) ||
    BUILTIN_WORKFLOW_FALLBACKS[0]
  );
}

export function createSceneDraft(
  index,
  snippet = "",
  wfOrId = "anima_t2i",
  overrides = {},
) {
  const settings = getSettings();
  const wf = resolveWorkflowProfile(wfOrId);
  const workflowType = wf?.id || (typeof wfOrId === "string" ? wfOrId : "anima_t2i");
  const defaults = wf?.defaults || {};
  const legacyPreset =
    workflowType === "anima_snapref_v3"
      ? SAMPLER_PRESETS[1]
      : SAMPLER_PRESETS[0];

  const extraParams = {};
  if (Array.isArray(wf?.extra_params)) {
    for (const param of wf.extra_params) {
      if (param?.key && param.default !== undefined) {
        extraParams[param.key] = param.default;
      }
    }
  }
  if (overrides?.extra_params && typeof overrides.extra_params === "object") {
    Object.assign(extraParams, overrides.extra_params);
  }

  const testMode = Boolean(settings.test_mode);
  const defaultWidth = testMode ? 512 : Number(defaults.width) || 832;
  const defaultHeight = testMode ? 320 : Number(defaults.height) || 1216;
  const basePrompt =
    wf?.prompt?.format === "natural_language"
      ? String(snippet || "").slice(0, 120)
      : `1girl, solo, test scene ${index}, ${String(snippet || "").slice(0, 60)}`;

  const draft = {
    selected: true,
    scene_index: index,
    workflow_type: workflowType,
    preset_id: defaults.preset_id || legacyPreset.id,
    sampler: defaults.sampler || legacyPreset.sampler,
    scheduler: defaults.scheduler || legacyPreset.scheduler,
    cfg: Number.isFinite(Number(defaults.cfg))
      ? Number(defaults.cfg)
      : legacyPreset.cfg,
    steps: Number.isFinite(Number(defaults.steps))
      ? Number(defaults.steps)
      : legacyPreset.steps,
    width: defaultWidth,
    height: defaultHeight,
    aspect_ratio: defaults.aspect_ratio || "2:3 (Portrait)",
    megapixels: Number.isFinite(Number(defaults.megapixels))
      ? Number(defaults.megapixels)
      : 1.0,
    multiple: Number.isFinite(Number(defaults.multiple))
      ? Number(defaults.multiple)
      : 64,
    size_mode: wf?.size_mode || "width_height",
    init_image: "",
    seed: -1,
    mode: defaults.mode || "Character & Style",
    two_characters: false,
    fidelity: Number.isFinite(Number(defaults.fidelity))
      ? Number(defaults.fidelity)
      : 0.9,
    ref_1: "",
    ref_2: "",
    positive_prompt: basePrompt,
    negative_prompt:
      settings.default_negative_prompt || DEFAULT_NEGATIVE_PROMPT,
    extra_params: extraParams,
  };

  if (overrides && typeof overrides === "object") {
    const { extra_params: _ignored, ...rest } = overrides;
    Object.assign(draft, rest);
  }
  return draft;
}
