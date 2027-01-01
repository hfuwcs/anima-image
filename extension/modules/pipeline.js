import {
  DEFAULT_NEGATIVE_PROMPT,
  GROUP1_LORAS,
  POS_RANK,
  SAMPLER_PRESETS,
  SCORE_STRIP_CKPTS,
  getAnimaBlockCount,
  getAnimaCheckpointGuidance,
  is40BlockAnimaCheckpoint,
  isAestheticAnimaCheckpoint,
} from "./constants.js";
import {
  countPromptTags,
  extractCardDefinition,
  getCtx,
  getGuideText,
  getSettings,
  getStCardByAvatar,
} from "./context.js";
import { getWorkflowById, getWorkflowList } from "./workflows.js";

const VALID_RATINGS = new Set(["safe", "sensitive", "nsfw", "explicit"]);

function round2(n) {
  return Math.round(n * 100) / 100;
}

function clampSpecStrength(spec, value, fallback) {
  const num = Number(value);
  const v = Number.isFinite(num) ? num : fallback;
  return round2(Math.min(spec.max, Math.max(spec.min, v)));
}

export function resolveGroup1Loras({
  checkpoint = "",
  workflowType = "",
  isAnima = true,
  isSnapRef = false,
  snaprefMode = "Character & Style",
  outfitSwapMode = false,
  rating = "safe",
  characterCount = 1,
  hasCustomStyle = false,
  width = 832,
  height = 1216,
  mode = undefined,
  defaultPresetId = undefined,
  presets = undefined,
  overrides = null,
} = {}) {
  const loras = {};
  for (const spec of GROUP1_LORAS) {
    loras[spec.key] = { on: false, strength: spec.default_strength };
  }

  const effectiveCkpt = checkpoint || getSettings().active_checkpoint || "";
  if (!isAnima) {
    return {
      loras,
      blocked_40_block: false,
      warning: "",
      stack_warning: "",
      active_keys: [],
      active_triggers: [],
      detailer_active: false,
      lighting_active: false,
      effective_mode: "off",
      applied_preset_id: "",
      applied_preset_name: "",
    };
  }

  const blockCount = getAnimaBlockCount(effectiveCkpt);
  const is40Block = is40BlockAnimaCheckpoint(effectiveCkpt);
  const block40Warning = is40Block
    ? `Checkpoint mở rộng (${blockCount}L): Auto bật LoRA (tự động remap 28/40/52L trên ComfyUI).`
    : "";

  const settings = getSettings();
  const effectiveMode = mode || settings.group1_lora_mode || "auto";
  const resolvedPresetId =
    defaultPresetId !== undefined
      ? String(defaultPresetId || "")
      : String(settings.default_group1_lora_preset_id || "");
  const presetList = Array.isArray(presets)
    ? presets
    : Array.isArray(settings.group1_lora_presets)
      ? settings.group1_lora_presets
      : [];
  const defaultPreset =
    effectiveMode === "preset" && resolvedPresetId
      ? presetList.find((p) => p && p.id === resolvedPresetId && p.loras) ||
        null
      : null;

  let appliedPresetId = "";
  let appliedPresetName = "";
  const normRating = normalizeRating(rating);
  const isHighRes =
    Math.max(Number(width) || 0, Number(height) || 0) >= 1536 ||
    (Number(width) || 0) * (Number(height) || 0) >= 1500000;
  const isMultiChar = Number(characterCount) >= 2;
  const ckptLower = String(effectiveCkpt).toLowerCase();
  const isAesthetic = isAestheticAnimaCheckpoint(ckptLower);
  const isYume = ckptLower.includes("animayume");
  const isBase = !isAesthetic && !isYume && !is40Block;
  const snapMode = String(snaprefMode || "Character & Style");
  const snapActive = Boolean(isSnapRef) || workflowType === "anima_snapref_v3";
  const snapIdentityLocked = snapActive && snapMode !== "Style";

  if (!overrides && defaultPreset) {
    appliedPresetId = defaultPreset.id;
    appliedPresetName = defaultPreset.name || defaultPreset.id;
    for (const spec of GROUP1_LORAS) {
      const pSlot = defaultPreset.loras?.[spec.key];
      loras[spec.key] = {
        on: Boolean(pSlot?.on),
        strength: clampSpecStrength(
          spec,
          pSlot?.strength,
          spec.default_strength,
        ),
      };
    }
  } else if (
    effectiveMode === "auto" ||
    (effectiveMode === "preset" && !defaultPreset)
  ) {
    // 1. Highres / Aesthetic Boost v1.0
    if (snapActive) {
      loras.highres_boost = {
        on: true,
        strength:
          snapMode === "Style"
            ? isHighRes
              ? 0.45
              : 0.3
            : isHighRes
              ? 0.4
              : 0.25,
      };
    } else if (isAesthetic) {
      loras.highres_boost = { on: true, strength: isHighRes ? 0.45 : 0.3 };
    } else if (isYume) {
      loras.highres_boost = { on: true, strength: isHighRes ? 0.5 : 0.35 };
    } else {
      loras.highres_boost = { on: true, strength: isHighRes ? 0.55 : 0.4 };
    }

    // 2. Rendering Detailer (surfaces) — light with res_multistep Pass 2 & multi-char
    const detScale = isMultiChar ? 0.8 : 1;
    if (snapActive) {
      const baseDet = snapMode === "Style" || outfitSwapMode ? 0.2 : 0.15;
      loras.rendering_detailer = {
        on: true,
        strength: round2(baseDet * detScale),
      };
    } else {
      const baseDet = isBase ? 0.3 : 0.25;
      loras.rendering_detailer = {
        on: true,
        strength: round2(baseDet * detScale),
      };
    }

    // 3. Context Detailer — OFF by default (risks clutter with rich 3-layer prose + res_multistep)
    loras.context_detailer = { on: false, strength: 0.2 };

    // 4 & 5. Masterpiece v5.1 vs Aesthetic Improvement v1.2 (strictly non-stacking, OFF on Aesthetic / expanded / custom style / SnapRef)
    if (!isAesthetic && !is40Block && !hasCustomStyle && !snapActive) {
      if (isBase) {
        loras.masterpiece_v51 = { on: true, strength: 0.45 };
        loras.aesthetic_v12 = { on: false, strength: 0.3 };
      } else if (isYume) {
        loras.masterpiece_v51 = { on: false, strength: 0.45 };
        loras.aesthetic_v12 = { on: true, strength: 0.3 };
      }
    }

    // 6. Zoda NSFW Detailer v3 (strict rating gating)
    if (normRating === "nsfw") {
      loras.zoda_nsfw = {
        on: true,
        strength: snapIdentityLocked ? 0.35 : 0.45,
      };
    } else if (normRating === "explicit") {
      loras.zoda_nsfw = {
        on: true,
        strength: snapIdentityLocked ? 0.45 : 0.6,
      };
    } else {
      loras.zoda_nsfw = { on: false, strength: 0.45 };
    }

    // 7. Lighting Atmosphere Enhancer (optional — OFF by default)
    loras.lighting_enhancer = { on: false, strength: 0.25 };
  }

  // Apply manual overrides (clamped to author ranges; 40-block was already blocked above)
  if (overrides && typeof overrides === "object") {
    for (const spec of GROUP1_LORAS) {
      const ov = overrides[spec.key];
      if (!ov || typeof ov !== "object") continue;
      loras[spec.key] = {
        on: Boolean(ov.on),
        strength: clampSpecStrength(
          spec,
          ov.strength,
          loras[spec.key].strength,
        ),
      };
    }
  }

  const activeKeys = GROUP1_LORAS.filter((s) => loras[s.key]?.on).map(
    (s) => s.key,
  );
  const activeTriggers = loras.masterpiece_v51.on
    ? ["masterpiece", "very aesthetic"]
    : [];

  const warnings = [];
  if (loras.masterpiece_v51.on && loras.aesthetic_v12.on) {
    warnings.push(
      "Đang bật cùng lúc Masterpiece v5.1 và Aesthetic Improvement v1.2 (dễ gắt màu/cứng mặt).",
    );
  }
  if (loras.zoda_nsfw.on && normRating === "safe") {
    warnings.push(
      "Zoda NSFW v3 đang bật trên cảnh rating=safe (dễ lệch biểu cảm/bố cục).",
    );
  }
  if (loras.lighting_enhancer.on && loras.lighting_enhancer.strength > 0.5) {
    warnings.push("Lighting Enhancer > 0.5 có thể làm mềm nét và mờ hậu cảnh.");
  }

  return {
    loras,
    block_count: blockCount,
    is_40_block: is40Block,
    blocked_40_block: false,
    warning: block40Warning,
    stack_warning: warnings.join(" · "),
    active_keys: activeKeys,
    active_triggers: activeTriggers,
    detailer_active: Boolean(
      loras.rendering_detailer.on || loras.context_detailer.on,
    ),
    lighting_active: Boolean(loras.lighting_enhancer.on),
    effective_mode:
      !overrides && defaultPreset
        ? "preset"
        : effectiveMode === "preset" && !defaultPreset
          ? "auto"
          : effectiveMode,
    applied_preset_id: appliedPresetId,
    applied_preset_name: appliedPresetName,
  };
}
const NEGATIVE_PLACEHOLDERS = new Set([
  "none",
  "(none)",
  "n/a",
  "na",
  "-",
  "—",
  "null",
  "nothing",
  "empty",
]);

function normalizeRating(rawRating) {
  const clean = String(rawRating || "")
    .trim()
    .toLowerCase();
  return VALID_RATINGS.has(clean) ? clean : "safe";
}

function normalizePlainTag(tag) {
  return String(tag || "")
    .replace(/^\(+/, "")
    .replace(/(?::[\d.]+)?\)+$/, "")
    .trim()
    .toLowerCase();
}

function splitTopLevelTags(text) {
  const out = [];
  let buf = "";
  let depth = 0;
  let escaped = false;
  for (const ch of String(text || "")) {
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      buf += ch;
      escaped = true;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      buf += ch;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      buf += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      const t = buf.trim();
      if (t) out.push(t);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

function extractArtistHandles(styleStrings) {
  const handles = new Set();
  for (const s of styleStrings) {
    for (const m of String(s || "").matchAll(/@([a-zA-Z0-9_.-]+)/g)) {
      handles.add(m[1].toLowerCase());
    }
  }
  return handles;
}

export function isAnimaWorkflow(wf, workflowType) {
  const resolvedWf = wf || getWorkflowById(workflowType);
  if (resolvedWf?.prompt?.format === "natural_language") return false;
  if (resolvedWf?.model_family) {
    return resolvedWf.model_family === "anima";
  }
  const id = String(workflowType || resolvedWf?.id || "");
  return id === "anima_t2i" || id === "anima_snapref_v3";
}

export function getConnectionProfiles() {
  const profiles = getCtx()?.extensionSettings?.connectionManager?.profiles;
  return Array.isArray(profiles) ? profiles : [];
}

function describeProfile(profileId) {
  const p = getConnectionProfiles().find((x) => x.id === profileId);
  if (!p) {
    return {
      profile_id: String(profileId || ""),
      profile_name: "",
      api: "",
      model: "",
    };
  }
  return {
    profile_id: String(p.id || ""),
    profile_name: String(p.name || p.id || ""),
    api: String(p.api || ""),
    model: String(p.model || p.custom_model || ""),
  };
}

export function extractJsonObject(rawText) {
  const cleaned = String(rawText || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error(
      "Không trích xuất được JSON hợp lệ từ phản hồi Orchestrator.",
    );
  }
}

export function validateOrchestratorOutput(obj, registry) {
  const errors = [];
  if (
    !obj ||
    typeof obj !== "object" ||
    !Array.isArray(obj.scenes) ||
    obj.scenes.length === 0
  ) {
    return {
      ok: false,
      errors: ['"scenes" phải là mảng có ít nhất 1 phần tử.'],
    };
  }
  const charMap = new Map((registry || []).map((c) => [c.id, c]));

  obj.scenes.forEach((sc, si) => {
    if (!sc || typeof sc !== "object") {
      errors.push(`scenes[${si}] không phải object.`);
      return;
    }
    if (!Array.isArray(sc.characters)) {
      errors.push(`scenes[${si}].characters phải là mảng.`);
      return;
    }
    sc.characters.forEach((c, ci) => {
      if (!c || typeof c !== "object") {
        errors.push(`scenes[${si}].characters[${ci}] không phải object.`);
        return;
      }
      if (c.character_id !== null && c.character_id !== undefined) {
        const rec = charMap.get(c.character_id);
        if (!rec) {
          errors.push(
            `scenes[${si}].characters[${ci}].character_id "${c.character_id}" không tồn tại trong Registry.`,
          );
        } else if (
          c.matched_ref_id !== null &&
          c.matched_ref_id !== undefined
        ) {
          const hasRef = (rec.refs || []).some(
            (r) => r.ref_id === c.matched_ref_id,
          );
          if (!hasRef) {
            errors.push(
              `scenes[${si}].characters[${ci}].matched_ref_id "${c.matched_ref_id}" không thuộc nhân vật "${rec.id}".`,
            );
          }
        }
      } else if (c.matched_ref_id !== null && c.matched_ref_id !== undefined) {
        errors.push(
          `scenes[${si}].characters[${ci}] có matched_ref_id nhưng character_id là null.`,
        );
      }
    });
  });

  return { ok: errors.length === 0, errors };
}

function selectAutoRouteWorkflow(hasRefMax2Chars) {
  const candidates = getWorkflowList()
    .filter((w) => w && w.enabled !== false && w.routing?.auto_route !== false)
    .sort(
      (a, b) =>
        (Number(b.routing?.priority) || 0) - (Number(a.routing?.priority) || 0),
    );

  for (const wf of candidates) {
    const rule = wf.routing?.rule || wf.routing?.condition || "fallback";
    if (rule === "has_ref_max_2_chars" && hasRefMax2Chars) {
      return wf;
    }
  }
  for (const wf of candidates) {
    const rule = wf.routing?.rule || wf.routing?.condition || "fallback";
    if (rule === "fallback") {
      return wf;
    }
  }
  return (
    candidates.find((w) => !w.capabilities?.supports_refs) ||
    getWorkflowById("anima_t2i")
  );
}

export function resolveSceneStyleTags(resolved, defaultArtistStyle = "") {
  const perChar = Array.from(
    new Set(
      (resolved || [])
        .map((x) => String(x.rec?.style_tags || "").trim())
        .filter(Boolean),
    ),
  );
  if (perChar.length > 0) return perChar;
  const fallback = String(defaultArtistStyle ?? "").trim();
  return fallback ? [fallback] : [];
}

export function routeScene(scene, registry, options = {}) {
  const settings = getSettings();
  const configuredMode =
    settings.default_snapref_mode === "Character"
      ? "Character"
      : "Character & Style";
  const mode = options.modeOverride || configuredMode;
  const charMap = new Map((registry || []).map((c) => [c.id, c]));

  const resolved = (scene.characters || []).map((c) => {
    const rec = c.character_id ? charMap.get(c.character_id) || null : null;
    const ref =
      rec && c.matched_ref_id
        ? (rec.refs || []).find((r) => r.ref_id === c.matched_ref_id) || null
        : null;
    return { raw: c, rec, ref };
  });

  const withRef = resolved.filter((x) => x.ref !== null);
  const hasRefMax2Chars =
    scene.use_ref_recommended !== false &&
    withRef.length > 0 &&
    resolved.length <= 2;

  const chosenWf = options.workflowIdOverride
    ? getWorkflowById(options.workflowIdOverride) ||
      selectAutoRouteWorkflow(hasRefMax2Chars)
    : selectAutoRouteWorkflow(hasRefMax2Chars);
  const wfId =
    chosenWf?.id ||
    options.workflowIdOverride ||
    (hasRefMax2Chars ? "anima_snapref_v3" : "anima_t2i");
  const isAnima = isAnimaWorkflow(chosenWf, wfId);
  const supportsSnapRef = Boolean(
    chosenWf?.capabilities?.supports_snapref ||
    chosenWf?.capabilities?.supports_snapref_controls ||
    wfId === "anima_snapref_v3",
  );
  const isRefRoute =
    Boolean(chosenWf?.capabilities?.supports_refs) &&
    (hasRefMax2Chars || Boolean(options.forceRefRoute));
  const wfDefaults = chosenWf?.defaults || {};

  const baseEnv = {
    action_and_pose: String(scene.action_and_pose || ""),
    environment_3_layers: scene.environment_3_layers || {
      foreground: "",
      midground: "",
      background: "",
    },
    lighting_and_mood: String(scene.lighting_and_mood || ""),
    camera_framing: String(scene.camera_framing || ""),
    rating: normalizeRating(scene.rating),
  };
  const characterIds = Array.from(
    new Set(resolved.filter((x) => x.rec).map((x) => x.rec.id)),
  );

  if (!isRefRoute) {
    const preset = SAMPLER_PRESETS[0];
    const pinnedStyleTags = isAnima
      ? resolveSceneStyleTags(resolved, settings.default_artist_style)
      : [];
    const testMode = Boolean(settings.test_mode);
    const estWidth = testMode
      ? Number(wfDefaults.test_width) || 512
      : Number(wfDefaults.width) || 832;
    const estHeight = testMode
      ? Number(wfDefaults.test_height) || 320
      : Number(wfDefaults.height) || 1216;
    const group1Meta = resolveGroup1Loras({
      checkpoint: settings.active_checkpoint,
      workflowType: wfId,
      isAnima,
      isSnapRef: false,
      rating: baseEnv.rating,
      characterCount: resolved.length,
      hasCustomStyle: pinnedStyleTags.length > 0,
      width: estWidth,
      height: estHeight,
      overrides: options.group1Overrides || null,
    });
    return {
      scene_index: scene.scene_index || 1,
      workflow_type: wfId,
      guide_key: chosenWf?.prompt?.guide_key || "t2i_guide_text",
      preset_id: wfDefaults.preset_id || preset.id,
      sampler: wfDefaults.sampler || preset.sampler,
      scheduler: wfDefaults.scheduler || preset.scheduler,
      cfg: Number.isFinite(Number(wfDefaults.cfg))
        ? Number(wfDefaults.cfg)
        : preset.cfg,
      steps: Number.isFinite(Number(wfDefaults.steps))
        ? Number(wfDefaults.steps)
        : preset.steps,
      rating: baseEnv.rating,
      character_count: resolved.length,
      snapref_params: null,
      group1_loras: group1Meta.loras,
      group1_meta: group1Meta,
      refs: [],
      character_ids: characterIds,
      pinned_style_tags: pinnedStyleTags,
      worker_payload: {
        workflow: wfId,
        ...(isAnima ? { has_custom_style: pinnedStyleTags.length > 0 } : {}),
        characters: resolved.map((x) => ({
          display_name: x.raw.display_name || x.rec?.name || "character",
          position_hint: x.raw.position_hint || "center",
          identity_tags: x.rec?.identity_tags || "",
          current_outfit_description: x.raw.current_outfit_description || "",
        })),
        ...baseEnv,
      },
    };
  }

  const preset = SAMPLER_PRESETS[1];
  const isStyleOnly = supportsSnapRef && mode === "Style";
  const keepStyleInSnapRef = supportsSnapRef && mode === "Character";
  const sortedWithRef = [...withRef].sort(
    (a, b) =>
      (POS_RANK[a.raw.position_hint] ?? 1) -
      (POS_RANK[b.raw.position_hint] ?? 1),
  );
  const adapterTwoChars =
    supportsSnapRef &&
    !isStyleOnly &&
    mode !== "Mix" &&
    sortedWithRef.length >= 2;
  const allRefsMatchOutfit = isStyleOnly
    ? true
    : sortedWithRef.every((x) => Boolean(x.raw.outfit_matches_ref));
  const fidelity = isStyleOnly ? 0.9 : allRefsMatchOutfit ? 0.9 : 0.65;
  const maxRefs = Number(chosenWf?.capabilities?.max_refs) || 2;
  const refs = sortedWithRef.slice(0, maxRefs).map((x) => x.ref.filename);

  const pinnedStyleTags =
    isAnima && keepStyleInSnapRef
      ? resolveSceneStyleTags(resolved, settings.default_artist_style)
      : [];

  const payloadChars = resolved.map((x) => {
    if (isStyleOnly) {
      return {
        display_name: x.raw.display_name || x.rec?.name || "character",
        position_hint: x.raw.position_hint || "center",
        has_ref: false,
        ref_slot: null,
        identity_tags: x.rec?.identity_tags || "",
        current_outfit_description: x.raw.current_outfit_description || "",
      };
    }
    const hasRef = x.ref !== null;
    const outfitMatches = hasRef && Boolean(x.raw.outfit_matches_ref);
    const refSlot = hasRef ? sortedWithRef.indexOf(x) + 1 : null;
    const entry = {
      display_name: x.raw.display_name || x.rec?.name || "character",
      position_hint: x.raw.position_hint || "center",
      has_ref: hasRef,
      ref_slot: refSlot,
    };
    if (!hasRef) {
      entry.identity_tags = x.rec?.identity_tags || "";
      entry.current_outfit_description = x.raw.current_outfit_description || "";
    } else if (!outfitMatches) {
      entry.outfit_swap_mode = true;
      entry.current_outfit_description = x.raw.current_outfit_description || "";
    }
    return entry;
  });

  const testMode = Boolean(settings.test_mode);
  const estWidth = testMode
    ? Number(wfDefaults.test_width) || 512
    : Number(wfDefaults.width) || 832;
  const estHeight = testMode
    ? Number(wfDefaults.test_height) || 320
    : Number(wfDefaults.height) || 1216;
  const outfitSwapMode = isStyleOnly ? false : !allRefsMatchOutfit;
  const group1Meta = resolveGroup1Loras({
    checkpoint: settings.active_checkpoint,
    workflowType: wfId,
    isAnima,
    isSnapRef: supportsSnapRef,
    snaprefMode: mode,
    outfitSwapMode,
    rating: baseEnv.rating,
    characterCount: resolved.length,
    hasCustomStyle: pinnedStyleTags.length > 0,
    width: estWidth,
    height: estHeight,
    overrides: options.group1Overrides || null,
  });

  return {
    scene_index: scene.scene_index || 1,
    workflow_type: wfId,
    guide_key: chosenWf?.prompt?.guide_key || "snapref_guide_text",
    preset_id: wfDefaults.preset_id || preset.id,
    sampler: wfDefaults.sampler || preset.sampler,
    scheduler: wfDefaults.scheduler || preset.scheduler,
    cfg: Number.isFinite(Number(wfDefaults.cfg))
      ? Number(wfDefaults.cfg)
      : preset.cfg,
    steps: Number.isFinite(Number(wfDefaults.steps))
      ? Number(wfDefaults.steps)
      : preset.steps,
    rating: baseEnv.rating,
    character_count: resolved.length,
    snapref_params: supportsSnapRef
      ? { mode, two_characters: adapterTwoChars, fidelity }
      : null,
    group1_loras: group1Meta.loras,
    group1_meta: group1Meta,
    refs,
    character_ids: characterIds,
    pinned_style_tags: pinnedStyleTags,
    worker_payload: {
      workflow: wfId,
      ...(supportsSnapRef
        ? {
            snapref_mode: mode,
            two_characters: adapterTwoChars,
            outfit_swap_mode: outfitSwapMode,
          }
        : {}),
      ...(isAnima ? { has_custom_style: pinnedStyleTags.length > 0 } : {}),
      characters: payloadChars,
      ...baseEnv,
    },
  };
}

export function stripScoreTags(prompt, checkpoint, stripPatterns = null) {
  const raw = String(prompt || "").trim();
  const lower = String(checkpoint || "").toLowerCase();
  const patterns = Array.isArray(stripPatterns)
    ? stripPatterns
    : SCORE_STRIP_CKPTS;
  if (
    !raw ||
    patterns.length === 0 ||
    !patterns.some((k) => lower.includes(String(k).toLowerCase()))
  ) {
    return { text: raw, removed: [] };
  }
  const paragraphs = raw.split(/\r?\n\s*\r?\n/);
  const tagBlock = paragraphs[0] || "";
  const restParagraphs = paragraphs.slice(1);
  const removed = [];
  const kept = splitTopLevelTags(tagBlock).filter((tag) => {
    if (!tag) return false;
    if (/^\(?score_[a-z0-9_]+(?::[\d.]+)?\)?$/i.test(tag)) {
      removed.push(tag);
      return false;
    }
    return true;
  });
  if (removed.length === 0) {
    return { text: raw, removed: [] };
  }
  const mergedFirst = kept.join(", ");
  const text = [mergedFirst, ...restParagraphs]
    .filter((p) => p !== "")
    .join("\n\n");
  return { text, removed };
}

export function stripCodeFences(s) {
  return String(s || "")
    .replace(/^\s*`{3,}[a-z0-9_-]*\s*/i, "")
    .replace(/\s*`{3,}\s*$/i, "")
    .replace(/^\s*`{3,}[a-z0-9_-]*\s*$/gm, "")
    .trim();
}

export function parseWorkerOutput(rawText, activeCheckpoint, workflowType) {
  const wf = getWorkflowById(workflowType);
  const isAnima = isAnimaWorkflow(wf, workflowType);
  const promptFormat = wf?.prompt?.format || (isAnima ? "tags" : "danbooru");
  const isNatural = promptFormat === "natural_language";
  const cleaned = String(rawText || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const m = cleaned.match(
    /(?:\*\*)?POSITIVE:(?:\*\*)?\s*([\s\S]*?)(?:\r?\n\s*(?:---\s*\r?\n\s*)?(?:\*\*)?NEGATIVE:(?:\*\*)?\s*([\s\S]*))?$/i,
  );

  let rawPos = "";
  let rawNegText = "";
  if (m && m[1]?.trim()) {
    rawPos = stripCodeFences(m[1]);
    rawNegText = stripCodeFences(m[2] || "");
  } else if (isNatural) {
    rawPos = stripCodeFences(cleaned);
  } else {
    return {
      ok: false,
      error: "Không tìm thấy khối POSITIVE: trong phản hồi Worker.",
    };
  }

  if (!rawPos) {
    return {
      ok: false,
      error: "Khối POSITIVE: rỗng sau khi loại bỏ code fence.",
    };
  }

  const rawNeg =
    wf?.capabilities?.supports_negative_prompt === false
      ? ""
      : rawNegText ||
        getSettings().default_negative_prompt ||
        DEFAULT_NEGATIVE_PROMPT;

  const stripPatterns = Array.isArray(wf?.prompt?.strip_score_on)
    ? wf.prompt.strip_score_on
    : isAnima
      ? SCORE_STRIP_CKPTS
      : [];

  const shouldSkipScoreStrip = isNatural || stripPatterns.length === 0;

  const posStripped = shouldSkipScoreStrip
    ? { text: rawPos, removed: [] }
    : stripScoreTags(rawPos, activeCheckpoint, stripPatterns);
  const negStripped =
    shouldSkipScoreStrip || !rawNeg
      ? { text: rawNeg, removed: [] }
      : stripScoreTags(rawNeg, activeCheckpoint, stripPatterns);
  const removed = [...posStripped.removed, ...negStripped.removed];

  const defaultLimit = workflowType === "anima_snapref_v3" ? 40 : 48;
  const configuredLimit = wf?.prompt?.tag_limit;
  let tagLimit = null;
  if (!isNatural) {
    if (configuredLimit === null || configuredLimit === undefined) {
      tagLimit = isAnima ? defaultLimit : null;
    } else {
      const n = Number(configuredLimit);
      tagLimit = Number.isFinite(n) && n > 0 ? n : null;
    }
  }
  const tagCount = isNatural ? 0 : countPromptTags(posStripped.text);
  const overLimit = tagLimit !== null ? tagCount > tagLimit : false;

  return {
    ok: true,
    positive: posStripped.text,
    negative: negStripped.text,
    raw_negative: rawNegText,
    stripped_score_tags: removed,
    tag_count: tagCount,
    tag_limit: tagLimit,
    over_limit: overLimit,
  };
}

function extractLlmText(res) {
  if (typeof res === "string") return res;
  if (typeof res?.content === "string") return res.content;
  const alt = res?.choices?.[0]?.message?.content;
  if (typeof alt === "string") return alt;
  return "";
}

export async function callProfileLLM(
  profileId,
  messages,
  signal,
  maxTokens = undefined,
) {
  const ctx = getCtx();
  const svc = ctx?.ConnectionManagerRequestService;
  if (!svc?.sendRequest) {
    throw new Error(
      "Không tìm thấy ConnectionManagerRequestService (kiểm tra ST Connection Manager extension đã bật chưa).",
    );
  }
  if (!profileId) {
    throw new Error(
      "Chưa chọn Connection Profile trong Settings → Anima Image.",
    );
  }
  const profile = getConnectionProfiles().find((p) => p.id === profileId);
  if (!profile) {
    throw new Error(`Không tìm thấy Connection Profile ID "${profileId}".`);
  }
  if (!profile.api) {
    throw new Error(
      `Profile "${profile.name || profileId}" chưa cấu hình API (mở Connection Manager kiểm tra lại).`,
    );
  }

  const res = await svc.sendRequest(profileId, messages, maxTokens, {
    stream: false,
    signal,
    extractData: true,
    includePreset: true,
    includeInstruct: false,
  });
  const text = extractLlmText(res).trim();
  if (!text) {
    const hasReasoning = Boolean(
      res?.reasoning || res?.choices?.[0]?.message?.reasoning,
    );
    const reason = hasReasoning
      ? "Model đã dùng hết max_tokens cho reasoning."
      : "Model trả về phản hồi rỗng.";
    throw new Error(`LLM profile "${profile.name || profileId}": ${reason}`);
  }
  return text;
}

function getExcludedCharacterNames(settings, ctx) {
  const names = [];
  const seen = new Set();
  const addName = (raw) => {
    const clean = String(raw || "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    names.push(clean);
  };

  if (settings.avoid_draw_protagonist !== false) {
    const persona = String(ctx?.name1 || "").trim();
    if (persona) {
      const pLower = persona.toLowerCase();
      const matchesRegistry = (settings.characters || []).some((ch) => {
        if (
          String(ch?.name || "")
            .trim()
            .toLowerCase() === pLower
        )
          return true;
        return Array.isArray(ch?.aliases)
          ? ch.aliases.some(
              (a) =>
                String(a || "")
                  .trim()
                  .toLowerCase() === pLower,
            )
          : false;
      });
      if (!matchesRegistry) addName(persona);
    }
  }

  for (const part of String(settings.exclude_character_names || "").split(
    ",",
  )) {
    addName(part);
  }
  return names;
}

export function buildOrchestratorMessages(mesId, options = {}) {
  const ctx = getCtx();
  const settings = getSettings();
  const targetMsg = ctx?.chat?.[mesId];
  if (!targetMsg) throw new Error(`Không tìm thấy tin nhắn #${mesId}.`);

  const rawNote =
    options?.orchestratorNote !== undefined
      ? options.orchestratorNote
      : settings.orchestrator_custom_note;
  const directorNote = String(rawNote || "").trim();

  const winSize = Math.max(0, Number(settings.context_window_messages) || 0);
  const recent = [];
  for (let i = mesId - 1; i >= 0 && recent.length < winSize; i--) {
    const m = ctx.chat[i];
    if (!m || m.is_system) continue;
    const speaker = m.is_user ? ctx.name1 || "User" : m.name || "Character";
    recent.unshift(`[${speaker}]: ${String(m.mes || "").trim()}`);
  }

  const characterIndex = (settings.characters || []).map((ch) => {
    const defText =
      String(ch.character_definition || "").trim() ||
      extractCardDefinition(getStCardByAvatar(ch.st_avatar));
    return {
      id: ch.id,
      name: ch.name,
      aliases: Array.isArray(ch.aliases) ? ch.aliases : [],
      character_definition: defText,
      refs: (ch.refs || []).map((r) => ({
        ref_id: r.ref_id,
        wearing_note: r.wearing_note || "",
      })),
    };
  });

  const excludedNames = getExcludedCharacterNames(settings, ctx);

  const systemPrompt = [
    "You are a visual scene director for anime illustration generation.",
    "Analyze ONLY the target message (using recent messages solely for context and outfit changes).",
    "Rules:",
    "1. Split into multiple scenes only when there are distinct moments, locations, or focal compositions.",
    "2. Never invent hardcoded default outfits. Derive current_outfit_description dynamically from character_definition and recent context. Describe static clothing state/fit ONLY in current_outfit_description (no poses, limb positions, or actions).",
    '3. Only set character_id to an exact "id" from character_index, or null for unlisted/side characters.',
    '4. Only set matched_ref_id to an exact "ref_id" belonging to that character, or null if none fit.',
    "5. Set outfit_matches_ref=true ONLY if current_outfit_description matches that ref's wearing_note; otherwise false.",
    '6. Use position_hint ("left"|"center"|"right"|"background") so 2-character scenes have clear left/right staging.',
    "7. CAMERA-FIRST VISIBILITY CULLING: Decide camera_framing first, then describe ONLY body parts, garment details, and environment elements physically visible inside that frame.",
    "   - If the key action spans from face/shoulders down to legs/feet, choose cowboy shot or full body — NEVER close-up.",
    "   - For tight close-ups, keep environment_3_layers.background minimal (e.g., blurred surface, bokeh, ambient shadow/color tone) instead of forcing distant architecture, furniture, or floors into view.",
    "8. SINGLE VISUAL FREEZE-FRAME & CONSISTENCY: In action_and_pose, describe ONE frozen visual instant using concrete sight-only details (omit smells, sounds, internal feelings, and multi-step motion sequences). Ensure zero contradictions across all fields (e.g., consistent left/right limbs and worn vs. removed garments).",
    "9. Output STRICT JSON ONLY matching the schema below (no prose outside JSON).",
    ...(excludedNames.length > 0
      ? [
          `10. EXCLUDED / OFF-SCREEN CHARACTERS (${excludedNames.map((n) => `"${n}"`).join(", ")}):`,
          "   - DEFAULT: Do NOT include these character(s) in `characters`, and do NOT mention them by name in `action_and_pose`, `environment_3_layers`, or `camera_framing`. Reframe as a solo/other-character shot, `looking at viewer`, or off-screen first-person POV.",
          "   - EXCEPTION (ONLY when strictly unavoidable for physical contact that would break the scene if omitted — e.g., gripping a sleeve, leg brushing a shin, embracing, holding hands): include them with minimal presence (`character_id: null`, `matched_ref_id: null`, `outfit_matches_ref: false`), explicitly mark `current_outfit_description` as `faceless` (head out of frame / seen from behind / cropped torso-arm-leg only, NO face, hair, or eye details) wearing plain context-appropriate clothing matching the scene's exact setting, era, and role. Keep `camera_framing` firmly focused on the other character(s).",
        ]
      : []),
    ...(directorNote
      ? [
          `${excludedNames.length > 0 ? 11 : 10}. user_director_note contains an OOC / visual instruction from the user meant ONLY for you as Scene Director. Prioritize and faithfully reflect every detail it requests (props, colors, outfits, poses, framing, character focus) inside the appropriate schema fields (action_and_pose, current_outfit_description, environment_3_layers, lighting_and_mood, camera_framing), while still outputting STRICT JSON ONLY.`,
        ]
      : []),
    "Schema:",
    JSON.stringify({
      scenes: [
        {
          scene_index: 1,
          characters: [
            {
              character_id: "string | null",
              display_name: "string",
              position_hint: "left | center | right | background",
              current_outfit_description: "string",
              matched_ref_id: "string | null",
              outfit_matches_ref: true,
            },
          ],
          use_ref_recommended: true,
          action_and_pose: "string",
          environment_3_layers: {
            foreground: "string",
            midground: "string",
            background: "string",
          },
          lighting_and_mood: "string",
          camera_framing: "string",
          rating: "safe | sensitive | nsfw | explicit",
        },
      ],
    }),
  ].join("\n");

  const targetSpeaker = targetMsg.is_user
    ? ctx.name1 || "User"
    : targetMsg.name || "Character";
  const userPayload = {
    character_index: characterIndex,
    ...(excludedNames.length > 0 ? { excluded_characters: excludedNames } : {}),
    recent_context: recent,
    target_message: `[${targetSpeaker}]: ${String(targetMsg.mes || "").trim()}`,
    ...(directorNote ? { user_director_note: directorNote } : {}),
  };

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: JSON.stringify(userPayload, null, 2) },
  ];
}

export async function runOrchestrator(mesId, signal, options = {}) {
  const settings = getSettings();
  const profileId = settings.orchestrator_profile_id;
  const registry = settings.characters || [];
  const baseMessages = buildOrchestratorMessages(mesId, options);
  const t0 = Date.now();
  const profile = describeProfile(profileId);

  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages =
      attempt === 0
        ? baseMessages
        : [
            ...baseMessages,
            {
              role: "user",
              content: `Your previous response failed JSON/schema validation:\n${lastError}\nReturn ONLY corrected strict JSON matching the schema.`,
            },
          ];
    const raw = await callProfileLLM(profileId, messages, signal);
    try {
      const parsed = extractJsonObject(raw);
      const validation = validateOrchestratorOutput(parsed, registry);
      if (validation.ok) {
        return {
          parsed,
          raw,
          attempts: attempt + 1,
          profile,
          duration_ms: Date.now() - t0,
        };
      }
      lastError = validation.errors.join("; ");
    } catch (err) {
      lastError = err.message || String(err);
    }
  }
  throw new Error(`Orchestrator lỗi JSON/schema sau 2 lần thử: ${lastError}`);
}

export function applyPinnedStyleTags(positive, pinnedStyleTags) {
  const styles = Array.isArray(pinnedStyleTags)
    ? pinnedStyleTags.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const raw = String(positive || "").trim();
  if (styles.length === 0) return { text: raw, removed: [] };

  const handles = extractArtistHandles(styles);
  const removed = [];
  const paragraphs = raw.split(/\r?\n\s*\r?\n/);
  const tagBlock = paragraphs[0] || "";
  const restParagraphs = paragraphs.slice(1);

  const keptTags = splitTopLevelTags(tagBlock).filter((tag) => {
    const plain = normalizePlainTag(tag);
    // Strip masterpiece when custom style_tags are supplied
    if (plain === "masterpiece") {
      removed.push(tag);
      return false;
    }
    // Strip any @artist tags duplicated/mangled by the Worker LLM
    const artistMatch = tag.match(/@([a-zA-Z0-9_.-]+)/);
    if (artistMatch && handles.has(artistMatch[1].toLowerCase())) {
      removed.push(tag);
      return false;
    }
    return true;
  });

  const mergedFirst = [...styles, ...keptTags].join(", ");
  const finalText = [mergedFirst, ...restParagraphs]
    .filter((p) => p !== "")
    .join("\n\n");
  return { text: finalText, removed };
}

export function assembleAnimaPrompts({
  positive = "",
  negative = "",
  rating = "safe",
  pinnedStyleTags = [],
  characterCount = 1,
  activeCheckpoint = "",
  stripPatterns = SCORE_STRIP_CKPTS,
  baseNegative = undefined,
  supportsNegative = true,
  group1Loras = null,
} = {}) {
  const styles = Array.isArray(pinnedStyleTags)
    ? pinnedStyleTags.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const hasCustomStyle = styles.length > 0;
  const normRating = normalizeRating(rating);
  const lowerCkpt = String(activeCheckpoint || "").toLowerCase();
  const isAestheticCkpt = isAestheticAnimaCheckpoint(lowerCkpt);
  const masterpieceLoraOn = Boolean(group1Loras?.masterpiece_v51?.on);
  const patterns = Array.isArray(stripPatterns)
    ? stripPatterns
    : SCORE_STRIP_CKPTS;
  const shouldStripScore =
    patterns.length > 0 &&
    patterns.some((k) => lowerCkpt.includes(String(k).toLowerCase()));

  const pinnedExactSet = new Set(styles.map((s) => s.toLowerCase()));
  const pinnedAtomSet = new Set(
    styles.flatMap((s) => splitTopLevelTags(s).map((t) => t.toLowerCase())),
  );

  const strippedScoreTags = [];
  const strippedStyleConflicts = [];

  // 1. POSITIVE — process paragraph 0 only; preserve \n\n and Block 4 prose verbatim
  const rawPos = String(positive || "").trim();
  const paragraphs = rawPos ? rawPos.split(/\r?\n\s*\r?\n/) : [""];
  const tagBlock = paragraphs[0] || "";
  const restParagraphs = paragraphs.slice(1);

  const keptPosTags = splitTopLevelTags(tagBlock).filter((tag) => {
    const trimmed = tag.trim();
    if (!trimmed) return false;
    if (
      shouldStripScore &&
      /^\(?score_[a-z0-9_]+(?::[\d.]+)?\)?$/i.test(trimmed)
    ) {
      strippedScoreTags.push(trimmed);
      return false;
    }
    const lower = trimmed.toLowerCase();
    const plain = normalizePlainTag(trimmed);
    if (
      plain === "masterpiece" ||
      plain === "best quality" ||
      plain === "very aesthetic" ||
      VALID_RATINGS.has(plain)
    ) {
      return false;
    }
    if (hasCustomStyle) {
      if (pinnedExactSet.has(lower) || pinnedAtomSet.has(lower)) {
        return false;
      }
      if (/@[a-zA-Z0-9_.-]+/.test(trimmed)) {
        strippedStyleConflicts.push(trimmed);
        return false;
      }
    }
    return true;
  });

  const prefix = hasCustomStyle
    ? [
        ...styles,
        "best quality",
        ...(masterpieceLoraOn ? ["very aesthetic"] : []),
        normRating,
      ]
    : masterpieceLoraOn
      ? ["masterpiece", "best quality", "very aesthetic", normRating]
      : isAestheticCkpt
        ? ["best quality", normRating]
        : ["masterpiece", "best quality", normRating];
  const mergedFirst = [...prefix, ...keptPosTags].join(", ");
  const finalPositive = [mergedFirst, ...restParagraphs]
    .filter((p) => p !== "")
    .join("\n\n");

  // 2. NEGATIVE — unified base + deduplicated scene-specific tags
  let finalNegative = "";
  if (supportsNegative !== false) {
    const resolvedBase =
      baseNegative !== undefined
        ? String(baseNegative || "")
        : getSettings().default_negative_prompt || DEFAULT_NEGATIVE_PROMPT;
    const baseTags = splitTopLevelTags(resolvedBase);
    const llmTags = splitTopLevelTags(String(negative || "")).filter((t) => {
      const c = t.trim().toLowerCase().replace(/\.+$/, "").trim();
      return c !== "" && !NEGATIVE_PLACEHOLDERS.has(c);
    });

    const seenLower = new Set();
    const seenPlain = new Set();
    const mergedNeg = [];

    for (const rawTag of [...baseTags, ...llmTags]) {
      const tag = rawTag.trim();
      if (!tag) continue;
      const lower = tag.toLowerCase();
      const plain = normalizePlainTag(tag);
      if (hasCustomStyle && plain === "artist name") {
        continue;
      }
      if (
        shouldStripScore &&
        /^\(?score_[a-z0-9_]+(?::[\d.]+)?\)?$/i.test(tag)
      ) {
        strippedScoreTags.push(tag);
        continue;
      }
      if (seenLower.has(lower) || seenPlain.has(plain)) {
        continue;
      }
      seenLower.add(lower);
      seenPlain.add(plain);
      mergedNeg.push(tag);
    }

    if (Number(characterCount) >= 2 && !seenPlain.has("merged bodies")) {
      mergedNeg.push("merged bodies");
    }
    finalNegative = mergedNeg.join(", ");
  }

  return {
    positive: finalPositive,
    negative: finalNegative,
    stripped_score_tags: strippedScoreTags,
    stripped_style_conflicts: strippedStyleConflicts,
  };
}

export function buildWorkerMessages(routedScene) {
  const settings = getSettings();
  const guideText = String(getGuideText(routedScene.guide_key) || "").trim();
  if (!guideText) {
    const name =
      routedScene.guide_key === "snapref_guide_text"
        ? "anima-snapref-en.txt"
        : routedScene.guide_key === "t2i_guide_text"
          ? "anima-t2i-en.txt"
          : routedScene.guide_key || "guide";
    throw new Error(`Chưa nạp guide "${name}" trong Settings → Anima Image.`);
  }

  const wf = getWorkflowById(routedScene.workflow_type);
  const isAnima = isAnimaWorkflow(wf, routedScene.workflow_type);
  const omitNegative =
    wf?.capabilities?.supports_negative_prompt === false ||
    wf?.prompt?.format === "natural_language";
  const hasCustomStyle =
    isAnima &&
    Array.isArray(routedScene.pinned_style_tags) &&
    routedScene.pinned_style_tags.length > 0;

  const extraSections = [];
  if (isAnima) {
    const activeCkpt = settings.active_checkpoint;
    extraSections.push(`ACTIVE_CHECKPOINT: ${activeCkpt}`);
    const guidance = getAnimaCheckpointGuidance(activeCkpt);
    if (guidance) {
      extraSections.push(`CHECKPOINT_GUIDANCE: ${guidance}`);
    }
    if (hasCustomStyle) {
      extraSections.push(
        "STYLE LOCK: User style tags are prepended automatically after your response. Do NOT write masterpiece or any @artist tags.",
      );
    }
    const payloadChars = Array.isArray(routedScene.worker_payload?.characters)
      ? routedScene.worker_payload.characters
      : [];
    const excludedSet = new Set(
      getExcludedCharacterNames(settings, getCtx()).map((n) => n.toLowerCase()),
    );
    const hasFacelessChar = payloadChars.some(
      (c) =>
        /\bfaceless\b/i.test(String(c?.current_outfit_description || "")) ||
        /\bfaceless\b/i.test(String(c?.identity_tags || "")) ||
        /\bhead out of frame\b/i.test(
          String(c?.current_outfit_description || ""),
        ) ||
        excludedSet.has(
          String(c?.display_name || "")
            .trim()
            .toLowerCase(),
        ),
    );
    if (hasFacelessChar) {
      extraSections.push(
        "FACELESS_RULE: Render any excluded/protagonist/faceless character strictly faceless (use tags like `faceless male`, `faceless`, `head out of frame`, or `pov`, cropped/from behind) with plain context-appropriate clothing matching the scene. Never invent their face, hair style/color, or eyes, and keep focal detail on the other character(s).",
      );
    }
    if (payloadChars.length >= 2) {
      extraSections.push(
        "MULTI_CHAR_LOCK: Do NOT use OC display_name values in POSITIVE or Block 4. Refer to each character by position_hint (left/center/right) plus their own visible hair/eyes/unique traits (for has_ref:false) or position only (for has_ref:true). Keep every identity_tags trait and outfit strictly attached to its owning character object — never swap traits or garments between characters.",
      );
    }
    const g1 = routedScene.group1_loras || null;
    if (g1) {
      if (g1.rendering_detailer?.on || g1.context_detailer?.on) {
        extraSections.push(
          "LORA_GUIDANCE: Detailer LoRA is active — stay toward the leaner half of the tag budget (<=36 T2I / <=32 SnapRef) and avoid redundant micro-texture clutter tags.",
        );
      }
      if (g1.lighting_enhancer?.on) {
        extraSections.push(
          "LORA_GUIDANCE: Lighting LoRA is active — keep lighting tags concise (1-2 cues) and avoid heavy haze/fog/blur tags.",
        );
      }
    }
  }

  const formatLines = omitNegative
    ? [
        "OUTPUT FORMAT (strict plain text, no markdown code fences, no extra commentary):",
        "POSITIVE: <final positive prompt>",
      ]
    : isAnima
      ? [
          "OUTPUT FORMAT (strict plain text, no markdown code fences, no extra commentary):",
          "POSITIVE: <Block 2 & 3 tags — omit Block 1 quality/rating prefix (assembled automatically)>",
          "<blank line>",
          "<Block 4 prose>",
          "NEGATIVE: <0-3 scene-specific negative tags only (e.g. cropped feet), or leave blank — base negative is assembled automatically>",
        ]
      : [
          "OUTPUT FORMAT (strict plain text, no markdown code fences, no extra commentary):",
          "POSITIVE: <final positive prompt>",
          "NEGATIVE: <final negative prompt>",
        ];

  const systemPrompt = [
    guideText,
    "",
    "---",
    ...extraSections,
    ...formatLines,
  ].join("\n");

  return [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: JSON.stringify(routedScene.worker_payload, null, 2),
    },
  ];
}

export async function runWorkerForScene(routedScene, signal) {
  const settings = getSettings();
  const profileId = settings.worker_profile_id;
  const profile = describeProfile(profileId);
  const t0 = Date.now();
  const wf = getWorkflowById(routedScene.workflow_type);
  const isAnima = isAnimaWorkflow(wf, routedScene.workflow_type);
  const messages = buildWorkerMessages(routedScene);
  const raw = await callProfileLLM(profileId, messages, signal);
  const durationMs = Date.now() - t0;
  const parsed = parseWorkerOutput(
    raw,
    settings.active_checkpoint,
    routedScene.workflow_type,
  );
  if (!parsed.ok) {
    throw new Error(
      `Worker lỗi định dạng đầu ra (Scene ${routedScene.scene_index}): ${parsed.error}`,
    );
  }
  if (!isAnima) {
    return {
      ...parsed,
      stripped_style_conflicts: [],
      injected_style_tags: [],
      profile,
      duration_ms: durationMs,
      raw,
    };
  }
  const assembled = assembleAnimaPrompts({
    positive: parsed.positive,
    negative: parsed.raw_negative ?? "",
    rating: routedScene.rating ?? routedScene.worker_payload?.rating ?? "safe",
    pinnedStyleTags: routedScene.pinned_style_tags,
    characterCount:
      routedScene.character_count ??
      routedScene.worker_payload?.characters?.length ??
      1,
    activeCheckpoint: settings.active_checkpoint,
    stripPatterns: Array.isArray(wf?.prompt?.strip_score_on)
      ? wf.prompt.strip_score_on
      : SCORE_STRIP_CKPTS,
    supportsNegative: wf?.capabilities?.supports_negative_prompt !== false,
    group1Loras: routedScene.group1_loras || null,
  });
  const tagCount = countPromptTags(assembled.positive);
  const overLimit =
    parsed.tag_limit !== null ? tagCount > parsed.tag_limit : false;
  const strippedScoreTags = Array.from(
    new Set([
      ...(parsed.stripped_score_tags || []),
      ...(assembled.stripped_score_tags || []),
    ]),
  );
  return {
    ...parsed,
    positive: assembled.positive,
    negative: assembled.negative,
    stripped_score_tags: strippedScoreTags,
    stripped_style_conflicts: assembled.stripped_style_conflicts,
    injected_style_tags: routedScene.pinned_style_tags || [],
    tag_count: tagCount,
    over_limit: overLimit,
    profile,
    duration_ms: durationMs,
    raw,
  };
}

export async function runFullPipeline(
  mesId,
  { signal, onProgress, orchestratorNote } = {},
) {
  const settings = getSettings();
  onProgress?.("Tầng 1: Đang gọi Orchestrator phân tích cảnh & trang phục...");
  const orch = await runOrchestrator(mesId, signal, { orchestratorNote });

  const results = [];
  const total = orch.parsed.scenes.length;
  for (let i = 0; i < total; i++) {
    const rawScene = { ...orch.parsed.scenes[i], scene_index: i + 1 };
    const routed = routeScene(rawScene, settings.characters || []);
    onProgress?.(
      `Tầng 3: Đang viết prompt Scene ${i + 1}/${total} (${routed.workflow_type})...`,
    );
    const worker = await runWorkerForScene(routed, signal);
    results.push({ rawScene, routed, worker });
  }
  return { orchestrator: orch, scenes: results };
}
