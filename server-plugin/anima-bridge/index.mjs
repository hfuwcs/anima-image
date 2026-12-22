import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const info = {
  id: "anima-bridge",
  name: "Anima ComfyUI Bridge",
  description: "HTTP bridge giữa SillyTavern UI và ComfyUI (Mock hoặc Colab).",
};

const DATA_DIR = path.resolve(process.cwd(), "plugins", "anima-bridge", "data");
const CREDENTIALS_FILE = path.join(DATA_DIR, "credentials.json");
const REFS_DIR = path.join(DATA_DIR, "refs");
const WORKFLOWS_DIR = path.join(DATA_DIR, "workflows");
const ALLOWED_WORKFLOWS = ["anima_t2i", "anima_snapref_v3"];

function getWorkflowPaths(workflowType) {
  if (!ALLOWED_WORKFLOWS.includes(workflowType)) return null;
  return {
    json: path.join(WORKFLOWS_DIR, `${workflowType}.json`),
    map: path.join(WORKFLOWS_DIR, `${workflowType}.map.json`),
  };
}

function loadWorkflowBundle(workflowType) {
  const paths = getWorkflowPaths(workflowType);
  if (!paths || !fs.existsSync(paths.json)) return null;
  const workflow = JSON.parse(fs.readFileSync(paths.json, "utf8"));
  const node_map = fs.existsSync(paths.map)
    ? JSON.parse(fs.readFileSync(paths.map, "utf8"))
    : suggestNodeMap(workflow, workflowType);
  const stat = fs.statSync(paths.json);
  return { workflow, node_map, updated_at: stat.mtime.toISOString() };
}

function saveWorkflowFile(workflowType, workflowJson) {
  const paths = getWorkflowPaths(workflowType);
  if (!paths) throw new Error("workflow_type không hợp lệ");
  fs.mkdirSync(WORKFLOWS_DIR, { recursive: true });
  fs.writeFileSync(paths.json, JSON.stringify(workflowJson, null, 2));
}

function saveNodeMapFile(workflowType, nodeMap) {
  const paths = getWorkflowPaths(workflowType);
  if (!paths) throw new Error("workflow_type không hợp lệ");
  fs.mkdirSync(WORKFLOWS_DIR, { recursive: true });
  fs.writeFileSync(paths.map, JSON.stringify(nodeMap, null, 2));
}

function sanitizeApiWorkflow(wf) {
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
function summarizeWorkflow(wf) {
  const out = {};
  for (const [id, node] of Object.entries(wf || {})) {
    if (!node || typeof node !== "object") continue;
    out[id] = {
      class_type: node.class_type || "unknown",
      input_keys: Object.keys(node.inputs || {}),
    };
  }
  return out;
}

function suggestNodeMap(wf, workflowType) {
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
    checkpoint_name: { node_id: "", input_key: "unet_name" },
    output_node_id: "",
  };
  if (workflowType === "anima_snapref_v3") {
    map.snapref_mode = { node_id: "", input_key: "" };
    map.snapref_two_char = { node_id: "", input_key: "" };
    map.snapref_fidelity = { node_id: "", input_key: "" };
    map.ref_image_1 = { node_id: "", input_key: "" };
    map.ref_image_2 = { node_id: "", input_key: "" };
  }

  const entries = Object.entries(wf || {});
  for (const [id, node] of entries) {
    const type = node?.class_type;
    const inp = node?.inputs || {};

    if (
      !map.checkpoint_name.node_id &&
      type === "UNETLoader" &&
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

    if (!map.seed.node_id && type === "RandomNoise" && "noise_seed" in inp) {
      map.seed = { node_id: id, input_key: "noise_seed" };
    } else if (!map.seed.node_id && type === "KSampler" && "seed" in inp) {
      map.seed = { node_id: id, input_key: "seed" };
    }

    if (!map.cfg.node_id && type === "CFGGuider" && "cfg" in inp) {
      map.cfg = { node_id: id, input_key: "cfg" };
      if (Array.isArray(inp.positive) && !map.positive_prompt.node_id) {
        map.positive_prompt = {
          node_id: String(inp.positive[0]),
          input_key: "text",
        };
      }
      if (Array.isArray(inp.negative) && !map.negative_prompt.node_id) {
        map.negative_prompt = {
          node_id: String(inp.negative[0]),
          input_key: "text",
        };
      }
    }

    if (
      !map.steps.node_id &&
      (type === "BasicScheduler" || type === "BetaSamplingScheduler") &&
      "steps" in inp
    ) {
      map.steps = { node_id: id, input_key: "steps" };
      if (
        type === "BasicScheduler" &&
        "scheduler" in inp &&
        !map.scheduler.node_id
      ) {
        map.scheduler = { node_id: id, input_key: "scheduler" };
      }
    }

    if (
      !map.sampler_name.node_id &&
      type === "KSamplerSelect" &&
      "sampler_name" in inp
    ) {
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

    if (
      !map.output_node_id &&
      (type === "SaveImage" || type === "PreviewImage")
    ) {
      map.output_node_id = id;
    }

    if (workflowType === "anima_snapref_v3" && type === "SnapRefSimple") {
      const keys = Object.keys(inp);
      const findKey = (re) => keys.find((k) => re.test(k)) || "";
      map.snapref_mode = { node_id: id, input_key: findKey(/mode/i) };
      map.snapref_two_char = { node_id: id, input_key: findKey(/two.*char/i) };
      map.snapref_fidelity = {
        node_id: id,
        input_key: findKey(/fidelity|weight|strength/i),
      };
      const imgKeys = keys.filter((k) => /image|ref/i.test(k));
      map.ref_image_1 = { node_id: id, input_key: imgKeys[0] || "" };
      map.ref_image_2 = { node_id: id, input_key: imgKeys[1] || "" };
    }
  }
  return map;
}

function setNodeInput(graph, entry, value) {
  if (value === undefined || value === null) return;
  const nodeId = entry?.node_id;
  const key = entry?.input_key;
  if (!nodeId || nodeId === "TBD" || !key || key === "TBD") return;
  if (!graph[nodeId] || typeof graph[nodeId].inputs !== "object") return;
  graph[nodeId].inputs[key] = value;
}

function applyNodeMap(wfJson, nodeMap, params, uploadedRefs) {
  const { cleaned, removed } = sanitizeApiWorkflow(wfJson);
  if (removed.length > 0) {
    console.log(
      "[anima-bridge] Đã bỏ qua node không có class_type:",
      JSON.stringify(removed),
    );
  }
  const graph = JSON.parse(JSON.stringify(cleaned));
  const m = nodeMap || {};

  setNodeInput(graph, m.checkpoint_name, params.checkpoint_name);
  setNodeInput(graph, m.positive_prompt, params.positive_prompt);
  setNodeInput(graph, m.negative_prompt, params.negative_prompt);
  setNodeInput(graph, m.seed, params.seed);
  setNodeInput(graph, m.steps, params.steps);
  setNodeInput(graph, m.cfg, params.cfg);
  if (params.sampler && params.sampler.toLowerCase() !== "hybrid") {
    setNodeInput(graph, m.sampler_name, params.sampler);
  }
  if (params.scheduler && params.scheduler.toLowerCase() !== "beta57") {
    setNodeInput(graph, m.scheduler, params.scheduler);
  }
  let effectiveSplit = params.split_step;
  if (
    effectiveSplit === undefined &&
    m.split_step?.node_id &&
    m.split_step?.input_key
  ) {
    const curSplit =
      graph[m.split_step.node_id]?.inputs?.[m.split_step.input_key];
    if (
      typeof curSplit === "number" &&
      params.steps &&
      curSplit >= params.steps
    ) {
      effectiveSplit = Math.max(1, Math.floor(params.steps * 0.4));
    }
  }
  setNodeInput(graph, m.split_step, effectiveSplit);
  setNodeInput(graph, m.width, params.width);
  setNodeInput(graph, m.height, params.height);

  if (params.snapref_params) {
    setNodeInput(graph, m.snapref_mode, params.snapref_params.mode);
    setNodeInput(
      graph,
      m.snapref_two_char,
      params.snapref_params.two_characters,
    );
    setNodeInput(graph, m.snapref_fidelity, params.snapref_params.fidelity);
  }

  const fmtRef = (r) => (r.subfolder ? `${r.subfolder}/${r.name}` : r.name);
  if (uploadedRefs[0])
    setNodeInput(graph, m.ref_image_1, fmtRef(uploadedRefs[0]));
  if (uploadedRefs[1])
    setNodeInput(graph, m.ref_image_2, fmtRef(uploadedRefs[1]));

  return graph;
}
const MAX_REF_BYTES = 10 * 1024 * 1024;
const ALLOWED_SNAPREF_MODES = [
  "Character & Style",
  "Character",
  "Style",
  "Mix",
];

const DEFAULT_CONFIG = {
  target_url: "http://127.0.0.1:8188",
  cf_access_client_id: "",
  cf_access_client_secret: "",
  poll_interval_ms: 500,
  timeout_ms: 180000,
};

function sanitizeSlug(value, fallback = "default") {
  const clean = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return clean || fallback;
}

function resolveRefPath(rawFilename) {
  const name = String(rawFilename || "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name) || name.includes("..")) {
    return null;
  }
  const full = path.resolve(REFS_DIR, name);
  if (!full.startsWith(REFS_DIR + path.sep)) return null;
  return { name, full };
}

function detectImageFormat(buf) {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return { ext: "png", mime: "image/png" };
  }
  if (
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  return null;
}

function mimeFromExt(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/png";
}

function normalizeUrl(raw) {
  const parsed = new URL(String(raw || "").trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("target_url phải dùng http:// hoặc https://");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function loadConfig() {
  try {
    if (!fs.existsSync(CREDENTIALS_FILE)) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, "utf8"));
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch (err) {
    console.warn(
      "[anima-bridge] Failed to read credentials.json:",
      err.message,
    );
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(nextCfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(nextCfg, null, 2), {
    mode: 0o600,
  });
}

function publicConfig(cfg) {
  const hasToken = Boolean(
    cfg.cf_access_client_id && cfg.cf_access_client_secret,
  );
  return {
    target_url: cfg.target_url,
    has_cf_token: hasToken,
    cf_client_id_preview: cfg.cf_access_client_id
      ? `${cfg.cf_access_client_id.slice(0, 6)}...`
      : "",
    poll_interval_ms: cfg.poll_interval_ms,
    timeout_ms: cfg.timeout_ms,
  };
}

function buildHeaders(cfg, extra = {}) {
  const headers = { ...extra };
  if (cfg.cf_access_client_id && cfg.cf_access_client_secret) {
    headers["CF-Access-Client-Id"] = cfg.cf_access_client_id;
    headers["CF-Access-Client-Secret"] = cfg.cf_access_client_secret;
  }
  return headers;
}

function classifyHttpError(res, bodyText = "") {
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if ([301, 302, 303, 307, 308, 401, 403].includes(res.status))
    return "AUTH_ERROR";
  if (
    ct.includes("text/html") &&
    /cloudflare\s*access|cf-access/i.test(bodyText)
  )
    return "AUTH_ERROR";
  if ([502, 503, 504, 530].includes(res.status)) return "TUNNEL_OFFLINE";
  return "COMFYUI_HTTP_ERROR";
}

async function readJsonBody(req) {
  if (
    req.body !== undefined &&
    typeof req.body === "object" &&
    req.body !== null
  ) {
    return req.body;
  }
  if (req.readableEnded || req.complete) return {};
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("Invalid JSON request body"));
      }
    });
    req.on("error", reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getUserImagesRoot(req) {
  const dir = req.user?.directories?.userImages;
  if (dir && typeof dir === "string") return path.resolve(dir);
  return path.resolve(process.cwd(), "data", "default-user", "user", "images");
}

async function uploadRefToComfyUI(cfg, target, rawFilename) {
  const resolved = resolveRefPath(rawFilename);
  if (!resolved || !fs.existsSync(resolved.full)) {
    const err = new Error(`Ref image not found: ${rawFilename}`);
    err.error_type = "REF_NOT_FOUND";
    throw err;
  }
  const buf = fs.readFileSync(resolved.full);
  const form = new FormData();
  form.append(
    "image",
    new Blob([buf], { type: mimeFromExt(resolved.name) }),
    resolved.name,
  );
  form.append("overwrite", "true");

  const res = await fetch(`${target}/upload/image`, {
    method: "POST",
    headers: buildHeaders(cfg),
    redirect: "manual",
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(
      `POST /upload/image failed (HTTP ${res.status}): ${text.slice(0, 200)}`,
    );
    err.error_type = classifyHttpError(res, text);
    throw err;
  }
  const json = await res.json();
  return {
    local_filename: resolved.name,
    name: json.name || resolved.name,
    subfolder: json.subfolder || "",
  };
}

async function pollComfyHistory(
  cfg,
  target,
  promptId,
  preferredOutputId,
  isAborted,
) {
  const deadline = Date.now() + cfg.timeout_ms;
  while (Date.now() < deadline) {
    if (isAborted()) {
      return { aborted: true, imageMeta: null };
    }
    const histRes = await fetch(
      `${target}/history/${encodeURIComponent(promptId)}`,
      {
        method: "GET",
        headers: buildHeaders(cfg),
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!histRes.ok) {
      const text = await histRes.text().catch(() => "");
      return {
        error: {
          status: 502,
          error_type: classifyHttpError(histRes, text),
          error: `GET /history failed (HTTP ${histRes.status})`,
        },
      };
    }
    const histJson = await histRes.json();
    const entry = histJson?.[promptId];
    if (entry) {
      if (entry.status?.status_str === "error") {
        return {
          error: {
            status: 502,
            error_type: "COMFYUI_EXECUTION_ERROR",
            error: JSON.stringify(entry.status),
          },
        };
      }
      let imageMeta = null;
      const preferredOut = preferredOutputId
        ? entry.outputs?.[preferredOutputId]
        : null;
      if (Array.isArray(preferredOut?.images) && preferredOut.images.length > 0) {
        imageMeta = preferredOut.images[0];
      } else {
        for (const out of Object.values(entry.outputs || {})) {
          if (Array.isArray(out?.images) && out.images.length > 0) {
            imageMeta = out.images[0];
            break;
          }
        }
      }
      if (imageMeta) return { aborted: false, imageMeta };
    }
    await sleep(cfg.poll_interval_ms);
  }
  return {
    error: {
      status: 504,
      error_type: "TIMEOUT",
      error: `Timed out waiting for prompt_id ${promptId}`,
    },
  };
}

async function downloadAndSaveOutputImage(
  cfg,
  target,
  imageMeta,
  imagesRoot,
  chatId,
  seed,
) {
  const qs = new URLSearchParams({
    filename: imageMeta.filename,
    subfolder: imageMeta.subfolder || "",
    type: imageMeta.type || "output",
  });
  const viewRes = await fetch(`${target}/view?${qs.toString()}`, {
    method: "GET",
    headers: buildHeaders(cfg),
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  if (!viewRes.ok) {
    const text = await viewRes.text().catch(() => "");
    return {
      error: {
        status: 502,
        error_type: classifyHttpError(viewRes, text),
        error: `GET /view failed (HTTP ${viewRes.status})`,
      },
    };
  }

  const baseDir = path.resolve(imagesRoot, "anima_gen");
  const safeChat = sanitizeSlug(chatId, "default_chat");
  const targetDir = path.resolve(baseDir, safeChat);
  if (!targetDir.startsWith(baseDir + path.sep)) {
    return {
      error: {
        status: 400,
        error_type: "INVALID_PATH",
        error: "Invalid chat_id path",
      },
    };
  }

  const imgBuffer = Buffer.from(await viewRes.arrayBuffer());
  fs.mkdirSync(targetDir, { recursive: true });
  const outFilename = `${Date.now()}_${seed}_${crypto.randomBytes(3).toString("hex")}.png`;
  fs.writeFileSync(path.join(targetDir, outFilename), imgBuffer);

  return {
    filename: outFilename,
    image_url: `/user/images/anima_gen/${safeChat}/${outFilename}`,
  };
}

export async function init(router) {
  router.get("/config", (_req, res) => {
    res.json(publicConfig(loadConfig()));
  });

  router.get("/health", async (_req, res) => {
    const cfg = loadConfig();
    try {
      const target = normalizeUrl(cfg.target_url);
      const r = await fetch(`${target}/system_stats`, {
        method: "GET",
        headers: buildHeaders(cfg),
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) {
        const text = await r.text().catch(() => "");
        return res.status(502).json({
          ok: false,
          status: r.status,
          error_type: classifyHttpError(r, text),
          error: `Target returned HTTP ${r.status}`,
          ...publicConfig(cfg),
        });
      }
      const stats = await r.json().catch(() => null);
      if (!stats) {
        return res.status(502).json({
          ok: false,
          status: r.status,
          error_type: "AUTH_ERROR",
          error:
            "Response was not valid JSON (possible redirect/HTML login page)",
          ...publicConfig(cfg),
        });
      }
      return res.json({
        ok: true,
        status: r.status,
        system_stats: stats,
        ...publicConfig(cfg),
      });
    } catch (err) {
      return res.status(502).json({
        ok: false,
        status: 0,
        error_type: "NETWORK_ERROR",
        error: err.message || String(err),
        ...publicConfig(cfg),
      });
    }
  });

  router.post("/config/credentials", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const current = loadConfig();
      const next = {
        ...current,
        target_url: body.target_url
          ? normalizeUrl(body.target_url)
          : current.target_url,
      };
      if (typeof body.cf_access_client_id === "string") {
        next.cf_access_client_id = body.cf_access_client_id.trim();
      }
      if (
        typeof body.cf_access_client_secret === "string" &&
        body.cf_access_client_secret.trim() !== ""
      ) {
        next.cf_access_client_secret = body.cf_access_client_secret.trim();
      }
      if (body.poll_interval_ms !== undefined) {
        next.poll_interval_ms = Math.max(
          200,
          Number(body.poll_interval_ms) || DEFAULT_CONFIG.poll_interval_ms,
        );
      }
      if (body.timeout_ms !== undefined) {
        next.timeout_ms = Math.min(
          600000,
          Math.max(5000, Number(body.timeout_ms) || DEFAULT_CONFIG.timeout_ms),
        );
      }
      if (body.clear_cf_token === true) {
        next.cf_access_client_id = "";
        next.cf_access_client_secret = "";
      }
      saveConfig(next);
      return res.json({ ok: true, ...publicConfig(next) });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.post("/refs/upload", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const dataUrl = String(body.data_url || "");
      const commaIdx = dataUrl.indexOf(",");
      const base64 = (
        commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl
      ).replace(/\s+/g, "");
      if (!base64) {
        return res
          .status(400)
          .json({ ok: false, error: "Thiếu dữ liệu ảnh base64" });
      }

      const buf = Buffer.from(base64, "base64");
      if (buf.length === 0) {
        return res
          .status(400)
          .json({ ok: false, error: "Dữ liệu ảnh không hợp lệ" });
      }
      if (buf.length > MAX_REF_BYTES) {
        return res
          .status(413)
          .json({ ok: false, error: "Ảnh tham chiếu vượt quá 10 MB" });
      }

      const fmt = detectImageFormat(buf);
      if (!fmt) {
        return res
          .status(400)
          .json({ ok: false, error: "Chỉ hỗ trợ PNG, JPEG hoặc WebP hợp lệ" });
      }

      const prefix = sanitizeSlug(body.prefix || "ref", "ref").slice(0, 28);
      const refId = `${prefix}_${crypto.randomBytes(3).toString("hex")}`;
      const filename = `${refId}.${fmt.ext}`;
      fs.mkdirSync(REFS_DIR, { recursive: true });
      fs.writeFileSync(path.join(REFS_DIR, filename), buf);

      return res.json({
        ok: true,
        ref_id: refId,
        filename,
        size: buf.length,
        url: `/api/plugins/anima-bridge/refs/${filename}`,
      });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.get("/refs/:filename", (req, res) => {
    const resolved = resolveRefPath(req.params.filename);
    if (!resolved || !fs.existsSync(resolved.full)) {
      return res.status(404).json({ ok: false, error: "Ref not found" });
    }
    res.setHeader("Content-Type", mimeFromExt(resolved.name));
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.send(fs.readFileSync(resolved.full));
  });

  router.delete("/refs/:filename", (req, res) => {
    const resolved = resolveRefPath(req.params.filename);
    if (!resolved) {
      return res.status(400).json({ ok: false, error: "Invalid filename" });
    }
    if (!fs.existsSync(resolved.full)) {
      return res.status(404).json({ ok: false, error: "Ref not found" });
    }
    fs.unlinkSync(resolved.full);
    return res.json({ ok: true, filename: resolved.name });
  });

  router.get("/workflows", (_req, res) => {
    const result = {};
    for (const wfType of ALLOWED_WORKFLOWS) {
      const bundle = loadWorkflowBundle(wfType);
      result[wfType] = bundle
        ? {
            exists: true,
            updated_at: bundle.updated_at,
            node_count: Object.keys(bundle.workflow).length,
            node_map: bundle.node_map,
            nodes_summary: summarizeWorkflow(bundle.workflow),
          }
        : { exists: false, node_map: null, nodes_summary: {} };
    }
    return res.json({ ok: true, workflows: result });
  });

  router.post("/workflows/upload", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const wfType = String(body.workflow_type || "");
      if (!ALLOWED_WORKFLOWS.includes(wfType)) {
        return res.status(400).json({
          ok: false,
          error: "workflow_type phải là anima_t2i hoặc anima_snapref_v3",
        });
      }
      const wf = body.workflow_json;
      if (!wf || typeof wf !== "object" || Array.isArray(wf)) {
        return res.status(400).json({
          ok: false,
          error: "workflow_json phải là object JSON hợp lệ.",
        });
      }
      if (Array.isArray(wf.nodes) && Array.isArray(wf.links)) {
        return res.status(400).json({
          ok: false,
          error:
            'Đây là ComfyUI UI format. Vui lòng xuất bằng nút "Export (API)" trong ComfyUI!',
        });
      }

      const { cleaned, removed } = sanitizeApiWorkflow(wf);
      saveWorkflowFile(wfType, cleaned);
      const nodeMap =
        body.node_map && typeof body.node_map === "object"
          ? body.node_map
          : suggestNodeMap(cleaned, wfType);
      saveNodeMapFile(wfType, nodeMap);

      return res.json({
        ok: true,
        workflow_type: wfType,
        node_count: Object.keys(cleaned).length,
        removed_count: removed.length,
        node_map: nodeMap,
        nodes_summary: summarizeWorkflow(cleaned),
      });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.post("/workflows/map", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const wfType = String(body.workflow_type || "");
      if (!ALLOWED_WORKFLOWS.includes(wfType)) {
        return res
          .status(400)
          .json({ ok: false, error: "workflow_type không hợp lệ" });
      }
      if (
        !body.node_map ||
        typeof body.node_map !== "object" ||
        Array.isArray(body.node_map)
      ) {
        return res
          .status(400)
          .json({ ok: false, error: "node_map phải là object JSON" });
      }
      saveNodeMapFile(wfType, body.node_map);
      return res.json({
        ok: true,
        workflow_type: wfType,
        node_map: body.node_map,
      });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  // ---- Generate ----
  router.post("/generate", async (req, res) => {
    const cfg = loadConfig();
    let clientAborted = false;
    const onClose = () => {
      if (!res.writableEnded) clientAborted = true;
    };
    req.on("close", onClose);
    try {
      const body = await readJsonBody(req);
      const target = normalizeUrl(cfg.target_url);

      const workflowType =
        body.workflow_type === "anima_snapref_v3"
          ? "anima_snapref_v3"
          : "anima_t2i";
      const positivePrompt = String(body.positive_prompt || "").trim();
      const negativePrompt = String(body.negative_prompt || "").trim();
      const rawSeed = Number(body.seed);
      const seed =
        Number.isFinite(rawSeed) && rawSeed >= 0
          ? Math.floor(rawSeed)
          : Math.floor(Math.random() * 2147483647);
      const width = Math.min(2048, Math.max(128, Number(body.width) || 512));
      const height = Math.min(2048, Math.max(128, Number(body.height) || 320));
      const steps = Math.max(1, Number(body.steps) || 30);
      const cfgScale = Number.isFinite(Number(body.cfg))
        ? Number(body.cfg)
        : 2.3;
      const sampler = String(body.sampler || "hybrid");
      const scheduler = String(body.scheduler || "beta");

      let snaprefParams = null;
      const uploadedRefs = [];
      if (workflowType === "anima_snapref_v3") {
        const sp = body.snapref_params || {};
        const rawFidelity = Number(sp.fidelity);
        snaprefParams = {
          mode: ALLOWED_SNAPREF_MODES.includes(sp.mode)
            ? sp.mode
            : "Character & Style",
          two_characters: Boolean(sp.two_characters),
          fidelity: Number.isFinite(rawFidelity)
            ? Math.min(1, Math.max(0.5, rawFidelity))
            : 0.9,
        };
        const refList = Array.isArray(body.refs)
          ? body.refs.filter(Boolean).slice(0, 2)
          : [];
        for (const refFilename of refList) {
          uploadedRefs.push(await uploadRefToComfyUI(cfg, target, refFilename));
        }
      }

      const checkpointName = body.checkpoint_name
        ? String(body.checkpoint_name)
        : undefined;
      const splitStep = Number.isFinite(Number(body.split_step))
        ? Number(body.split_step)
        : undefined;
      const wfBundle = loadWorkflowBundle(workflowType);
      const useTemplate = Boolean(wfBundle && body.force_mock !== true);

      const promptPayload = useTemplate
        ? applyNodeMap(
            wfBundle.workflow,
            wfBundle.node_map,
            {
              checkpoint_name: checkpointName,
              positive_prompt: positivePrompt,
              negative_prompt: negativePrompt,
              seed,
              steps,
              cfg: cfgScale,
              sampler,
              scheduler,
              split_step: splitStep,
              width,
              height,
              snapref_params: snaprefParams,
            },
            uploadedRefs,
          )
        : {
            _mock_meta: {
              workflow_type: workflowType,
              positive_prompt: positivePrompt,
              negative_prompt: negativePrompt,
              seed,
              width,
              height,
              steps,
              cfg: cfgScale,
              sampler,
              scheduler,
              snapref_params: snaprefParams,
              uploaded_refs: uploadedRefs,
            },
          };

      const submitRes = await fetch(`${target}/prompt`, {
        method: "POST",
        headers: buildHeaders(cfg, { "Content-Type": "application/json" }),
        redirect: "manual",
        body: JSON.stringify({
          prompt: promptPayload,
          client_id: crypto.randomUUID(),
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!submitRes.ok) {
        const text = await submitRes.text().catch(() => "");
        return res.status(502).json({
          ok: false,
          error_type: classifyHttpError(submitRes, text),
          error: `POST /prompt failed (HTTP ${submitRes.status}): ${text.slice(0, 1200)}`,
        });
      }

      const submitJson = await submitRes.json();
      if (
        submitJson.node_errors &&
        Object.keys(submitJson.node_errors).length > 0
      ) {
        return res.status(400).json({
          ok: false,
          error_type: "NODE_ERRORS",
          node_errors: submitJson.node_errors,
        });
      }

      const promptId = submitJson.prompt_id;
      if (!promptId) {
        return res.status(502).json({
          ok: false,
          error_type: "INVALID_RESPONSE",
          error: "ComfyUI did not return prompt_id",
        });
      }

      const pollResult = await pollComfyHistory(
        cfg,
        target,
        promptId,
        wfBundle?.node_map?.output_node_id,
        () => clientAborted,
      );
      if (pollResult.aborted) {
        if (!res.writableEnded) {
          return res.status(499).json({
            ok: false,
            error_type: "CLIENT_ABORTED",
            error: "Client cancelled request",
          });
        }
        return;
      }
      if (pollResult.error) {
        return res.status(pollResult.error.status).json({
          ok: false,
          error_type: pollResult.error.error_type,
          error: pollResult.error.error,
        });
      }

      const saved = await downloadAndSaveOutputImage(
        cfg,
        target,
        pollResult.imageMeta,
        getUserImagesRoot(req),
        body.chat_id,
        seed,
      );
      if (saved.error) {
        return res.status(saved.error.status).json({
          ok: false,
          error_type: saved.error.error_type,
          error: saved.error.error,
        });
      }

      return res.json({
        ok: true,
        prompt_id: promptId,
        image_url: saved.image_url,
        filename: saved.filename,
        workflow_type: workflowType,
        seed,
        width,
        height,
        steps,
        cfg: cfgScale,
        sampler,
        scheduler,
        snapref_params: snaprefParams,
        refs_used: uploadedRefs.map((r) => r.local_filename),
        positive_prompt: positivePrompt,
        negative_prompt: negativePrompt,
        used_workflow_template: useTemplate,
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      if (res.writableEnded || clientAborted) return;
      return res.status(err.error_type ? 502 : 500).json({
        ok: false,
        error_type: err.error_type || "BRIDGE_ERROR",
        error: err.message || String(err),
      });
    } finally {
      req.off("close", onClose);
    }
  });

  router.post("/cancel/:prompt_id", async (_req, res) => {
    const cfg = loadConfig();
    try {
      const target = normalizeUrl(cfg.target_url);
      await fetch(`${target}/interrupt`, {
        method: "POST",
        headers: buildHeaders(cfg),
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      return res.json({ ok: true });
    } catch (err) {
      return res
        .status(502)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  console.log(
    "[anima-bridge] Server plugin initialized at /api/plugins/anima-bridge/*",
  );
}

export async function exit() {}
