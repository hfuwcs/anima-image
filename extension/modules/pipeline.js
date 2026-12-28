import {
  DEFAULT_NEGATIVE_PROMPT,
  POS_RANK,
  SAMPLER_PRESETS,
  SCORE_STRIP_CKPTS,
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

export function getConnectionProfiles() {
  const profiles = getCtx()?.extensionSettings?.connectionManager?.profiles;
  return Array.isArray(profiles) ? profiles : [];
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
        } else if (c.matched_ref_id !== null && c.matched_ref_id !== undefined) {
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
        (Number(b.routing?.priority) || 0) -
        (Number(a.routing?.priority) || 0),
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

export function routeScene(scene, registry, options = {}) {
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
  const hasRefMax2Chars =
    scene.use_ref_recommended !== false &&
    withRef.length > 0 &&
    resolved.length <= 2;

  const chosenWf = selectAutoRouteWorkflow(hasRefMax2Chars);
  const wfId = chosenWf?.id || (hasRefMax2Chars ? "anima_snapref_v3" : "anima_t2i");
  const isRefRoute =
    Boolean(chosenWf?.capabilities?.supports_refs) && hasRefMax2Chars;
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
    rating: String(scene.rating || "safe"),
  };
  const characterIds = Array.from(
    new Set(resolved.filter((x) => x.rec).map((x) => x.rec.id)),
  );

  if (!isRefRoute) {
    const preset = SAMPLER_PRESETS[0];
    const pinnedStyleTags = Array.from(
      new Set(
        resolved
          .map((x) => String(x.rec?.style_tags || "").trim())
          .filter(Boolean),
      ),
    );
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
      snapref_params: null,
      refs: [],
      character_ids: characterIds,
      pinned_style_tags: pinnedStyleTags,
      worker_payload: {
        workflow: wfId,
        has_custom_style: pinnedStyleTags.length > 0,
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
  const maxRefs = Number(chosenWf?.capabilities?.max_refs) || 2;
  const refs = sortedWithRef.slice(0, maxRefs).map((x) => x.ref.filename);

  const pinnedStyleTags = keepStyleInSnapRef
    ? Array.from(
        new Set(
          resolved
            .map((x) => String(x.rec?.style_tags || "").trim())
            .filter(Boolean),
        ),
      )
    : [];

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
      entry.identity_tags = x.rec?.identity_tags || "";
      entry.current_outfit_description = x.raw.current_outfit_description || "";
    } else if (!outfitMatches) {
      entry.outfit_swap_mode = true;
      entry.current_outfit_description = x.raw.current_outfit_description || "";
    }
    return entry;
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
    snapref_params: { mode, two_characters: twoChars, fidelity },
    refs,
    character_ids: characterIds,
    pinned_style_tags: pinnedStyleTags,
    worker_payload: {
      workflow: wfId,
      snapref_mode: mode,
      two_characters: twoChars,
      outfit_swap_mode: !allRefsMatchOutfit,
      has_custom_style: pinnedStyleTags.length > 0,
      characters: payloadChars,
      ...baseEnv,
    },
  };
}

export function stripScoreTags(prompt, checkpoint, stripPatterns = null) {
  const lower = String(checkpoint || "").toLowerCase();
  const patterns = Array.isArray(stripPatterns)
    ? stripPatterns
    : SCORE_STRIP_CKPTS;
  if (
    patterns.length === 0 ||
    !patterns.some((k) => lower.includes(String(k).toLowerCase()))
  ) {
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

export function stripCodeFences(s) {
  return String(s || "")
    .replace(/^\s*`{3,}[a-z0-9_-]*\s*/i, "")
    .replace(/\s*`{3,}\s*$/i, "")
    .replace(/^\s*`{3,}[a-z0-9_-]*\s*$/gm, "")
    .trim();
}

export function parseWorkerOutput(rawText, activeCheckpoint, workflowType) {
  const wf = getWorkflowById(workflowType);
  const promptFormat = wf?.prompt?.format || "danbooru";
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
    rawNegText ||
    (wf?.capabilities?.supports_negative_prompt === false
      ? ""
      : getSettings().default_negative_prompt || DEFAULT_NEGATIVE_PROMPT);

  const shouldSkipScoreStrip =
    isNatural ||
    (Array.isArray(wf?.prompt?.strip_score_on) &&
      wf.prompt.strip_score_on.length === 0);

  const { text: positive, removed } = shouldSkipScoreStrip
    ? { text: rawPos, removed: [] }
    : stripScoreTags(rawPos, activeCheckpoint, wf?.prompt?.strip_score_on);

  const defaultLimit = workflowType === "anima_snapref_v3" ? 40 : 48;
  const tagLimit = Number.isFinite(Number(wf?.prompt?.tag_limit))
    ? Number(wf.prompt.tag_limit)
    : defaultLimit;
  const tagCount = isNatural ? 0 : countPromptTags(positive);

  return {
    ok: true,
    positive,
    negative: rawNeg,
    stripped_score_tags: removed,
    tag_count: tagCount,
    tag_limit: isNatural ? null : tagLimit,
    over_limit: isNatural ? false : tagCount > tagLimit,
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
    ...(directorNote
      ? [
          "8. user_director_note contains an OOC / visual instruction from the user meant ONLY for you as Scene Director. Prioritize and faithfully reflect every detail it requests (props, colors, outfits, poses, framing, character focus) inside the appropriate schema fields (action_and_pose, current_outfit_description, environment_3_layers, lighting_and_mood, camera_framing), while still outputting STRICT JSON ONLY.",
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
    const plain = tag
      .replace(/^\(+/, "")
      .replace(/(?::[\d.]+)?\)+$/, "")
      .trim()
      .toLowerCase();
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
  const omitNegative =
    wf?.capabilities?.supports_negative_prompt === false ||
    wf?.prompt?.format === "natural_language";
  const hasCustomStyle =
    Array.isArray(routedScene.pinned_style_tags) &&
    routedScene.pinned_style_tags.length > 0;

  const customStyleRules = hasCustomStyle
    ? [
        "CUSTOM STYLE RULE:",
        "- The host system will inject the user's exact weighted style tags verbatim AFTER your response.",
        "- Do NOT include `masterpiece` or any `@artist` style tags in POSITIVE.",
      ]
    : [];

  const formatLines = omitNegative
    ? [
        "OUTPUT FORMAT (strict, no extra commentary):",
        "POSITIVE: <final positive prompt>",
      ]
    : [
        "OUTPUT FORMAT (strict, no extra commentary):",
        "POSITIVE: <final positive prompt>",
        "NEGATIVE: <final negative prompt>",
      ];

  const systemPrompt = [
    guideText,
    "",
    "---",
    `ACTIVE_CHECKPOINT: ${settings.active_checkpoint}`,
    ...customStyleRules,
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
  const styled = applyPinnedStyleTags(
    parsed.positive,
    routedScene.pinned_style_tags,
  );
  return {
    ...parsed,
    positive: styled.text,
    stripped_style_conflicts: styled.removed,
    injected_style_tags: routedScene.pinned_style_tags || [],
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
