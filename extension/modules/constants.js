export const EXT_KEY = "anima_image";
export const EXT_VERSION = "0.5.0";
export const PLUGIN_BASE = "/api/plugins/anima-bridge";
export const MAX_REF_BYTES = 10 * 1024 * 1024;

export const CHECKPOINTS = [
  "anima-aesthetic-v1.1.safetensors",
  "Anima-2.9B-preview-v1.safetensors",
  "AnimaYume_v15_base.safetensors",
  "anima-base-v1.0.safetensors",
  "Anima-Gem-2.9B-v3.safetensors",
  "Anima-Gem-2.9B-v3-int8.safetensors",
  "Anima-Gem-3.8B-v1.safetensors",
  "Anima-Gem-3.8B-v1-int8.safetensors",
];

export function getAnimaBlockCount(checkpointName) {
  const s = String(checkpointName || "");
  if (/3\.?8b/i.test(s)) return 52;
  if (/2\.?9b/i.test(s)) return 40;
  return 28;
}

export function is40BlockAnimaCheckpoint(checkpointName) {
  return getAnimaBlockCount(checkpointName) > 28;
}

export function isAestheticAnimaCheckpoint(checkpointName) {
  return String(checkpointName || "").toLowerCase().includes("anima-aesthetic");
}

export function getAnimaCheckpointGuidance(checkpointName) {
  const name = String(checkpointName || "").trim();
  if (!name) return "";
  if (Object.prototype.hasOwnProperty.call(ANIMA_CHECKPOINT_GUIDANCE, name)) {
    return ANIMA_CHECKPOINT_GUIDANCE[name];
  }
  const lower = name.toLowerCase();
  if (lower.includes("anima-aesthetic")) {
    return ANIMA_CHECKPOINT_GUIDANCE["anima-aesthetic-v1.1.safetensors"];
  }
  if (/3\.?8b/i.test(lower)) {
    return ANIMA_CHECKPOINT_GUIDANCE["Anima-Gem-3.8B-v1.safetensors"];
  }
  if (/(?:2\.?9b|anima[-_]?gem)/i.test(lower)) {
    return ANIMA_CHECKPOINT_GUIDANCE["Anima-Gem-2.9B-v3.safetensors"];
  }
  if (lower.includes("animayume")) {
    return ANIMA_CHECKPOINT_GUIDANCE["AnimaYume_v15_base.safetensors"];
  }
  if (lower.includes("anima-base") || lower.includes("anima_base")) {
    return ANIMA_CHECKPOINT_GUIDANCE["anima-base-v1.0.safetensors"];
  }
  return "";
}

export const GROUP1_LORAS = [
  {
    key: "highres_boost",
    label: "Highres / Aesthetic Boost v1.0",
    default_filename: "anima-highres-aesthetic-boost.safetensors",
    min: 0,
    max: 0.8,
    step: 0.05,
    default_strength: 0.35,
    requires_28_block: true,
    triggers: [],
  },
  {
    key: "rendering_detailer",
    label: "Rendering Detailer (surfaces)",
    default_filename: "rendering_detailer_base10-000400.safetensors",
    min: -0.75,
    max: 0.75,
    step: 0.05,
    default_strength: 0.25,
    requires_28_block: true,
    triggers: [],
  },
  {
    key: "context_detailer",
    label: "Context Detailer (scene objects)",
    default_filename: "anima_context_detailer_base10.safetensors",
    min: -0.75,
    max: 0.75,
    step: 0.05,
    default_strength: 0.2,
    requires_28_block: true,
    triggers: [],
  },
  {
    key: "masterpiece_v51",
    label: "Masterpiece v5.1 (triggers: masterpiece, very aesthetic)",
    default_filename: "anima-base-1-masterpiece-v51.safetensors",
    min: 0,
    max: 0.8,
    step: 0.05,
    default_strength: 0.45,
    requires_28_block: true,
    triggers: ["masterpiece", "very aesthetic"],
  },
  {
    key: "aesthetic_v12",
    label: "Aesthetic Improvement v1.2",
    default_filename: "anima-aesthetic-improvement-v1.2.safetensors",
    min: 0,
    max: 0.7,
    step: 0.05,
    default_strength: 0.3,
    requires_28_block: true,
    triggers: [],
  },
  {
    key: "zoda_nsfw",
    label: "Zoda NSFW Detailer v3 (rating-gated)",
    default_filename: "zoda_v3_anima.safetensors",
    min: 0,
    max: 0.85,
    step: 0.05,
    default_strength: 0.45,
    requires_28_block: true,
    triggers: [],
  },
  {
    key: "lighting_enhancer",
    label: "Lighting Atmosphere Enhancer (optional)",
    default_filename: "lighting_base10-000100.safetensors",
    min: 0,
    max: 0.7,
    step: 0.05,
    default_strength: 0.25,
    requires_28_block: true,
    triggers: [],
  },
];

export const DEFAULT_GROUP1_LORA_PRESETS = [
  {
    id: "combo_core_mp",
    name: "combo_core_mp",
    loras: {
      highres_boost: { on: true, strength: 0.4 },
      rendering_detailer: { on: true, strength: 0.35 },
      context_detailer: { on: false, strength: 0.2 },
      masterpiece_v51: { on: true, strength: 0.4 },
      aesthetic_v12: { on: false, strength: 0.3 },
      zoda_nsfw: { on: false, strength: 0.45 },
      lighting_enhancer: { on: false, strength: 0.25 },
    },
  },
  {
    id: "combo_core_imp",
    name: "combo_core_imp",
    loras: {
      highres_boost: { on: true, strength: 0.4 },
      rendering_detailer: { on: true, strength: 0.35 },
      context_detailer: { on: false, strength: 0.2 },
      masterpiece_v51: { on: false, strength: 0.45 },
      aesthetic_v12: { on: true, strength: 0.35 },
      zoda_nsfw: { on: false, strength: 0.45 },
      lighting_enhancer: { on: false, strength: 0.25 },
    },
  },
  {
    id: "combo_detail_duo",
    name: "combo_detail_duo",
    loras: {
      highres_boost: { on: true, strength: 0.4 },
      rendering_detailer: { on: true, strength: 0.35 },
      context_detailer: { on: true, strength: 0.25 },
      masterpiece_v51: { on: true, strength: 0.4 },
      aesthetic_v12: { on: false, strength: 0.3 },
      zoda_nsfw: { on: false, strength: 0.45 },
      lighting_enhancer: { on: false, strength: 0.25 },
    },
  },
  {
    id: "combo_full_light",
    name: "combo_full_light",
    loras: {
      highres_boost: { on: true, strength: 0.4 },
      rendering_detailer: { on: true, strength: 0.35 },
      context_detailer: { on: false, strength: 0.2 },
      masterpiece_v51: { on: true, strength: 0.4 },
      aesthetic_v12: { on: false, strength: 0.3 },
      zoda_nsfw: { on: false, strength: 0.45 },
      lighting_enhancer: { on: true, strength: 0.3 },
    },
  },
];

export const ANIMA_CHECKPOINT_GUIDANCE = {
  "anima-aesthetic-v1.1.safetensors":
    "Omit all score_* tags. Rich anime lighting and surface finish work natively without score tags.",
  "Anima-2.9B-preview-v1.safetensors":
    "Omit all score_* tags. Add 2-3 luster boosters (glossy skin, rim lighting, light blush, shiny skin) for alluring finish; place known character name, series early with core appearance tags.",
  "Anima-Gem-2.9B-v3.safetensors":
    "Omit all score_* tags. Add 2-3 luster boosters (glossy skin, rim lighting, light blush, shiny skin) for alluring finish; place known character name, series early with core appearance tags.",
  "Anima-Gem-2.9B-v3-int8.safetensors":
    "Omit all score_* tags. Add 2-3 luster boosters (glossy skin, rim lighting, light blush, shiny skin) for alluring finish; place known character name, series early with core appearance tags.",
  "Anima-Gem-3.8B-v1.safetensors":
    "Omit all score_* tags. Dual encoder (Qwen3-0.6B + Qwen3.5-4B) responds strongly to natural prose — make Block 4 concrete with clear spatial contact, material physics, and lighting.",
  "Anima-Gem-3.8B-v1-int8.safetensors":
    "Omit all score_* tags. Dual encoder (Qwen3-0.6B + Qwen3.5-4B) responds strongly to natural prose — make Block 4 concrete with clear spatial contact, material physics, and lighting.",
  "AnimaYume_v15_base.safetensors":
    "Specify explicit directional light tags (sunbeams, lantern, moonlight, rim lighting) to avoid flat shading; optional score_7 in POSITIVE is allowed on Base/Yume.",
  "anima-base-v1.0.safetensors":
    "Specify explicit directional light tags (sunbeams, lantern, moonlight, rim lighting) to avoid flat shading; optional score_7 in POSITIVE is allowed on Base/Yume.",
};

export const DEFAULT_NEGATIVE_PROMPT = [
  "worst quality, low quality, artist name, blurry, jpeg artifacts, chromatic aberration,",
  "bad anatomy, extra fingers, deformed hands, watermark, signature, text,",
  "3d, photorealistic, flat lighting, plain background",
].join(" ");

export const DEFAULT_ORCHESTRATOR_NOTE_PRESETS = [
  {
    id: "preset_exact_props",
    name: "Giữ đúng vật thể / phụ kiện",
    text: "[OOC: Hãy mô tả chính xác màu sắc, kiểu dáng các phụ kiện và vật thể quan trọng được nhắc tới trong tin nhắn.]",
  },
  {
    id: "preset_closeup_expression",
    name: "Cận cảnh & biểu cảm",
    text: "[OOC: Ưu tiên góc máy cận cảnh (close-up / cowboy shot), nhấn mạnh biểu cảm khuôn mặt và ánh mắt.]",
  },
  {
    id: "preset_single_scene",
    name: "Chỉ 1 cảnh chính",
    text: "[OOC: Chỉ tạo đúng 1 cảnh tập trung vào khoảnh khắc chính, không tách thành nhiều cảnh.]",
  },
];

export const SAMPLER_PRESETS = [
  {
    id: "hybrid",
    label: "HYBRID (euler_a → res_multistep | beta | CFG 4.0)",
    sampler: "hybrid",
    scheduler: "beta",
    cfg: 4.0,
    steps: 30,
  },
  {
    id: "cfgpp",
    label: "euler_ancestral_cfg_pp + beta | CFG 2.3",
    sampler: "euler_ancestral_cfg_pp",
    scheduler: "beta",
    cfg: 2.3,
    steps: 30,
  },
  {
    id: "beta57",
    label: "res_multistep + beta57 | CFG 4.5",
    sampler: "res_multistep",
    scheduler: "beta57",
    cfg: 4.5,
    steps: 30,
  },
];

export const ASPECT_PRESETS = [
  { label: "512×320 Test", width: 512, height: 320 },
  { label: "832×1216 Dọc", width: 832, height: 1216 },
  { label: "1024×1024 Vuông", width: 1024, height: 1024 },
  { label: "1216×832 Ngang", width: 1216, height: 832 },
];

export const RESOLUTION_SELECTOR_RATIOS = [
  "1:1 (Square)",
  "2:3 (Portrait)",
  "3:4 (Portrait)",
  "9:16 (Portrait)",
  "3:2 (Landscape)",
  "4:3 (Landscape)",
  "16:9 (Landscape)",
];

export const POS_RANK = { left: 0, center: 1, right: 2, background: 3 };
export const SCORE_STRIP_CKPTS = [
  "anima-aesthetic",
  "anima-2.9b",
  "29b",
  "3.8b",
  "38b",
  "anima-gem",
  "anima_gem",
];

export const BUILTIN_WORKFLOW_FALLBACKS = [
  {
    id: "anima_t2i",
    name: "Anima T2I",
    short_label: "T2I",
    model_family: "anima",
    category: "t2i",
    badge_color: "#38bdf8",
    enabled: true,
    capabilities: {
      supports_refs: false,
      max_refs: 0,
      supports_init_image: false,
      supports_negative_prompt: true,
      supports_cfg: true,
      supports_checkpoint: true,
      supports_snapref: false,
      supports_snapref_controls: false,
      requires_ai_prompt: true,
      multi_output: false,
    },
    size_mode: "width_height",
    defaults: {
      preset_id: "hybrid",
      sampler: "hybrid",
      scheduler: "beta",
      cfg: 4.0,
      steps: 30,
      test_steps: 12,
      width: 832,
      height: 1216,
      test_width: 512,
      test_height: 320,
      aspect_ratio: "2:3 (Portrait)",
      megapixels: 1.0,
      test_megapixels: 0.5,
      multiple: 64,
    },
    prompt: {
      format: "tags",
      guide_key: "t2i_guide_text",
      tag_limit: 48,
      strip_score_on: ["anima-aesthetic-v1.1", "anima-2.9b-preview-v1"],
    },
    routing: {
      auto_route: true,
      rule: "fallback",
      priority: 10,
    },
    output_nodes: [],
    extra_params: [],
  },
  {
    id: "anima_snapref_v3",
    name: "Anima SnapRef v3",
    short_label: "SnapRef",
    model_family: "anima",
    category: "ref",
    badge_color: "#a78bfa",
    enabled: true,
    capabilities: {
      supports_refs: true,
      max_refs: 2,
      supports_init_image: false,
      supports_negative_prompt: true,
      supports_cfg: true,
      supports_checkpoint: true,
      supports_snapref: true,
      supports_snapref_controls: true,
      requires_ai_prompt: true,
      multi_output: false,
    },
    size_mode: "width_height",
    defaults: {
      preset_id: "cfgpp",
      sampler: "euler_ancestral_cfg_pp",
      scheduler: "beta",
      cfg: 2.3,
      steps: 30,
      test_steps: 12,
      width: 832,
      height: 1216,
      test_width: 512,
      test_height: 320,
      aspect_ratio: "2:3 (Portrait)",
      megapixels: 1.0,
      test_megapixels: 0.5,
      multiple: 64,
      mode: "Character & Style",
      fidelity: 0.9,
    },
    prompt: {
      format: "tags",
      guide_key: "snapref_guide_text",
      tag_limit: 40,
      strip_score_on: ["anima-aesthetic-v1.1", "anima-2.9b-preview-v1"],
    },
    routing: {
      auto_route: true,
      rule: "has_ref_max_2_chars",
      priority: 20,
    },
    output_nodes: [],
    extra_params: [],
  },
];
