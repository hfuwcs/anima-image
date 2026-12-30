import {
  ASPECT_PRESETS,
  DEFAULT_NEGATIVE_PROMPT,
  GROUP1_LORAS,
  PLUGIN_BASE,
  RESOLUTION_SELECTOR_RATIOS,
  SAMPLER_PRESETS,
  is40BlockAnimaCheckpoint,
} from "./constants.js";
import {
  countPromptTags,
  createSceneDraft,
  fileToDataUrl,
  getAllRegisteredRefs,
  getCtx,
  getMessageStore,
  getSafeChatId,
  getSettings,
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
  showPromptDialog,
  showToast,
  syncBodyScrollLock,
} from "./dom.js";
import { enqueueJobs, renderJobPill } from "./jobs.js";
import {
  assembleAnimaPrompts,
  resolveGroup1Loras,
  routeScene,
  runFullPipeline,
  runWorkerForScene,
} from "./pipeline.js";
import {
  clearSavedSceneDrafts,
  getMinimizedModal,
  getSavedSceneDrafts,
  nextFieldId,
  setMinimizedModal,
  setSavedSceneDrafts,
} from "./state.js";
import {
  getDefaultWorkflowId,
  getEnabledWorkflows,
  getWorkflowById,
} from "./workflows.js";

function hexToRgba(hex, alpha) {
  const clean = String(hex || "").trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return "";
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function normalizeSizeMode(mode) {
  if (mode === "resolution_selector") return "resolution_selector";
  if (mode === "auto_from_image") return "auto_from_image";
  return "width_height";
}

function wfSupportsSnapRef(wf) {
  return Boolean(
    wf?.capabilities?.supports_snapref ||
      wf?.capabilities?.supports_snapref_controls,
  );
}

function getWfExtraDefaults(wf) {
  const out = {};
  if (Array.isArray(wf?.extra_params)) {
    for (const ep of wf.extra_params) {
      if (ep?.key && ep.default !== undefined) {
        out[ep.key] = ep.default;
      }
    }
  }
  return out;
}

function applyTestModeToScene(sc, wf, testMode) {
  const d = wf?.defaults || {};
  if (testMode) {
    sc.width = Number(d.test_width) || 512;
    sc.height = Number(d.test_height) || 320;
    if (d.test_steps !== undefined && Number.isFinite(Number(d.test_steps))) {
      sc.steps = Number(d.test_steps);
    }
    if (
      d.test_megapixels !== undefined &&
      Number.isFinite(Number(d.test_megapixels))
    ) {
      sc.megapixels = Number(d.test_megapixels);
    } else {
      sc.megapixels = 0.5;
    }
  } else {
    sc.width = Number(d.width) || 832;
    sc.height = Number(d.height) || 1216;
    sc.steps = Number(d.steps) || 30;
    sc.megapixels = Number.isFinite(Number(d.megapixels))
      ? Number(d.megapixels)
      : 1.0;
  }
}

function applyWorkflowToScene(sc, wf, { keepPrompt = true } = {}) {
  if (!wf) return;
  const d = wf.defaults || {};
  const legacyPreset = wfSupportsSnapRef(wf)
    ? SAMPLER_PRESETS[1]
    : SAMPLER_PRESETS[0];

  sc.workflow_type = wf.id;
  sc.preset_id = d.preset_id || legacyPreset.id;
  sc.sampler = d.sampler || legacyPreset.sampler;
  sc.scheduler = d.scheduler || legacyPreset.scheduler;
  sc.cfg = Number.isFinite(Number(d.cfg)) ? Number(d.cfg) : legacyPreset.cfg;
  sc.steps = Number.isFinite(Number(d.steps))
    ? Number(d.steps)
    : legacyPreset.steps;
  sc.size_mode = wf.size_mode || "width_height";
  sc.aspect_ratio = d.aspect_ratio || "2:3 (Portrait)";
  sc.megapixels = Number.isFinite(Number(d.megapixels))
    ? Number(d.megapixels)
    : 1.0;
  sc.multiple = Number.isFinite(Number(d.multiple)) ? Number(d.multiple) : 64;
  sc.extra_params = getWfExtraDefaults(wf);

  if (wfSupportsSnapRef(wf)) {
    sc.mode = d.mode || sc.extra_params.mode || sc.mode || "Character & Style";
    sc.fidelity = Number.isFinite(Number(d.fidelity))
      ? Number(d.fidelity)
      : Number.isFinite(Number(sc.extra_params.fidelity))
        ? Number(sc.extra_params.fidelity)
        : (sc.fidelity ?? 0.9);
    if (sc.extra_params.mode === undefined) sc.extra_params.mode = sc.mode;
    if (sc.extra_params.fidelity === undefined) {
      sc.extra_params.fidelity = sc.fidelity;
    }
    if (sc.extra_params.two_characters === undefined) {
      sc.extra_params.two_characters = Boolean(sc.two_characters);
    }
  }

  applyTestModeToScene(sc, wf, Boolean(getSettings().test_mode));

  if (!keepPrompt && wf.prompt?.format === "natural_language") {
    sc.negative_prompt = "";
  }
}

function normalizeDraft(raw, idx, fallbackSnippet, fallbackWfId) {
  const wfId = raw?.workflow_type || fallbackWfId || "anima_t2i";
  const wf = getWorkflowById(wfId);
  const base = createSceneDraft(idx + 1, fallbackSnippet, wf || wfId);
  const mergedExtra = {
    ...(base.extra_params || {}),
    ...(raw?.extra_params && typeof raw.extra_params === "object"
      ? raw.extra_params
      : {}),
  };
  const draft = {
    ...base,
    ...raw,
    selected: raw?.selected !== false,
    scene_index: raw?.scene_index ?? idx + 1,
    workflow_type: wfId,
    size_mode: raw?.size_mode || wf?.size_mode || base.size_mode,
    extra_params: mergedExtra,
    init_image: raw?.init_image || "",
    refs: undefined,
    character_ids: Array.isArray(raw?.character_ids)
      ? [...raw.character_ids]
      : Array.isArray(raw?.characters)
        ? [...raw.characters]
        : [],
  };
  if (Array.isArray(raw?.refs) && !raw.ref_1) {
    draft.ref_1 = raw.refs[0] || "";
    draft.ref_2 = raw.refs[1] || "";
    if (raw.refs.length >= 2) draft.two_characters = true;
  }
  if (raw?.snapref_params && typeof raw.snapref_params === "object") {
    if (raw.snapref_params.mode) draft.mode = raw.snapref_params.mode;
    if (raw.snapref_params.two_characters !== undefined) {
      draft.two_characters = Boolean(raw.snapref_params.two_characters);
    }
    if (Number.isFinite(Number(raw.snapref_params.fidelity))) {
      draft.fidelity = Number(raw.snapref_params.fidelity);
    }
  }
  return draft;
}

function buildWorkerDebugEntry(worker) {
  if (!worker) return null;
  return {
    profile: worker.profile || null,
    duration_ms: worker.duration_ms ?? null,
    raw_response: String(worker.raw || ""),
    stripped_score_tags: Array.isArray(worker.stripped_score_tags)
      ? [...worker.stripped_score_tags]
      : [],
    stripped_style_conflicts: Array.isArray(worker.stripped_style_conflicts)
      ? [...worker.stripped_style_conflicts]
      : [],
  };
}

function buildOrchDebugEntry(orchestrator) {
  if (!orchestrator) return null;
  return {
    profile: orchestrator.profile || null,
    attempts: orchestrator.attempts || 1,
    duration_ms: orchestrator.duration_ms ?? null,
    raw_response: String(orchestrator.raw || ""),
  };
}

function computeSceneGroup1Loras(sc, wf) {
  const isAnima =
    wf?.prompt?.format !== "natural_language" &&
    (!wf?.model_family || wf.model_family === "anima");
  const isSnapRef = wfSupportsSnapRef(wf);
  const rawChars = sc.raw_scene?.characters;
  const charCount =
    Array.isArray(rawChars) && rawChars.length > 0
      ? rawChars.length
      : sc.two_characters
        ? 2
        : 1;
  const rating = sc.rating || sc.raw_scene?.rating || "safe";
  const outfitSwap = Boolean(
    sc.raw_scene &&
      Array.isArray(sc.raw_scene.characters) &&
      sc.raw_scene.characters.some(
        (c) => c.matched_ref_id && c.outfit_matches_ref === false,
      ),
  );
  const hasCustomStyle = Boolean(
    Array.isArray(sc.pinned_style_tags) && sc.pinned_style_tags.length > 0,
  );
  return resolveGroup1Loras({
    checkpoint: getSettings().active_checkpoint,
    workflowType: sc.workflow_type,
    isAnima,
    isSnapRef,
    snaprefMode: sc.mode || "Character & Style",
    outfitSwapMode: outfitSwap,
    rating,
    characterCount: charCount,
    hasCustomStyle,
    width: sc.width,
    height: sc.height,
    overrides: sc.group1_lora_manual ? sc.group1_loras : null,
  });
}

function routedToSceneDraft(rawScene, routed, worker, orchestrator = null) {
  const wf = getWorkflowById(routed.workflow_type);
  const d = wf?.defaults || {};
  const extraParams = getWfExtraDefaults(wf);
  const testMode = Boolean(getSettings().test_mode);

  const draft = {
    selected: true,
    scene_index: routed.scene_index,
    workflow_type: routed.workflow_type,
    preset_id: routed.preset_id,
    sampler: routed.sampler,
    scheduler: routed.scheduler,
    cfg: routed.cfg,
    steps: routed.steps,
    size_mode: wf?.size_mode || "width_height",
    width: testMode ? Number(d.test_width) || 512 : Number(d.width) || 832,
    height: testMode ? Number(d.test_height) || 320 : Number(d.height) || 1216,
    aspect_ratio: d.aspect_ratio || "2:3 (Portrait)",
    megapixels: testMode
      ? Number(d.test_megapixels) || 0.5
      : Number.isFinite(Number(d.megapixels))
        ? Number(d.megapixels)
        : 1.0,
    multiple: Number.isFinite(Number(d.multiple)) ? Number(d.multiple) : 64,
    seed: -1,
    init_image: "",
    mode: routed.snapref_params?.mode || d.mode || "Character & Style",
    two_characters: Boolean(routed.snapref_params?.two_characters),
    fidelity: routed.snapref_params?.fidelity ?? d.fidelity ?? 0.9,
    ref_1: routed.refs?.[0] || "",
    ref_2: routed.refs?.[1] || "",
    character_ids: Array.isArray(routed.character_ids)
      ? [...routed.character_ids]
      : [],
    pinned_style_tags: Array.isArray(routed.pinned_style_tags)
      ? [...routed.pinned_style_tags]
      : [],
    rating: routed.rating || rawScene?.rating || "safe",
    group1_loras: routed.group1_loras ? { ...routed.group1_loras } : null,
    group1_lora_manual: false,
    positive_prompt: worker.positive,
    negative_prompt: worker.negative,
    stripped_score_tags: worker.stripped_score_tags || [],
    extra_params: extraParams,
    raw_scene: rawScene,
    debug_info: {
      checkpoint_name: getSettings().active_checkpoint || "",
      orchestrator: buildOrchDebugEntry(orchestrator),
      worker: buildWorkerDebugEntry(worker),
    },
  };
  if (testMode && d.test_steps !== undefined && Number.isFinite(Number(d.test_steps))) {
    draft.steps = Number(d.test_steps);
  }
  if (wfSupportsSnapRef(wf)) {
    draft.extra_params.mode = draft.mode;
    draft.extra_params.two_characters = draft.two_characters;
    draft.extra_params.fidelity = draft.fidelity;
  }
  return draft;
}

function buildRerunRouted(sc, allRefs, fallbackSnippet) {
  const registry = getSettings().characters || [];
  const wf = getWorkflowById(sc.workflow_type);
  const supportsRefs = Boolean(wf?.capabilities?.supports_refs);
  const baseRaw = sc.raw_scene
    ? JSON.parse(JSON.stringify(sc.raw_scene))
    : {
        scene_index: sc.scene_index || 1,
        characters: [],
        use_ref_recommended: supportsRefs,
        action_and_pose: fallbackSnippet || sc.positive_prompt || "",
        environment_3_layers: {
          foreground: "",
          midground: "",
          background: "",
        },
        lighting_and_mood: "",
        camera_framing: "",
        rating: "safe",
      };

  if (!supportsRefs) {
    baseRaw.use_ref_recommended = false;
    const routed = routeScene(baseRaw, registry, {
      workflowIdOverride: sc.workflow_type,
      group1Overrides: sc.group1_lora_manual ? sc.group1_loras : null,
    });
    routed.scene_index = sc.scene_index || 1;
    if (sc.workflow_type && routed.workflow_type !== sc.workflow_type) {
      routed.workflow_type = sc.workflow_type;
      routed.guide_key = wf?.prompt?.guide_key || routed.guide_key;
    }
    return routed;
  }

  const maxRefs = Number(wf?.capabilities?.max_refs) || 2;
  const hasSnapRef = wfSupportsSnapRef(wf);
  const allowRef2 =
    maxRefs >= 2 && (!hasSnapRef || sc.two_characters || sc.mode === "Mix");
  const selectedFiles = [sc.ref_1, allowRef2 ? sc.ref_2 : ""].filter(Boolean);
  if (selectedFiles.length === 0) {
    throw new Error(
      "Hãy chọn ít nhất 1 ảnh Ref trước khi Re-run (hoặc đổi sang workflow không cần ref).",
    );
  }

  const isStyleMode = hasSnapRef && sc.mode === "Style";
  const hasExistingChars =
    Array.isArray(baseRaw.characters) && baseRaw.characters.length > 0;

  if (!(isStyleMode && hasExistingChars)) {
    const existingByCharId = new Map(
      (baseRaw.characters || [])
        .filter((c) => c.character_id)
        .map((c) => [c.character_id, c]),
    );
    const posHints = ["left", "right"];
    const overriddenChars = [];

    selectedFiles.forEach((fn, idx) => {
      const refMeta = allRefs.find((r) => r.filename === fn);
      if (!refMeta) return;
      const prev = existingByCharId.get(refMeta.char_id);
      overriddenChars.push({
        character_id: refMeta.char_id,
        display_name: prev?.display_name || refMeta.char_name,
        position_hint:
          selectedFiles.length === 2
            ? posHints[idx]
            : prev?.position_hint || "center",
        current_outfit_description: prev?.current_outfit_description || "",
        matched_ref_id: refMeta.ref_id,
        outfit_matches_ref:
          Number(sc.fidelity) >= 0.8
            ? prev
              ? Boolean(prev.outfit_matches_ref)
              : true
            : false,
      });
    });

    if (
      !isStyleMode &&
      selectedFiles.length === 1 &&
      (baseRaw.characters || []).length >= 2
    ) {
      const usedIds = new Set(overriddenChars.map((c) => c.character_id));
      const extras = (baseRaw.characters || []).filter(
        (c) => !c.character_id || !usedIds.has(c.character_id),
      );
      for (const extra of extras) {
        overriddenChars.push({
          ...extra,
          matched_ref_id: null,
          outfit_matches_ref: false,
        });
      }
    }

    baseRaw.characters = overriddenChars;
  }

  baseRaw.use_ref_recommended = true;
  const routed = routeScene(baseRaw, registry, {
    modeOverride: sc.mode,
    workflowIdOverride: sc.workflow_type,
    forceRefRoute: true,
    group1Overrides: sc.group1_lora_manual ? sc.group1_loras : null,
  });
  routed.scene_index = sc.scene_index || 1;
  const adapterTwoChars =
    selectedFiles.length >= 2 && sc.mode !== "Mix" && sc.mode !== "Style";
  routed.snapref_params = hasSnapRef
    ? {
        mode: sc.mode,
        two_characters: adapterTwoChars,
        fidelity: Number(sc.fidelity),
      }
    : null;
  routed.refs = selectedFiles;
  return routed;
}

function collectChatImages() {
  const ctx = getCtx();
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const results = [];
  for (let i = chat.length - 1; i >= 0; i--) {
    const store = getMessageStore(chat[i], false);
    if (!store?.items?.length) continue;
    for (let j = store.items.length - 1; j >= 0; j--) {
      const item = store.items[j];
      if (!item?.image_url) continue;
      results.push({
        value: item.image_url,
        label: `#${i} · Scene ${item.scene_index || 1} (${item.workflow_type || "img"})`,
      });
    }
  }
  return results;
}

function buildScenePayloadForMes(mesId, scene, sceneIndexOverride, allRefs) {
  const wf = getWorkflowById(scene.workflow_type);
  const hasRefs = Boolean(wf?.capabilities?.supports_refs);
  const hasSnapRef = wfSupportsSnapRef(wf);
  const hasInit = Boolean(wf?.capabilities?.supports_init_image);
  const isAnimaFamily = !wf?.model_family || wf.model_family === "anima";
  const maxRefs = Number(wf?.capabilities?.max_refs) || (hasRefs ? 2 : 0);
  const snapMode =
    scene.mode || scene.extra_params?.mode || "Character & Style";
  const allowRef2 =
    maxRefs >= 2 && (!hasSnapRef || scene.two_characters || snapMode === "Mix");
  const refs = hasRefs
    ? [scene.ref_1, allowRef2 ? scene.ref_2 : ""]
        .filter(Boolean)
        .slice(0, maxRefs)
    : [];
  const snaprefParams = hasSnapRef
    ? {
        mode: snapMode,
        two_characters:
          Boolean(scene.two_characters ?? scene.extra_params?.two_characters) &&
          refs.length >= 2 &&
          snapMode !== "Mix" &&
          snapMode !== "Style",
        fidelity: Number(
          scene.fidelity ?? scene.extra_params?.fidelity ?? 0.9,
        ),
      }
    : null;
  const refCharIds = [];
  for (const fn of refs) {
    const match = allRefs.find((r) => r.filename === fn);
    if (match?.char_id) refCharIds.push(match.char_id);
  }
  const charIds = Array.from(
    new Set([
      ...(Array.isArray(scene.character_ids) ? scene.character_ids : []),
      ...refCharIds,
    ]),
  );

  return {
    chat_id: getSafeChatId(),
    mes_id: mesId,
    scene_index: sceneIndexOverride ?? scene.scene_index ?? 1,
    workflow_type: scene.workflow_type,
    checkpoint_name: isAnimaFamily ? getSettings().active_checkpoint : undefined,
    seed: Number.isFinite(Number(scene.seed)) ? Number(scene.seed) : -1,
    width: Number(scene.width) || Number(wf?.defaults?.width) || 512,
    height: Number(scene.height) || Number(wf?.defaults?.height) || 320,
    aspect_ratio:
      scene.aspect_ratio || wf?.defaults?.aspect_ratio || "2:3 (Portrait)",
    megapixels: Number.isFinite(Number(scene.megapixels))
      ? Number(scene.megapixels)
      : Number(wf?.defaults?.megapixels) || 1.0,
    multiple: Number.isFinite(Number(scene.multiple))
      ? Number(scene.multiple)
      : Number(wf?.defaults?.multiple) || 64,
    steps: Number(scene.steps) || Number(wf?.defaults?.steps) || 30,
    cfg: Number.isFinite(Number(scene.cfg))
      ? Number(scene.cfg)
      : Number(wf?.defaults?.cfg) || 4.0,
    sampler: scene.sampler || wf?.defaults?.sampler || "euler",
    scheduler: scene.scheduler || wf?.defaults?.scheduler || "normal",
    snapref_params: snaprefParams,
    group1_loras: isAnimaFamily
      ? computeSceneGroup1Loras(scene, wf).loras
      : undefined,
    extra_params:
      scene.extra_params && typeof scene.extra_params === "object"
        ? { ...scene.extra_params }
        : {},
    refs,
    init_image: hasInit ? scene.init_image || "" : "",
    positive_prompt: scene.positive_prompt || "",
    negative_prompt:
      wf?.capabilities?.supports_negative_prompt === false
        ? ""
        : scene.negative_prompt ??
          getSettings().default_negative_prompt ??
          DEFAULT_NEGATIVE_PROMPT,
    character_ids: charIds,
    ...(getSettings().debug_mode
      ? {
          debug_info: {
            ...(scene.debug_info || {}),
            checkpoint_name: isAnimaFamily
              ? getSettings().active_checkpoint || ""
              : "",
          },
        }
      : {}),
  };
}

const activeQuickGenMesIds = new Set();

function syncQuickGenButtonState(mesId, isRunning) {
  const btn = document.querySelector(
    `#chat .mes[mesid="${mesId}"] .anima-quickgen-btn`,
  );
  if (!btn) return;
  btn.classList.toggle("is-busy", isRunning);
  btn.setAttribute("aria-busy", isRunning ? "true" : "false");
  btn.title = isRunning
    ? "Đang chạy Quick Generate..."
    : "Anima Quick Generate (Run AI → Gửi chạy nền)";
}

export async function quickGenerateForMessage(mesId) {
  const ctx = getCtx();
  const msg = ctx?.chat?.[mesId];
  if (!msg) {
    showToast(`Không tìm thấy dữ liệu tin nhắn #${mesId}.`, "err");
    return false;
  }
  if (activeQuickGenMesIds.has(mesId)) {
    showToast(`Tin nhắn #${mesId} đang chạy Quick Generate...`, "");
    return false;
  }

  activeQuickGenMesIds.add(mesId);
  syncQuickGenButtonState(mesId, true);
  const settings = getSettings();
  const orchNote = String(settings.orchestrator_custom_note || "");
  const allRefs = getAllRegisteredRefs();
  let drafts = null;

  showToast(`⚡ Quick Generate #${mesId}: đang chạy AI Pipeline...`, "");
  try {
    const out = await runFullPipeline(mesId, {
      orchestratorNote: orchNote,
    });
    drafts = out.scenes.map(({ rawScene, routed, worker }) =>
      routedToSceneDraft(rawScene, routed, worker, out.orchestrator),
    );
    if (drafts.length === 0) {
      throw new Error("AI Pipeline không trả về cảnh nào.");
    }
    const payloads = drafts.map((sc, idx) =>
      buildScenePayloadForMes(mesId, sc, idx + 1, allRefs),
    );
    await enqueueJobs(payloads);
    showToast(
      `⚡ #${mesId}: đã tự động gửi ${payloads.length} job chạy nền!`,
      "ok",
    );
    return true;
  } catch (err) {
    if (Array.isArray(drafts) && drafts.length > 0) {
      try {
        setSavedSceneDrafts(getSafeChatId(), mesId, {
          scenes: JSON.parse(JSON.stringify(drafts)),
          activeIdx: 0,
          orchNote,
        });
      } catch {
        // Ignore serialization error
      }
      showToast(
        `⚡ #${mesId} lỗi gửi hàng đợi (đã lưu tạm prompt — mở icon đũa phép để gửi lại): ${err?.message || err}`,
        "err",
      );
    } else {
      showToast(
        `⚡ Quick Generate #${mesId} lỗi: ${err?.message || err}`,
        "err",
      );
    }
    return false;
  } finally {
    activeQuickGenMesIds.delete(mesId);
    syncQuickGenButtonState(mesId, false);
  }
}

export function openPreviewModal(mesId, _mesEl, options = {}) {
  const ctx = getCtx();
  const msg = ctx?.chat?.[mesId];
  if (!msg) {
    showToast(`Không tìm thấy dữ liệu tin nhắn #${mesId}.`, "err");
    return;
  }

  const existingMin = getMinimizedModal();
  if (
    existingMin &&
    existingMin.mesId === mesId &&
    !options.initialDrafts &&
    !options.workflowId &&
    !options.initImage
  ) {
    (existingMin.onRestore || existingMin.restore)?.();
    return;
  }

  document.querySelector(".anima-preview-backdrop")?.remove();
  setMinimizedModal(null);
  renderJobPill();

  const chatId = getSafeChatId();
  const previewSnippet = String(msg.mes || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  const allRefs = getAllRegisteredRefs();
  const enabledWorkflows = getEnabledWorkflows();
  const defaultWfId =
    options.workflowId ||
    enabledWorkflows[0]?.id ||
    getDefaultWorkflowId() ||
    "anima_t2i";

  const makeFreshDraft = () => {
    const initialWf = getWorkflowById(defaultWfId);
    const initialDraft = createSceneDraft(
      1,
      previewSnippet,
      initialWf || defaultWfId,
      options.initImage ? { init_image: options.initImage } : {},
    );
    if (initialWf) {
      applyTestModeToScene(
        initialDraft,
        initialWf,
        Boolean(getSettings().test_mode),
      );
    }
    return initialDraft;
  };

  let restoredFromCache = false;
  let scenes;
  let activeIdx = 0;
  let isDirty = false;
  let orchNote = String(getSettings().orchestrator_custom_note || "");

  if (Array.isArray(options.initialDrafts) && options.initialDrafts.length > 0) {
    scenes = options.initialDrafts.map((raw, idx) => {
      const draft = normalizeDraft(raw, idx, previewSnippet, defaultWfId);
      if (options.workflowId && draft.workflow_type !== options.workflowId) {
        const targetWf = getWorkflowById(options.workflowId);
        if (targetWf) applyWorkflowToScene(draft, targetWf, { keepPrompt: true });
      }
      if (options.initImage && !draft.init_image) {
        draft.init_image = options.initImage;
      }
      return draft;
    });
    isDirty = true;
  } else if (!options.workflowId && !options.initImage) {
    const saved =
      getSettings().auto_save_drafts !== false
        ? getSavedSceneDrafts(chatId, mesId)
        : null;
    if (saved && Array.isArray(saved.scenes) && saved.scenes.length > 0) {
      scenes = saved.scenes.map((raw, idx) =>
        normalizeDraft(raw, idx, previewSnippet, defaultWfId),
      );
      activeIdx = Math.min(
        Math.max(0, Number(saved.activeIdx) || 0),
        scenes.length - 1,
      );
      if (typeof saved.orchNote === "string") orchNote = saved.orchNote;
      restoredFromCache = true;
      isDirty = true;
    } else {
      scenes = [makeFreshDraft()];
    }
  } else {
    scenes = [makeFreshDraft()];
    isDirty = Boolean(options.workflowId || options.initImage);
  }

  let busy = false;
  let isMinimized = false;
  let activeAbort = null;
  let activeMode = ""; // "llm" | "gen"
  let loraBoxOpen = null;

  const markDirty = () => {
    isDirty = true;
    resetDraftBtn.hidden = false;
  };

  const orchNoteBadge = el("span", { className: "anima-accordion-badge" });
  const orchNoteArea = el("textarea", {
    className: "text_pole anima-ooc-textarea",
    rows: "2",
    placeholder:
      "VD: [OOC: Model tạo ảnh hãy mô tả chính xác về chiếc túi màu đen]",
  });
  orchNoteArea.value = orchNote;

  const syncOrchNoteUi = () => {
    const trimmed = orchNote.trim();
    if (trimmed) {
      orchNoteBadge.textContent = `Đang bật (${trimmed.length} ký tự)`;
      orchNoteBadge.className = "anima-accordion-badge is-ok";
    } else {
      orchNoteBadge.textContent = "Trống · Tùy chọn";
      orchNoteBadge.className = "anima-accordion-badge";
    }
  };
  syncOrchNoteUi();

  const orchPresetsBar = el("div", {
    className: "anima-chip-group anima-ooc-presets",
  });

  const orchSavePresetBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "+ Lưu preset",
    title: "Lưu nội dung lời nhắc hiện tại thành preset chọn nhanh",
    onClick: async () => {
      const content = orchNoteArea.value.trim();
      if (!content) {
        showToast("Hãy nhập nội dung lời nhắc trước khi lưu preset.", "err");
        return;
      }
      const rawName = await showPromptDialog({
        title: "Lưu Preset Lời nhắc",
        message: "Đặt tên ngắn gọn để chọn nhanh (vd: Mô tả A):",
        placeholder: "Mô tả A",
        confirmText: "Lưu Preset",
      });
      const name = String(rawName || "").trim();
      if (!name) return;
      const s = getSettings();
      if (!Array.isArray(s.orchestrator_note_presets)) {
        s.orchestrator_note_presets = [];
      }
      const existing = s.orchestrator_note_presets.find(
        (p) => String(p?.name || "").trim().toLowerCase() === name.toLowerCase(),
      );
      if (existing) {
        existing.text = content;
        saveSettings();
        renderOrchPresets();
        showToast(`Đã cập nhật preset "${existing.name}".`, "ok");
      } else {
        s.orchestrator_note_presets.push({
          id: `ooc_${slugify(name) || "preset"}_${Date.now().toString(36)}`,
          name,
          text: content,
        });
        saveSettings();
        renderOrchPresets();
        showToast(`Đã lưu preset "${name}".`, "ok");
      }
    },
  });

  const orchDelPresetBtn = el("button", {
    type: "button",
    className: "anima-mini-btn anima-danger",
    text: "Xóa preset",
    title: "Xóa preset đang khớp nội dung hiện tại",
    hidden: true,
    onClick: async () => {
      const s = getSettings();
      const presets = Array.isArray(s.orchestrator_note_presets)
        ? s.orchestrator_note_presets
        : [];
      const trimmed = orchNote.trim();
      const idx = presets.findIndex(
        (p) => String(p?.text || "").trim() === trimmed,
      );
      if (idx < 0) return;
      const target = presets[idx];
      const ok = await showConfirmDialog({
        title: "Xóa Preset?",
        message: `Xóa preset "${target.name}" khỏi danh sách chọn nhanh?`,
        confirmText: "Xóa",
        danger: true,
      });
      if (!ok) return;
      presets.splice(idx, 1);
      saveSettings();
      renderOrchPresets();
      showToast(`Đã xóa preset "${target.name}".`, "ok");
    },
  });

  const renderOrchPresets = () => {
    orchPresetsBar.textContent = "";
    const presets = Array.isArray(getSettings().orchestrator_note_presets)
      ? getSettings().orchestrator_note_presets
      : [];
    const curTrimmed = orchNote.trim();
    let matchedPreset = null;
    for (const p of presets) {
      if (!p || !p.name) continue;
      const pText = String(p.text || "").trim();
      const isActive = Boolean(curTrimmed) && curTrimmed === pText;
      if (isActive) matchedPreset = p;
      const chip = el("button", {
        type: "button",
        className: `anima-chip${isActive ? " is-active" : ""}`,
        text: p.name,
        title: pText || p.name,
        disabled: busy,
        onClick: () => {
          if (busy) return;
          orchNote = isActive ? "" : String(p.text || "");
          orchNoteArea.value = orchNote;
          syncOrchNoteUi();
          renderOrchPresets();
          markDirty();
        },
      });
      orchPresetsBar.appendChild(chip);
    }
    orchPresetsBar.hidden = presets.length === 0;
    orchDelPresetBtn.hidden = !matchedPreset;
  };

  orchNoteArea.addEventListener("input", () => {
    orchNote = orchNoteArea.value;
    syncOrchNoteUi();
    renderOrchPresets();
    markDirty();
  });

  const orchSaveDefaultBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Lưu mặc định",
    title: "Lưu làm lời nhắc mặc định cho các lần Run AI sau",
    onClick: () => {
      const s = getSettings();
      s.orchestrator_custom_note = orchNoteArea.value.trim();
      orchNote = s.orchestrator_custom_note;
      orchNoteArea.value = orchNote;
      saveSettings();
      syncOrchNoteUi();
      renderOrchPresets();
      showToast("Đã lưu lời nhắc mặc định cho Điều phối.", "ok");
    },
  });

  const orchClearBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Xóa",
    title: "Xóa lời nhắc trong phiên này",
    onClick: () => {
      orchNote = "";
      orchNoteArea.value = "";
      syncOrchNoteUi();
      renderOrchPresets();
      markDirty();
    },
  });

  renderOrchPresets();

  const orchNoteBox = el(
    "details",
    {
      className: "anima-ooc-box",
      open: Boolean(orchNote.trim()) || Boolean(getSettings().auto_expand_ooc),
    },
    [
      el("summary", { className: "anima-ooc-summary" }, [
        el("span", {
          className: "anima-ooc-title",
          text: "Lời nhắc kèm Điều phối (OOC)",
        }),
        orchNoteBadge,
      ]),
      el("div", { className: "anima-ooc-body" }, [
        orchPresetsBar,
        orchNoteArea,
        el("div", { className: "anima-ooc-footer" }, [
          el("span", {
            className: "anima-muted",
            text: "Chỉ gửi cho Model Điều phối (Tầng 1) khi bấm Run AI.",
          }),
          el("div", { className: "anima-bar-actions" }, [
            orchSavePresetBtn,
            orchDelPresetBtn,
            orchSaveDefaultBtn,
            orchClearBtn,
          ]),
        ]),
      ]),
    ],
  );

  const tabBar = el("div", { className: "anima-tabs" });
  const formHost = el("div", { className: "anima-scene-form" });
  const progressTrack = el(
    "div",
    { className: "anima-progress-track", hidden: true },
    [el("div", { className: "anima-progress-bar" })],
  );
  const statusLine = el("div", {
    className: restoredFromCache ? "anima-status is-ok" : "anima-status",
    text: restoredFromCache
      ? `Đã khôi phục bản nháp chưa gửi (${scenes.length} cảnh).`
      : "",
  });
  const dryRunBox = el("pre", {
    className: "anima-dryrun-box",
    hidden: true,
  });

  const genBtn = el("button", {
    type: "button",
    className: "menu_button anima-primary",
    text: "Gửi chạy nền (1)",
  });
  const stopBtn = el("button", {
    type: "button",
    className: "menu_button anima-stop-btn",
    text: "Hủy",
    hidden: true,
  });
  const minimizeBtn = el("button", {
    type: "button",
    className: "menu_button anima-minimize-btn",
    text: "Thu nhỏ",
    title: "Thu nhỏ để tiếp tục chat khi AI đang viết prompt",
    hidden: true,
  });
  const dryBtn = el("button", {
    type: "button",
    className: "menu_button",
    text: "Dry-Run",
  });
  const cancelBtn = el("button", {
    type: "button",
    className: "menu_button",
    text: "Đóng",
  });
  const runPipelineBtn = el("button", {
    type: "button",
    className: "menu_button anima-primary",
    text: "✦ Run AI",
    title: "Chạy AI Pipeline 3 tầng (Orchestrator → Router → Worker)",
  });
  const resetDraftBtn = el("button", {
    type: "button",
    className: "anima-mini-btn",
    text: "Đặt lại",
    title: "Xóa bản nháp hiện tại và tạo lại từ đầu",
    hidden: !isDirty,
    onClick: async () => {
      if (busy) return;
      const ok = await showConfirmDialog({
        title: "Đặt lại bản nháp?",
        message: "Xóa toàn bộ cảnh & prompt đã chỉnh sửa trong tin nhắn này?",
        confirmText: "Đặt lại",
        danger: true,
      });
      if (!ok) return;
      clearSavedSceneDrafts(chatId, mesId);
      scenes = [makeFreshDraft()];
      activeIdx = 0;
      isDirty = false;
      restoredFromCache = false;
      resetDraftBtn.hidden = true;
      statusLine.className = "anima-status";
      statusLine.textContent = "Đã đặt lại bản nháp mới.";
      renderTabs();
      renderSceneForm();
    },
  });

  // Test <-> Prod 1-tap toggle pill (applies to ALL scenes)
  const testModePill = el("button", {
    type: "button",
    className: "anima-mini-btn anima-testmode-pill",
    title: "Chuyển nhanh chế độ Test (nhanh) ↔ Prod (đẹp) cho tất cả cảnh",
  });
  const syncTestModePill = () => {
    const isTest = Boolean(getSettings().test_mode);
    testModePill.textContent = isTest ? "⚡ Test (nhanh)" : "✦ Prod (đẹp)";
    testModePill.classList.toggle("is-active", isTest);
    testModePill.classList.toggle("is-prod", !isTest);
  };
  testModePill.addEventListener("click", () => {
    const settings = getSettings();
    settings.test_mode = !settings.test_mode;
    saveSettings();
    syncTestModePill();
    const nextMode = Boolean(settings.test_mode);
    for (const sc of scenes) {
      const wf = getWorkflowById(sc.workflow_type);
      applyTestModeToScene(sc, wf, nextMode);
    }
    markDirty();
    renderSceneForm();
    showToast(
      `Đã chuyển ${scenes.length} cảnh sang chế độ ${nextMode ? "Test (nhanh)" : "Prod (đẹp)"}.`,
      "ok",
    );
  });
  syncTestModePill();

  const updateGenBtnLabel = () => {
    const count = scenes.filter((s) => s.selected).length;
    genBtn.textContent =
      count > 0 ? `Gửi chạy nền (${count})` : "Gửi chạy nền (0)";
  };

  const backdrop = el("div", {
    className: "anima-modal-backdrop anima-preview-backdrop",
  });

  const restoreModal = () => {
    isMinimized = false;
    setMinimizedModal(null);
    if (!backdrop.isConnected) {
      document.body.appendChild(backdrop);
    }
    backdrop.hidden = false;
    renderJobPill();
    syncBodyScrollLock();
  };

  const minimizeModal = () => {
    if (!busy || activeMode !== "llm") return;
    isMinimized = true;
    backdrop.hidden = true;
    setMinimizedModal({
      mesId,
      status: "running",
      label: statusLine.textContent || "AI Pipeline đang chạy...",
      onRestore: restoreModal,
      restore: restoreModal,
    });
    renderJobPill();
    syncBodyScrollLock();
  };

  minimizeBtn.addEventListener("click", minimizeModal);

  const setBusy = (nextBusy, { mode = "", statusText = "" } = {}) => {
    busy = nextBusy;
    activeMode = nextBusy ? mode : "";
    genBtn.disabled = nextBusy;
    cancelBtn.disabled = nextBusy;
    runPipelineBtn.disabled = nextBusy;
    dryBtn.disabled = nextBusy;
    testModePill.disabled = nextBusy;
    resetDraftBtn.disabled = nextBusy;
    stopBtn.hidden = !nextBusy;
    stopBtn.disabled = !nextBusy;
    minimizeBtn.hidden = !(nextBusy && mode === "llm");
    progressTrack.hidden = !nextBusy;
    orchNoteArea.disabled = nextBusy;
    orchSavePresetBtn.disabled = nextBusy;
    orchDelPresetBtn.disabled = nextBusy;
    orchSaveDefaultBtn.disabled = nextBusy;
    orchClearBtn.disabled = nextBusy;
    orchPresetsBar.querySelectorAll("button").forEach((b) => {
      b.disabled = nextBusy;
    });
    const rerunEl = formHost.querySelector(".anima-rerun-btn");
    if (rerunEl) rerunEl.disabled = nextBusy;
    if (statusText) {
      statusLine.className = "anima-status";
      statusLine.textContent = statusText;
    }
  };

  const close = ({ discardDraft = false } = {}) => {
    if (busy) return;
    if (discardDraft) {
      clearSavedSceneDrafts(chatId, mesId);
    } else if (isDirty && getSettings().auto_save_drafts !== false) {
      try {
        setSavedSceneDrafts(chatId, mesId, {
          scenes: JSON.parse(JSON.stringify(scenes)),
          activeIdx,
          orchNote,
        });
        showToast("Đã lưu tạm bản nháp (mở lại để tiếp tục).", "");
      } catch {
        // Ignore serialization failure
      }
    }
    isMinimized = false;
    setMinimizedModal(null);
    renderJobPill();
    document.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
    syncBodyScrollLock();
  };
  const onKeyDown = (e) => {
    if (isMinimized) return;
    if (
      e.key === "Escape" &&
      !document.querySelector(".anima-dialog-backdrop") &&
      !document.querySelector(".anima-lightbox-backdrop") &&
      !document.querySelector(".anima-gallery-backdrop")
    ) {
      close();
    }
  };
  document.addEventListener("keydown", onKeyDown);
  cancelBtn.addEventListener("click", () => close());

  const buildScenePayload = (scene, sceneIndexOverride) =>
    buildScenePayloadForMes(mesId, scene, sceneIndexOverride, allRefs);

  const renderTabs = () => {
    tabBar.textContent = "";
    scenes.forEach((sc, idx) => {
      const wf = getWorkflowById(sc.workflow_type);
      const isSnapRef = wfSupportsSnapRef(wf);
      const isActive = idx === activeIdx;
      const chk = el("input", {
        type: "checkbox",
        checked: sc.selected,
        title: "Chọn gửi cảnh này đi vẽ",
        onClick: (e) => e.stopPropagation(),
        onChange: () => {
          sc.selected = chk.checked;
          markDirty();
          renderTabs();
        },
      });
      const labelBtn = el(
        "button",
        {
          type: "button",
          className: "anima-tab-btn",
          onClick: () => {
            activeIdx = idx;
            renderTabs();
            renderSceneForm();
          },
        },
        [
          el("span", { text: `Scene ${idx + 1}` }),
          makeWfPill(sc.workflow_type, "anima-tab-wf-pill"),
        ],
      );
      const items = [chk, labelBtn];
      if (scenes.length > 1) {
        items.push(
          el("button", {
            type: "button",
            className: "anima-tab-close",
            text: "×",
            title: "Xóa cảnh này",
            onClick: (e) => {
              e.stopPropagation();
              scenes.splice(idx, 1);
              if (activeIdx >= scenes.length) activeIdx = scenes.length - 1;
              markDirty();
              renderTabs();
              renderSceneForm();
            },
          }),
        );
      }
      const tabNode = el(
        "div",
        {
          className: `anima-tab${isActive ? " is-active" : ""}${isSnapRef ? " is-snapref" : ""}${!sc.selected ? " is-unchecked" : ""}`,
        },
        items,
      );
      if (isActive && wf?.badge_color && !isSnapRef && wf.id !== "anima_t2i") {
        const bg = hexToRgba(wf.badge_color, 0.16);
        const border = hexToRgba(wf.badge_color, 0.72);
        if (bg) tabNode.style.backgroundColor = bg;
        if (border) tabNode.style.borderColor = border;
      }
      tabBar.appendChild(tabNode);
    });

    tabBar.appendChild(
      el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "+ Scene",
        title: "Thêm cảnh trống mới",
        onClick: () => {
          const wf = getWorkflowById(defaultWfId);
          const draft = createSceneDraft(
            scenes.length + 1,
            previewSnippet,
            wf || defaultWfId,
          );
          if (wf) {
            applyTestModeToScene(draft, wf, Boolean(getSettings().test_mode));
          }
          scenes.push(draft);
          activeIdx = scenes.length - 1;
          markDirty();
          renderTabs();
          renderSceneForm();
        },
      }),
    );

    tabBar.appendChild(
      el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "Nhân bản",
        title: "Nhân bản cảnh đang chọn để thử biến thể",
        onClick: () => {
          const src = scenes[activeIdx];
          if (!src) return;
          const clone = JSON.parse(JSON.stringify(src));
          clone.scene_index = scenes.length + 1;
          clone.seed = -1;
          clone.selected = true;
          scenes.push(clone);
          activeIdx = scenes.length - 1;
          markDirty();
          renderTabs();
          renderSceneForm();
          showToast(`Đã nhân bản thành Scene ${scenes.length} (seed ngẫu nhiên).`, "ok");
        },
      }),
    );
    updateGenBtnLabel();
  };

  const renderSceneForm = () => {
    formHost.textContent = "";
    const sc = scenes[activeIdx];
    const wf = getWorkflowById(sc.workflow_type);
    const caps = wf?.capabilities || {};
    const sizeMode = normalizeSizeMode(sc.size_mode || wf?.size_mode);
    const supportsRefs = Boolean(caps.supports_refs);
    const maxRefs = Number(caps.max_refs) || (supportsRefs ? 2 : 0);
    const supportsSnapRef = wfSupportsSnapRef(wf);
    const supportsInit = Boolean(caps.supports_init_image);
    const supportsCfg = caps.supports_cfg !== false;
    const supportsNeg = caps.supports_negative_prompt !== false;
    const requiresAiPrompt = caps.requires_ai_prompt !== false;
    const isAnimaFamily = !wf?.model_family || wf.model_family === "anima";

    if (!sc.extra_params || typeof sc.extra_params !== "object") {
      sc.extra_params = getWfExtraDefaults(wf);
    }

    // Dynamic CU Protection Warning Banner
    const cuWarnBanner = el("div", { className: "anima-cu-warn", hidden: true });
    const syncCuWarning = () => {
      const reasons = [];
      if (sizeMode === "width_height") {
        const pixels = (Number(sc.width) || 0) * (Number(sc.height) || 0);
        if (pixels > 1500000) {
          reasons.push(
            `Độ phân giải cao (${(pixels / 1e6).toFixed(2)} MP > 1.5 MP) có thể tốn nhiều CU/VRAM.`,
          );
        }
      } else if (sizeMode === "resolution_selector") {
        const mp = Number(sc.megapixels) || 0;
        if (mp > 2) {
          reasons.push(
            `Megapixels cao (${mp} MP > 2 MP) có thể tốn nhiều CU/VRAM.`,
          );
        }
      }
      if (wf && wf.exists === false) {
        reasons.push(
          `Workflow "${wf.name || wf.id}" chưa nạp file Export (API) JSON (sẽ chạy Mock nếu không có template).`,
        );
      } else if (wf?.validation && wf.validation.valid === false) {
        const rawList = Array.isArray(wf.validation.issues)
          ? wf.validation.issues
          : Array.isArray(wf.validation.errors)
            ? wf.validation.errors
            : [];
        const detail = rawList
          .slice(0, 2)
          .map((item) =>
            typeof item === "string"
              ? item
              : item?.field
                ? `${item.field}: ${item.message || ""}`
                : item?.message || "",
          )
          .filter(Boolean)
          .join("; ");
        reasons.push(
          `Workflow "${wf.name || wf.id}" chưa hợp lệ${detail ? `: ${detail}` : "."}`,
        );
      }
      if (reasons.length > 0) {
        cuWarnBanner.textContent = `⚠ ${reasons.join(" · ")}`;
        cuWarnBanner.hidden = false;
      } else {
        cuWarnBanner.textContent = "";
        cuWarnBanner.hidden = true;
      }
    };
    syncCuWarning();
    formHost.appendChild(cuWarnBanner);

    // Dynamic Workflow Dropdown
    const wfOptionsList = getEnabledWorkflows();
    const hasCurrentInList = wfOptionsList.some(
      (item) => item.id === sc.workflow_type,
    );
    const workflowSelect = el("select", { className: "text_pole" }, [
      ...wfOptionsList.map((item) =>
        el("option", {
          value: item.id,
          text: item.name || item.id,
          selected: sc.workflow_type === item.id,
        }),
      ),
      !hasCurrentInList && sc.workflow_type
        ? el("option", {
            value: sc.workflow_type,
            text: wf?.name || sc.workflow_type,
            selected: true,
          })
        : null,
    ]);
    workflowSelect.addEventListener("change", () => {
      const nextWf = getWorkflowById(workflowSelect.value);
      if (nextWf) {
        applyWorkflowToScene(sc, nextWf, { keepPrompt: true });
      } else {
        sc.workflow_type = workflowSelect.value;
      }
      markDirty();
      renderTabs();
      renderSceneForm();
    });

    const matchedPreset = SAMPLER_PRESETS.find((p) => p.id === sc.preset_id);
    const presetSelect = el("select", { className: "text_pole" }, [
      !matchedPreset
        ? el("option", {
            value: "custom",
            text: "— Tùy chỉnh / Mặc định workflow —",
            selected: true,
          })
        : null,
      ...SAMPLER_PRESETS.map((p) =>
        el("option", {
          value: p.id,
          text: p.label,
          selected: sc.preset_id === p.id,
        }),
      ),
    ]);
    presetSelect.addEventListener("change", () => {
      const p = SAMPLER_PRESETS.find((x) => x.id === presetSelect.value);
      if (!p) return;
      sc.preset_id = p.id;
      sc.sampler = p.sampler;
      sc.scheduler = p.scheduler;
      sc.cfg = p.cfg;
      sc.steps = p.steps;
      markDirty();
      renderSceneForm();
    });

    formHost.appendChild(
      el("div", { className: "anima-row anima-row-stack-mobile" }, [
        makeField("Workflow", workflowSelect),
        isAnimaFamily && supportsCfg
          ? makeField("Branch Preset", presetSelect)
          : null,
      ]),
    );

    // Refs & SnapRef Controls
    if (supportsRefs || supportsSnapRef) {
      const boxChildren = [];

      let syncRef2State = () => {};
      if (supportsSnapRef) {
        const modeSelect = el(
          "select",
          { className: "text_pole" },
          ["Character & Style", "Character", "Style", "Mix"].map((m) =>
            el("option", { value: m, text: m, selected: sc.mode === m }),
          ),
        );
        modeSelect.addEventListener("change", () => {
          sc.mode = modeSelect.value;
          sc.extra_params.mode = sc.mode;
          syncRef2State();
          markDirty();
        });

        const fidId = nextFieldId("anima-fid");
        const fidValue = el("span", {
          className: "anima-badge",
          text: Number(sc.fidelity ?? 0.9).toFixed(2),
        });
        const fidSlider = el("input", {
          id: fidId,
          type: "range",
          min: "0.50",
          max: "1.00",
          step: "0.01",
          value: String(sc.fidelity ?? 0.9),
        });
        fidSlider.addEventListener("input", () => {
          sc.fidelity = Number(fidSlider.value);
          sc.extra_params.fidelity = sc.fidelity;
          fidValue.textContent = sc.fidelity.toFixed(2);
          markDirty();
        });

        boxChildren.push(
          el("div", { className: "anima-row" }, [
            makeField("SnapRef Mode", modeSelect),
            el("div", { className: "anima-field" }, [
              el("label", { for: fidId, text: "Fidelity" }),
              el("div", { className: "anima-range-row" }, [
                fidSlider,
                fidValue,
              ]),
            ]),
          ]),
        );
      }

      if (supportsRefs) {
        const makeRefOptions = (selectedFn) => [
          el("option", {
            value: "",
            text: "(Không chọn ref)",
            selected: !selectedFn,
          }),
          ...allRefs.map((r) =>
            el("option", {
              value: r.filename,
              text: `${r.char_name} — ${r.wearing_note || r.ref_id}`,
              selected: selectedFn === r.filename,
            }),
          ),
        ];

        const ref1Select = el(
          "select",
          { className: "text_pole" },
          makeRefOptions(sc.ref_1),
        );
        ref1Select.addEventListener("change", () => {
          sc.ref_1 = ref1Select.value;
          markDirty();
        });

        let ref2Select = null;
        if (maxRefs >= 2) {
          ref2Select = el(
            "select",
            {
              className: "text_pole",
            },
            makeRefOptions(sc.ref_2),
          );
          ref2Select.addEventListener("change", () => {
            sc.ref_2 = ref2Select.value;
            markDirty();
          });

          syncRef2State = () => {
            if (!ref2Select) return;
            ref2Select.disabled = supportsSnapRef
              ? !(sc.two_characters || sc.mode === "Mix")
              : false;
          };
          syncRef2State();

          if (supportsSnapRef) {
            const twoCharChk = el("input", {
              type: "checkbox",
              checked: Boolean(sc.two_characters),
              onChange: () => {
                sc.two_characters = twoCharChk.checked;
                sc.extra_params.two_characters = sc.two_characters;
                syncRef2State();
                markDirty();
              },
            });
            boxChildren.push(
              makeCheckboxRow("Two characters (2 ảnh ref nhân vật)", twoCharChk),
            );
          }
        }

        boxChildren.push(
          el("div", { className: "anima-row" }, [
            makeField(
              maxRefs >= 2 ? "Ref 1 (trái / chính)" : "Ref 1",
              ref1Select,
            ),
            ref2Select ? makeField("Ref 2 (phải)", ref2Select) : null,
          ]),
        );
      }

      formHost.appendChild(el("div", { className: "anima-snapref-box" }, boxChildren));
    }

    // Init Image Section
    if (supportsInit) {
      const chatImages = collectChatImages();
      const resolveInitPreviewUrl = (val) => {
        const s = String(val || "").trim();
        if (!s) return "";
        if (s.startsWith("data:") || s.startsWith("/") || s.startsWith("http")) {
          return s;
        }
        if (/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(s) && !s.includes("..")) {
          return `${PLUGIN_BASE}/refs/${encodeURIComponent(s)}`;
        }
        return "";
      };
      const initialPreviewUrl = resolveInitPreviewUrl(sc.init_image);
      const previewImg = el("img", {
        className: "anima-init-preview",
        alt: "Init image preview",
        src: initialPreviewUrl || "",
        hidden: !initialPreviewUrl,
      });
      const previewPlaceholder = el("div", {
        className: "anima-init-placeholder",
        text: "Chưa chọn",
        hidden: Boolean(initialPreviewUrl),
      });
      const clearInitBtn = el("button", {
        type: "button",
        className: "anima-mini-btn anima-danger",
        text: "Xóa ảnh",
        hidden: !sc.init_image,
      });
      const initPicker = el("select", { className: "text_pole" }, [
        el("option", {
          value: "",
          text: "(Chọn từ ảnh trong chat hoặc Ref)",
          selected: !sc.init_image,
        }),
        chatImages.length > 0
          ? el(
              "optgroup",
              { label: "Ảnh đã tạo trong chat" },
              chatImages.map((img) =>
                el("option", {
                  value: img.value,
                  text: img.label,
                  selected: sc.init_image === img.value,
                }),
              ),
            )
          : null,
        allRefs.length > 0
          ? el(
              "optgroup",
              { label: "Ảnh Ref nhân vật" },
              allRefs.map((r) =>
                el("option", {
                  value: r.filename,
                  text: `${r.char_name} — ${r.wearing_note || r.ref_id}`,
                  selected: sc.init_image === r.filename,
                }),
              ),
            )
          : null,
      ]);
      const initFileInput = el("input", {
        type: "file",
        accept: "image/*",
        className: "text_pole",
      });

      const syncInitPreview = (val) => {
        sc.init_image = val || "";
        const previewUrl = resolveInitPreviewUrl(sc.init_image);
        previewImg.hidden = !previewUrl;
        previewPlaceholder.hidden = Boolean(previewUrl);
        if (previewUrl) previewImg.src = previewUrl;
        else previewImg.removeAttribute("src");
        clearInitBtn.hidden = !sc.init_image;
        markDirty();
      };

      clearInitBtn.addEventListener("click", () => {
        initPicker.value = "";
        initFileInput.value = "";
        syncInitPreview("");
      });
      initPicker.addEventListener("change", () => {
        if (initPicker.value) initFileInput.value = "";
        syncInitPreview(initPicker.value);
      });
      initFileInput.addEventListener("change", async () => {
        const file = initFileInput.files?.[0];
        if (!file) return;
        try {
          const dataUrl = await fileToDataUrl(file);
          initPicker.value = "";
          syncInitPreview(dataUrl);
        } catch (err) {
          showToast(err?.message || "Không đọc được file ảnh.", "err");
        }
      });

      formHost.appendChild(
        el("div", { className: "anima-init-image-box" }, [
          el("div", { className: "anima-init-thumb-wrap" }, [
            previewImg,
            previewPlaceholder,
          ]),
          el("div", { className: "anima-init-controls" }, [
            makeField("Init Image (chọn sẵn)", initPicker),
            el("div", { className: "anima-init-upload-row" }, [
              makeField("Hoặc tải file từ máy", initFileInput),
              clearInitBtn,
            ]),
          ]),
        ]),
      );
    }

    // Dynamic extra_params Rendering
    if (Array.isArray(wf?.extra_params) && wf.extra_params.length > 0) {
      const extrasBox = el("div", { className: "anima-wf-extras-box" });
      if (wf.badge_color) {
        const bg = hexToRgba(wf.badge_color, 0.07);
        const border = hexToRgba(wf.badge_color, 0.32);
        if (bg) extrasBox.style.backgroundColor = bg;
        if (border) extrasBox.style.borderColor = border;
      }

      extrasBox.appendChild(
        el("div", {
          className: "anima-muted",
          text: `Tham số riêng · ${wf.name || wf.id}`,
        }),
      );

      for (const ep of wf.extra_params) {
        if (!ep?.key) continue;
        const label = ep.label || ep.key;
        const currentVal =
          sc.extra_params[ep.key] !== undefined
            ? sc.extra_params[ep.key]
            : ep.default;

        const setExtraValue = (val) => {
          sc.extra_params[ep.key] = val;
          if (supportsSnapRef) {
            if (ep.key === "mode") sc.mode = val;
            if (ep.key === "two_characters") sc.two_characters = Boolean(val);
            if (ep.key === "fidelity") sc.fidelity = Number(val);
          }
          markDirty();
        };

        if (ep.type === "boolean") {
          const chk = el("input", {
            type: "checkbox",
            checked: Boolean(currentVal),
            onChange: () => setExtraValue(chk.checked),
          });
          extrasBox.appendChild(makeCheckboxRow(label, chk));
        } else if (ep.type === "number") {
          const numInput = el("input", {
            className: "text_pole",
            type: "number",
            min: ep.min,
            max: ep.max,
            step: ep.step,
            value: String(currentVal ?? ""),
          });
          numInput.addEventListener("input", () => {
            setExtraValue(Number(numInput.value));
          });
          extrasBox.appendChild(makeField(label, numInput));
        } else if (ep.type === "range") {
          const rangeId = nextFieldId("anima-ep-range");
          const rangeBadge = el("span", {
            className: "anima-badge",
            text: String(currentVal ?? ""),
          });
          const rangeInput = el("input", {
            id: rangeId,
            type: "range",
            min: ep.min ?? "0",
            max: ep.max ?? "1",
            step: ep.step ?? "0.01",
            value: String(currentVal ?? ep.min ?? 0),
          });
          rangeInput.addEventListener("input", () => {
            const num = Number(rangeInput.value);
            setExtraValue(num);
            rangeBadge.textContent = String(num);
          });
          extrasBox.appendChild(
            el("div", { className: "anima-field" }, [
              el("label", { for: rangeId, text: label }),
              el("div", { className: "anima-range-row" }, [
                rangeInput,
                rangeBadge,
              ]),
            ]),
          );
        } else if (ep.type === "select") {
          const opts = Array.isArray(ep.options) ? ep.options : [];
          const sel = el(
            "select",
            { className: "text_pole" },
            opts.map((opt) => {
              const val = typeof opt === "object" ? opt.value : opt;
              const text = typeof opt === "object" ? opt.label ?? opt.value : String(opt);
              return el("option", {
                value: val,
                text,
                selected: String(currentVal) === String(val),
              });
            }),
          );
          sel.addEventListener("change", () => setExtraValue(sel.value));
          extrasBox.appendChild(makeField(label, sel));
        } else if (ep.type === "textarea") {
          const ta = el("textarea", {
            className: "text_pole",
            rows: ep.rows ? String(ep.rows) : "3",
            placeholder: ep.placeholder || "",
          });
          ta.value = String(currentVal ?? "");
          ta.addEventListener("input", () => setExtraValue(ta.value));
          extrasBox.appendChild(makeField(label, ta));
        } else {
          const txt = el("input", {
            className: "text_pole",
            type: "text",
            value: String(currentVal ?? ""),
            placeholder: ep.placeholder || "",
          });
          txt.addEventListener("input", () => setExtraValue(txt.value));
          extrasBox.appendChild(makeField(label, txt));
        }
      }

      formHost.appendChild(extrasBox);
    }

    // Group 1 Enhancer / Detailer LoRAs (Anima family only)
    if (isAnimaFamily && wf?.prompt?.format !== "natural_language") {
      const settingsNow = getSettings();
      const g1 = computeSceneGroup1Loras(sc, wf);
      const is40b =
        Boolean(g1.is_40_block) ||
        is40BlockAnimaCheckpoint(settingsNow.active_checkpoint);
      const activeCount = g1.active_keys.length;
      const defaultMode = settingsNow.group1_lora_mode || "auto";
      const defaultPresetId =
        defaultMode === "preset"
          ? String(settingsNow.default_group1_lora_preset_id || "")
          : "";
      const hasDefaultPreset = Boolean(g1.applied_preset_id);
      const loraBadge = el("span", {
        className: `anima-accordion-badge${is40b && activeCount > 0 ? " is-err" : activeCount > 0 ? " is-ok" : ""}`,
        text: is40b
          ? `40-block · ${activeCount} bật`
          : sc.group1_lora_manual
            ? `${activeCount} bật · Thủ công`
            : hasDefaultPreset
              ? `${activeCount} bật · Mặc định`
              : `${activeCount} bật · ${defaultMode === "off" ? "Off" : "Auto"}`,
      });
      const loraBody = el("div", { className: "anima-lora-body" });
      if (g1.warning) {
        loraBody.appendChild(
          el("div", { className: "anima-cu-warn", text: `⚠ ${g1.warning}` }),
        );
      }
      if (g1.stack_warning) {
        loraBody.appendChild(
          el("div", { className: "anima-cu-warn", text: `⚠ ${g1.stack_warning}` }),
        );
      }

      const syncBlock1IfNeeded = (nextLoras) => {
        const curPos = String(sc.positive_prompt || "").trim();
        if (!curPos) return;
        const assembled = assembleAnimaPrompts({
          positive: curPos,
          negative: sc.negative_prompt || "",
          rating: sc.rating || sc.raw_scene?.rating || "safe",
          pinnedStyleTags: sc.pinned_style_tags || [],
          characterCount:
            Array.isArray(sc.raw_scene?.characters) && sc.raw_scene.characters.length > 0
              ? sc.raw_scene.characters.length
              : sc.two_characters
                ? 2
                : 1,
          activeCheckpoint: getSettings().active_checkpoint,
          supportsNegative: false,
          group1Loras: nextLoras,
        });
        sc.positive_prompt = assembled.positive;
      };

      const loraPresets = Array.isArray(settingsNow.group1_lora_presets)
        ? settingsNow.group1_lora_presets
        : [];
      const matchesLoraPreset = (preset) => {
        if (!preset?.loras || typeof preset.loras !== "object") return false;
        return GROUP1_LORAS.every((spec) => {
          const cur = g1.loras[spec.key] || { on: false, strength: spec.default_strength };
          const p = preset.loras[spec.key] || { on: false, strength: spec.default_strength };
          const curOn = Boolean(cur.on);
          const pOn = Boolean(p.on);
          if (curOn !== pOn) return false;
          if (!curOn) return true;
          return Math.abs((Number(cur.strength) || 0) - (Number(p.strength) || 0)) < 0.005;
        });
      };
      const matchedLoraPreset = loraPresets.find((p) => matchesLoraPreset(p)) || null;
      const isGlobalDefaultMatched = Boolean(
        (matchedLoraPreset && defaultPresetId === matchedLoraPreset.id) ||
          (!sc.group1_lora_manual &&
            ((defaultMode === "auto" && !hasDefaultPreset) ||
              (defaultMode === "off" && activeCount === 0))),
      );
      const isAutoActive =
        !sc.group1_lora_manual && !hasDefaultPreset && defaultMode === "auto";
      const allOffActive =
        (sc.group1_lora_manual || defaultMode === "off") &&
        GROUP1_LORAS.every((spec) => !g1.loras[spec.key]?.on);

      const presetBar = el("div", { className: "anima-chip-group anima-ooc-presets" });
      presetBar.appendChild(
        el("button", {
          type: "button",
          className: `anima-chip${isAutoActive ? " is-active" : ""}`,
          text: defaultMode === "auto" ? "Auto ★" : "Auto",
          title: "Tự động cân chỉnh theo Checkpoint / Mode / Rating",
          onClick: () => {
            if (defaultMode === "auto") {
              sc.group1_lora_manual = false;
              sc.group1_loras = null;
              const next = computeSceneGroup1Loras(sc, wf);
              sc.group1_loras = next.loras;
              syncBlock1IfNeeded(next.loras);
            } else {
              const autoRes = resolveGroup1Loras({
                checkpoint: getSettings().active_checkpoint,
                workflowType: sc.workflow_type,
                isAnima: true,
                isSnapRef: wfSupportsSnapRef(wf),
                snaprefMode: sc.mode || "Character & Style",
                rating: sc.rating || sc.raw_scene?.rating || "safe",
                characterCount:
                  Array.isArray(sc.raw_scene?.characters) && sc.raw_scene.characters.length > 0
                    ? sc.raw_scene.characters.length
                    : sc.two_characters
                      ? 2
                      : 1,
                hasCustomStyle: Boolean(sc.pinned_style_tags?.length),
                width: sc.width,
                height: sc.height,
                mode: "auto",
              });
              sc.group1_loras = autoRes.loras;
              sc.group1_lora_manual = true;
              syncBlock1IfNeeded(autoRes.loras);
            }
            markDirty();
            renderSceneForm();
          },
        }),
      );
      presetBar.appendChild(
        el("button", {
          type: "button",
          className: `anima-chip${allOffActive ? " is-active" : ""}`,
          text: defaultMode === "off" ? "Off ★" : "Off",
          title: "Tắt toàn bộ Group 1 LoRAs cho cảnh này",
          onClick: () => {
            const next = {};
            for (const spec of GROUP1_LORAS) {
              next[spec.key] = { on: false, strength: spec.default_strength };
            }
            sc.group1_loras = next;
            sc.group1_lora_manual = defaultMode !== "off";
            syncBlock1IfNeeded(next);
            markDirty();
            renderSceneForm();
          },
        }),
      );
      for (const preset of loraPresets) {
        if (!preset?.name) continue;
        const isDefault = defaultPresetId === preset.id;
        const isActive =
          (!sc.group1_lora_manual && g1.applied_preset_id === preset.id) ||
          (sc.group1_lora_manual &&
            matchedLoraPreset &&
            matchedLoraPreset.id === preset.id);
        const summary = GROUP1_LORAS.filter((s) => preset.loras?.[s.key]?.on)
          .map((s) => `${s.key}=${preset.loras[s.key].strength}`)
          .join(", ");
        presetBar.appendChild(
          el("button", {
            type: "button",
            className: `anima-chip${isActive ? " is-active" : ""}`,
            text: isDefault ? `${preset.name} ★` : preset.name,
            title: `${summary || preset.name}${isDefault ? " (Mặc định — giữ nguyên trước & sau Run AI)" : ""}`,
            onClick: () => {
              const next = {};
              for (const spec of GROUP1_LORAS) {
                const pSlot = preset.loras?.[spec.key];
                next[spec.key] = {
                  on: Boolean(pSlot?.on),
                  strength: Number.isFinite(Number(pSlot?.strength))
                    ? Math.round(
                        Math.min(
                          spec.max,
                          Math.max(spec.min, Number(pSlot.strength)),
                        ) * 100,
                      ) / 100
                    : spec.default_strength,
                };
              }
              sc.group1_loras = next;
              sc.group1_lora_manual = !isDefault;
              syncBlock1IfNeeded(next);
              markDirty();
              renderSceneForm();
            },
          }),
        );
      }
      loraBody.appendChild(presetBar);

      const rowsWrap = el("div", { className: "anima-lora-rows" });
      for (const spec of GROUP1_LORAS) {
        const state = g1.loras[spec.key] || {
          on: false,
          strength: spec.default_strength,
        };
        const chk = el("input", {
          type: "checkbox",
          checked: Boolean(state.on),
        });
        const strInput = el("input", {
          type: "number",
          className: "text_pole anima-lora-strength",
          min: String(spec.min),
          max: String(spec.max),
          step: String(spec.step),
          value: String(state.strength),
          disabled: !state.on,
        });

        const applyManual = () => {
          const base = computeSceneGroup1Loras(sc, wf).loras;
          sc.group1_loras = { ...base };
          sc.group1_lora_manual = true;
          const nextNum = Number(strInput.value);
          const clamped = Number.isFinite(nextNum)
            ? Math.round(Math.min(spec.max, Math.max(spec.min, nextNum)) * 100) / 100
            : spec.default_strength;
          sc.group1_loras[spec.key] = {
            on: chk.checked,
            strength: clamped,
          };
          strInput.value = String(clamped);
          strInput.disabled = !chk.checked;
          if (spec.key === "masterpiece_v51") {
            syncBlock1IfNeeded(sc.group1_loras);
          }
          markDirty();
          renderSceneForm();
        };

        chk.addEventListener("change", applyManual);
        strInput.addEventListener("change", applyManual);

        rowsWrap.appendChild(
          el("div", { className: "anima-lora-row" }, [
            el("label", { className: "anima-lora-label" }, [
              chk,
              el("span", { text: spec.label }),
            ]),
            strInput,
          ]),
        );
      }
      loraBody.appendChild(rowsWrap);

      const saveLoraPresetBtn = el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "+ Lưu preset",
        onClick: async () => {
          const rawName = await showPromptDialog({
            title: "Lưu Preset Group 1 LoRAs",
            message: "Đặt tên ngắn gọn cho combo LoRA hiện tại (vd: combo_my_style):",
            placeholder: "combo_custom",
            confirmText: "Lưu Preset",
          });
          const name = String(rawName || "").trim();
          if (!name) return;
          const s = getSettings();
          if (!Array.isArray(s.group1_lora_presets)) {
            s.group1_lora_presets = [];
          }
          const snapshot = {};
          for (const spec of GROUP1_LORAS) {
            const cur = g1.loras[spec.key] || { on: false, strength: spec.default_strength };
            snapshot[spec.key] = { on: Boolean(cur.on), strength: Number(cur.strength) };
          }
          const existing = s.group1_lora_presets.find(
            (p) => String(p?.name || "").trim().toLowerCase() === name.toLowerCase(),
          );
          if (existing) {
            existing.loras = snapshot;
            showToast(`Đã cập nhật preset LoRA "${existing.name}".`, "ok");
          } else {
            s.group1_lora_presets.push({
              id: `lora_${slugify(name) || "combo"}_${Date.now().toString(36)}`,
              name,
              loras: snapshot,
            });
            showToast(`Đã lưu preset LoRA "${name}".`, "ok");
          }
          sc.group1_loras = snapshot;
          sc.group1_lora_manual = true;
          saveSettings();
          renderSceneForm();
        },
      });

      const setDefaultLoraBtn = el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: isGlobalDefaultMatched ? "★ Đang mặc định" : "Đặt mặc định",
        disabled: isGlobalDefaultMatched && !sc.group1_lora_manual,
        title:
          "Đặt preset/chế độ hiện tại làm mặc định (giữ nguyên trước và sau khi bấm Run AI)",
        onClick: () => {
          const s = getSettings();
          if (matchedLoraPreset) {
            s.group1_lora_mode = "preset";
            s.default_group1_lora_preset_id = matchedLoraPreset.id;
            sc.group1_lora_manual = false;
            sc.group1_loras = null;
            saveSettings();
            showToast(
              `Đã đặt "${matchedLoraPreset.name}" làm preset LoRA mặc định.`,
              "ok",
            );
          } else if (activeCount === 0) {
            s.group1_lora_mode = "off";
            s.default_group1_lora_preset_id = "";
            sc.group1_lora_manual = false;
            sc.group1_loras = null;
            saveSettings();
            showToast("Đã đặt mặc định tắt toàn bộ Group 1 LoRAs.", "ok");
          } else if (!sc.group1_lora_manual) {
            s.group1_lora_mode = "auto";
            s.default_group1_lora_preset_id = "";
            saveSettings();
            showToast("Đã đặt chế độ Group 1 LoRAs mặc định là Auto.", "ok");
          } else {
            showToast(
              "Hãy bấm '+ Lưu preset' trước rồi chọn 'Đặt mặc định'.",
              "err",
            );
            return;
          }
          renderSceneForm();
        },
      });

      const delLoraPresetBtn = el("button", {
        type: "button",
        className: "anima-mini-btn anima-danger",
        text: "Xóa preset",
        hidden: !matchedLoraPreset,
        onClick: async () => {
          if (!matchedLoraPreset) return;
          const ok = await showConfirmDialog({
            title: "Xóa Preset LoRA?",
            message: `Xóa preset "${matchedLoraPreset.name}"?`,
            confirmText: "Xóa",
            danger: true,
          });
          if (!ok) return;
          const s = getSettings();
          s.group1_lora_presets = (s.group1_lora_presets || []).filter(
            (p) => p.id !== matchedLoraPreset.id,
          );
          if (s.default_group1_lora_preset_id === matchedLoraPreset.id) {
            s.default_group1_lora_preset_id = "";
            s.group1_lora_mode = "auto";
          }
          saveSettings();
          showToast(`Đã xóa preset "${matchedLoraPreset.name}".`, "ok");
          renderSceneForm();
        },
      });

      const autoResetBtn = el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "Về mặc định",
        hidden: !sc.group1_lora_manual,
        onClick: () => {
          sc.group1_lora_manual = false;
          sc.group1_loras = null;
          const next = computeSceneGroup1Loras(sc, wf);
          sc.group1_loras = next.loras;
          syncBlock1IfNeeded(next.loras);
          markDirty();
          renderSceneForm();
        },
      });
      loraBody.appendChild(
        el("div", { className: "anima-ooc-footer" }, [
          el("span", {
            className: "anima-muted",
            text: "Patch vào Power Lora Loader (rgthree); bật Masterpiece v5.1 tự thêm very aesthetic.",
          }),
          el("div", { className: "anima-bar-actions" }, [
            setDefaultLoraBtn,
            saveLoraPresetBtn,
            delLoraPresetBtn,
            autoResetBtn,
          ]),
        ]),
      );

      const initialLoraOpen =
        loraBoxOpen !== null
          ? loraBoxOpen
          : is40b || Boolean(matchedLoraPreset && sc.group1_lora_manual);
      const loraDetails = el(
        "details",
        { className: "anima-lora-box", open: initialLoraOpen },
        [
          el("summary", { className: "anima-lora-summary" }, [
            el("span", {
              text: matchedLoraPreset
                ? `Group 1 Enhancer LoRAs · ${matchedLoraPreset.name}${defaultPresetId === matchedLoraPreset.id ? " ★" : ""}`
                : "Group 1 Enhancer LoRAs",
            }),
            loraBadge,
          ]),
          loraBody,
        ],
      );
      loraDetails.addEventListener("toggle", () => {
        loraBoxOpen = loraDetails.open;
      });
      formHost.appendChild(loraDetails);
    }

    // Sampler / Scheduler / CFG / Steps
    const markCustomPreset = () => {
      sc.preset_id = "custom";
      markDirty();
    };
    const samplerInput = el("input", {
      className: "text_pole",
      type: "text",
      value: sc.sampler,
    });
    samplerInput.addEventListener("input", () => {
      sc.sampler = samplerInput.value.trim();
      markCustomPreset();
    });
    const schedulerInput = el("input", {
      className: "text_pole",
      type: "text",
      value: sc.scheduler,
    });
    schedulerInput.addEventListener("input", () => {
      sc.scheduler = schedulerInput.value.trim();
      markCustomPreset();
    });
    const cfgInput = el("input", {
      className: "text_pole",
      type: "number",
      step: "0.1",
      value: String(sc.cfg),
    });
    cfgInput.addEventListener("input", () => {
      sc.cfg = Number(cfgInput.value);
      markCustomPreset();
    });
    const stepsInput = el("input", {
      className: "text_pole",
      type: "number",
      value: String(sc.steps),
    });
    stepsInput.addEventListener("input", () => {
      sc.steps = Number(stepsInput.value);
      markCustomPreset();
    });

    formHost.appendChild(
      el("div", { className: "anima-row" }, [
        makeField("Sampler", samplerInput),
        makeField("Scheduler", schedulerInput),
        supportsCfg ? makeField("CFG", cfgInput) : null,
        makeField("Steps", stepsInput),
      ]),
    );

    // Seed input with 1-tap Random (-1) button (shared across size modes)
    const seedId = nextFieldId("anima-seed");
    const seedInput = el("input", {
      id: seedId,
      className: "text_pole",
      type: "number",
      value: String(sc.seed),
    });
    seedInput.addEventListener("input", () => {
      sc.seed = Number(seedInput.value);
      markDirty();
    });
    const randomSeedBtn = el("button", {
      type: "button",
      className: "anima-mini-btn anima-seed-rand-btn",
      text: "🎲 -1",
      title: "Đặt seed ngẫu nhiên (-1)",
      onClick: () => {
        sc.seed = -1;
        seedInput.value = "-1";
        markDirty();
      },
    });
    const makeSeedField = (className = "anima-field") =>
      el("div", { className }, [
        el("label", { for: seedId, text: "Seed (-1 = random)" }),
        el("div", { className: "anima-seed-row" }, [seedInput, randomSeedBtn]),
      ]);

    // Dynamic Size Modes
    if (sizeMode === "width_height") {
      const widthInput = el("input", {
        className: "text_pole",
        type: "number",
        value: String(sc.width),
      });
      const heightInput = el("input", {
        className: "text_pole",
        type: "number",
        value: String(sc.height),
      });
      const aspectBar = el("div", { className: "anima-chip-group" });
      const syncAspectChips = () => {
        aspectBar.textContent = "";
        for (const p of ASPECT_PRESETS) {
          const isMatch =
            Number(sc.width) === p.width && Number(sc.height) === p.height;
          aspectBar.appendChild(
            el("button", {
              type: "button",
              className: `anima-chip${isMatch ? " is-active" : ""}`,
              text: p.label,
              onClick: () => {
                sc.width = p.width;
                sc.height = p.height;
                widthInput.value = String(p.width);
                heightInput.value = String(p.height);
                markDirty();
                syncAspectChips();
                syncCuWarning();
              },
            }),
          );
        }
      };
      widthInput.addEventListener("input", () => {
        sc.width = Number(widthInput.value);
        markDirty();
        syncAspectChips();
        syncCuWarning();
      });
      heightInput.addEventListener("input", () => {
        sc.height = Number(heightInput.value);
        markDirty();
        syncAspectChips();
        syncCuWarning();
      });
      syncAspectChips();

      formHost.appendChild(
        el("div", { className: "anima-field" }, [
          el("label", { text: "Tỉ lệ nhanh (Aspect Ratio)" }),
          aspectBar,
        ]),
      );
      formHost.appendChild(
        el("div", { className: "anima-row" }, [
          makeField("Width", widthInput),
          makeField("Height", heightInput),
          makeSeedField("anima-field anima-field-full"),
        ]),
      );
    } else if (sizeMode === "resolution_selector") {
      const ratioSelect = el(
        "select",
        { className: "text_pole" },
        RESOLUTION_SELECTOR_RATIOS.map((r) =>
          el("option", {
            value: r,
            text: r,
            selected: sc.aspect_ratio === r,
          }),
        ),
      );
      ratioSelect.addEventListener("change", () => {
        sc.aspect_ratio = ratioSelect.value;
        markDirty();
      });

      const mpInput = el("input", {
        className: "text_pole",
        type: "number",
        min: "0.2",
        max: "4.0",
        step: "0.1",
        value: String(sc.megapixels ?? 1.0),
      });
      const mpRange = el("input", {
        type: "range",
        min: "0.2",
        max: "4.0",
        step: "0.1",
        value: String(sc.megapixels ?? 1.0),
      });
      mpInput.addEventListener("input", () => {
        sc.megapixels = Number(mpInput.value);
        mpRange.value = String(sc.megapixels);
        markDirty();
        syncCuWarning();
      });
      mpRange.addEventListener("input", () => {
        sc.megapixels = Number(mpRange.value);
        mpInput.value = String(sc.megapixels);
        markDirty();
        syncCuWarning();
      });

      const multipleInput = el("input", {
        className: "text_pole",
        type: "number",
        step: "8",
        value: String(sc.multiple ?? 64),
      });
      multipleInput.addEventListener("input", () => {
        sc.multiple = Number(multipleInput.value);
        markDirty();
      });

      formHost.appendChild(
        el("div", { className: "anima-row" }, [
          makeField("Aspect Ratio", ratioSelect),
          el("div", { className: "anima-field" }, [
            el("label", { text: "Megapixels" }),
            el("div", { className: "anima-range-row" }, [mpRange, mpInput]),
          ]),
        ]),
      );
      formHost.appendChild(
        el("div", { className: "anima-row" }, [
          makeField("Multiple", multipleInput),
          makeSeedField(),
        ]),
      );
    } else {
      // auto_from_image
      formHost.appendChild(
        el("div", { className: "anima-row anima-row-stack-mobile" }, [
          el("div", { className: "anima-field" }, [
            el("label", { text: "Kích thước" }),
            el("div", {
              className: "anima-muted",
              text: "Tự động theo kích thước ảnh đầu vào (bật custom_size trong Tham số riêng nếu muốn chỉnh tay).",
            }),
          ]),
          makeSeedField(),
        ]),
      );
    }

    // Prompt Guardrails
    const promptFormat = wf?.prompt?.format || "tags";
    const configuredTagLimit = Number(wf?.prompt?.tag_limit);
    const isTagFormat =
      (promptFormat === "tags" || promptFormat === "danbooru") &&
      Number.isFinite(configuredTagLimit) &&
      configuredTagLimit > 0;
    const isNatural = promptFormat === "natural_language";

    const posArea = el("textarea", { className: "text_pole", rows: "3" });
    posArea.value = sc.positive_prompt;

    let promptMetaNode = null;
    if (isTagFormat) {
      const tagLimit = configuredTagLimit;
      const meterFill = el("div", { className: "anima-tag-meter-fill" });
      const tagBadge = el("span", { className: "anima-tag-count", text: "" });
      const updateTagBadge = () => {
        const count = countPromptTags(posArea.value);
        const over = count > tagLimit;
        const pct = Math.min(100, Math.round((count / tagLimit) * 100));
        meterFill.style.width = `${pct}%`;
        meterFill.className = `anima-tag-meter-fill${over ? " is-warn" : ""}`;
        tagBadge.className = `anima-tag-count${over ? " is-warn" : ""}`;
        tagBadge.textContent = over
          ? `${count} / ${tagLimit} tags (vượt ngưỡng)`
          : `${count} / ${tagLimit} tags`;
      };
      posArea.addEventListener("input", () => {
        sc.positive_prompt = posArea.value;
        markDirty();
        updateTagBadge();
      });
      updateTagBadge();
      promptMetaNode = el("div", { className: "anima-tag-meter-wrap" }, [
        el("div", { className: "anima-tag-meter" }, [meterFill]),
        tagBadge,
      ]);
    } else if (isNatural) {
      const charBadge = el("span", { className: "anima-muted", text: "" });
      const updateCharBadge = () => {
        const len = String(posArea.value || "").trim().length;
        charBadge.textContent = `Ngôn ngữ tự nhiên · ${len} ký tự`;
      };
      posArea.addEventListener("input", () => {
        sc.positive_prompt = posArea.value;
        markDirty();
        updateCharBadge();
      });
      updateCharBadge();
      promptMetaNode = el("div", { className: "anima-toolbar" }, [charBadge]);
    } else {
      posArea.addEventListener("input", () => {
        sc.positive_prompt = posArea.value;
        markDirty();
      });
    }

    const rerunBtn = el("button", {
      type: "button",
      className: "anima-mini-btn anima-rerun-btn",
      text: "Re-run Worker Prompt",
      hidden: !requiresAiPrompt,
      disabled: busy,
      onClick: async () => {
        if (busy) return;
        activeAbort = new AbortController();
        setBusy(true, {
          mode: "llm",
          statusText: `Đang gọi lại Worker cho Scene ${activeIdx + 1}...`,
        });
        let succeeded = false;
        try {
          const routed = buildRerunRouted(sc, allRefs, previewSnippet);
          const worker = await runWorkerForScene(routed, activeAbort.signal);
          sc.positive_prompt = worker.positive;
          sc.negative_prompt = worker.negative;
          sc.character_ids = routed.character_ids || [];
          sc.pinned_style_tags = Array.isArray(routed.pinned_style_tags)
            ? [...routed.pinned_style_tags]
            : [];
          sc.stripped_score_tags = worker.stripped_score_tags || [];
          sc.group1_loras = routed.group1_loras
            ? { ...routed.group1_loras }
            : sc.group1_loras;
          sc.debug_info = {
            ...(sc.debug_info || {}),
            checkpoint_name: getSettings().active_checkpoint || "",
            worker: buildWorkerDebugEntry(worker),
          };
          succeeded = true;
          markDirty();
          statusLine.className = "anima-status is-ok";
          const stripNote =
            worker.stripped_score_tags.length > 0
              ? ` · Đã lọc: ${worker.stripped_score_tags.join(", ")}`
              : "";
          const doneMsg = `Đã viết lại prompt Scene ${activeIdx + 1} (${routed.workflow_type})${stripNote}`;
          statusLine.textContent = doneMsg;
          if (isMinimized) {
            showToast("AI Pipeline đã xong! Bấm pill để duyệt.", "ok");
            setMinimizedModal({
              mesId,
              status: "done",
              label: "AI Pipeline đã xong! Bấm để duyệt.",
              onRestore: restoreModal,
              restore: restoreModal,
            });
            renderJobPill();
          }
        } catch (err) {
          statusLine.className = "anima-status is-err";
          statusLine.textContent =
            err.name === "AbortError"
              ? "Đã hủy Re-run Worker."
              : `Lỗi Re-run Worker: ${err.message || err}`;
          if (isMinimized && err.name !== "AbortError") {
            showToast("Lỗi AI Pipeline! Bấm pill để xem.", "err");
            setMinimizedModal({
              mesId,
              status: "error",
              label: "Lỗi AI Pipeline · Bấm để xem",
              onRestore: restoreModal,
              restore: restoreModal,
            });
            renderJobPill();
          }
        } finally {
          activeAbort = null;
          setBusy(false);
          if (succeeded) renderSceneForm();
        }
      },
    });

    const stripInfo =
      Array.isArray(sc.stripped_score_tags) && sc.stripped_score_tags.length > 0
        ? el("span", {
            className: "anima-muted",
            text: `Đã lọc: ${sc.stripped_score_tags.join(", ")}`,
          })
        : null;

    if (requiresAiPrompt || stripInfo) {
      formHost.appendChild(
        el("div", { className: "anima-toolbar" }, [
          requiresAiPrompt ? rerunBtn : null,
          stripInfo,
        ]),
      );
    }
    formHost.appendChild(makeField("POSITIVE Prompt", posArea));
    if (promptMetaNode) formHost.appendChild(promptMetaNode);

    if (supportsNeg) {
      const negArea = el("textarea", { className: "text_pole", rows: "2" });
      negArea.value = sc.negative_prompt;
      negArea.addEventListener("input", () => {
        sc.negative_prompt = negArea.value;
        markDirty();
      });
      formHost.appendChild(makeField("NEGATIVE Prompt", negArea));
    }

    if (getSettings().debug_mode && sc.debug_info) {
      formHost.appendChild(
        renderDebugInfoBox({
          title: "Debug · LLM Models & Raw Responses",
          debugInfo: sc.debug_info,
          checkpoint: isAnimaFamily ? getSettings().active_checkpoint : "",
        }),
      );
    }
  };

  const enqueueSelectedScenes = async ({ fromAuto = false } = {}) => {
    const chosen = scenes
      .map((sc, idx) => ({ sc, sceneNumber: idx + 1 }))
      .filter(({ sc }) => sc.selected);
    if (chosen.length === 0) {
      statusLine.className = "anima-status is-err";
      statusLine.textContent = "Chưa tích chọn cảnh nào để tạo.";
      return false;
    }

    const payloads = chosen.map(({ sc, sceneNumber }) =>
      buildScenePayload(sc, sceneNumber),
    );
    genBtn.disabled = true;
    statusLine.className = "anima-status";
    statusLine.textContent = `Đang gửi ${payloads.length} job vào hàng đợi nền...`;
    try {
      await enqueueJobs(payloads);
      showToast(
        fromAuto
          ? `Run AI xong — đã tự gửi ${payloads.length} job chạy nền!`
          : `Đã gửi ${payloads.length} job chạy nền! Bạn có thể tiếp tục chat.`,
        "ok",
      );
      close({ discardDraft: true });
      return true;
    } catch (err) {
      genBtn.disabled = false;
      if (isMinimized) {
        restoreModal();
      }
      statusLine.className = "anima-status is-err";
      statusLine.textContent = `Lỗi gửi hàng đợi: ${err.message || err}`;
      return false;
    }
  };

  runPipelineBtn.addEventListener("click", async () => {
    if (busy) return;
    if (isDirty && getSettings().confirm_run_ai !== false) {
      const ok = await showConfirmDialog({
        title: "Chạy lại AI Pipeline?",
        message:
          "Kết quả từ Run AI sẽ thay thế danh sách cảnh và prompt bạn đang chỉnh sửa hiện tại.",
        confirmText: "Chạy Run AI",
      });
      if (!ok) return;
    }
    activeAbort = new AbortController();
    setBusy(true, {
      mode: "llm",
      statusText: "Đang khởi chạy Pipeline 3 tầng...",
    });
    if (getSettings().auto_minimize_on_run_ai) {
      minimizeModal();
    }
    let pipelineOk = false;
    let orchAttempts = 1;
    try {
      const out = await runFullPipeline(mesId, {
        signal: activeAbort.signal,
        orchestratorNote: orchNote,
        onProgress: (msgText) => {
          statusLine.textContent = msgText;
          if (isMinimized) {
            setMinimizedModal({
              mesId,
              status: "running",
              label: msgText,
              onRestore: restoreModal,
              restore: restoreModal,
            });
            renderJobPill();
          }
        },
      });
      scenes = out.scenes.map(({ rawScene, routed, worker }) =>
        routedToSceneDraft(rawScene, routed, worker, out.orchestrator),
      );
      orchAttempts = out.orchestrator.attempts || 1;
      activeIdx = 0;
      markDirty();
      renderTabs();
      renderSceneForm();
      pipelineOk = true;
    } catch (err) {
      statusLine.className = "anima-status is-err";
      statusLine.textContent =
        err.name === "AbortError"
          ? "Đã hủy AI Pipeline."
          : `Lỗi AI Pipeline: ${err.message || err}`;
      if (isMinimized && err.name !== "AbortError") {
        showToast("Lỗi AI Pipeline! Bấm pill để xem.", "err");
        setMinimizedModal({
          mesId,
          status: "error",
          label: "Lỗi AI Pipeline · Bấm để xem",
          onRestore: restoreModal,
          restore: restoreModal,
        });
        renderJobPill();
      }
    } finally {
      activeAbort = null;
      setBusy(false);
    }

    if (!pipelineOk) return;

    if (getSettings().auto_enqueue_after_run_ai && scenes.some((s) => s.selected)) {
      await enqueueSelectedScenes({ fromAuto: true });
      return;
    }

    statusLine.className = "anima-status is-ok";
    statusLine.textContent = `Hoàn tất AI Pipeline: ${scenes.length} cảnh (Orchestrator ${orchAttempts} lần thử). Hãy duyệt trước khi bấm Gửi chạy nền.`;
    if (isMinimized) {
      showToast("AI Pipeline đã xong! Bấm pill để duyệt.", "ok");
      setMinimizedModal({
        mesId,
        status: "done",
        label: "AI Pipeline đã xong! Bấm để duyệt.",
        onRestore: restoreModal,
        restore: restoreModal,
      });
      renderJobPill();
    }
  });

  stopBtn.addEventListener("click", () => {
    stopBtn.disabled = true;
    if (activeAbort) activeAbort.abort();
    if (activeMode === "llm") {
      statusLine.className = "anima-status is-err";
      statusLine.textContent = "Đang hủy lời gọi LLM...";
    }
  });

  dryBtn.addEventListener("click", async () => {
    const payloads = scenes
      .map((sc, idx) => ({ sc, sceneNumber: idx + 1 }))
      .filter(({ sc }) => sc.selected)
      .map(({ sc, sceneNumber }) => buildScenePayload(sc, sceneNumber));
    const text = JSON.stringify(payloads, null, 2);
    dryRunBox.textContent = text;
    dryRunBox.hidden = false;
    const copied = await copyToClipboard(
      text,
      `Đã copy JSON của ${payloads.length} cảnh.`,
    );
    statusLine.className = copied ? "anima-status is-ok" : "anima-status";
    statusLine.textContent = copied
      ? `Đã copy JSON của ${payloads.length} cảnh (không gọi ComfyUI).`
      : `Đã hiển thị JSON của ${payloads.length} cảnh bên dưới.`;
  });

  genBtn.addEventListener("click", async () => {
    if (busy) return;
    await enqueueSelectedScenes({ fromAuto: false });
  });

  renderTabs();
  renderSceneForm();

  const actionStrip = el("div", { className: "anima-modal-action-strip" }, [
    el("div", { className: "anima-bar-actions" }, [runPipelineBtn, testModePill]),
    resetDraftBtn,
  ]);

  backdrop.appendChild(
    el(
      "div",
      {
        className: "anima-modal anima-modal-wide",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": `Anima Preview Message #${mesId}`,
      },
      [
        el("div", { className: "anima-modal-header" }, [
          el("div", { className: "anima-modal-title" }, [
            el("strong", { text: `Anima · Message #${mesId}` }),
          ]),
          el("div", { className: "anima-modal-header-actions" }, [
            minimizeBtn,
            el("button", {
              type: "button",
              className: "anima-icon-close",
              text: "×",
              "aria-label": "Đóng",
              onClick: () => close(),
            }),
          ]),
        ]),
        el("div", { className: "anima-modal-body" }, [
          el("div", {
            className: "anima-snippet",
            text: previewSnippet || "(Tin nhắn rỗng)",
          }),
          actionStrip,
          orchNoteBox,
          tabBar,
          formHost,
          progressTrack,
          statusLine,
          dryRunBox,
        ]),
        el("div", { className: "anima-modal-footer" }, [
          stopBtn,
          dryBtn,
          cancelBtn,
          genBtn,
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
