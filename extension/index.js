(() => {
  const EXT_KEY = "anima_image";
  const PLUGIN_BASE = "/api/plugins/anima-bridge";
  const MAX_REF_BYTES = 10 * 1024 * 1024;

  const CHECKPOINTS = [
    "anima-aesthetic-v1.1.safetensors",
    "Anima-2.9B-preview-v1.safetensors",
    "AnimaYume_v15_base.safetensors",
    "anima-base-v1.0.safetensors",
  ];

  const DEFAULT_NEGATIVE_PROMPT = [
    "worst quality, low quality, artist name, blurry, jpeg artifacts, chromatic aberration,",
    "bad anatomy, extra fingers, deformed hands, watermark, signature, text,",
    "3d, photorealistic, bad proportions, cropped leg",
  ].join(" ");

  const SAMPLER_PRESETS = [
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

  function countPromptTags(text) {
    const tagBlock =
      String(text || "")
        .trim()
        .split(/\r?\n\s*\r?\n/)[0] || "";
    return tagBlock
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean).length;
  }

  function getAllRegisteredRefs() {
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

  function createSceneDraft(index, snippet = "", workflowType = "anima_t2i") {
    const preset =
      workflowType === "anima_snapref_v3"
        ? SAMPLER_PRESETS[1]
        : SAMPLER_PRESETS[0];
    return {
      selected: true,
      scene_index: index,
      workflow_type: workflowType,
      preset_id: preset.id,
      sampler: preset.sampler,
      scheduler: preset.scheduler,
      cfg: preset.cfg,
      steps: preset.steps,
      width: 512,
      height: 320,
      seed: -1,
      mode: "Character & Style",
      two_characters: false,
      fidelity: 0.9,
      ref_1: "",
      ref_2: "",
      positive_prompt: `1girl, solo, test scene ${index}, ${snippet.slice(0, 60)}`,
      negative_prompt:
        getSettings().default_negative_prompt || DEFAULT_NEGATIVE_PROMPT,
    };
  }
  const POS_RANK = { left: 0, center: 1, right: 2, background: 3 };
  const SCORE_STRIP_CKPTS = ["anima-aesthetic-v1.1", "anima-2.9b-preview-v1"];

  function getConnectionProfiles() {
    const profiles = getCtx()?.extensionSettings?.connectionManager?.profiles;
    return Array.isArray(profiles) ? profiles : [];
  }

  function extractJsonObject(rawText) {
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

  function validateOrchestratorOutput(obj, registry) {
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
        } else if (
          c.matched_ref_id !== null &&
          c.matched_ref_id !== undefined
        ) {
          errors.push(
            `scenes[${si}].characters[${ci}] có matched_ref_id nhưng character_id là null.`,
          );
        }
      });
    });

    return { ok: errors.length === 0, errors };
  }

  // Tầng 2: Deterministic Router & Context Builder (0 token)
  function routeScene(scene, registry, options = {}) {
    const mode = options.modeOverride || "Character & Style";
    const keepStyleInSnapRef = mode === "Character";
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
    const useT2I =
      scene.use_ref_recommended === false ||
      withRef.length === 0 ||
      resolved.length > 2;

    const baseEnv = {
      action_and_pose: String(scene.action_and_pose || ""),
      environment_3_layers: scene.environment_3_layers || {
        foreground: "",
        midground: "",
        background: "",
      },
      lighting_and_mood: String(scene.lighting_and_mood || ""),
      camera_framing: String(scene.camera_framing || ""),
      rating: String(scene.rating || "safe"),
    };
    const characterIds = Array.from(
      new Set(resolved.filter((x) => x.rec).map((x) => x.rec.id)),
    );

    if (useT2I) {
      const preset = SAMPLER_PRESETS[0]; // HYBRID CFG 4.0
      return {
        scene_index: scene.scene_index || 1,
        workflow_type: "anima_t2i",
        guide_key: "t2i_guide_text",
        preset_id: preset.id,
        sampler: preset.sampler,
        scheduler: preset.scheduler,
        cfg: preset.cfg,
        steps: preset.steps,
        snapref_params: null,
        refs: [],
        character_ids: characterIds,
        worker_payload: {
          workflow: "anima_t2i",
          characters: resolved.map((x) => ({
            display_name: x.raw.display_name || x.rec?.name || "character",
            position_hint: x.raw.position_hint || "center",
            identity_tags: x.rec?.identity_tags || "",
            style_tags: x.rec?.style_tags || "",
            current_outfit_description: x.raw.current_outfit_description || "",
          })),
          ...baseEnv,
        },
      };
    }

    // Nhánh SnapRef v3 (1 hoặc 2 nhân vật, có ít nhất 1 ref)
    const preset = SAMPLER_PRESETS[1]; // euler_ancestral_cfg_pp + beta CFG 2.3
    const sortedWithRef = [...withRef].sort(
      (a, b) =>
        (POS_RANK[a.raw.position_hint] ?? 1) -
        (POS_RANK[b.raw.position_hint] ?? 1),
    );
    const twoChars = resolved.length === 2;
    const allRefsMatchOutfit = sortedWithRef.every((x) =>
      Boolean(x.raw.outfit_matches_ref),
    );
    const fidelity = allRefsMatchOutfit ? 0.9 : 0.65;
    const refs = sortedWithRef.slice(0, 2).map((x) => x.ref.filename);

    const payloadChars = resolved.map((x) => {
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
        // Nhân vật không có ref trong cảnh 2 người -> giữ identity + outfit
        entry.identity_tags = x.rec?.identity_tags || "";
        entry.current_outfit_description =
          x.raw.current_outfit_description || "";
      } else if (!outfitMatches) {
        // Đổi đồ -> bỏ identity, nạp cờ OUTFIT_SWAP_MODE + trang phục mới
        entry.outfit_swap_mode = true;
        entry.current_outfit_description =
          x.raw.current_outfit_description || "";
      }
      if (keepStyleInSnapRef && x.rec?.style_tags) {
        entry.style_tags = x.rec.style_tags;
      }
      return entry;
    });

    return {
      scene_index: scene.scene_index || 1,
      workflow_type: "anima_snapref_v3",
      guide_key: "snapref_guide_text",
      preset_id: preset.id,
      sampler: preset.sampler,
      scheduler: preset.scheduler,
      cfg: preset.cfg,
      steps: preset.steps,
      snapref_params: {
        mode,
        two_characters: twoChars,
        fidelity,
      },
      refs,
      character_ids: characterIds,
      worker_payload: {
        workflow: "anima_snapref_v3",
        snapref_mode: mode,
        two_characters: twoChars,
        outfit_swap_mode: !allRefsMatchOutfit,
        characters: payloadChars,
        ...baseEnv,
      },
    };
  }

  function stripScoreTags(prompt, checkpoint) {
    const lower = String(checkpoint || "").toLowerCase();
    if (!SCORE_STRIP_CKPTS.some((k) => lower.includes(k))) {
      return { text: String(prompt || "").trim(), removed: [] };
    }
    const removed = [];
    const kept = String(prompt || "")
      .split(",")
      .map((s) => s.trim())
      .filter((tag) => {
        if (!tag) return false;
        if (/^\(?score_[a-z0-9_]+(?::[\d.]+)?\)?$/i.test(tag)) {
          removed.push(tag);
          return false;
        }
        return true;
      });
    return { text: kept.join(", "), removed };
  }

  function stripCodeFences(s) {
    return String(s || "")
      .replace(/^\s*`{3,}[a-z0-9_-]*\s*/i, "")
      .replace(/\s*`{3,}\s*$/i, "")
      .replace(/^\s*`{3,}[a-z0-9_-]*\s*$/gm, "")
      .trim();
  }

  function parseWorkerOutput(rawText, activeCheckpoint, workflowType) {
    const cleaned = String(rawText || "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .trim();
    const m = cleaned.match(
      /(?:\*\*)?POSITIVE:(?:\*\*)?\s*([\s\S]*?)(?:\r?\n\s*(?:---\s*\r?\n\s*)?(?:\*\*)?NEGATIVE:(?:\*\*)?\s*([\s\S]*))?$/i,
    );
    if (!m || !m[1]?.trim()) {
      return {
        ok: false,
        error: "Không tìm thấy khối POSITIVE: trong phản hồi Worker.",
      };
    }
    const rawPos = stripCodeFences(m[1]);
    if (!rawPos) {
      return {
        ok: false,
        error: "Khối POSITIVE: rỗng sau khi loại bỏ code fence.",
      };
    }
    const rawNeg =
      stripCodeFences(m[2] || "") ||
      getSettings().default_negative_prompt ||
      DEFAULT_NEGATIVE_PROMPT;
    const { text: positive, removed } = stripScoreTags(
      rawPos,
      activeCheckpoint,
    );
    const tagCount = countPromptTags(positive);
    const tagLimit = workflowType === "anima_snapref_v3" ? 40 : 48;
    return {
      ok: true,
      positive,
      negative: rawNeg,
      stripped_score_tags: removed,
      tag_count: tagCount,
      tag_limit: tagLimit,
      over_limit: tagCount > tagLimit,
    };
  }

  // Vị trí: thêm NGAY TRƯỚC dòng globalThis.__animaDebug = { ... };

  function extractLlmText(res) {
    if (typeof res === "string") return res;
    if (typeof res?.content === "string") return res.content;
    const alt = res?.choices?.[0]?.message?.content;
    if (typeof alt === "string") return alt;
    return "";
  }

  async function callProfileLLM(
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

  function buildOrchestratorMessages(mesId) {
    const ctx = getCtx();
    const settings = getSettings();
    const targetMsg = ctx?.chat?.[mesId];
    if (!targetMsg) throw new Error(`Không tìm thấy tin nhắn #${mesId}.`);

    const winSize = Math.max(0, Number(settings.context_window_messages) || 0);
    const recent = [];
    for (let i = mesId - 1; i >= 0 && recent.length < winSize; i--) {
      const m = ctx.chat[i];
      if (!m || m.is_system) continue;
      const speaker = m.is_user ? ctx.name1 || "User" : m.name || "Character";
      recent.unshift(`[${speaker}]: ${String(m.mes || "").trim()}`);
    }

    // Chỉ gửi id, name, aliases, character_definition và refs rút gọn (không gửi identity_tags / style_tags / guides)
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

    const systemPrompt = [
      "You are a visual scene director for anime illustration generation.",
      "Analyze ONLY the target message (using recent messages solely for context and outfit changes).",
      "Rules:",
      "1. Split into multiple scenes only when there are distinct moments, locations, or focal compositions.",
      "2. Never invent hardcoded default outfits. Derive current_outfit_description dynamically from character_definition and recent context.",
      '3. Only set character_id to an exact "id" from character_index, or null for unlisted/side characters.',
      '4. Only set matched_ref_id to an exact "ref_id" belonging to that character, or null if none fit.',
      "5. Set outfit_matches_ref=true ONLY if current_outfit_description matches that ref's wearing_note; otherwise false.",
      '6. Use position_hint ("left"|"center"|"right"|"background") so 2-character scenes have clear left/right staging.',
      "7. Output STRICT JSON ONLY matching the schema below (no prose outside JSON).",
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
            rating: "safe | sensitive | nsfw",
          },
        ],
      }),
    ].join("\n");

    const targetSpeaker = targetMsg.is_user
      ? ctx.name1 || "User"
      : targetMsg.name || "Character";
    const userPayload = {
      character_index: characterIndex,
      recent_context: recent,
      target_message: `[${targetSpeaker}]: ${String(targetMsg.mes || "").trim()}`,
    };

    return [
      { role: "system", content: systemPrompt },
      { role: "user", content: JSON.stringify(userPayload, null, 2) },
    ];
  }

  // Tầng 1: Orchestrator (parse JSON + validate + retry tối đa 1 lần)
  async function runOrchestrator(mesId, signal) {
    const settings = getSettings();
    const profileId = settings.orchestrator_profile_id;
    const registry = settings.characters || [];
    const baseMessages = buildOrchestratorMessages(mesId);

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
        if (validation.ok) return { parsed, raw, attempts: attempt + 1 };
        lastError = validation.errors.join("; ");
      } catch (err) {
        lastError = err.message || String(err);
      }
    }
    throw new Error(`Orchestrator lỗi JSON/schema sau 2 lần thử: ${lastError}`);
  }

  function buildWorkerMessages(routedScene) {
    const settings = getSettings();
    const guideText = String(settings[routedScene.guide_key] || "").trim();
    if (!guideText) {
      const name =
        routedScene.guide_key === "snapref_guide_text"
          ? "anima-snapref-en.txt"
          : "anima-t2i-en.txt";
      throw new Error(`Chưa nạp guide "${name}" trong Settings → Anima Image.`);
    }

    const systemPrompt = [
      guideText,
      "",
      "---",
      `ACTIVE_CHECKPOINT: ${settings.active_checkpoint}`,
      "OUTPUT FORMAT (strict, no extra commentary):",
      "POSITIVE: <final positive prompt>",
      "NEGATIVE: <final negative prompt>",
    ].join("\n");

    return [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: JSON.stringify(routedScene.worker_payload, null, 2),
      },
    ];
  }

  // Tầng 3: Worker Prompt Writer
  async function runWorkerForScene(routedScene, signal) {
    const settings = getSettings();
    const profileId = settings.worker_profile_id;
    const messages = buildWorkerMessages(routedScene);
    const raw = await callProfileLLM(profileId, messages, signal);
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
    return { ...parsed, raw };
  }

  async function runFullPipeline(mesId, { signal, onProgress } = {}) {
    const settings = getSettings();
    onProgress?.(
      "Tầng 1: Đang gọi Orchestrator phân tích cảnh & trang phục...",
    );
    const orch = await runOrchestrator(mesId, signal);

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

  //chore: delete after debug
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
  };

  let editingState = null;
  let initialized = false;
  let fieldSeq = 0;

  function getCtx() {
    return globalThis.SillyTavern?.getContext?.() || null;
  }

  function getAuthHeaders(isJson = false) {
    const ctx = getCtx();
    const headers =
      typeof ctx?.getRequestHeaders === "function"
        ? { ...ctx.getRequestHeaders() }
        : {};
    if (isJson) headers["Content-Type"] = "application/json";
    else delete headers["Content-Type"];
    return headers;
  }

  function getSettings() {
    const ctx = getCtx();
    if (
      !ctx.extensionSettings[EXT_KEY] ||
      typeof ctx.extensionSettings[EXT_KEY] !== "object"
    ) {
      ctx.extensionSettings[EXT_KEY] = {};
    }
    const s = ctx.extensionSettings[EXT_KEY];
    if (typeof s.global_hide_images !== "boolean") s.global_hide_images = false;
    if (!CHECKPOINTS.includes(s.active_checkpoint))
      s.active_checkpoint = CHECKPOINTS[0];
    if (typeof s.default_negative_prompt !== "string")
      s.default_negative_prompt = DEFAULT_NEGATIVE_PROMPT;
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
    return s;
  }

  function saveSettings() {
    getCtx()?.saveSettingsDebounced?.();
  }

  async function persistChat() {
    const ctx = getCtx();
    if (typeof ctx?.saveChat === "function") await ctx.saveChat();
    else if (typeof ctx?.saveChatConditional === "function")
      await ctx.saveChatConditional();
  }

  function getSafeChatId() {
    const ctx = getCtx();
    if (typeof ctx?.getCurrentChatId === "function") {
      const id = ctx.getCurrentChatId();
      if (id) return String(id);
    }
    return String(ctx?.chatId || "default_chat");
  }

  function slugify(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[đĐ]/g, "d")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48);
  }

  function isSafeImageUrl(url) {
    return (
      typeof url === "string" &&
      /^\/user\/images\/[a-zA-Z0-9_./-]+$/.test(url) &&
      !url.includes("..")
    );
  }

  function isSafeRefUrl(filename) {
    return (
      typeof filename === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(filename) &&
      !filename.includes("..")
    );
  }

  function getMessageStore(msg, create = false) {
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

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Không đọc được file ảnh"));
      reader.readAsDataURL(file);
    });
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "value") node.value = v;
      else if (k === "checked") node.checked = Boolean(v);
      else if (k === "disabled") node.disabled = Boolean(v);
      else if (k === "selected") node.selected = Boolean(v);
      else if (k === "hidden") node.hidden = Boolean(v);
      else if (k === "multiple") node.multiple = Boolean(v);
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

  function makeField(labelText, control, className = "anima-field") {
    const id = control.id || `anima-field-${++fieldSeq}`;
    control.id = id;
    return el("div", { className }, [
      el("label", { for: id, text: labelText }),
      control,
    ]);
  }

  function makeCheckboxRow(labelText, checkbox) {
    const id = checkbox.id || `anima-field-${++fieldSeq}`;
    checkbox.id = id;
    return el("div", { className: "anima-checkbox-row" }, [
      checkbox,
      el("label", { for: id, text: labelText }),
    ]);
  }

  function getStCharacters() {
    const list = getCtx()?.characters;
    return Array.isArray(list) ? list : [];
  }

  function getStCardByAvatar(avatar) {
    if (!avatar) return null;
    return getStCharacters().find((c) => c?.avatar === avatar) || null;
  }

  function getActiveCardAvatar() {
    const rawIdx = getCtx()?.characterId;
    if (rawIdx === undefined || rawIdx === null || rawIdx === "") return null;
    const idx = Number(rawIdx);
    return Number.isInteger(idx)
      ? getStCharacters()[idx]?.avatar || null
      : null;
  }

  function extractCardDefinition(card) {
    if (!card) return "";
    const desc = String(
      card.description ?? card.data?.description ?? "",
    ).trim();
    const pers = String(
      card.personality ?? card.data?.personality ?? "",
    ).trim();
    return [desc, pers].filter(Boolean).join("\n\n");
  }

  // ---- Render ảnh nhúng cuối tin nhắn ----
  function renderMessageGallery(mesEl, mesId) {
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

    const container = el("div", {
      className: `anima-msg-gallery${isHidden ? " is-collapsed" : ""}`,
      "data-anima-mesid": String(mesId),
    });

    const labelText = settings.global_hide_images
      ? `${store.items.length} ảnh (đang ẩn toàn cục)`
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
    const galleryBtn = el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Gallery",
      onClick: () => openGalleryDrawer(),
    });

    container.appendChild(
      el("div", { className: "anima-msg-bar" }, [
        el("span", { className: "anima-badge", text: `Anima · ${labelText}` }),
        el("div", { className: "anima-bar-actions" }, [galleryBtn, toggleBtn]),
      ]),
    );

    if (!isHidden) {
      const grid = el("div", { className: "anima-img-grid" });
      for (const item of store.items) {
        if (!isSafeImageUrl(item.image_url)) continue;
        const link = el(
          "a",
          {
            href: item.image_url,
            target: "_blank",
            rel: "noopener noreferrer",
            title: item.positive_prompt || "",
          },
          [
            el("img", {
              src: item.image_url,
              alt: item.workflow_type || "anima image",
              loading: "lazy",
            }),
          ],
        );

        const infoBtn = el("button", {
          type: "button",
          className: "anima-mini-btn",
          text: "Info",
          onClick: () => openLightbox(item, mesId),
        });

        const delBtn = el("button", {
          type: "button",
          className: "anima-mini-btn anima-danger",
          text: "Xóa",
          onClick: async () => {
            if (!confirm("Xóa ảnh này khỏi tin nhắn?")) return;
            store.items = store.items.filter((x) => x.item_id !== item.item_id);
            await persistChat();
            renderMessageGallery(mesEl, mesId);
          },
        });

        grid.appendChild(
          el("div", { className: "anima-img-card" }, [
            link,
            el("div", { className: "anima-img-meta" }, [
              el("span", {
                className: "anima-img-caption",
                text: `${item.workflow_type === "anima_snapref_v3" ? "SnapRef" : "T2I"} · seed ${item.seed}`,
              }),
              delBtn,
            ]),
          ]),
        );
      }
      container.appendChild(grid);
    }

    if (old) old.replaceWith(container);
    else mesBlock.appendChild(container);
  }

  function decorateMessageEl(mesEl) {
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
    if (mesButtons && !mesButtons.querySelector(".anima-trigger-btn")) {
      mesButtons.prepend(
        el("div", {
          className:
            "mes_button fa-solid fa-wand-magic-sparkles interactable anima-trigger-btn",
          title: "Anima Image",
          tabindex: "0",
          role: "button",
        }),
      );
    }
    renderMessageGallery(mesEl, mesId);
  }

  function decorateAllMessages() {
    document.querySelectorAll("#chat .mes").forEach(decorateMessageEl);
  }

  let decorateTimer = null;
  function scheduleDecorate() {
    clearTimeout(decorateTimer);
    decorateTimer = setTimeout(decorateAllMessages, 80);
  }

  function jumpToMessage(mesId) {
    document.querySelector(".anima-lightbox-backdrop")?.remove();
    document.querySelector(".anima-gallery-backdrop")?.remove();
    const target = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
    if (!target) {
      alert(
        `[Anima Image] Không tìm thấy tin nhắn #${mesId} trong DOM hiện tại.`,
      );
      return;
    }
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.add("anima-jump-highlight");
    setTimeout(() => target.classList.remove("anima-jump-highlight"), 1800);
  }

  function openLightbox(item, mesId) {
    document.querySelector(".anima-lightbox-backdrop")?.remove();
    if (!isSafeImageUrl(item?.image_url)) return;

    const backdrop = el("div", { className: "anima-lightbox-backdrop" });
    const close = () => {
      document.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKeyDown);

    const sp = item.snapref_params;
    const metaLines = [
      `Message: #${mesId ?? "?"} · Scene ${item.scene_index ?? 1}`,
      `Workflow: ${item.workflow_type || "anima_t2i"}`,
      `Seed: ${item.seed} · Size/Steps/CFG: ${item.steps ?? "?"} steps · CFG ${item.cfg ?? "?"}`,
      `Sampler: ${item.sampler || "-"} / ${item.scheduler || "-"}`,
      sp
        ? `SnapRef: ${sp.mode} · 2ch=${sp.two_characters ? "yes" : "no"} · fidelity=${Number(sp.fidelity).toFixed(2)}`
        : null,
      Array.isArray(item.refs_used) && item.refs_used.length > 0
        ? `Refs: ${item.refs_used.join(", ")}`
        : null,
      Array.isArray(item.characters) && item.characters.length > 0
        ? `Characters: ${item.characters.join(", ")}`
        : null,
      `Created: ${item.created_at || "-"}`,
    ]
      .filter(Boolean)
      .join("\n");

    const footerButtons = [];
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

    backdrop.appendChild(
      el("div", { className: "anima-lightbox" }, [
        el("div", { className: "anima-lightbox-media" }, [
          el("img", {
            src: item.image_url,
            alt: item.workflow_type || "anima image",
          }),
        ]),
        el("div", { className: "anima-lightbox-side" }, [
          el("strong", { text: "Metadata" }),
          el("pre", { className: "anima-dryrun-box", text: metaLines }),
          el("strong", { text: "POSITIVE" }),
          el("pre", {
            className: "anima-dryrun-box",
            text: item.positive_prompt || "",
          }),
          el("strong", { text: "NEGATIVE" }),
          el("pre", {
            className: "anima-dryrun-box",
            text: item.negative_prompt || "",
          }),
          el("div", { className: "anima-modal-footer" }, footerButtons),
        ]),
      ]),
    );
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    document.body.appendChild(backdrop);
  }

  function openGalleryDrawer() {
    document.querySelector(".anima-gallery-backdrop")?.remove();
    const ctx = getCtx();
    const allItems = [];
    (ctx?.chat || []).forEach((msg, mesId) => {
      const store = getMessageStore(msg, false);
      if (!store) return;
      for (const item of store.items) {
        if (isSafeImageUrl(item.image_url)) allItems.push({ item, mesId });
      }
    });

    const chars = getSettings().characters || [];
    const charFilter = el("select", { className: "text_pole" }, [
      el("option", { value: "all", text: "Tất cả nhân vật" }),
      ...chars.map((c) => el("option", { value: c.id, text: c.name || c.id })),
      el("option", { value: "other", text: "Other / Chưa gán" }),
    ]);
    const wfFilter = el("select", { className: "text_pole" }, [
      el("option", { value: "all", text: "Tất cả workflow" }),
      el("option", { value: "anima_t2i", text: "Anima T2I" }),
      el("option", { value: "anima_snapref_v3", text: "Anima SnapRef v3" }),
    ]);

    const countLabel = el("span", { className: "anima-muted", text: "" });
    const grid = el("div", { className: "anima-gallery-grid" });

    const renderGrid = () => {
      grid.textContent = "";
      const cv = charFilter.value;
      const wv = wfFilter.value;
      const filtered = allItems.filter(({ item }) => {
        if (wv !== "all" && item.workflow_type !== wv) return false;
        if (cv === "all") return true;
        const list = Array.isArray(item.characters) ? item.characters : [];
        if (cv === "other") return list.length === 0;
        return list.includes(cv);
      });

      countLabel.textContent = `Hiển thị ${filtered.length} / ${allItems.length} ảnh`;
      if (filtered.length === 0) {
        grid.appendChild(
          el("div", {
            className: "anima-muted",
            text: "Không có ảnh khớp bộ lọc.",
          }),
        );
        return;
      }

      for (const { item, mesId } of filtered) {
        const img = el("img", {
          src: item.image_url,
          alt: item.workflow_type || "anima image",
          loading: "lazy",
          onClick: () => openLightbox(item, mesId),
        });
        grid.appendChild(
          el("div", { className: "anima-gallery-card" }, [
            img,
            el("div", { className: "anima-img-meta" }, [
              el("span", {
                className: "anima-img-caption",
                text: `#${mesId} · ${item.workflow_type === "anima_snapref_v3" ? "SnapRef" : "T2I"} · ${item.seed}`,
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
      }
    };

    charFilter.addEventListener("change", renderGrid);
    wfFilter.addEventListener("change", renderGrid);
    renderGrid();

    const backdrop = el("div", {
      className: "anima-gallery-backdrop anima-modal-backdrop",
    });
    const close = () => {
      document.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
    };
    const onKeyDown = (e) => {
      if (
        e.key === "Escape" &&
        !document.querySelector(".anima-lightbox-backdrop")
      )
        close();
    };
    document.addEventListener("keydown", onKeyDown);

    backdrop.appendChild(
      el("div", { className: "anima-modal anima-modal-wide" }, [
        el("div", { className: "anima-modal-header anima-section-header" }, [
          el("strong", { text: "Anima Gallery (chat hiện tại)" }),
          el("button", {
            type: "button",
            className: "anima-mini-btn",
            text: "Đóng",
            onClick: close,
          }),
        ]),
        el("div", { className: "anima-modal-body" }, [
          el("div", { className: "anima-row" }, [
            makeField("Lọc nhân vật", charFilter),
            makeField("Lọc workflow", wfFilter),
          ]),
          countLabel,
          grid,
        ]),
      ]),
    );
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    document.body.appendChild(backdrop);
  }

  function routedToSceneDraft(rawScene, routed, worker) {
    return {
      selected: true,
      scene_index: routed.scene_index,
      workflow_type: routed.workflow_type,
      preset_id: routed.preset_id,
      sampler: routed.sampler,
      scheduler: routed.scheduler,
      cfg: routed.cfg,
      steps: routed.steps,
      width: 512,
      height: 320,
      seed: -1,
      mode: routed.snapref_params?.mode || "Character & Style",
      two_characters: Boolean(routed.snapref_params?.two_characters),
      fidelity: routed.snapref_params?.fidelity ?? 0.9,
      ref_1: routed.refs?.[0] || "",
      ref_2: routed.refs?.[1] || "",
      character_ids: Array.isArray(routed.character_ids)
        ? [...routed.character_ids]
        : [],
      positive_prompt: worker.positive,
      negative_prompt: worker.negative,
      stripped_score_tags: worker.stripped_score_tags || [],
      raw_scene: rawScene,
    };
  }

  function buildRerunRouted(sc, allRefs, fallbackSnippet) {
    const registry = getSettings().characters || [];
    const baseRaw = sc.raw_scene
      ? JSON.parse(JSON.stringify(sc.raw_scene))
      : {
          scene_index: sc.scene_index || 1,
          characters: [],
          use_ref_recommended: sc.workflow_type === "anima_snapref_v3",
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

    if (sc.workflow_type === "anima_t2i") {
      baseRaw.use_ref_recommended = false;
      const routed = routeScene(baseRaw, registry);
      routed.scene_index = sc.scene_index || 1;
      return routed;
    }

    const selectedFiles = [sc.ref_1, sc.two_characters ? sc.ref_2 : ""].filter(
      Boolean,
    );
    if (selectedFiles.length === 0) {
      throw new Error(
        "Hãy chọn ít nhất 1 ảnh Ref trước khi Re-run SnapRef (hoặc đổi sang Anima T2I).",
      );
    }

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

    if (sc.two_characters && selectedFiles.length === 1) {
      const usedIds = new Set(overriddenChars.map((c) => c.character_id));
      const extra = (baseRaw.characters || []).find(
        (c) => !c.character_id || !usedIds.has(c.character_id),
      );
      if (extra)
        overriddenChars.push({
          ...extra,
          matched_ref_id: null,
          outfit_matches_ref: false,
        });
    }

    baseRaw.use_ref_recommended = true;
    baseRaw.characters = overriddenChars;
    const routed = routeScene(baseRaw, registry, { modeOverride: sc.mode });
    routed.scene_index = sc.scene_index || 1;
    routed.snapref_params = {
      mode: sc.mode,
      two_characters: Boolean(sc.two_characters),
      fidelity: Number(sc.fidelity),
    };
    routed.refs = selectedFiles;
    return routed;
  }

  // ---- Preview Modal ----
  function openPreviewModal(mesId, mesEl) {
    const ctx = getCtx();
    const msg = ctx?.chat?.[mesId];
    if (!msg) {
      console.error("[anima-image] Không tìm thấy message trong ctx.chat", {
        mesId,
        chatLen: ctx?.chat?.length,
      });
      alert(`[Anima Image] Không tìm thấy dữ liệu tin nhắn #${mesId}.`);
      return;
    }

    document.querySelector(".anima-modal-backdrop")?.remove();

    const previewSnippet = String(msg.mes || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    const allRefs = getAllRegisteredRefs();
    let scenes = [createSceneDraft(1, previewSnippet)];
    let activeIdx = 0;
    let busy = false;
    let cancelRequested = false;
    let pipelineAbort = null;

    const tabBar = el("div", { className: "anima-tabs" });
    const formHost = el("div", { className: "anima-scene-form" });
    const statusLine = el("div", { className: "anima-status", text: "" });
    const dryRunBox = el("pre", {
      className: "anima-dryrun-box",
      hidden: true,
    });

    const backdrop = el("div", { className: "anima-modal-backdrop" });
    const close = () => {
      if (busy) return;
      document.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKeyDown);

    const buildScenePayload = (scene) => {
      const isSnapRef = scene.workflow_type === "anima_snapref_v3";
      const refs = isSnapRef
        ? [scene.ref_1, scene.two_characters ? scene.ref_2 : ""].filter(Boolean)
        : [];
      return {
        chat_id: getSafeChatId(),
        workflow_type: scene.workflow_type,
        checkpoint_name: getSettings().active_checkpoint,
        seed: Number(scene.seed),
        width: Number(scene.width) || 512,
        height: Number(scene.height) || 320,
        steps: Number(scene.steps) || 30,
        cfg: Number(scene.cfg),
        sampler: scene.sampler,
        scheduler: scene.scheduler,
        snapref_params: isSnapRef
          ? {
              mode: scene.mode,
              two_characters: Boolean(scene.two_characters),
              fidelity: Number(scene.fidelity),
            }
          : null,
        refs,
        positive_prompt: scene.positive_prompt,
        negative_prompt: scene.negative_prompt,
      };
    };

    const getCharsFromRefs = (refFilenames) => {
      const ids = new Set();
      for (const fn of refFilenames) {
        const match = allRefs.find((r) => r.filename === fn);
        if (match?.char_id) ids.add(match.char_id);
      }
      return Array.from(ids);
    };

    const renderTabs = () => {
      tabBar.textContent = "";
      scenes.forEach((sc, idx) => {
        const chk = el("input", {
          type: "checkbox",
          checked: sc.selected,
          title: "Chọn gửi cảnh này đi vẽ",
          onClick: (e) => e.stopPropagation(),
          onChange: () => {
            sc.selected = chk.checked;
          },
        });
        const labelBtn = el("button", {
          type: "button",
          className: "anima-tab-btn",
          text: `Scene ${idx + 1}`,
          onClick: () => {
            activeIdx = idx;
            renderTabs();
            renderSceneForm();
          },
        });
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
                renderTabs();
                renderSceneForm();
              },
            }),
          );
        }
        tabBar.appendChild(
          el(
            "div",
            {
              className: `anima-tab${idx === activeIdx ? " is-active" : ""}`,
            },
            items,
          ),
        );
      });

      tabBar.appendChild(
        el("button", {
          type: "button",
          className: "anima-mini-btn",
          text: "+ Scene",
          onClick: () => {
            scenes.push(createSceneDraft(scenes.length + 1, previewSnippet));
            activeIdx = scenes.length - 1;
            renderTabs();
            renderSceneForm();
          },
        }),
      );
    };

    const renderSceneForm = () => {
      formHost.textContent = "";
      const sc = scenes[activeIdx];
      const isSnapRef = sc.workflow_type === "anima_snapref_v3";

      const workflowSelect = el("select", { className: "text_pole" }, [
        el("option", {
          value: "anima_t2i",
          text: "Anima T2I",
          selected: !isSnapRef,
        }),
        el("option", {
          value: "anima_snapref_v3",
          text: "Anima SnapRef v3",
          selected: isSnapRef,
        }),
      ]);
      workflowSelect.addEventListener("change", () => {
        sc.workflow_type = workflowSelect.value;
        const p =
          sc.workflow_type === "anima_snapref_v3"
            ? SAMPLER_PRESETS[1]
            : SAMPLER_PRESETS[0];
        sc.preset_id = p.id;
        sc.sampler = p.sampler;
        sc.scheduler = p.scheduler;
        sc.cfg = p.cfg;
        sc.steps = p.steps;
        renderSceneForm();
      });

      const presetSelect = el(
        "select",
        { className: "text_pole" },
        SAMPLER_PRESETS.map((p) =>
          el("option", {
            value: p.id,
            text: p.label,
            selected: sc.preset_id === p.id,
          }),
        ),
      );
      presetSelect.addEventListener("change", () => {
        const p = SAMPLER_PRESETS.find((x) => x.id === presetSelect.value);
        if (!p) return;
        sc.preset_id = p.id;
        sc.sampler = p.sampler;
        sc.scheduler = p.scheduler;
        sc.cfg = p.cfg;
        sc.steps = p.steps;
        renderSceneForm();
      });

      const samplerInput = el("input", {
        className: "text_pole",
        type: "text",
        value: sc.sampler,
      });
      samplerInput.addEventListener("input", () => {
        sc.sampler = samplerInput.value.trim();
      });
      const schedulerInput = el("input", {
        className: "text_pole",
        type: "text",
        value: sc.scheduler,
      });
      schedulerInput.addEventListener("input", () => {
        sc.scheduler = schedulerInput.value.trim();
      });
      const cfgInput = el("input", {
        className: "text_pole",
        type: "number",
        step: "0.1",
        value: String(sc.cfg),
      });
      cfgInput.addEventListener("input", () => {
        sc.cfg = Number(cfgInput.value);
      });
      const stepsInput = el("input", {
        className: "text_pole",
        type: "number",
        value: String(sc.steps),
      });
      stepsInput.addEventListener("input", () => {
        sc.steps = Number(stepsInput.value);
      });
      const widthInput = el("input", {
        className: "text_pole",
        type: "number",
        value: String(sc.width),
      });
      widthInput.addEventListener("input", () => {
        sc.width = Number(widthInput.value);
      });
      const heightInput = el("input", {
        className: "text_pole",
        type: "number",
        value: String(sc.height),
      });
      heightInput.addEventListener("input", () => {
        sc.height = Number(heightInput.value);
      });
      const seedInput = el("input", {
        className: "text_pole",
        type: "number",
        value: String(sc.seed),
      });
      seedInput.addEventListener("input", () => {
        sc.seed = Number(seedInput.value);
      });

      formHost.appendChild(
        el("div", { className: "anima-row" }, [
          makeField("Workflow", workflowSelect),
          makeField("Branch Preset", presetSelect),
        ]),
      );

      if (isSnapRef) {
        const modeSelect = el(
          "select",
          { className: "text_pole" },
          ["Character & Style", "Character", "Style", "Mix"].map((m) =>
            el("option", { value: m, text: m, selected: sc.mode === m }),
          ),
        );
        modeSelect.addEventListener("change", () => {
          sc.mode = modeSelect.value;
        });

        const fidValue = el("span", {
          className: "anima-badge",
          text: Number(sc.fidelity).toFixed(2),
        });
        const fidSlider = el("input", {
          type: "range",
          min: "0.50",
          max: "1.00",
          step: "0.01",
          value: String(sc.fidelity),
        });
        fidSlider.addEventListener("input", () => {
          sc.fidelity = Number(fidSlider.value);
          fidValue.textContent = sc.fidelity.toFixed(2);
        });

        const twoCharId = `anima-2ch-${++fieldSeq}`;
        const twoCharChk = el("input", {
          id: twoCharId,
          type: "checkbox",
          checked: sc.two_characters,
        });
        twoCharChk.addEventListener("change", () => {
          sc.two_characters = twoCharChk.checked;
          renderSceneForm();
        });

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
        });

        const ref2Select = el(
          "select",
          {
            className: "text_pole",
            disabled: !sc.two_characters,
          },
          makeRefOptions(sc.ref_2),
        );
        ref2Select.addEventListener("change", () => {
          sc.ref_2 = ref2Select.value;
        });

        const snapBox = el("div", { className: "anima-snapref-box" }, [
          el("div", { className: "anima-row" }, [
            makeField("SnapRef Mode", modeSelect),
            el("div", { className: "anima-field" }, [
              el("label", {
                for: fidSlider.id || `anima-fid-${++fieldSeq}`,
                text: "Fidelity",
              }),
              el("div", { className: "anima-range-row" }, [
                fidSlider,
                fidValue,
              ]),
            ]),
          ]),
          el("div", { className: "anima-checkbox-row" }, [
            twoCharChk,
            el("label", {
              for: twoCharId,
              text: "Two characters (gửi 2 ảnh ref)",
            }),
          ]),
          el("div", { className: "anima-row" }, [
            makeField("Ref 1 (trái / chính)", ref1Select),
            makeField("Ref 2 (phải)", ref2Select),
          ]),
        ]);
        if (!fidSlider.id) {
          const lbl = snapBox.querySelector(".anima-range-row").previousSibling;
          fidSlider.id = lbl.getAttribute("for");
        }
        formHost.appendChild(snapBox);
      }

      formHost.appendChild(
        el("div", { className: "anima-row" }, [
          makeField("Sampler", samplerInput),
          makeField("Scheduler", schedulerInput),
          makeField("CFG", cfgInput),
          makeField("Steps", stepsInput),
        ]),
      );
      formHost.appendChild(
        el("div", { className: "anima-row" }, [
          makeField("Width", widthInput),
          makeField("Height", heightInput),
          makeField("Seed (-1 = random)", seedInput),
        ]),
      );

      const tagLimit = isSnapRef ? 40 : 48;
      const tagBadge = el("span", { className: "anima-tag-count", text: "" });
      const updateTagBadge = () => {
        const count = countPromptTags(posArea.value);
        tagBadge.className = `anima-tag-count${count > tagLimit ? " is-warn" : ""}`;
        tagBadge.textContent =
          count > tagLimit
            ? `${count} tags (vượt ngưỡng guide ${tagLimit})`
            : `${count} / ${tagLimit} tags`;
      };
      const posArea = el("textarea", { className: "text_pole", rows: "3" });
      posArea.value = sc.positive_prompt;
      posArea.addEventListener("input", () => {
        sc.positive_prompt = posArea.value;
        updateTagBadge();
      });
      updateTagBadge();

      const negArea = el("textarea", { className: "text_pole", rows: "2" });
      negArea.value = sc.negative_prompt;
      negArea.addEventListener("input", () => {
        sc.negative_prompt = negArea.value;
      });
      const rerunBtn = el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "Re-run Worker Prompt",
        disabled: busy,
        onClick: async () => {
          if (busy) return;
          busy = true;
          pipelineAbort = new AbortController();
          genBtn.disabled = true;
          cancelBtn.disabled = true;
          runPipelineBtn.disabled = true;
          stopBtn.hidden = false;
          stopBtn.disabled = false;
          statusLine.className = "anima-status";
          statusLine.textContent = `Đang gọi lại Worker cho Scene ${activeIdx + 1}...`;
          try {
            const routed = buildRerunRouted(sc, allRefs, previewSnippet);
            const worker = await runWorkerForScene(
              routed,
              pipelineAbort.signal,
            );
            sc.positive_prompt = worker.positive;
            sc.negative_prompt = worker.negative;
            sc.character_ids = routed.character_ids || [];
            sc.stripped_score_tags = worker.stripped_score_tags || [];
            statusLine.className = "anima-status is-ok";
            const stripNote =
              worker.stripped_score_tags.length > 0
                ? ` · Đã lọc: ${worker.stripped_score_tags.join(", ")}`
                : "";
            statusLine.textContent = `Đã viết lại prompt Scene ${activeIdx + 1} (${routed.workflow_type})${stripNote}`;
          } catch (err) {
            statusLine.className = "anima-status is-err";
            statusLine.textContent =
              err.name === "AbortError"
                ? "Đã hủy Re-run Worker."
                : `Lỗi Re-run Worker: ${err.message || err}`;
          } finally {
            pipelineAbort = null;
            busy = false;
            genBtn.disabled = false;
            cancelBtn.disabled = false;
            runPipelineBtn.disabled = false;
            stopBtn.hidden = true;
            renderSceneForm();
          }
        },
      });

      const stripInfo =
        Array.isArray(sc.stripped_score_tags) &&
        sc.stripped_score_tags.length > 0
          ? el("span", {
              className: "anima-muted",
              text: `Đã lọc: ${sc.stripped_score_tags.join(", ")}`,
            })
          : null;

      formHost.appendChild(
        el("div", { className: "anima-toolbar" }, [rerunBtn, stripInfo]),
      );

      formHost.appendChild(makeField("POSITIVE Prompt", posArea));
      formHost.appendChild(tagBadge);
      formHost.appendChild(makeField("NEGATIVE Prompt", negArea));
    };

    const genBtn = el("button", {
      type: "button",
      className: "menu_button anima-primary",
      text: "Generate Selected",
    });
    const stopBtn = el("button", {
      type: "button",
      className: "menu_button anima-stop-btn",
      text: "Hủy job",
      hidden: true,
    });
    const dryBtn = el("button", {
      type: "button",
      className: "menu_button",
      text: "Dry-Run JSON",
    });
    const cancelBtn = el("button", {
      type: "button",
      className: "menu_button",
      text: "Cancel",
      onClick: close,
    });

    const runPipelineBtn = el("button", {
      type: "button",
      className: "menu_button",
      text: "Run AI Pipeline",
    });

    runPipelineBtn.addEventListener("click", async () => {
      if (busy) return;
      busy = true;
      pipelineAbort = new AbortController();
      genBtn.disabled = true;
      cancelBtn.disabled = true;
      runPipelineBtn.disabled = true;
      stopBtn.hidden = false;
      stopBtn.disabled = false;
      statusLine.className = "anima-status";
      statusLine.textContent = "Đang khởi chạy Pipeline 3 tầng...";

      try {
        const out = await runFullPipeline(mesId, {
          signal: pipelineAbort.signal,
          onProgress: (msgText) => {
            statusLine.textContent = msgText;
          },
        });
        scenes = out.scenes.map(({ rawScene, routed, worker }) =>
          routedToSceneDraft(rawScene, routed, worker),
        );
        activeIdx = 0;
        renderTabs();
        renderSceneForm();
        statusLine.className = "anima-status is-ok";
        statusLine.textContent = `Hoàn tất AI Pipeline: ${scenes.length} cảnh (Orchestrator ${out.orchestrator.attempts} lần thử). Hãy duyệt trước khi bấm Generate.`;
      } catch (err) {
        statusLine.className = "anima-status is-err";
        statusLine.textContent =
          err.name === "AbortError"
            ? "Đã hủy AI Pipeline."
            : `Lỗi AI Pipeline: ${err.message || err}`;
      } finally {
        pipelineAbort = null;
        busy = false;
        genBtn.disabled = false;
        cancelBtn.disabled = false;
        runPipelineBtn.disabled = false;
        stopBtn.hidden = true;
      }
    });

    stopBtn.addEventListener("click", () => {
      if (pipelineAbort) {
        pipelineAbort.abort();
        stopBtn.disabled = true;
        statusLine.className = "anima-status is-err";
        statusLine.textContent = "Đang hủy lời gọi LLM...";
        return;
      }
      cancelRequested = true;
      stopBtn.disabled = true;
      statusLine.className = "anima-status is-err";
      statusLine.textContent = "Đang gửi yêu cầu hủy job...";
      fetch(`${PLUGIN_BASE}/cancel/active`, {
        method: "POST",
        headers: getAuthHeaders(false),
      }).catch(() => {});
    });

    dryBtn.addEventListener("click", async () => {
      const payloads = scenes.filter((s) => s.selected).map(buildScenePayload);
      const text = JSON.stringify(payloads, null, 2);
      dryRunBox.textContent = text;
      dryRunBox.hidden = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          statusLine.className = "anima-status is-ok";
          statusLine.textContent = `Đã copy JSON của ${payloads.length} cảnh (không gọi ComfyUI).`;
          return;
        }
      } catch {
        // Fallback HTTP LAN
      }
      statusLine.className = "anima-status";
      statusLine.textContent = `Đã hiển thị JSON của ${payloads.length} cảnh bên dưới.`;
    });

    genBtn.addEventListener("click", async () => {
      if (busy) return;
      const chosen = scenes
        .map((sc, idx) => ({ sc, sceneNumber: idx + 1 }))
        .filter(({ sc }) => sc.selected);
      if (chosen.length === 0) {
        statusLine.className = "anima-status is-err";
        statusLine.textContent = "Chưa tích chọn cảnh nào để tạo.";
        return;
      }

      busy = true;
      cancelRequested = false;
      genBtn.disabled = true;
      runPipelineBtn.disabled = true;
      cancelBtn.disabled = true;
      stopBtn.hidden = false;
      stopBtn.disabled = false;

      let done = 0;
      try {
        const store = getMessageStore(msg, true);
        for (let i = 0; i < chosen.length; i++) {
          if (cancelRequested) break;
          const { sc, sceneNumber } = chosen[i];
          const payload = buildScenePayload(sc);
          statusLine.className = "anima-status";
          statusLine.textContent = `Đang tạo Scene ${sceneNumber} (${i + 1}/${chosen.length})...`;

          const res = await fetch(`${PLUGIN_BASE}/generate`, {
            method: "POST",
            headers: getAuthHeaders(true),
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            const errCode = data.error_type ? `[${data.error_type}] ` : "";
            throw new Error(
              `Scene ${sceneNumber}: ${errCode}${data.error || `HTTP ${res.status}`}`,
            );
          }

          store.items.push({
            item_id:
              globalThis.crypto?.randomUUID?.() ||
              `${Date.now()}_${Math.random()}`,
            scene_index: sceneNumber,
            image_url: data.image_url,
            created_at: data.created_at,
            workflow_type: data.workflow_type,
            characters: Array.from(
              new Set([
                ...(Array.isArray(sc.character_ids) ? sc.character_ids : []),
                ...getCharsFromRefs(data.refs_used || payload.refs),
              ]),
            ),
            refs_used: data.refs_used || [],
            snapref_params: data.snapref_params || null,
            sampler: data.sampler,
            scheduler: data.scheduler,
            cfg: data.cfg,
            steps: data.steps,
            seed: data.seed,
            positive_prompt: data.positive_prompt,
            negative_prompt: data.negative_prompt,
          });
          store.collapsed = false;
          await persistChat();
          renderMessageGallery(mesEl, mesId);
          done += 1;
        }

        if (cancelRequested) {
          statusLine.className = "anima-status is-err";
          statusLine.textContent = `Đã hủy. Đã lưu ${done}/${chosen.length} cảnh hoàn tất.`;
        } else {
          busy = false;
          close();
          return;
        }
      } catch (err) {
        statusLine.className = "anima-status is-err";
        statusLine.textContent = `Lỗi: ${err.message || err} (đã lưu ${done}/${chosen.length} cảnh).`;
      } finally {
        busy = false;
        genBtn.disabled = false;
        cancelBtn.disabled = false;
        runPipelineBtn.disabled = false;
        stopBtn.hidden = true;
      }
    });

    renderTabs();
    renderSceneForm();

    backdrop.appendChild(
      el("div", { className: "anima-modal anima-modal-wide" }, [
        el("div", { className: "anima-modal-header anima-section-header" }, [
          el("strong", { text: `Anima Image — Message #${mesId}` }),
          runPipelineBtn,
        ]),
        el("div", { className: "anima-modal-body" }, [
          el("div", {
            className: "anima-snippet",
            text: previewSnippet || "(Tin nhắn rỗng)",
          }),
          tabBar,
          formHost,
          statusLine,
          dryRunBox,
        ]),
        el("div", { className: "anima-modal-footer" }, [
          stopBtn,
          dryBtn,
          cancelBtn,
          genBtn,
        ]),
      ]),
    );
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    document.body.appendChild(backdrop);
  }

  // ---- Character Registry UI (với binding ST Card) ----
  async function deleteRefFileOnServer(filename) {
    if (!isSafeRefUrl(filename)) return;
    await fetch(`${PLUGIN_BASE}/refs/${encodeURIComponent(filename)}`, {
      method: "DELETE",
      headers: getAuthHeaders(false),
    }).catch(() => {});
  }

  function renderCharacterRegistry(host) {
    host.textContent = "";
    const settings = getSettings();
    const list = settings.characters;
    const statusEl = el("div", { className: "anima-status", text: "" });

    host.appendChild(
      el("div", { className: "anima-section-header" }, [
        el("strong", { text: `Character Registry (${list.length})` }),
        el("button", {
          type: "button",
          className: "anima-mini-btn",
          text: "+ Thêm nhân vật",
          onClick: () => {
            editingState = {
              isNew: true,
              originalId: null,
              draft: {
                id: "",
                name: "",
                st_avatar: "",
                aliases: [],
                identity_tags: "",
                character_definition: "",
                style_tags: "",
                refs: [],
              },
            };
            renderCharacterRegistry(host);
          },
        }),
      ]),
    );

    if (list.length === 0) {
      host.appendChild(
        el("div", {
          className: "anima-muted",
          text: 'Chưa có nhân vật nào. Bấm "+ Thêm nhân vật" để nhập.',
        }),
      );
    } else {
      const listEl = el("div", { className: "anima-char-list" });
      for (const ch of list) {
        const refCount = Array.isArray(ch.refs) ? ch.refs.length : 0;
        const linkedCard = ch.st_avatar
          ? getStCardByAvatar(ch.st_avatar)
          : null;
        const linkLabel = ch.st_avatar
          ? linkedCard
            ? `card: ${linkedCard.name}`
            : "card: không còn tồn tại"
          : "chưa gắn card";

        listEl.appendChild(
          el("div", { className: "anima-char-row" }, [
            el("div", { className: "anima-char-info" }, [
              el("span", {
                className: "anima-char-name",
                text: ch.name || ch.id,
              }),
              el("span", {
                className: "anima-char-sub",
                text: `${ch.id} · ${refCount} ref · ${linkLabel}`,
              }),
            ]),
            el("div", { className: "anima-bar-actions" }, [
              el("button", {
                type: "button",
                className: "anima-mini-btn",
                text: "Sửa",
                onClick: () => {
                  editingState = {
                    isNew: false,
                    originalId: ch.id,
                    draft: {
                      ...ch,
                      st_avatar: ch.st_avatar || "",
                      aliases: Array.isArray(ch.aliases) ? [...ch.aliases] : [],
                      refs: Array.isArray(ch.refs)
                        ? ch.refs.map((r) => ({ ...r }))
                        : [],
                    },
                  };
                  renderCharacterRegistry(host);
                },
              }),
              el("button", {
                type: "button",
                className: "anima-mini-btn anima-danger",
                text: "Xóa",
                onClick: async () => {
                  if (
                    !confirm(`Xóa nhân vật "${ch.name}" và các ảnh ref đi kèm?`)
                  )
                    return;
                  for (const r of ch.refs || []) {
                    await deleteRefFileOnServer(r.filename);
                  }
                  settings.characters = settings.characters.filter(
                    (x) => x.id !== ch.id,
                  );
                  if (editingState?.originalId === ch.id) editingState = null;
                  saveSettings();
                  renderCharacterRegistry(host);
                },
              }),
            ]),
          ]),
        );
      }
      host.appendChild(listEl);
    }

    if (!editingState) return;

    const d = editingState.draft;
    const nameInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "vd: Natsumi Hasegawa",
      value: d.name,
    });
    const idInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "tự tạo từ tên nếu để trống",
      value: d.id,
    });
    const aliasesInput = el("input", {
      type: "text",
      className: "text_pole",
      placeholder: "Natsumi, Nat (phân cách bởi dấu phẩy)",
      value: (d.aliases || []).join(", "),
    });
    const identityArea = el("textarea", {
      className: "text_pole",
      rows: "2",
      placeholder:
        "Chỉ đặc điểm cơ thể/tóc/mắt/tai bất biến (KHÔNG trang phục)",
    });
    identityArea.value = d.identity_tags || "";
    const defArea = el("textarea", {
      className: "text_pole",
      rows: "3",
      placeholder: 'Paste định nghĩa nhân vật từ thẻ hoặc bấm "Nạp từ Card"',
    });
    defArea.value = d.character_definition || "";
    const styleArea = el("textarea", {
      className: "text_pole",
      rows: "2",
      placeholder: "vd: (@dishwasher1910:1.4), (@momoko \\(momopoco\\):1.4)",
    });
    styleArea.value = d.style_tags || "";

    const activeAvatar = getActiveCardAvatar();
    const cardSelect = el("select", { className: "text_pole" }, [
      el("option", {
        value: "",
        text: "(Không liên kết card — NPC / thủ công)",
        selected: !d.st_avatar,
      }),
      ...getStCharacters().map((c) =>
        el("option", {
          value: c.avatar,
          text: `${c.name} (${c.avatar})${c.avatar === activeAvatar ? " [đang mở]" : ""}`,
          selected: d.st_avatar === c.avatar,
        }),
      ),
    ]);

    const pullFromCard = (overwrite = false) => {
      const card = getStCardByAvatar(cardSelect.value);
      if (!card) return;
      if (overwrite || !nameInput.value.trim())
        nameInput.value = card.name || "";
      if (overwrite || !idInput.value.trim())
        idInput.value = slugify(card.name || "");
      const defText = extractCardDefinition(card);
      if (defText && (overwrite || !defArea.value.trim()))
        defArea.value = defText;
    };

    cardSelect.addEventListener("change", () => {
      d.st_avatar = cardSelect.value;
      if (cardSelect.value) pullFromCard(false);
    });

    const pullCardBtn = el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Nạp từ Card",
      onClick: () => {
        if (!cardSelect.value) {
          statusEl.className = "anima-status is-err";
          statusEl.textContent = "Hãy chọn 1 ST Card trước.";
          return;
        }
        pullFromCard(true);
        statusEl.className = "anima-status is-ok";
        statusEl.textContent =
          'Đã nạp mô tả từ ST Card (bấm "Lưu nhân vật" để lưu).';
      },
    });

    const syncDraftText = () => {
      d.st_avatar = cardSelect.value || "";
      d.name = nameInput.value.trim();
      d.id = slugify(idInput.value.trim());
      d.aliases = aliasesInput.value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      d.identity_tags = identityArea.value.trim();
      d.character_definition = defArea.value.trim();
      d.style_tags = styleArea.value.trim();
    };

    const refsContainer = el("div", { className: "anima-ref-list" });
    const renderRefs = () => {
      refsContainer.textContent = "";
      for (const ref of d.refs) {
        if (!isSafeRefUrl(ref.filename)) continue;
        const noteInput = el("input", {
          type: "text",
          className: "text_pole",
          placeholder: "wearing_note: mô tả ngắn trang phục trong ảnh ref",
          "aria-label": "wearing_note",
          value: ref.wearing_note || "",
          onInput: (e) => {
            ref.wearing_note = e.target.value;
          },
        });
        const styleChk = el("input", {
          type: "checkbox",
          checked: Boolean(ref.has_target_style),
          onChange: (e) => {
            ref.has_target_style = e.target.checked;
          },
        });
        refsContainer.appendChild(
          el("div", { className: "anima-ref-card" }, [
            el("img", {
              src: `${PLUGIN_BASE}/refs/${encodeURIComponent(ref.filename)}`,
              alt: ref.ref_id,
              className: "anima-ref-thumb",
            }),
            el("div", { className: "anima-ref-fields" }, [
              el("div", { className: "anima-ref-head" }, [
                el("span", { className: "anima-char-sub", text: ref.ref_id }),
                el("button", {
                  type: "button",
                  className: "anima-mini-btn anima-danger",
                  text: "Xóa",
                  onClick: async () => {
                    if (!confirm("Xóa ảnh ref này?")) return;
                    await deleteRefFileOnServer(ref.filename);
                    d.refs = d.refs.filter((r) => r.filename !== ref.filename);
                    if (!editingState.isNew) {
                      const existing = settings.characters.find(
                        (c) => c.id === editingState.originalId,
                      );
                      if (existing) {
                        existing.refs = existing.refs.filter(
                          (r) => r.filename !== ref.filename,
                        );
                        saveSettings();
                      }
                    }
                    renderRefs();
                  },
                }),
              ]),
              noteInput,
              makeCheckboxRow("Có sẵn target style", styleChk),
            ]),
          ]),
        );
      }
    };
    renderRefs();

    const fileInput = el("input", {
      type: "file",
      accept: "image/png,image/jpeg,image/webp",
      multiple: true,
      onChange: async () => {
        syncDraftText();
        const files = Array.from(fileInput.files || []);
        fileInput.value = "";
        for (const file of files) {
          if (file.size > MAX_REF_BYTES) {
            statusEl.className = "anima-status is-err";
            statusEl.textContent = `${file.name} vượt quá 10 MB.`;
            continue;
          }
          statusEl.className = "anima-status";
          statusEl.textContent = `Đang tải lên ${file.name}...`;
          try {
            const dataUrl = await fileToDataUrl(file);
            const prefix = slugify(d.id || d.name || "ref") || "ref";
            const res = await fetch(`${PLUGIN_BASE}/refs/upload`, {
              method: "POST",
              headers: getAuthHeaders(true),
              body: JSON.stringify({ prefix, data_url: dataUrl }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok)
              throw new Error(data.error || `HTTP ${res.status}`);
            d.refs.push({
              ref_id: data.ref_id,
              filename: data.filename,
              wearing_note: "",
              has_target_style: true,
            });
            renderRefs();
            statusEl.className = "anima-status is-ok";
            statusEl.textContent = `Đã upload ref: ${data.filename}`;
          } catch (err) {
            statusEl.className = "anima-status is-err";
            statusEl.textContent = `Upload thất bại: ${err.message}`;
          }
        }
      },
    });

    host.appendChild(
      el("div", { className: "anima-char-editor" }, [
        el("strong", {
          text: editingState.isNew
            ? "Thêm nhân vật mới"
            : `Chỉnh sửa: ${editingState.originalId}`,
        }),
        el("div", { className: "anima-card-bind-row" }, [
          makeField("Liên kết ST Card (tùy chọn)", cardSelect),
          pullCardBtn,
        ]),
        makeField("Tên nhân vật", nameInput),
        makeField("Slug ID", idInput),
        makeField("Aliases (phân cách dấu phẩy)", aliasesInput),
        makeField("Identity tags (bất biến, KHÔNG đồ)", identityArea),
        makeField("Character definition", defArea),
        makeField("Style tags (tùy chọn)", styleArea),
        makeField("Upload ảnh Ref (PNG/JPG/WebP ≤ 10MB)", fileInput),
        refsContainer,
        statusEl,
        el("div", { className: "anima-settings-actions" }, [
          el("button", {
            type: "button",
            className: "menu_button anima-primary",
            text: "Lưu nhân vật",
            onClick: () => {
              syncDraftText();
              if (!d.name) {
                statusEl.className = "anima-status is-err";
                statusEl.textContent = "Cần nhập tên nhân vật.";
                return;
              }
              if (!d.id) d.id = slugify(d.name);
              if (!d.id) {
                statusEl.className = "anima-status is-err";
                statusEl.textContent = "Slug ID không hợp lệ.";
                return;
              }
              const conflict = settings.characters.find(
                (c) => c.id === d.id && c.id !== editingState.originalId,
              );
              if (conflict) {
                statusEl.className = "anima-status is-err";
                statusEl.textContent = `ID "${d.id}" đã tồn tại.`;
                return;
              }
              const record = { ...d };
              if (editingState.isNew) {
                settings.characters.push(record);
              } else {
                const idx = settings.characters.findIndex(
                  (c) => c.id === editingState.originalId,
                );
                if (idx >= 0) settings.characters[idx] = record;
                else settings.characters.push(record);
              }
              saveSettings();
              editingState = null;
              renderCharacterRegistry(host);
            },
          }),
          el("button", {
            type: "button",
            className: "menu_button",
            text: "Đóng",
            onClick: () => {
              editingState = null;
              renderCharacterRegistry(host);
            },
          }),
        ]),
      ]),
    );
  }

  // ---- Extension Settings Panel ----
  async function mountSettingsPanel() {
    const host =
      document.querySelector("#extensions_settings2") ||
      document.querySelector("#extensions_settings");
    if (!host || host.querySelector("#anima-image-settings")) return;

    const settings = getSettings();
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
    const cfBadge = el("span", {
      className: "anima-muted",
      text: "CF Token: chưa kiểm tra",
    });
    const updateCfBadge = (cfg) => {
      cfBadge.textContent = cfg?.has_cf_token
        ? `CF Token: Đã lưu (${cfg.cf_client_id_preview || "OK"})`
        : "CF Token: Chưa cấu hình";
    };

    const clearCfBtn = el("button", {
      type: "button",
      className: "anima-mini-btn anima-danger",
      text: "Xóa CF Token",
      onClick: async () => {
        if (!confirm("Xóa Cloudflare Access Service Token đã lưu?")) return;
        const res = await fetch(`${PLUGIN_BASE}/config/credentials`, {
          method: "POST",
          headers: getAuthHeaders(true),
          body: JSON.stringify({ clear_cf_token: true }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          cfIdInput.value = "";
          cfSecretInput.value = "";
          updateCfBadge(data);
          statusEl.className = "anima-status is-ok";
          statusEl.textContent = "Đã xóa CF Token.";
        }
      },
    });
    const statusEl = el("div", {
      className: "anima-status",
      text: "Chưa kiểm tra kết nối.",
    });

    const ckptSelect = el(
      "select",
      {
        className: "text_pole",
        onChange: () => {
          settings.active_checkpoint = ckptSelect.value;
          saveSettings();
        },
      },
      CHECKPOINTS.map((name) =>
        el("option", {
          value: name,
          text: name,
          selected: settings.active_checkpoint === name,
        }),
      ),
    );

    const negInput = el("textarea", {
      className: "text_pole",
      rows: "2",
      onChange: () => {
        settings.default_negative_prompt = negInput.value.trim();
        saveSettings();
      },
    });
    negInput.value = settings.default_negative_prompt;

    const globalHideCheckbox = el("input", {
      type: "checkbox",
      checked: Boolean(settings.global_hide_images),
      onChange: () => {
        settings.global_hide_images = globalHideCheckbox.checked;
        saveSettings();
        decorateAllMessages();
      },
    });

    const openGalBtn = el("button", {
      type: "button",
      className: "menu_button",
      text: "Mở Gallery",
      onClick: () => openGalleryDrawer(),
    });
    const saveBtn = el("button", {
      type: "button",
      className: "menu_button",
      text: "Lưu kết nối (URL + CF Token)",
      onClick: async () => {
        statusEl.className = "anima-status";
        statusEl.textContent = "Đang lưu...";
        try {
          const payload = { target_url: urlInput.value.trim() };
          if (cfIdInput.value.trim()) {
            payload.cf_access_client_id = cfIdInput.value.trim();
          }
          if (cfSecretInput.value.trim()) {
            payload.cf_access_client_secret = cfSecretInput.value.trim();
          }
          const res = await fetch(`${PLUGIN_BASE}/config/credentials`, {
            method: "POST",
            headers: getAuthHeaders(true),
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok)
            throw new Error(data.error || `HTTP ${res.status}`);
          urlInput.value = data.target_url;
          cfSecretInput.value = "";
          updateCfBadge(data);
          statusEl.className = "anima-status is-ok";
          statusEl.textContent = `Đã lưu: ${data.target_url}`;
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
          const res = await fetch(`${PLUGIN_BASE}/health`, {
            method: "GET",
            headers: getAuthHeaders(false),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            const code = data.error_type ? `[${data.error_type}] ` : "";
            throw new Error(`${code}${data.error || `HTTP ${res.status}`}`);
          }
          const devName = data.system_stats?.devices?.[0]?.name || "OK";
          statusEl.className = "anima-status is-ok";
          statusEl.textContent = `Kết nối OK (${data.status}) · ${devName}`;
        } catch (err) {
          statusEl.className = "anima-status is-err";
          statusEl.textContent = `Lỗi kết nối: ${err.message}`;
        }
      },
    });

    // Vị trí: trong mountSettingsPanel(), thêm NGAY TRƯỚC dòng const charHost = el('div', ...);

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
          saveSettings();
        },
      },
      buildProfileOptions(settings.worker_profile_id),
    );

    const refreshProfilesBtn = el("button", {
      type: "button",
      className: "anima-mini-btn",
      text: "Làm mới danh sách Profile",
      onClick: () => {
        orchSelect.textContent = "";
        workerSelect.textContent = "";
        buildProfileOptions(settings.orchestrator_profile_id).forEach((o) =>
          orchSelect.appendChild(o),
        );
        buildProfileOptions(settings.worker_profile_id).forEach((o) =>
          workerSelect.appendChild(o),
        );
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

    const makeGuideControl = (labelText, settingKey) => {
      const info = el("span", {
        className: "anima-muted",
        text: settings[settingKey]
          ? `Đã lưu ${settings[settingKey].length} ký tự`
          : "Chưa có nội dung",
      });
      const area = el("textarea", {
        className: "text_pole",
        rows: "3",
        placeholder: "Paste nội dung hoặc nạp file .txt bên dưới",
        onChange: () => {
          settings[settingKey] = area.value;
          info.textContent = area.value
            ? `Đã lưu ${area.value.length} ký tự`
            : "Chưa có nội dung";
          saveSettings();
        },
      });
      area.value = settings[settingKey] || "";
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
        },
      });
      return el("div", { className: "anima-field" }, [
        makeField(labelText, area),
        makeField("Nạp từ file .txt", fileBtn),
        info,
      ]);
    };

    const wfSection = el("div", { className: "anima-char-section" });

    const buildWorkflowCard = (wfType, title, serverInfo) => {
      const infoText = el("span", {
        className: "anima-muted",
        text: serverInfo?.exists
          ? `Đã nạp · ${serverInfo.node_count} nodes`
          : "Chưa nạp JSON (đang chạy chế độ Mock)",
      });
      const statusWf = el("div", { className: "anima-status", text: "" });
      const mapArea = el("textarea", {
        className: "text_pole anima-mono",
        rows: "5",
        placeholder: "Node map JSON sẽ tự điền sau khi nạp file Export (API)",
      });
      mapArea.value = serverInfo?.node_map
        ? JSON.stringify(serverInfo.node_map, null, 2)
        : "";

      const nodesBox = el("pre", {
        className: "anima-dryrun-box",
        hidden: true,
      });
      if (
        serverInfo?.nodes_summary &&
        Object.keys(serverInfo.nodes_summary).length > 0
      ) {
        nodesBox.textContent = JSON.stringify(
          serverInfo.nodes_summary,
          null,
          2,
        );
      }

      const fileInput = el("input", {
        type: "file",
        accept: ".json,application/json",
        onChange: async () => {
          const f = fileInput.files?.[0];
          fileInput.value = "";
          if (!f) return;
          try {
            const parsed = JSON.parse(await f.text());
            const res = await fetch(`${PLUGIN_BASE}/workflows/upload`, {
              method: "POST",
              headers: getAuthHeaders(true),
              body: JSON.stringify({
                workflow_type: wfType,
                workflow_json: parsed,
              }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok)
              throw new Error(data.error || `HTTP ${res.status}`);
            infoText.textContent = `Đã nạp · ${data.node_count} nodes`;
            mapArea.value = JSON.stringify(data.node_map, null, 2);
            nodesBox.textContent = JSON.stringify(
              data.nodes_summary || {},
              null,
              2,
            );
            statusWf.className = "anima-status is-ok";
            statusWf.textContent = `Đã nạp ${f.name} và tự gợi ý node_map.`;
          } catch (err) {
            statusWf.className = "anima-status is-err";
            statusWf.textContent = `Lỗi: ${err.message}`;
          }
        },
      });

      const saveMapBtn = el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "Lưu Node Map",
        onClick: async () => {
          try {
            const nodeMap = JSON.parse(mapArea.value);
            const res = await fetch(`${PLUGIN_BASE}/workflows/map`, {
              method: "POST",
              headers: getAuthHeaders(true),
              body: JSON.stringify({
                workflow_type: wfType,
                node_map: nodeMap,
              }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok)
              throw new Error(data.error || `HTTP ${res.status}`);
            statusWf.className = "anima-status is-ok";
            statusWf.textContent = "Đã lưu node_map.";
          } catch (err) {
            statusWf.className = "anima-status is-err";
            statusWf.textContent = `Lỗi node_map: ${err.message}`;
          }
        },
      });

      const toggleNodesBtn = el("button", {
        type: "button",
        className: "anima-mini-btn",
        text: "Xem Nodes",
        onClick: () => {
          nodesBox.hidden = !nodesBox.hidden;
        },
      });

      return el("div", { className: "anima-char-editor" }, [
        el("div", { className: "anima-section-header" }, [
          el("strong", { text: title }),
          infoText,
        ]),
        makeField("Nạp file ComfyUI Export (API) JSON", fileInput),
        makeField("Node Map JSON", mapArea),
        el("div", { className: "anima-bar-actions" }, [
          saveMapBtn,
          toggleNodesBtn,
        ]),
        statusWf,
        nodesBox,
      ]);
    };

    const loadWorkflowsPanel = async () => {
      wfSection.textContent = "";
      wfSection.appendChild(
        el("strong", { text: "Workflow Templates (Export API)" }),
      );
      try {
        const res = await fetch(`${PLUGIN_BASE}/workflows`, {
          method: "GET",
          headers: getAuthHeaders(false),
        });
        const data = res.ok ? await res.json() : { workflows: {} };
        wfSection.appendChild(
          buildWorkflowCard(
            "anima_t2i",
            "Anima T2I",
            data.workflows?.anima_t2i,
          ),
        );
        wfSection.appendChild(
          buildWorkflowCard(
            "anima_snapref_v3",
            "Anima SnapRef v3",
            data.workflows?.anima_snapref_v3,
          ),
        );
      } catch {
        wfSection.appendChild(
          el("span", {
            className: "anima-muted",
            text: "Không tải được danh sách workflow từ plugin.",
          }),
        );
      }
    };

    const llmSection = el("div", { className: "anima-char-section" }, [
      el("div", { className: "anima-section-header" }, [
        el("strong", { text: "LLM Pipeline Profiles & Guides" }),
        refreshProfilesBtn,
      ]),
      makeField("Orchestrator Profile (Tầng 1)", orchSelect),
      makeField("Worker Profile (Tầng 3)", workerSelect),
      makeField("Context Window (số tin liền trước)", ctxWindowInput),
      makeGuideControl("T2I Guide (anima-t2i-en.txt)", "t2i_guide_text"),
      makeGuideControl(
        "SnapRef Guide (anima-snapref-en.txt)",
        "snapref_guide_text",
      ),
    ]);

    const charHost = el("div", { className: "anima-char-section" });
    renderCharacterRegistry(charHost);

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
                el("b", { text: "Anima Image (v0.2b)" }),
                el("div", {
                  className:
                    "inline-drawer-icon fa-solid fa-circle-chevron-down down",
                }),
              ],
            ),
            el(
              "div",
              { className: "inline-drawer-content anima-settings-body" },
              [
                makeField("ComfyUI Target URL (Mock hoặc Colab)", urlInput),
                makeField("CF-Access-Client-Id", cfIdInput),
                makeField("CF-Access-Client-Secret", cfSecretInput),
                el("div", { className: "anima-section-header" }, [
                  cfBadge,
                  clearCfBtn,
                ]),
                el("div", { className: "anima-settings-actions" }, [
                  saveBtn,
                  testBtn,
                  openGalBtn,
                ]),
                statusEl,
                makeField("Active Checkpoint", ckptSelect),
                makeField("Default Negative Prompt", negInput),
                makeCheckboxRow(
                  "Ẩn toàn bộ ảnh Anima trong khung chat",
                  globalHideCheckbox,
                ),
                el("hr", { className: "anima-divider" }),
                wfSection,
                el("hr", { className: "anima-divider" }),
                llmSection,
                el("hr", { className: "anima-divider" }),
                charHost,
              ],
            ),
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
        if (cfg?.target_url) urlInput.value = cfg.target_url;
        updateCfBadge(cfg);
      } else if (res.status === 404) {
        statusEl.className = "anima-status is-err";
        statusEl.textContent =
          "Chưa thấy /api/plugins/anima-bridge (kiểm tra plugins/ và enableServerPlugins).";
      }
    } catch {
      // Bỏ qua nếu server chưa sẵn sàng
    }
    loadWorkflowsPanel();
  }

  function init() {
    const ctx = getCtx();
    if (!ctx) {
      setTimeout(init, 250);
      return;
    }
    if (initialized) return;
    initialized = true;

    mountSettingsPanel();
    scheduleDecorate();

    document.addEventListener("click", (e) => {
      const btn = e.target?.closest?.(".anima-trigger-btn");
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();

      const mesEl = btn.closest(".mes");
      const mesId = Number(mesEl?.getAttribute("mesid"));
      if (!mesEl || !Number.isInteger(mesId) || mesId < 0) {
        alert("[Anima Image] Không đọc được mesid của tin nhắn.");
        return;
      }
      openPreviewModal(mesId, mesEl);
    });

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
        });
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
