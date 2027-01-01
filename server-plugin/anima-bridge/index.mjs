import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  createWorkflowStore,
  applyNodeMap,
  validateNodeMap,
  suggestNodeMap,
  summarizeWorkflow,
} from "./workflows.mjs";
import { createJobManager } from "./jobs.mjs";
import {
  compressImageBuffer,
  getCompressionBackendName,
} from "./image-compress.mjs";

export const info = {
  id: "anima-bridge",
  name: "Anima ComfyUI Bridge",
  description: "HTTP bridge giữa SillyTavern UI và ComfyUI (Mock hoặc Colab).",
};

const DATA_DIR = path.resolve(process.cwd(), "plugins", "anima-bridge", "data");
const CREDENTIALS_FILE = path.join(DATA_DIR, "credentials.json");
const REFS_DIR = path.join(DATA_DIR, "refs");
const WORKFLOWS_DIR = path.join(DATA_DIR, "workflows");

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
  max_concurrent_jobs: 1,
  image_compression_enabled: true,
  image_compression_format: "auto",
  image_compression_quality: 85,
  image_strip_metadata: false,
};

const workflowStore = createWorkflowStore(WORKFLOWS_DIR);
let activeJobManager = null;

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
    max_concurrent_jobs: Math.min(
      20,
      Math.max(1, Number(cfg.max_concurrent_jobs) || 1),
    ),
    image_compression_enabled: cfg.image_compression_enabled !== false,
    image_compression_format: ["auto", "webp", "jpeg", "png"].includes(
      String(cfg.image_compression_format || "auto").toLowerCase(),
    )
      ? String(cfg.image_compression_format || "auto").toLowerCase()
      : "auto",
    image_compression_quality: Math.min(
      100,
      Math.max(10, Math.round(Number(cfg.image_compression_quality) || 85)),
    ),
    image_strip_metadata: Boolean(cfg.image_strip_metadata),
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
  const dir = req?.user?.directories?.userImages;
  if (dir && typeof dir === "string") return path.resolve(dir);
  return path.resolve(process.cwd(), "data", "default-user", "user", "images");
}

async function uploadBufferToComfyUI(cfg, target, buf, filename, mime) {
  const form = new FormData();
  form.append("image", new Blob([buf], { type: mime }), filename);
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
    local_filename: filename,
    name: json.name || filename,
    subfolder: json.subfolder || "",
  };
}

async function uploadRefToComfyUI(cfg, target, rawFilename) {
  const resolved = resolveRefPath(rawFilename);
  if (!resolved || !fs.existsSync(resolved.full)) {
    const err = new Error(`Ref image not found: ${rawFilename}`);
    err.error_type = "REF_NOT_FOUND";
    throw err;
  }
  const buf = fs.readFileSync(resolved.full);
  return uploadBufferToComfyUI(
    cfg,
    target,
    buf,
    resolved.name,
    mimeFromExt(resolved.name),
  );
}

async function uploadInitImageToComfyUI(cfg, target, initImage, imagesRoot) {
  const raw = String(initImage || "").trim();
  if (!raw) return null;

  // 1. data:image/...;base64,...
  if (raw.startsWith("data:image/")) {
    const commaIdx = raw.indexOf(",");
    const base64 = (commaIdx >= 0 ? raw.slice(commaIdx + 1) : "").replace(/\s+/g, "");
    if (!base64) {
      const err = new Error("Invalid init_image data URL");
      err.error_type = "INVALID_INIT_IMAGE";
      throw err;
    }
    const buf = Buffer.from(base64, "base64");
    const fmt = detectImageFormat(buf);
    if (!fmt) {
      const err = new Error("Unsupported init_image format (use PNG/JPEG/WebP)");
      err.error_type = "INVALID_INIT_IMAGE";
      throw err;
    }
    const filename = `init_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${fmt.ext}`;
    return uploadBufferToComfyUI(cfg, target, buf, filename, fmt.mime);
  }

  // 2. /user/images/anima_gen/<chat>/<file>
  const prefix = "/user/images/anima_gen/";
  const cleanedPath = raw.split("?")[0];
  if (cleanedPath.startsWith(prefix)) {
    const rel = cleanedPath.slice(prefix.length);
    const parts = rel.split("/").filter(Boolean);
    if (parts.length !== 2) {
      const err = new Error("Invalid anima_gen init_image path");
      err.error_type = "INVALID_INIT_IMAGE";
      throw err;
    }
    const safeChat = sanitizeSlug(parts[0], "");
    const file = parts[1];
    if (
      !safeChat ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(file) ||
      file.includes("..")
    ) {
      const err = new Error("Invalid anima_gen init_image filename");
      err.error_type = "INVALID_INIT_IMAGE";
      throw err;
    }
    const baseDir = path.resolve(imagesRoot, "anima_gen");
    const fullPath = path.resolve(baseDir, safeChat, file);
    if (!fullPath.startsWith(baseDir + path.sep) || !fs.existsSync(fullPath)) {
      const err = new Error(`Init image not found: ${raw}`);
      err.error_type = "INIT_IMAGE_NOT_FOUND";
      throw err;
    }
    const buf = fs.readFileSync(fullPath);
    return uploadBufferToComfyUI(cfg, target, buf, file, mimeFromExt(file));
  }

  // 3. Plugin ref filename
  const resolvedRef = resolveRefPath(raw);
  if (resolvedRef && fs.existsSync(resolvedRef.full)) {
    const buf = fs.readFileSync(resolvedRef.full);
    return uploadBufferToComfyUI(
      cfg,
      target,
      buf,
      resolvedRef.name,
      mimeFromExt(resolvedRef.name),
    );
  }

  const err = new Error(`Init image not found: ${raw}`);
  err.error_type = "INIT_IMAGE_NOT_FOUND";
  throw err;
}

function collectOutputMetas(entry, profile, nodeMap) {
  const outputs = entry?.outputs || {};
  const configured =
    Array.isArray(profile?.output_nodes) && profile.output_nodes.length > 0
      ? profile.output_nodes
      : Array.isArray(nodeMap?.output_nodes) && nodeMap.output_nodes.length > 0
        ? nodeMap.output_nodes
        : nodeMap?.output_node_id
          ? [{ node_id: String(nodeMap.output_node_id), label: `Output ${nodeMap.output_node_id}` }]
          : [];

  const metas = [];
  if (configured.length > 0) {
    for (const outCfg of configured) {
      const nid = String(outCfg.node_id || "");
      const nodeOut = outputs[nid];
      if (Array.isArray(nodeOut?.images) && nodeOut.images.length > 0) {
        for (const img of nodeOut.images) {
          metas.push({
            imageMeta: img,
            output_node_id: nid,
            output_label: outCfg.label || `Output ${nid}`,
          });
        }
      }
    }
  }
  if (metas.length === 0) {
    for (const [nid, out] of Object.entries(outputs)) {
      if (Array.isArray(out?.images) && out.images.length > 0) {
        for (const img of out.images) {
          metas.push({
            imageMeta: img,
            output_node_id: nid,
            output_label: `Output ${nid}`,
          });
        }
      }
    }
  }
  return metas;
}

async function checkComfyQueueState(cfg, target, promptId) {
  try {
    const qRes = await fetch(`${target}/queue`, {
      method: "GET",
      headers: buildHeaders(cfg),
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!qRes.ok) return null;
    const qJson = await qRes.json().catch(() => null);
    if (!qJson || typeof qJson !== "object") return null;
    const pending = Array.isArray(qJson.queue_pending) ? qJson.queue_pending : [];
    if (pending.some((item) => Array.isArray(item) && String(item[1]) === String(promptId))) {
      return "pending";
    }
    const running = Array.isArray(qJson.queue_running) ? qJson.queue_running : [];
    if (running.some((item) => Array.isArray(item) && String(item[1]) === String(promptId))) {
      return "running";
    }
    return null;
  } catch {
    return null;
  }
}

async function pollComfyHistory(
  cfg,
  target,
  promptId,
  profile,
  nodeMap,
  isAborted,
) {
  const timeoutMs = Math.max(5000, Number(cfg.timeout_ms) || 180000);
  const pollMs = Math.max(200, Number(cfg.poll_interval_ms) || 500);
  const queueCheckEveryMs = Math.max(1500, pollMs * 3);
  let activeMs = 0;
  let lastTickAt = Date.now();
  let lastQueueCheckAt = 0;
  let isPendingInComfy = false;

  while (activeMs < timeoutMs) {
    if (isAborted()) {
      return { aborted: true, metas: [] };
    }
    const now = Date.now();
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
      const metas = collectOutputMetas(entry, profile, nodeMap);
      if (metas.length > 0) return { aborted: false, metas };
    }

    if (now - lastQueueCheckAt >= queueCheckEveryMs) {
      lastQueueCheckAt = now;
      const qState = await checkComfyQueueState(cfg, target, promptId);
      isPendingInComfy = qState === "pending";
    }

    const afterTick = Date.now();
    if (!isPendingInComfy) {
      activeMs += Math.max(0, afterTick - lastTickAt);
    }
    lastTickAt = afterTick;

    if (activeMs >= timeoutMs) break;
    await sleep(pollMs);
  }
  const timeoutSec = Math.round(timeoutMs / 1000);
  return {
    error: {
      status: 504,
      error_type: "TIMEOUT",
      error: `Timed out waiting for prompt_id ${promptId} (${timeoutSec}s active) — ComfyUI có thể vẫn đang chạy.`,
    },
  };
}

async function downloadAndSaveOutputImages(
  cfg,
  target,
  metas,
  imagesRoot,
  chatId,
  seed,
) {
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
  fs.mkdirSync(targetDir, { recursive: true });

  const images = [];
  for (const item of metas) {
    const { imageMeta, output_node_id, output_label } = item;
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

    const rawBuffer = Buffer.from(await viewRes.arrayBuffer());
    const comp = await compressImageBuffer(rawBuffer, {
      enabled: cfg.image_compression_enabled !== false,
      format: cfg.image_compression_format || "auto",
      quality: cfg.image_compression_quality ?? 85,
      stripMetadata: Boolean(cfg.image_strip_metadata),
    });
    const outFilename = `${Date.now()}_${seed}_${crypto.randomBytes(3).toString("hex")}.${comp.ext}`;
    fs.writeFileSync(path.join(targetDir, outFilename), comp.buffer);
    if (comp.compressed) {
      const pct = ((1 - comp.final_size / comp.original_size) * 100).toFixed(1);
      console.info(
        `[anima-bridge] Compressed ${outFilename} (${comp.method}): ${(comp.original_size / 1024).toFixed(0)}KB -> ${(comp.final_size / 1024).toFixed(0)}KB (-${pct}%)`,
      );
    }

    images.push({
      filename: outFilename,
      image_url: `/user/images/anima_gen/${safeChat}/${outFilename}`,
      output_node_id,
      output_label,
      size_bytes: comp.final_size,
      original_size_bytes: comp.original_size,
      compressed: comp.compressed,
      compression_method: comp.method,
    });
  }

  return { images };
}

export async function init(router) {
  activeJobManager = createJobManager({
    dataDir: DATA_DIR,
    loadConfig,
    getWorkflowBundle: (id) => workflowStore.getWorkflowBundle(id),
    uploadRefToComfyUI,
    uploadInitImageToComfyUI,
    getUserImagesRoot,
    buildHeaders,
    normalizeUrl,
    classifyHttpError,
    applyNodeMap,
  });

  // Fire-and-forget startup recovery
  activeJobManager.recoverOnStartup().catch((err) => {
    console.warn("[anima-bridge] Job startup recovery error:", err.message);
  });

  router.get("/config", async (_req, res) => {
    const backend = await getCompressionBackendName();
    res.json({
      ...publicConfig(loadConfig()),
      image_compression_backend: backend,
    });
  });

  router.get("/models", async (_req, res) => {
    const cfg = loadConfig();
    try {
      const target = normalizeUrl(cfg.target_url);
      const extractList = async (nodeClass, inputKey) => {
        const r = await fetch(
          `${target}/object_info/${encodeURIComponent(nodeClass)}`,
          {
            method: "GET",
            headers: buildHeaders(cfg),
            redirect: "manual",
            signal: AbortSignal.timeout(10000),
          },
        );
        if (!r.ok) {
          const text = await r.text().catch(() => "");
          return {
            ok: false,
            error_type: classifyHttpError(r, text),
            error: `HTTP ${r.status}`,
            models: [],
          };
        }
        const json = await r.json().catch(() => null);
        const raw = json?.[nodeClass]?.input?.required?.[inputKey]?.[0];
        const models = Array.isArray(raw)
          ? raw
              .map((m) => String(m || "").trim())
              .filter(Boolean)
          : [];
        return { ok: true, models };
      };

      const [universalRes, unetRes, ckptRes] = await Promise.all([
        extractList("AnimaUniversalModelLoader", "unet_name").catch((e) => ({
          ok: false,
          error_type: "NETWORK_ERROR",
          error: e.message || String(e),
          models: [],
        })),
        extractList("UNETLoader", "unet_name").catch((e) => ({
          ok: false,
          error_type: "NETWORK_ERROR",
          error: e.message || String(e),
          models: [],
        })),
        extractList("CheckpointLoaderSimple", "ckpt_name").catch((e) => ({
          ok: false,
          error_type: "NETWORK_ERROR",
          error: e.message || String(e),
          models: [],
        })),
      ]);

      if (!universalRes.ok && !unetRes.ok && !ckptRes.ok) {
        return res.status(502).json({
          ok: false,
          error_type:
            universalRes.error_type ||
            unetRes.error_type ||
            ckptRes.error_type ||
            "COMFYUI_HTTP_ERROR",
          error:
            universalRes.error ||
            unetRes.error ||
            ckptRes.error ||
            "Không lấy được danh sách model từ ComfyUI",
          diffusion_models: [],
          checkpoints: [],
          all: [],
        });
      }

      const diffusion_models = Array.from(
        new Set([...universalRes.models, ...unetRes.models]),
      ).sort((a, b) => a.localeCompare(b));
      const checkpoints = Array.from(new Set(ckptRes.models)).sort((a, b) =>
        a.localeCompare(b),
      );
      const all = Array.from(new Set([...diffusion_models, ...checkpoints])).sort(
        (a, b) => a.localeCompare(b),
      );

      return res.json({
        ok: true,
        diffusion_models,
        checkpoints,
        all,
        sources: {
          AnimaUniversalModelLoader: universalRes.ok ? universalRes.models.length : null,
          UNETLoader: unetRes.ok ? unetRes.models.length : null,
          CheckpointLoaderSimple: ckptRes.ok ? ckptRes.models.length : null,
        },
      });
    } catch (err) {
      return res.status(502).json({
        ok: false,
        error_type: "NETWORK_ERROR",
        error: err.message || String(err),
        diffusion_models: [],
        checkpoints: [],
        all: [],
      });
    }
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
          3600000,
          Math.max(5000, Number(body.timeout_ms) || DEFAULT_CONFIG.timeout_ms),
        );
      }
      if (body.max_concurrent_jobs !== undefined) {
        next.max_concurrent_jobs = Math.min(
          20,
          Math.max(1, Number(body.max_concurrent_jobs) || DEFAULT_CONFIG.max_concurrent_jobs),
        );
      }
      if (typeof body.image_compression_enabled === "boolean") {
        next.image_compression_enabled = body.image_compression_enabled;
      }
      if (typeof body.image_compression_format === "string") {
        const fmt = body.image_compression_format.trim().toLowerCase();
        if (["auto", "webp", "jpeg", "png"].includes(fmt)) {
          next.image_compression_format = fmt;
        }
      }
      if (body.image_compression_quality !== undefined) {
        const q = Math.round(Number(body.image_compression_quality));
        if (Number.isFinite(q)) {
          next.image_compression_quality = Math.min(100, Math.max(10, q));
        }
      }
      if (typeof body.image_strip_metadata === "boolean") {
        next.image_strip_metadata = body.image_strip_metadata;
      }
      if (body.clear_cf_token === true) {
        next.cf_access_client_id = "";
        next.cf_access_client_secret = "";
      }
      saveConfig(next);
      const backend = await getCompressionBackendName();
      return res.json({
        ok: true,
        ...publicConfig(next),
        image_compression_backend: backend,
      });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  // ---- Refs ----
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

  // ---- Physical Image Deletion (SRS 9.3) ----
  router.delete("/images/:chat_id/:filename", (req, res) => {
    const safeChat = sanitizeSlug(req.params.chat_id, "");
    const file = String(req.params.filename || "");
    if (
      !safeChat ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(file) ||
      file.includes("..")
    ) {
      return res.status(400).json({ ok: false, deleted: false, error: "Invalid path" });
    }
    const baseDir = path.resolve(getUserImagesRoot(req), "anima_gen");
    const targetPath = path.resolve(baseDir, safeChat, file);
    if (!targetPath.startsWith(baseDir + path.sep)) {
      return res.status(400).json({ ok: false, deleted: false, error: "Invalid path" });
    }
    if (!fs.existsSync(targetPath)) {
      return res.status(404).json({ ok: false, deleted: false, error: "Image not found" });
    }
    try {
      fs.unlinkSync(targetPath);
      return res.status(200).json({ ok: true, deleted: true, filename: file });
    } catch (err) {
      return res.status(500).json({ ok: false, deleted: false, error: err.message || String(err) });
    }
  });

  // ---- Multi-Workflow Registry ----
  router.get("/workflows", (_req, res) => {
    const data = workflowStore.listWorkflows();
    return res.json({ ok: true, ...data });
  });

  router.post("/workflows", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const profile = workflowStore.createWorkflow(body);
      return res.status(201).json({ ok: true, workflow: profile });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  // Legacy aliases MUST be registered before /:id parameterized routes
  router.post("/workflows/upload", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const wfId = String(body.workflow_type || body.id || "");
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
      const result = workflowStore.saveWorkflowJson(
        wfId,
        wf,
        body.node_map && typeof body.node_map === "object" ? body.node_map : null,
      );
      return res.json({
        ok: true,
        workflow_type: wfId,
        ...result,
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
      const wfId = String(body.workflow_type || body.id || "");
      if (
        !body.node_map ||
        typeof body.node_map !== "object" ||
        Array.isArray(body.node_map)
      ) {
        return res
          .status(400)
          .json({ ok: false, error: "node_map phải là object JSON" });
      }
      const saved = workflowStore.saveNodeMap(wfId, body.node_map);
      return res.json({
        ok: true,
        workflow_type: wfId,
        node_map: saved,
      });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.put("/workflows/:id", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const nodeMap =
        body.node_map && typeof body.node_map === "object" ? body.node_map : null;
      const updated = workflowStore.updateWorkflow(req.params.id, body, nodeMap);
      return res.json({ ok: true, workflow: updated });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.delete("/workflows/:id", (req, res) => {
    try {
      const removed = workflowStore.deleteWorkflow(req.params.id);
      return res.json({ ok: true, deleted: removed.id });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.post("/workflows/:id/upload", async (req, res) => {
    try {
      const body = await readJsonBody(req);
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
      const result = workflowStore.saveWorkflowJson(
        req.params.id,
        wf,
        body.node_map && typeof body.node_map === "object" ? body.node_map : null,
      );
      return res.json({
        ok: true,
        workflow_id: req.params.id,
        ...result,
      });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.post("/workflows/:id/validate", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const bundle = workflowStore.getWorkflowBundle(req.params.id);
      if (!bundle) {
        return res.status(404).json({
          ok: false,
          valid: false,
          issues: [{ field: "workflow", message: "Workflow JSON chưa được upload" }],
        });
      }
      const nodeMap =
        body.node_map && typeof body.node_map === "object"
          ? body.node_map
          : bundle.node_map || suggestNodeMap(bundle.workflow, bundle.profile.category);
      const profile = body.profile && typeof body.profile === "object"
        ? { ...bundle.profile, ...body.profile }
        : bundle.profile;
      const validation = validateNodeMap(bundle.workflow, nodeMap, profile);
      return res.json({ ok: true, ...validation });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, valid: false, issues: [{ field: "error", message: err.message || String(err) }] });
    }
  });

  // ---- Background Jobs ----
  router.post("/jobs", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.jobs) ? body.jobs : [body];
      if (items.length === 0) {
        return res.status(400).json({ ok: false, error: "No jobs provided" });
      }
      const created = activeJobManager.enqueueJobs(items, {
        userImagesRoot: getUserImagesRoot(req),
      });
      return res.status(202).json({
        ok: true,
        job_ids: created.map((j) => j.id),
        jobs: created,
      });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.get("/jobs", (req, res) => {
    const data = activeJobManager.listJobs({
      chat_id: req.query?.chat_id,
      status: req.query?.status,
      unattached: req.query?.unattached,
    });
    return res.json({ ok: true, ...data });
  });

  router.get("/jobs/stream", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const unsubscribe = activeJobManager.subscribe(res);
    res.write(": connected\n\n");

    req.on("close", () => {
      unsubscribe();
    });
  });

  router.delete("/jobs/cleanup", (_req, res) => {
    const result = activeJobManager.cleanupJobs();
    return res.json({ ok: true, ...result });
  });

  router.get("/jobs/:id", (req, res) => {
    const job = activeJobManager.getJob(req.params.id);
    if (!job) {
      return res.status(404).json({ ok: false, error: "Job not found" });
    }
    return res.json({ ok: true, job });
  });

  router.post("/jobs/:id/cancel", async (req, res) => {
    const job = await activeJobManager.cancelJob(req.params.id);
    if (!job) {
      return res.status(404).json({ ok: false, error: "Job not found" });
    }
    return res.json({ ok: true, job });
  });

  router.post("/jobs/:id/retry", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const next = activeJobManager.retryJob(req.params.id, {
        randomize_seed: Boolean(body.randomize_seed || body.new_seed),
      });
      if (!next) {
        return res.status(404).json({ ok: false, error: "Job not found" });
      }
      return res.status(202).json({ ok: true, job: next });
    } catch (err) {
      return res
        .status(400)
        .json({ ok: false, error: err.message || String(err) });
    }
  });

  router.post("/jobs/:id/ack", (req, res) => {
    const job = activeJobManager.ackJob(req.params.id);
    if (!job) {
      return res.status(404).json({ ok: false, error: "Job not found" });
    }
    return res.json({ ok: true, job });
  });

  // ---- Synchronous Generate ----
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

      const workflowType = String(body.workflow_type || "anima_t2i");
      const wfBundle = workflowStore.getWorkflowBundle(workflowType);
      const profile = wfBundle?.profile || null;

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
      const aspectRatio = body.aspect_ratio ? String(body.aspect_ratio) : undefined;
      const megapixels = Number.isFinite(Number(body.megapixels))
        ? Number(body.megapixels)
        : undefined;
      const multiple = Number.isFinite(Number(body.multiple))
        ? Number(body.multiple)
        : undefined;

      let snaprefParams = null;
      const uploadedRefs = [];
      let uploadedInitImage = null;

      if (profile?.capabilities?.supports_snapref || workflowType === "anima_snapref_v3") {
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
      }

      const maxRefs = profile?.capabilities?.max_refs || 2;
      const refList = Array.isArray(body.refs)
        ? body.refs.filter(Boolean).slice(0, maxRefs)
        : [];
      for (const refFilename of refList) {
        uploadedRefs.push(await uploadRefToComfyUI(cfg, target, refFilename));
      }

      const imagesRoot = getUserImagesRoot(req);
      if (body.init_image) {
        uploadedInitImage = await uploadInitImageToComfyUI(
          cfg,
          target,
          body.init_image,
          imagesRoot,
        );
      }

      const checkpointName = body.checkpoint_name
        ? String(body.checkpoint_name)
        : undefined;
      const splitStep = Number.isFinite(Number(body.split_step))
        ? Number(body.split_step)
        : undefined;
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
              aspect_ratio: aspectRatio,
              megapixels,
              multiple,
              snapref_params: snaprefParams,
              group1_loras: body.group1_loras || null,
              extra_params: body.extra_params || {},
            },
            uploadedRefs,
            profile,
            uploadedInitImage,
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
              group1_loras: body.group1_loras || null,
              uploaded_refs: uploadedRefs,
              uploaded_init_image: uploadedInitImage,
              extra_params: body.extra_params || {},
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
        profile,
        wfBundle?.node_map,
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

      const saved = await downloadAndSaveOutputImages(
        cfg,
        target,
        pollResult.metas,
        imagesRoot,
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
        images: saved.images,
        image_url: saved.images[0].image_url,
        filename: saved.images[0].filename,
        workflow_type: workflowType,
        seed,
        width,
        height,
        steps,
        cfg: cfgScale,
        sampler,
        scheduler,
        aspect_ratio: aspectRatio,
        megapixels,
        multiple,
        snapref_params: snaprefParams,
        group1_loras: body.group1_loras || null,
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

export async function exit() {
  if (activeJobManager) {
    activeJobManager.destroy();
    activeJobManager = null;
  }
}
