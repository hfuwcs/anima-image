import fs from "node:fs";
import path from "node:path";

export const DEFAULT_WORKFLOWS_DIR = path.resolve(
  process.cwd(),
  "plugins",
  "anima-bridge",
  "data",
  "workflows",
);

const REGISTRY_FILE = "registry.json";
const SCHEMA_VERSION = 2;
const DEFAULT_T2I_ID = "anima_t2i";

const GROUP1_LORA_SPECS = [
  { key: "highres_boost", re: /highres.*aesthetic.*boost/i, min: 0, max: 0.8 },
  { key: "rendering_detailer", re: /rendering_detailer/i, min: -0.75, max: 0.75 },
  { key: "context_detailer", re: /context_detailer/i, min: -0.75, max: 0.75 },
  { key: "masterpiece_v51", re: /masterpiece[-_]?v?51/i, min: 0, max: 0.8 },
  { key: "aesthetic_v12", re: /aesthetic[-_]?improvement/i, min: 0, max: 0.7 },
  { key: "zoda_nsfw", re: /zoda.*anima/i, min: 0, max: 0.85 },
  { key: "lighting_enhancer", re: /lighting_base10|lighting.*enhancer/i, min: 0, max: 0.7 },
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

export function matchGroup1LoraKey(filename) {
  const s = String(filename || "").trim();
  if (!s) return "";
  for (const spec of GROUP1_LORA_SPECS) {
    if (spec.re.test(s)) return spec.key;
  }
  return "";
}

function clampGroup1Strength(key, value, fallback = 0.4) {
  const spec = GROUP1_LORA_SPECS.find((x) => x.key === key);
  const num = Number(value);
  const v = Number.isFinite(num) ? num : fallback;
  const lo = spec ? spec.min : -1;
  const hi = spec ? spec.max : 1;
  return Math.round(Math.min(hi, Math.max(lo, v)) * 100) / 100;
}

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function slugifyKey(raw, fallback = "param") {
  const clean = String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return clean || fallback;
}

export function sanitizeApiWorkflow(wf) {
  const cleaned = {};
  const removed = [];
  for (const [id, node] of Object.entries(wf || {})) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      removed.push({ id, reason: "invalid_object" });
      continue;
    }
    if (typeof node.class_type !== "string" || !node.class_type.trim()) {
      removed.push({
        id,
        title: node._meta?.title || "",
        reason: "missing_class_type",
      });
      continue;
    }
    cleaned[id] = node;
  }
  return { cleaned, removed };
}

export function summarizeWorkflow(wf) {
  const out = {};
  for (const [id, node] of Object.entries(wf || {})) {
    if (!node || typeof node !== "object") continue;
    out[id] = {
      class_type: node.class_type || "unknown",
      title: node._meta?.title || "",
      input_keys: Object.keys(node.inputs || {}),
    };
  }
  return out;
}

function uniqueKey(usedSet, base) {
  let key = slugifyKey(base, "param");
  if (!usedSet.has(key)) {
    usedSet.add(key);
    return key;
  }
  let idx = 2;
  while (usedSet.has(`${key}_${idx}`)) idx += 1;
  const finalKey = `${key}_${idx}`;
  usedSet.add(finalKey);
  return finalKey;
}

function isLink(value) {
  return Array.isArray(value) && value.length >= 2 && (typeof value[0] === "string" || typeof value[0] === "number");
}

function pickBestResolutionSelector(entries) {
  const selectors = entries.filter(([, n]) => n?.class_type === "ResolutionSelector");
  if (selectors.length === 0) return null;
  if (selectors.length === 1) return selectors[0];

  const selectorIds = new Set(selectors.map(([id]) => String(id)));

  // Prefer one referenced by MiniMaxH3ImageConditioning
  for (const [, node] of entries) {
    if (node?.class_type === "MiniMaxH3ImageConditioning") {
      for (const val of Object.values(node.inputs || {})) {
        if (isLink(val) && selectorIds.has(String(val[0]))) {
          return selectors.find(([id]) => String(id) === String(val[0]));
        }
      }
    }
  }

  // Else prefer one referenced by ComfySwitchNode.on_true
  for (const [, node] of entries) {
    if (node?.class_type === "ComfySwitchNode") {
      const onTrue = node.inputs?.on_true;
      if (isLink(onTrue) && selectorIds.has(String(onTrue[0]))) {
        return selectors.find(([id]) => String(id) === String(onTrue[0]));
      }
    }
  }

  return selectors[0];
}

function pickBestCfgGuider(entries) {
  const guiders = entries.filter(
    ([, n]) => n?.class_type === "CFGGuider" && n?.inputs && "cfg" in n.inputs,
  );
  if (guiders.length === 0) return null;
  if (guiders.length === 1) return guiders[0];

  const guiderIds = new Set(guiders.map(([id]) => String(id)));
  const samplerTypes = new Set([
    "SamplerCustomAdvanced",
    "SamplerCustom",
    "KSampler",
    "KSamplerAdvanced",
  ]);

  // Prefer CFGGuider wired into an active sampler node
  for (const [, node] of entries) {
    if (samplerTypes.has(node?.class_type)) {
      for (const val of Object.values(node.inputs || {})) {
        if (isLink(val) && guiderIds.has(String(val[0]))) {
          return guiders.find(([id]) => String(id) === String(val[0]));
        }
      }
    }
  }

  // Fallback: prefer CFGGuider referenced by any other node
  for (const [, node] of entries) {
    for (const val of Object.values(node.inputs || {})) {
      if (isLink(val) && guiderIds.has(String(val[0]))) {
        return guiders.find(([id]) => String(id) === String(val[0]));
      }
    }
  }

  return guiders[0];
}

export function suggestNodeMap(wf, category = "t2i") {
  const isImageEditOrUpscale = category === "image_edit" || category === "upscale";
  const isSnapRefHint = category === "ref" || category === "anima_snapref_v3";

  const map = {
    positive_prompt: { node_id: "", input_key: "text" },
    negative_prompt: { node_id: "", input_key: "text" },
    seed: { node_id: "", input_key: "noise_seed" },
    steps: { node_id: "", input_key: "steps" },
    cfg: { node_id: "", input_key: "cfg" },
    sampler_name: { node_id: "", input_key: "sampler_name" },
    scheduler: { node_id: "", input_key: "scheduler" },
    split_step: { node_id: "", input_key: "step" },
    width: { node_id: "", input_key: "width" },
    height: { node_id: "", input_key: "height" },
    aspect_ratio: { node_id: "", input_key: "aspect_ratio" },
    megapixels: { node_id: "", input_key: "megapixels" },
    multiple: { node_id: "", input_key: "multiple" },
    checkpoint_name: { node_id: "", input_key: "unet_name" },
    init_image: { node_id: "", input_key: "image" },
    ref_image_1: { node_id: "", input_key: "" },
    ref_image_2: { node_id: "", input_key: "" },
    snapref_mode: { node_id: "", input_key: "" },
    snapref_two_char: { node_id: "", input_key: "" },
    snapref_fidelity: { node_id: "", input_key: "" },
    power_lora_loader: null,
    output_node_id: "",
    output_nodes: [],
    extra_params: [],
    detected_capabilities: {
      supports_cfg: false,
      supports_negative_prompt: false,
      supports_snapref: false,
      supports_init_image: false,
      supports_refs: false,
      supports_group1_loras: false,
    },
  };

  const entries = Object.entries(wf || {}).filter(([, n]) => n && typeof n === "object");
  const usedExtraKeys = new Set();
  let hasCfgGuider = false;
  let hasBasicGuider = false;
  let hasSnapRef = false;
  const outputNodes = [];
  const extraParams = [];
  const primitiveMultilineNodes = [];
  const primitiveBoolNodes = [];
  const loadImageNodes = [];

  for (const [id, node] of entries) {
    const type = node?.class_type;
    const inp = node?.inputs || {};

    if (
      !map.checkpoint_name.node_id &&
      (type === "AnimaUniversalModelLoader" || type === "UNETLoader") &&
      "unet_name" in inp
    ) {
      map.checkpoint_name = { node_id: id, input_key: "unet_name" };
    } else if (
      !map.checkpoint_name.node_id &&
      type === "CheckpointLoaderSimple" &&
      "ckpt_name" in inp
    ) {
      map.checkpoint_name = { node_id: id, input_key: "ckpt_name" };
    }

    if (type === "AnimaUniversalPrompt") {
      if (!map.positive_prompt.node_id && "text" in inp) {
        map.positive_prompt = { node_id: id, input_key: "text" };
      }
      if ("qwen35_mode" in inp) {
        extraParams.push({
          key: uniqueKey(usedExtraKeys, "qwen35_mode"),
          label: "Qwen3.5-4B Mode (3.8B-v2)",
          type: "select",
          options: ["auto_38b", "native_only"],
          min: null,
          max: null,
          step: null,
          default:
            typeof inp.qwen35_mode === "string" && inp.qwen35_mode
              ? inp.qwen35_mode
              : "auto_38b",
          target: { node_id: id, input_key: "qwen35_mode" },
        });
      }
    }

    if (!map.seed.node_id && type === "RandomNoise" && "noise_seed" in inp) {
      map.seed = { node_id: id, input_key: "noise_seed" };
    } else if (!map.seed.node_id && type === "KSampler" && "seed" in inp) {
      map.seed = { node_id: id, input_key: "seed" };
    }

    if (type === "BasicGuider") {
      hasBasicGuider = true;
    }

    if (
      !map.steps.node_id &&
      (type === "BasicScheduler" || type === "BetaSamplingScheduler") &&
      "steps" in inp
    ) {
      map.steps = { node_id: id, input_key: "steps" };
      if ("scheduler" in inp && !map.scheduler.node_id) {
        map.scheduler = { node_id: id, input_key: "scheduler" };
      }
    } else if (
      !map.scheduler.node_id &&
      (type === "BasicScheduler" || type === "BetaSamplingScheduler") &&
      "scheduler" in inp
    ) {
      map.scheduler = { node_id: id, input_key: "scheduler" };
    }

    if (!map.sampler_name.node_id && type === "KSamplerSelect" && "sampler_name" in inp) {
      map.sampler_name = { node_id: id, input_key: "sampler_name" };
    }

    if (!map.split_step.node_id && type === "SplitSigmas" && "step" in inp) {
      map.split_step = { node_id: id, input_key: "step" };
    }

    if (
      !map.width.node_id &&
      type === "EmptyLatentImage" &&
      "width" in inp &&
      "height" in inp
    ) {
      map.width = { node_id: id, input_key: "width" };
      map.height = { node_id: id, input_key: "height" };
    }

    if (type === "PrimitiveStringMultiline" && "value" in inp) {
      primitiveMultilineNodes.push([id, node]);
    }

    if (type === "PrimitiveBoolean" && "value" in inp) {
      primitiveBoolNodes.push([id, node]);
    }

    if (type === "LoadImage" && "image" in inp) {
      loadImageNodes.push([id, node]);
    }

    if (
      type === "ResizeImageMaskNode" &&
      Object.prototype.hasOwnProperty.call(inp, "resize_type.megapixels")
    ) {
      extraParams.push({
        key: uniqueKey(usedExtraKeys, "resize_mp"),
        label: node._meta?.title || "Resize Megapixels",
        type: "number",
        options: [],
        min: 0.25,
        max: 16,
        step: 0.25,
        default: Number(inp["resize_type.megapixels"]) || 4,
        target: { node_id: id, input_key: "resize_type.megapixels" },
      });
    }

    if (type === "Power Lora Loader (rgthree)" && !map.power_lora_loader) {
      const slots = [];
      for (const [k, val] of Object.entries(inp)) {
        if (!/^lora_\d+$/i.test(k) || !val || typeof val !== "object") continue;
        const loraFile = String(val.lora || "").trim();
        const key = matchGroup1LoraKey(loraFile);
        slots.push({
          input_key: k,
          key: key || k,
          lora: loraFile,
          default_on: Boolean(val.on),
          default_strength: Number.isFinite(Number(val.strength))
            ? Number(val.strength)
            : 0.4,
        });
      }
      map.power_lora_loader = { node_id: id, slots };
    }

    if (type === "SnapRefSimple") {
      hasSnapRef = true;
      const keys = Object.keys(inp);
      const findKey = (re) => keys.find((k) => re.test(k)) || "";
      map.snapref_mode = { node_id: id, input_key: findKey(/^mode$/i) || findKey(/mode/i) };
      map.snapref_two_char = { node_id: id, input_key: findKey(/two.*char/i) };
      map.snapref_fidelity = {
        node_id: id,
        input_key:
          findKey(/^fidelity$/i) ||
          findKey(/fidelity/i) ||
          findKey(/weight/i) ||
          findKey(/^strength$/i),
      };
      const imgKeys = keys.filter((k) => /image|ref/i.test(k));
      if (imgKeys[0]) map.ref_image_1 = { node_id: id, input_key: imgKeys[0] };
      if (imgKeys[1]) map.ref_image_2 = { node_id: id, input_key: imgKeys[1] };
    }

    if (type === "SaveImage" || type === "PreviewImage") {
      outputNodes.push({
        node_id: id,
        label: node._meta?.title || `Output ${id}`,
      });
    }
  }

  // CFGGuider selection (prefer one wired to an active sampler node)
  const bestCfg = pickBestCfgGuider(entries);
  if (bestCfg) {
    const [cfgId, cfgNode] = bestCfg;
    const cfgInp = cfgNode?.inputs || {};
    hasCfgGuider = true;
    map.cfg = { node_id: cfgId, input_key: "cfg" };
    if (isLink(cfgInp.positive) && !map.positive_prompt.node_id) {
      const targetId = String(cfgInp.positive[0]);
      const targetInp = wf[targetId]?.inputs || {};
      const key = "text" in targetInp ? "text" : "value" in targetInp ? "value" : "text";
      map.positive_prompt = { node_id: targetId, input_key: key };
    }
    if (isLink(cfgInp.negative) && !map.negative_prompt.node_id) {
      const targetId = String(cfgInp.negative[0]);
      const targetInp = wf[targetId]?.inputs || {};
      const key = "text" in targetInp ? "text" : "value" in targetInp ? "value" : "text";
      map.negative_prompt = { node_id: targetId, input_key: key };
    }
  }

  // ResolutionSelector selection (prefer one wired to MiniMaxH3ImageConditioning or ComfySwitchNode.on_true)
  const bestRes = pickBestResolutionSelector(entries);
  if (bestRes) {
    const [resId, resNode] = bestRes;
    const resInp = resNode?.inputs || {};
    if ("aspect_ratio" in resInp) map.aspect_ratio = { node_id: resId, input_key: "aspect_ratio" };
    if ("megapixels" in resInp) map.megapixels = { node_id: resId, input_key: "megapixels" };
    if ("multiple" in resInp) map.multiple = { node_id: resId, input_key: "multiple" };
  }

  // PrimitiveStringMultiline -> positive_prompt + extra textarea params
  if (primitiveMultilineNodes.length > 0) {
    let mainPromptId = map.positive_prompt.node_id;
    if (!mainPromptId) {
      const preferred =
        primitiveMultilineNodes.find(([, n]) =>
          /user_prompt|main\s*prompt|positive/i.test(n._meta?.title || ""),
        ) || primitiveMultilineNodes[0];
      mainPromptId = preferred[0];
      map.positive_prompt = { node_id: mainPromptId, input_key: "value" };
    }
    for (const [id, node] of primitiveMultilineNodes) {
      if (id === mainPromptId) continue;
      const title = node._meta?.title || `Text ${id}`;
      let baseKey = slugifyKey(title, `text_${id}`);
      if (/pass\s*1|bone|anti.?average/i.test(title)) {
        baseKey = "pass1_prompt";
      }
      extraParams.push({
        key: uniqueKey(usedExtraKeys, baseKey),
        label: title,
        type: "textarea",
        options: [],
        min: null,
        max: null,
        step: null,
        default: typeof node.inputs?.value === "string" ? node.inputs.value : "",
        target: { node_id: id, input_key: "value" },
      });
    }
  }

  // PrimitiveBoolean -> extra boolean params
  for (const [id, node] of primitiveBoolNodes) {
    const title = node._meta?.title || `Flag ${id}`;
    let baseKey = slugifyKey(title, `bool_${id}`);
    if (/\bpe\b|prompt\s*enhanc/i.test(title)) {
      baseKey = "enable_pe";
    } else if (/custom\s*size/i.test(title)) {
      baseKey = "custom_size";
    }
    extraParams.push({
      key: uniqueKey(usedExtraKeys, baseKey),
      label: title,
      type: "boolean",
      options: [],
      min: null,
      max: null,
      step: null,
      default: Boolean(node.inputs?.value),
      target: { node_id: id, input_key: "value" },
    });
  }

  // LoadImage mapping
  if (loadImageNodes.length > 0) {
    const [firstId] = loadImageNodes[0];
    if (isImageEditOrUpscale) {
      map.init_image = { node_id: firstId, input_key: "image" };
    } else if (!map.ref_image_1.node_id) {
      map.ref_image_1 = { node_id: firstId, input_key: "image" };
    }
    if (!isImageEditOrUpscale && loadImageNodes.length > 1 && !map.ref_image_2.node_id) {
      map.ref_image_2 = { node_id: loadImageNodes[1][0], input_key: "image" };
    }
  }

  map.output_nodes = outputNodes;
  map.output_node_id = outputNodes[0]?.node_id || "";
  map.extra_params = extraParams;
  map.detected_capabilities = {
    supports_cfg: hasCfgGuider && !(!hasCfgGuider && hasBasicGuider),
    supports_negative_prompt: hasCfgGuider && Boolean(map.negative_prompt.node_id),
    supports_snapref: hasSnapRef || isSnapRefHint,
    supports_init_image: Boolean(isImageEditOrUpscale && map.init_image.node_id),
    supports_refs: hasSnapRef || Boolean(map.ref_image_1.node_id),
    supports_group1_loras: Boolean(map.power_lora_loader?.node_id),
  };

  return map;
}

const NON_INPUT_MAP_KEYS = new Set([
  "output_node_id",
  "output_nodes",
  "extra_params",
  "detected_capabilities",
  "power_lora_loader",
]);

function hasOwnInput(node, key) {
  return Boolean(
    node &&
      typeof node === "object" &&
      node.inputs &&
      typeof node.inputs === "object" &&
      Object.prototype.hasOwnProperty.call(node.inputs, key),
  );
}

export function validateNodeMap(wf, nodeMap, profile = null) {
  const issues = [];
  const graph = wf && typeof wf === "object" ? wf : {};
  const map = nodeMap && typeof nodeMap === "object" ? nodeMap : {};

  for (const [field, entry] of Object.entries(map)) {
    if (NON_INPUT_MAP_KEYS.has(field)) continue;
    if (!entry || typeof entry !== "object") continue;
    const nodeId = entry.node_id ? String(entry.node_id) : "";
    const inputKey = entry.input_key ? String(entry.input_key) : "";
    if (!nodeId || nodeId === "TBD") continue;
    if (!inputKey || inputKey === "TBD") {
      issues.push({ field, message: `Node ${nodeId} is missing input_key` });
      continue;
    }
    const node = graph[nodeId];
    if (!node) {
      issues.push({ field, message: `Node ID "${nodeId}" does not exist in workflow` });
      continue;
    }
    if (!hasOwnInput(node, inputKey)) {
      issues.push({
        field,
        message: `Input key "${inputKey}" not found on node "${nodeId}" (${node.class_type || "unknown"})`,
      });
    }
  }

  // Output nodes
  const seenOutputs = new Set();
  const outputSources = [
    ...(Array.isArray(map.output_nodes) ? map.output_nodes : []),
    ...(Array.isArray(profile?.output_nodes) ? profile.output_nodes : []),
  ];
  for (const out of outputSources) {
    const nodeId = out?.node_id ? String(out.node_id) : "";
    if (!nodeId || seenOutputs.has(nodeId)) continue;
    seenOutputs.add(nodeId);
    if (!graph[nodeId]) {
      issues.push({
        field: `output_nodes.${nodeId}`,
        message: `Output node ID "${nodeId}" does not exist in workflow`,
      });
    }
  }
  if (map.output_node_id && !seenOutputs.has(String(map.output_node_id))) {
    const nodeId = String(map.output_node_id);
    if (!graph[nodeId]) {
      issues.push({
        field: "output_node_id",
        message: `Output node ID "${nodeId}" does not exist in workflow`,
      });
    }
  }

  // Extra params
  const seenExtra = new Set();
  const extraSources = [
    ...(Array.isArray(profile?.extra_params) ? profile.extra_params : []),
    ...(Array.isArray(map.extra_params) ? map.extra_params : []),
  ];
  for (const ep of extraSources) {
    const nodeId = ep?.target?.node_id ? String(ep.target.node_id) : "";
    const inputKey = ep?.target?.input_key ? String(ep.target.input_key) : "";
    if (!nodeId && !inputKey) continue;
    const dedup = `${ep.key || ""}|${nodeId}|${inputKey}`;
    if (seenExtra.has(dedup)) continue;
    seenExtra.add(dedup);
    if (!nodeId || !graph[nodeId]) {
      issues.push({
        field: `extra_params.${ep.key || "unknown"}`,
        message: `Extra param target node "${nodeId}" does not exist in workflow`,
      });
      continue;
    }
    if (!inputKey || !hasOwnInput(graph[nodeId], inputKey)) {
      issues.push({
        field: `extra_params.${ep.key || "unknown"}`,
        message: `Extra param input key "${inputKey}" not found on node "${nodeId}"`,
      });
    }
  }

  // Power Lora Loader (rgthree) validation
  if (map.power_lora_loader && typeof map.power_lora_loader === "object") {
    const loraNodeId = map.power_lora_loader.node_id
      ? String(map.power_lora_loader.node_id)
      : "";
    if (loraNodeId && loraNodeId !== "TBD") {
      const loraNode = graph[loraNodeId];
      if (!loraNode) {
        issues.push({
          field: "power_lora_loader",
          message: `Power Lora Loader node ID "${loraNodeId}" does not exist in workflow`,
        });
      } else if (Array.isArray(map.power_lora_loader.slots)) {
        for (const slot of map.power_lora_loader.slots) {
          if (slot?.input_key && !hasOwnInput(loraNode, slot.input_key)) {
            issues.push({
              field: `power_lora_loader.${slot.input_key}`,
              message: `LoRA slot "${slot.input_key}" not found on node "${loraNodeId}"`,
            });
          }
        }
      }
    }
  }

  // Dangling link detection (catches ComfyUI KeyError before hitting Colab)
  for (const [nodeId, node] of Object.entries(graph)) {
    const inputs = node?.inputs;
    if (!inputs || typeof inputs !== "object") continue;
    for (const [inputKey, val] of Object.entries(inputs)) {
      if (isLink(val) && !graph[String(val[0])]) {
        issues.push({
          field: `link.${nodeId}.${inputKey}`,
          message: `Node "${nodeId}" (${node.class_type || "unknown"}) input "${inputKey}" links to missing node "${val[0]}"`,
        });
      }
    }
  }

  return { valid: issues.length === 0, issues };
}

function setNodeInput(graph, entry, value) {
  if (value === undefined || value === null) return;
  const nodeId = entry?.node_id ? String(entry.node_id) : "";
  const key = entry?.input_key ? String(entry.input_key) : "";
  if (!nodeId || nodeId === "TBD" || !key || key === "TBD") return;
  if (!graph[nodeId] || typeof graph[nodeId].inputs !== "object") return;
  graph[nodeId].inputs[key] = value;
}

export function applyNodeMap(
  wfJson,
  nodeMap,
  params = {},
  uploadedRefs = [],
  profile = null,
  uploadedInitImage = null,
) {
  const { cleaned, removed } = sanitizeApiWorkflow(wfJson);
  if (removed.length > 0) {
    console.log(
      "[anima-bridge] Đã bỏ qua node không có class_type:",
      JSON.stringify(removed),
    );
  }
  const graph = JSON.parse(JSON.stringify(cleaned));
  const m = nodeMap || {};
  const caps = profile?.capabilities || {};

  setNodeInput(graph, m.checkpoint_name, params.checkpoint_name);
  setNodeInput(graph, m.positive_prompt, params.positive_prompt);

  if (caps.supports_negative_prompt !== false) {
    setNodeInput(graph, m.negative_prompt, params.negative_prompt);
  }

  setNodeInput(graph, m.seed, params.seed);
  setNodeInput(graph, m.steps, params.steps);

  if (caps.supports_cfg !== false) {
    setNodeInput(graph, m.cfg, params.cfg);
  }

  const samplerLower = String(params.sampler || "").toLowerCase();
  if (samplerLower && samplerLower !== "hybrid" && samplerLower !== "workflow_default") {
    setNodeInput(graph, m.sampler_name, params.sampler);
  }

  const schedulerLower = String(params.scheduler || "").toLowerCase();
  if (schedulerLower && schedulerLower !== "beta57" && schedulerLower !== "workflow_default") {
    setNodeInput(graph, m.scheduler, params.scheduler);
  }

  let effectiveSplit = params.split_step;
  if (
    effectiveSplit === undefined &&
    m.split_step?.node_id &&
    m.split_step?.input_key
  ) {
    const curSplit = graph[m.split_step.node_id]?.inputs?.[m.split_step.input_key];
    if (typeof curSplit === "number" && params.steps && curSplit >= params.steps) {
      effectiveSplit = Math.max(1, Math.floor(params.steps * 0.4));
    }
  }
  setNodeInput(graph, m.split_step, effectiveSplit);

  setNodeInput(graph, m.width, params.width);
  setNodeInput(graph, m.height, params.height);

  // ResolutionSelector inputs
  setNodeInput(graph, m.aspect_ratio, params.aspect_ratio);
  setNodeInput(graph, m.megapixels, params.megapixels);
  setNodeInput(graph, m.multiple, params.multiple);

  // SnapRef params
  if (params.snapref_params) {
    setNodeInput(graph, m.snapref_mode, params.snapref_params.mode);
    setNodeInput(graph, m.snapref_two_char, params.snapref_params.two_characters);
    setNodeInput(graph, m.snapref_fidelity, params.snapref_params.fidelity);
  }

  // Uploaded refs & init image
  const fmtImg = (r) => (r.subfolder ? `${r.subfolder}/${r.name}` : r.name);
  if (uploadedInitImage) {
    setNodeInput(graph, m.init_image, fmtImg(uploadedInitImage));
  }
  if (Array.isArray(uploadedRefs)) {
    if (uploadedRefs[0]) setNodeInput(graph, m.ref_image_1, fmtImg(uploadedRefs[0]));
    if (uploadedRefs[1]) {
      setNodeInput(graph, m.ref_image_2, fmtImg(uploadedRefs[1]));
    } else if (
      params.snapref_params &&
      m.ref_image_2?.node_id &&
      m.ref_image_2?.input_key
    ) {
      // Ensure stale reference_2 never leaks on 1-ref SnapRef scenes
      setNodeInput(graph, m.ref_image_2, "none");
    }
  }

  // Power Lora Loader (rgthree) — Group 1 Enhancer LoRAs + 40-block Anima-2.9B hard safety guard
  let loraNodeId = m.power_lora_loader?.node_id
    ? String(m.power_lora_loader.node_id)
    : "";
  if (!loraNodeId || !graph[loraNodeId]) {
    const found = Object.entries(graph).find(
      ([, n]) => n?.class_type === "Power Lora Loader (rgthree)",
    );
    loraNodeId = found ? String(found[0]) : "";
  }
  if (loraNodeId && graph[loraNodeId]?.inputs) {
    const loraInputs = graph[loraNodeId].inputs;
    const effectiveCkpt =
      params.checkpoint_name ||
      (m.checkpoint_name?.node_id && m.checkpoint_name?.input_key
        ? graph[String(m.checkpoint_name.node_id)]?.inputs?.[
            m.checkpoint_name.input_key
          ]
        : "");
    const block40 = is40BlockAnimaCheckpoint(effectiveCkpt);
    const desired =
      params.group1_loras && typeof params.group1_loras === "object"
        ? params.group1_loras
        : null;

    if (desired) {
      let enabledOn40Block = 0;
      for (const [k, val] of Object.entries(loraInputs)) {
        if (!/^lora_\d+$/i.test(k) || !val || typeof val !== "object") continue;
        const canonKey = matchGroup1LoraKey(val.lora);
        const cfg = (canonKey && desired[canonKey]) || desired[k] || null;
        if (!cfg || typeof cfg !== "object") continue;
        const nextOn = Boolean(cfg.on);
        const nextStrength = clampGroup1Strength(
          canonKey,
          cfg.strength,
          Number.isFinite(Number(val.strength)) ? Number(val.strength) : 0.4,
        );
        if (block40 && nextOn) enabledOn40Block++;
        loraInputs[k] = {
          ...val,
          on: nextOn,
          strength: nextStrength,
        };
      }
      if (block40 && enabledOn40Block > 0) {
        const blockCount = getAnimaBlockCount(effectiveCkpt);
        console.info(
          `[anima-bridge] Expanded Anima checkpoint "${effectiveCkpt}" (${blockCount}L): applying ${enabledOn40Block} LoRA slot(s) on node ${loraNodeId} (auto-remap 28/40/52L).`,
        );
      }
    }
  }

  // Extra params
  const extraDefs = Array.isArray(profile?.extra_params) && profile.extra_params.length > 0
    ? profile.extra_params
    : Array.isArray(m.extra_params)
      ? m.extra_params
      : [];
  const extraValues = params.extra_params && typeof params.extra_params === "object"
    ? params.extra_params
    : {};
  for (const ep of extraDefs) {
    if (!ep?.key || !ep?.target) continue;
    if (Object.prototype.hasOwnProperty.call(extraValues, ep.key)) {
      const rawVal = extraValues[ep.key];
      if (rawVal === undefined || rawVal === null) continue;
      let val = rawVal;
      if (ep.type === "boolean") val = Boolean(rawVal);
      else if (ep.type === "number" || ep.type === "range") {
        const n = Number(rawVal);
        if (!Number.isFinite(n)) continue;
        val = n;
      }
      setNodeInput(graph, ep.target, val);
    }
  }

  return graph;
}

function buildBuiltinWorkflows() {
  return [
    {
      id: "anima_t2i",
      name: "Anima T2I",
      short_label: "T2I",
      model_family: "anima",
      category: "t2i",
      badge_color: "#38bdf8",
      enabled: true,
      capabilities: {
        supports_negative_prompt: true,
        supports_cfg: true,
        supports_refs: false,
        max_refs: 0,
        supports_init_image: false,
        supports_mask: false,
        supports_snapref: false,
        requires_ai_prompt: true,
      },
      size_mode: "width_height",
      defaults: {
        width: 832,
        height: 1216,
        test_width: 512,
        test_height: 320,
        aspect_ratio: "1:1 (Square)",
        megapixels: 1,
        test_megapixels: 0.5,
        multiple: 32,
        steps: 30,
        test_steps: 12,
        cfg: 4.0,
        sampler: "hybrid",
        scheduler: "beta",
        preset_id: "hybrid",
      },
      prompt: {
        format: "tags",
        guide_key: "t2i_guide_text",
        tag_limit: 48,
        strip_score_on: ["anima-aesthetic-v1.1", "anima-2.9b-preview-v1"],
      },
      routing: {
        auto_route: true,
        priority: 10,
        rule: "fallback",
      },
      workflow_file: "anima_t2i.json",
      node_map_file: "anima_t2i.map.json",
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
        supports_negative_prompt: true,
        supports_cfg: true,
        supports_refs: true,
        max_refs: 2,
        supports_init_image: false,
        supports_mask: false,
        supports_snapref: true,
        requires_ai_prompt: true,
      },
      size_mode: "width_height",
      defaults: {
        width: 832,
        height: 1216,
        test_width: 512,
        test_height: 320,
        aspect_ratio: "1:1 (Square)",
        megapixels: 1,
        test_megapixels: 0.5,
        multiple: 32,
        steps: 30,
        test_steps: 12,
        cfg: 2.3,
        sampler: "euler_ancestral_cfg_pp",
        scheduler: "beta",
        preset_id: "cfgpp",
      },
      prompt: {
        format: "tags",
        guide_key: "snapref_guide_text",
        tag_limit: 40,
        strip_score_on: ["anima-aesthetic-v1.1", "anima-2.9b-preview-v1"],
      },
      routing: {
        auto_route: true,
        priority: 20,
        rule: "has_ref_max_2_chars",
      },
      workflow_file: "anima_snapref_v3.json",
      node_map_file: "anima_snapref_v3.map.json",
      output_nodes: [],
      extra_params: [],
    },
  ];
}

function normalizeProfile(raw, idFallback) {
  const id = slugifyKey(raw?.id || idFallback, "custom_wf");
  const modelFamily = ["anima", "minimax_h3", "custom"].includes(raw?.model_family)
    ? raw.model_family
    : "custom";
  const category = ["t2i", "ref", "image_edit", "upscale", "custom"].includes(raw?.category)
    ? raw.category
    : "t2i";
  const sizeMode = ["width_height", "resolution_selector", "auto_from_image"].includes(
    raw?.size_mode,
  )
    ? raw.size_mode
    : modelFamily === "minimax_h3"
      ? "resolution_selector"
      : "width_height";
  const rule = ["fallback", "has_ref_max_2_chars", "manual_only"].includes(
    raw?.routing?.rule,
  )
    ? raw.routing.rule
    : "manual_only";

  const caps = raw?.capabilities || {};
  const defs = raw?.defaults || {};
  const prompt = raw?.prompt || {};
  const routing = raw?.routing || {};

  return {
    id,
    name: String(raw?.name || id),
    short_label: String(raw?.short_label || raw?.name || id).slice(0, 16),
    model_family: modelFamily,
    category,
    badge_color: String(raw?.badge_color || "#60a5fa"),
    enabled: raw?.enabled !== false,
    capabilities: {
      supports_negative_prompt: caps.supports_negative_prompt !== false,
      supports_cfg: caps.supports_cfg !== false,
      supports_refs: Boolean(caps.supports_refs),
      max_refs: Math.max(0, Math.min(8, Number(caps.max_refs) || 0)),
      supports_init_image: Boolean(caps.supports_init_image),
      supports_mask: Boolean(caps.supports_mask),
      supports_snapref: Boolean(caps.supports_snapref),
      requires_ai_prompt: Boolean(caps.requires_ai_prompt),
    },
    size_mode: sizeMode,
    defaults: {
      width: Number(defs.width) || 1024,
      height: Number(defs.height) || 1024,
      test_width: Number(defs.test_width) || 512,
      test_height: Number(defs.test_height) || 320,
      aspect_ratio: String(defs.aspect_ratio || "1:1 (Square)"),
      megapixels: Number(defs.megapixels) || 1,
      test_megapixels: Number(defs.test_megapixels) || 0.5,
      multiple: Number(defs.multiple) || 32,
      steps: Number(defs.steps) || 30,
      test_steps: Number(defs.test_steps) || 20,
      cfg: Number.isFinite(Number(defs.cfg)) ? Number(defs.cfg) : 2.3,
      sampler: String(defs.sampler || "hybrid"),
      scheduler: String(defs.scheduler || "beta"),
      preset_id: String(defs.preset_id || "default"),
    },
    prompt: {
      format: prompt.format === "natural_language" ? "natural_language" : "tags",
      guide_key: String(
        prompt.guide_key ||
          (prompt.format === "natural_language"
            ? "natural_en"
            : id === "anima_snapref_v3"
              ? "snapref_guide_text"
              : "t2i_guide_text"),
      ),
      tag_limit: Math.max(0, Number(prompt.tag_limit) || 0),
      strip_score_on: Array.isArray(prompt.strip_score_on)
        ? prompt.strip_score_on
        : prompt.strip_score_on
          ? ["anima-aesthetic-v1.1", "anima-2.9b-preview-v1"]
          : [],
    },
    routing: {
      auto_route: routing.auto_route === true,
      priority: Number.isFinite(Number(routing.priority)) ? Number(routing.priority) : 50,
      rule,
    },
    workflow_file: `${id}.json`,
    node_map_file: `${id}.map.json`,
    output_nodes: Array.isArray(raw?.output_nodes) ? raw.output_nodes : [],
    extra_params: Array.isArray(raw?.extra_params)
      ? raw.extra_params.map((ep) => {
          if (!ep || typeof ep !== "object") return ep;
          const nodeId = ep.target?.node_id ?? ep.node_id ?? "";
          const inputKey = ep.target?.input_key ?? ep.input_key ?? "";
          const { node_id: _n, input_key: _k, ...rest } = ep;
          return {
            ...rest,
            target: {
              node_id: nodeId ? String(nodeId) : "",
              input_key: inputKey ? String(inputKey) : "",
            },
          };
        })
      : [],
  };
}

export function createWorkflowStore(workflowsDir = DEFAULT_WORKFLOWS_DIR) {
  const dir = path.resolve(workflowsDir);
  const registryPath = path.join(dir, REGISTRY_FILE);

  function loadRegistry() {
    if (!fs.existsSync(registryPath)) {
      const seeded = {
        schema_version: SCHEMA_VERSION,
        default_t2i_id: DEFAULT_T2I_ID,
        workflows: buildBuiltinWorkflows(),
      };
      atomicWriteJson(registryPath, seeded);
      return seeded;
    }
    const parsed = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    const workflows = Array.isArray(parsed?.workflows)
      ? parsed.workflows.map((w) => normalizeProfile(w, w?.id))
      : buildBuiltinWorkflows();
    return {
      schema_version: SCHEMA_VERSION,
      default_t2i_id: parsed?.default_t2i_id || workflows[0]?.id || DEFAULT_T2I_ID,
      workflows,
    };
  }

  function saveRegistry(registry) {
    atomicWriteJson(registryPath, {
      schema_version: SCHEMA_VERSION,
      default_t2i_id: registry.default_t2i_id || DEFAULT_T2I_ID,
      workflows: registry.workflows,
    });
  }

  function getPaths(profile) {
    const wfFile = path.basename(profile.workflow_file || `${profile.id}.json`);
    const mapFile = path.basename(profile.node_map_file || `${profile.id}.map.json`);
    return {
      json: path.join(dir, wfFile),
      map: path.join(dir, mapFile),
    };
  }

  function getWorkflow(id) {
    const reg = loadRegistry();
    return reg.workflows.find((w) => w.id === id) || null;
  }

  function getWorkflowBundle(id) {
    const profile = getWorkflow(id);
    if (!profile) return null;
    const paths = getPaths(profile);
    if (!fs.existsSync(paths.json)) return null;
    const workflow = JSON.parse(fs.readFileSync(paths.json, "utf8"));
    const node_map = fs.existsSync(paths.map)
      ? JSON.parse(fs.readFileSync(paths.map, "utf8"))
      : suggestNodeMap(workflow, profile.category);
    const stat = fs.statSync(paths.json);
    return { profile, workflow, node_map, updated_at: stat.mtime.toISOString() };
  }

  function listWorkflows() {
    const reg = loadRegistry();
    const workflowsMap = {};
    const list = [];
    for (const profile of reg.workflows) {
      const paths = getPaths(profile);
      const exists = fs.existsSync(paths.json);
      let updated_at = null;
      let node_count = 0;
      let node_map = null;
      let nodes_summary = {};
      let validation = {
        valid: false,
        issues: [{ field: "workflow", message: "Workflow JSON chưa được upload" }],
      };
      if (exists) {
        try {
          const wf = JSON.parse(fs.readFileSync(paths.json, "utf8"));
          node_count = Object.keys(wf).length;
          nodes_summary = summarizeWorkflow(wf);
          node_map = fs.existsSync(paths.map)
            ? JSON.parse(fs.readFileSync(paths.map, "utf8"))
            : suggestNodeMap(wf, profile.category);
          validation = validateNodeMap(wf, node_map, profile);
          updated_at = fs.statSync(paths.json).mtime.toISOString();
        } catch (err) {
          validation = {
            valid: false,
            issues: [
              {
                field: "workflow",
                message: `Lỗi đọc file workflow JSON: ${err?.message || err}`,
              },
            ],
          };
        }
      }
      const entry = {
        ...profile,
        exists,
        updated_at,
        node_count,
        node_map,
        nodes_summary,
        validation,
      };
      workflowsMap[profile.id] = entry;
      list.push(entry);
    }
    return {
      default_t2i_id: reg.default_t2i_id,
      workflows: workflowsMap,
      list,
    };
  }

  function createWorkflow(input = {}) {
    const reg = loadRegistry();
    const rawId = input.id || input.name || `custom_${Date.now()}`;
    const id = slugifyKey(rawId, `custom_${Date.now()}`);
    if (reg.workflows.some((w) => w.id === id)) {
      throw new Error(`Workflow id "${id}" đã tồn tại`);
    }

    let base = {};
    let cloneBundle = null;
    if (input.clone_from) {
      const sourceProfile = reg.workflows.find((w) => w.id === input.clone_from);
      if (!sourceProfile) {
        throw new Error(`Workflow nguồn "${input.clone_from}" không tồn tại`);
      }
      base = JSON.parse(JSON.stringify(sourceProfile));
      cloneBundle = getWorkflowBundle(sourceProfile.id);
    }

    const profile = normalizeProfile(
      {
        ...base,
        ...input,
        id,
        capabilities: { ...(base.capabilities || {}), ...(input.capabilities || {}) },
        defaults: { ...(base.defaults || {}), ...(input.defaults || {}) },
        prompt: { ...(base.prompt || {}), ...(input.prompt || {}) },
        routing: { ...(base.routing || {}), ...(input.routing || {}) },
      },
      id,
    );

    reg.workflows.push(profile);
    saveRegistry(reg);

    if (cloneBundle) {
      const paths = getPaths(profile);
      atomicWriteJson(paths.json, cloneBundle.workflow);
      atomicWriteJson(paths.map, cloneBundle.node_map);
    }

    return profile;
  }

  function updateWorkflow(id, patch = {}, optionalNodeMap = null) {
    const reg = loadRegistry();
    const idx = reg.workflows.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw new Error(`Workflow "${id}" không tồn tại`);
    }
    const existing = reg.workflows[idx];
    const merged = normalizeProfile(
      {
        ...existing,
        ...patch,
        id: existing.id,
        capabilities: { ...existing.capabilities, ...(patch.capabilities || {}) },
        defaults: { ...existing.defaults, ...(patch.defaults || {}) },
        prompt: { ...existing.prompt, ...(patch.prompt || {}) },
        routing: { ...existing.routing, ...(patch.routing || {}) },
        output_nodes: Array.isArray(patch.output_nodes)
          ? patch.output_nodes
          : existing.output_nodes,
        extra_params: Array.isArray(patch.extra_params)
          ? patch.extra_params
          : existing.extra_params,
      },
      existing.id,
    );

    reg.workflows[idx] = merged;
    if (patch.set_as_default_t2i === true) {
      reg.default_t2i_id = existing.id;
    }
    saveRegistry(reg);

    if (optionalNodeMap && typeof optionalNodeMap === "object") {
      const paths = getPaths(merged);
      atomicWriteJson(paths.map, optionalNodeMap);
    }
    return merged;
  }

  function deleteWorkflow(id) {
    const reg = loadRegistry();
    if (reg.workflows.length <= 1) {
      throw new Error("Không thể xóa workflow cuối cùng");
    }
    if (id === reg.default_t2i_id) {
      throw new Error("Không thể xóa workflow mặc định (default_t2i_id)");
    }
    const idx = reg.workflows.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw new Error(`Workflow "${id}" không tồn tại`);
    }
    const [removed] = reg.workflows.splice(idx, 1);
    saveRegistry(reg);

    const paths = getPaths(removed);
    if (fs.existsSync(paths.json)) fs.unlinkSync(paths.json);
    if (fs.existsSync(paths.map)) fs.unlinkSync(paths.map);
    return removed;
  }

  function saveWorkflowJson(id, wfJson, providedNodeMap = null) {
    const reg = loadRegistry();
    const idx = reg.workflows.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw new Error(`Workflow "${id}" không tồn tại`);
    }
    const profile = reg.workflows[idx];
    const { cleaned, removed } = sanitizeApiWorkflow(wfJson);
    const paths = getPaths(profile);
    atomicWriteJson(paths.json, cleaned);

    const suggested = suggestNodeMap(cleaned, profile.category);
    const nodeMap =
      providedNodeMap && typeof providedNodeMap === "object"
        ? providedNodeMap
        : suggested;
    atomicWriteJson(paths.map, nodeMap);

    // Sync detected output_nodes and extra_params to profile
    const updatedProfile = {
      ...profile,
      output_nodes: Array.isArray(nodeMap.output_nodes) && nodeMap.output_nodes.length > 0
        ? nodeMap.output_nodes
        : suggested.output_nodes,
      extra_params: Array.isArray(nodeMap.extra_params) && nodeMap.extra_params.length > 0
        ? nodeMap.extra_params
        : suggested.extra_params,
    };
    reg.workflows[idx] = updatedProfile;
    saveRegistry(reg);

    const validation = validateNodeMap(cleaned, nodeMap, updatedProfile);
    return {
      profile: updatedProfile,
      workflow: cleaned,
      node_map: nodeMap,
      node_count: Object.keys(cleaned).length,
      removed_count: removed.length,
      nodes_summary: summarizeWorkflow(cleaned),
      validation,
    };
  }

  function saveNodeMap(id, nodeMap) {
    const profile = getWorkflow(id);
    if (!profile) {
      throw new Error(`Workflow "${id}" không tồn tại`);
    }
    const paths = getPaths(profile);
    atomicWriteJson(paths.map, nodeMap);
    return nodeMap;
  }

  return {
    dir,
    getRegistryPath: () => registryPath,
    loadRegistry,
    saveRegistry,
    getWorkflow,
    getWorkflowBundle,
    listWorkflows,
    createWorkflow,
    updateWorkflow,
    deleteWorkflow,
    saveWorkflowJson,
    saveNodeMap,
  };
}
