import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicWriteJson } from "./workflows.mjs";
import { compressImageBuffer } from "./image-compress.mjs";

const MAX_JOBS = 100;
const HEARTBEAT_MS = 25000;
const ALLOWED_SNAPREF_MODES = [
  "Character & Style",
  "Character",
  "Style",
  "Mix",
];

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isFinishedStatus(status) {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function isActiveStatus(status) {
  return (
    status === "uploading_refs" ||
    status === "submitted" ||
    status === "running" ||
    status === "downloading"
  );
}

export function createJobManager({
  dataDir,
  loadConfig,
  getWorkflowBundle,
  uploadRefToComfyUI,
  uploadInitImageToComfyUI,
  getUserImagesRoot,
  buildHeaders,
  normalizeUrl,
  classifyHttpError,
  applyNodeMap,
}) {
  const jobsFile = path.join(dataDir, "jobs.json");
  let jobs = [];
  const sseClients = new Set();
  const cancelledIds = new Set();
  let runningCount = 0;
  let pumping = false;

  // Load persisted jobs
  try {
    if (fs.existsSync(jobsFile)) {
      const parsed = JSON.parse(fs.readFileSync(jobsFile, "utf8"));
      if (Array.isArray(parsed)) {
        jobs = parsed.slice(-MAX_JOBS);
      }
    }
  } catch (err) {
    console.warn("[anima-bridge] Failed to read jobs.json:", err.message);
    jobs = [];
  }

  function persist() {
    if (jobs.length > MAX_JOBS) {
      jobs = jobs.slice(-MAX_JOBS);
    }
    try {
      atomicWriteJson(jobsFile, jobs);
    } catch (err) {
      console.warn("[anima-bridge] Failed to persist jobs.json:", err.message);
    }
  }

  function formatSse(event, data) {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  function broadcast(job) {
    const payload = formatSse("job_update", job);
    for (const res of sseClients) {
      try {
        if (!res.writableEnded) {
          res.write(payload);
        } else {
          sseClients.delete(res);
        }
      } catch {
        sseClients.delete(res);
      }
    }
  }

  // 25s SSE heartbeat
  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        if (!res.writableEnded) {
          res.write(": ping\n\n");
        } else {
          sseClients.delete(res);
        }
      } catch {
        sseClients.delete(res);
      }
    }
  }, HEARTBEAT_MS);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  function subscribe(res) {
    sseClients.add(res);
    return () => {
      sseClients.delete(res);
    };
  }

  function recalcQueuePositions() {
    let pos = 1;
    for (const job of jobs) {
      if (job.status === "queued") {
        job.queue_position = pos++;
      } else {
        job.queue_position = 0;
      }
    }
  }

  function updateJob(job, patch) {
    Object.assign(job, patch);
    if (job.started_at && job.finished_at) {
      job.elapsed_ms = Math.max(
        0,
        new Date(job.finished_at).getTime() - new Date(job.started_at).getTime(),
      );
    }
    recalcQueuePositions();
    persist();
    broadcast(job);
    return job;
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

  async function downloadImages(cfg, target, metas, imagesRoot, chatId, seed) {
    const baseDir = path.resolve(imagesRoot, "anima_gen");
    const safeChat = sanitizeSlug(chatId, "default_chat");
    const targetDir = path.resolve(baseDir, safeChat);
    if (!targetDir.startsWith(baseDir + path.sep)) {
      const err = new Error("Invalid chat_id path");
      err.error_type = "INVALID_PATH";
      throw err;
    }
    fs.mkdirSync(targetDir, { recursive: true });

    const saved = [];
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
        const err = new Error(`GET /view failed (HTTP ${viewRes.status})`);
        err.error_type = classifyHttpError(viewRes, text);
        throw err;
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
      saved.push({
        image_url: `/user/images/anima_gen/${safeChat}/${outFilename}`,
        filename: outFilename,
        output_node_id,
        output_label,
        size_bytes: comp.final_size,
        original_size_bytes: comp.original_size,
        compressed: comp.compressed,
        compression_method: comp.method,
      });
    }
    return saved;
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

  async function sendComfyCancel(cfg, target, promptId) {
    if (!promptId) return;
    try {
      await fetch(`${target}/queue`, {
        method: "POST",
        headers: buildHeaders(cfg, { "Content-Type": "application/json" }),
        redirect: "manual",
        body: JSON.stringify({ delete: [promptId] }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // best effort
    }
    try {
      await fetch(`${target}/interrupt`, {
        method: "POST",
        headers: buildHeaders(cfg),
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // best effort
    }
  }

  async function executeJob(job) {
    const cfg = loadConfig();
    const imagesRoot = job.user_images_root || getUserImagesRoot(null);
    let target = "";
    try {
      target = normalizeUrl(cfg.target_url);
      if (cancelledIds.has(job.id)) {
        updateJob(job, { status: "cancelled", finished_at: new Date().toISOString() });
        return;
      }

      const body = job.payload || {};
      const workflowType = String(body.workflow_type || job.workflow_type || "anima_t2i");
      const wfBundle = getWorkflowBundle(workflowType);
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
      const cfgScale = Number.isFinite(Number(body.cfg)) ? Number(body.cfg) : 2.3;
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

      const hasUploads =
        (Array.isArray(body.refs) && body.refs.some(Boolean)) ||
        Boolean(body.init_image);

      updateJob(job, {
        status: hasUploads ? "uploading_refs" : "submitted",
        started_at: job.started_at || new Date().toISOString(),
        progress: hasUploads ? 5 : 10,
      });

      if (profile?.capabilities?.supports_snapref || workflowType === "anima_snapref_v3") {
        const sp = body.snapref_params || {};
        const rawFidelity = Number(sp.fidelity);
        snaprefParams = {
          mode: ALLOWED_SNAPREF_MODES.includes(sp.mode) ? sp.mode : "Character & Style",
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
        if (cancelledIds.has(job.id)) {
          updateJob(job, { status: "cancelled", finished_at: new Date().toISOString() });
          return;
        }
        uploadedRefs.push(await uploadRefToComfyUI(cfg, target, refFilename));
      }

      if (body.init_image && uploadInitImageToComfyUI) {
        if (cancelledIds.has(job.id)) {
          updateJob(job, { status: "cancelled", finished_at: new Date().toISOString() });
          return;
        }
        uploadedInitImage = await uploadInitImageToComfyUI(
          cfg,
          target,
          body.init_image,
          imagesRoot,
        );
      }

      if (cancelledIds.has(job.id)) {
        updateJob(job, { status: "cancelled", finished_at: new Date().toISOString() });
        return;
      }

      const checkpointName = body.checkpoint_name ? String(body.checkpoint_name) : undefined;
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
        const err = new Error(`POST /prompt failed (HTTP ${submitRes.status}): ${text.slice(0, 500)}`);
        err.error_type = classifyHttpError(submitRes, text);
        throw err;
      }

      const submitJson = await submitRes.json();
      if (submitJson.node_errors && Object.keys(submitJson.node_errors).length > 0) {
        const err = new Error(`Node errors: ${JSON.stringify(submitJson.node_errors).slice(0, 500)}`);
        err.error_type = "NODE_ERRORS";
        throw err;
      }

      const promptId = submitJson.prompt_id;
      if (!promptId) {
        const err = new Error("ComfyUI did not return prompt_id");
        err.error_type = "INVALID_RESPONSE";
        throw err;
      }

      updateJob(job, { status: "submitted", prompt_id: promptId, progress: 15 });

      if (cancelledIds.has(job.id)) {
        await sendComfyCancel(cfg, target, promptId);
        updateJob(job, { status: "cancelled", finished_at: new Date().toISOString() });
        return;
      }

      const timeoutMs = Math.max(5000, Number(cfg.timeout_ms) || 180000);
      const pollMs = Math.max(200, Number(cfg.poll_interval_ms) || 500);
      const queueCheckEveryMs = Math.max(1500, pollMs * 3);
      let entry = null;
      let activeMs = 0;
      let lastTickAt = Date.now();
      let lastQueueCheckAt = 0;
      let isPendingInComfy = false;

      while (activeMs < timeoutMs) {
        if (cancelledIds.has(job.id)) {
          await sendComfyCancel(cfg, target, promptId);
          updateJob(job, { status: "cancelled", finished_at: new Date().toISOString() });
          return;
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
          const err = new Error(`GET /history failed (HTTP ${histRes.status})`);
          err.error_type = classifyHttpError(histRes, text);
          throw err;
        }
        const histJson = await histRes.json();
        const maybeEntry = histJson?.[promptId];
        if (maybeEntry) {
          if (maybeEntry.status?.status_str === "error") {
            const err = new Error(JSON.stringify(maybeEntry.status).slice(0, 500));
            err.error_type = "COMFYUI_EXECUTION_ERROR";
            throw err;
          }
          const metas = collectOutputMetas(maybeEntry, profile, wfBundle?.node_map);
          if (metas.length > 0) {
            entry = maybeEntry;
            break;
          }
        }

        // Only count per-job timeout while this prompt is actually executing (not sitting in ComfyUI queue_pending)
        if (now - lastQueueCheckAt >= queueCheckEveryMs) {
          lastQueueCheckAt = now;
          const qState = await checkComfyQueueState(cfg, target, promptId);
          if (qState === "pending") {
            isPendingInComfy = true;
            if (job.status !== "submitted") {
              updateJob(job, { status: "submitted", progress: 15 });
            }
          } else {
            isPendingInComfy = false;
            if (job.status !== "running") {
              updateJob(job, { status: "running", progress: 25 });
            }
          }
        }

        const afterTick = Date.now();
        if (!isPendingInComfy) {
          activeMs += Math.max(0, afterTick - lastTickAt);
        }
        lastTickAt = afterTick;

        if (activeMs >= timeoutMs) break;
        await sleep(pollMs);
      }

      if (!entry) {
        const timeoutSec = Math.round(timeoutMs / 1000);
        const err = new Error(
          `Timed out waiting for prompt_id ${promptId} (${timeoutSec}s active) — ComfyUI có thể vẫn đang chạy.`,
        );
        err.error_type = "TIMEOUT";
        throw err;
      }

      updateJob(job, { status: "downloading", progress: 85 });

      const metas = collectOutputMetas(entry, profile, wfBundle?.node_map);
      const savedImages = await downloadImages(
        cfg,
        target,
        metas,
        imagesRoot,
        job.chat_id || body.chat_id,
        seed,
      );

      if (savedImages.length === 0) {
        const err = new Error("No output images returned from ComfyUI");
        err.error_type = "NO_OUTPUT";
        throw err;
      }

      const result = {
        ok: true,
        prompt_id: promptId,
        images: savedImages,
        image_url: savedImages[0].image_url,
        filename: savedImages[0].filename,
        workflow_type: workflowType,
        checkpoint_name: checkpointName || null,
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
        debug_info: body.debug_info || null,
        used_workflow_template: useTemplate,
        created_at: new Date().toISOString(),
      };

      updateJob(job, {
        status: "completed",
        progress: 100,
        finished_at: new Date().toISOString(),
        result,
        error: null,
        error_type: null,
      });
    } catch (err) {
      if (cancelledIds.has(job.id)) {
        updateJob(job, { status: "cancelled", finished_at: new Date().toISOString() });
        return;
      }
      updateJob(job, {
        status: "failed",
        finished_at: new Date().toISOString(),
        error: err.message || String(err),
        error_type: err.error_type || "JOB_ERROR",
      });
    } finally {
      cancelledIds.delete(job.id);
    }
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      const cfg = loadConfig();
      const maxConcurrent = Math.min(
        20,
        Math.max(1, Number(cfg.max_concurrent_jobs) || 1),
      );
      while (runningCount < maxConcurrent) {
        const nextJob = jobs.find((j) => j.status === "queued");
        if (!nextJob) break;
        runningCount += 1;
        // Mark as starting immediately to prevent double-pickup
        const hasUploads =
          (Array.isArray(nextJob.payload?.refs) &&
            nextJob.payload.refs.some(Boolean)) ||
          Boolean(nextJob.payload?.init_image);
        nextJob.status = hasUploads ? "uploading_refs" : "submitted";
        nextJob.started_at = new Date().toISOString();
        recalcQueuePositions();
        persist();
        broadcast(nextJob);
        executeJob(nextJob).finally(() => {
          runningCount = Math.max(0, runningCount - 1);
          pump();
        });
      }
    } finally {
      pumping = false;
    }
  }

  function enqueueJobs(rawItems, opts = {}) {
    const items = Array.isArray(rawItems) ? rawItems : [rawItems];
    const created = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const now = new Date().toISOString();
      const job = {
        id: `job_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
        chat_id: item.chat_id ? String(item.chat_id) : "default_chat",
        mes_id: item.mes_id !== undefined && item.mes_id !== null ? item.mes_id : null,
        scene_index:
          item.scene_index !== undefined && item.scene_index !== null
            ? Number(item.scene_index)
            : 0,
        workflow_type: String(item.workflow_type || "anima_t2i"),
        status: "queued",
        progress: 0,
        queue_position: 0,
        prompt_id: null,
        created_at: now,
        started_at: null,
        finished_at: null,
        elapsed_ms: 0,
        attached: false,
        user_images_root: opts.userImagesRoot || item.user_images_root || null,
        payload: { ...item },
        result: null,
        error: null,
        error_type: null,
      };
      jobs.push(job);
      created.push(job);
    }
    if (jobs.length > MAX_JOBS) {
      jobs = jobs.slice(-MAX_JOBS);
    }
    recalcQueuePositions();
    persist();
    for (const job of created) broadcast(job);
    pump();
    return created;
  }

  function listJobs(filters = {}) {
    let out = jobs;
    if (filters.chat_id) {
      out = out.filter((j) => j.chat_id === String(filters.chat_id));
    }
    if (filters.status) {
      out = out.filter((j) => j.status === String(filters.status));
    }
    if (
      filters.unattached === true ||
      filters.unattached === "true" ||
      filters.unattached === "1" ||
      filters.unattached === 1
    ) {
      out = out.filter((j) => j.status === "completed" && !j.attached);
    }
    const active_count = jobs.filter((j) => isActiveStatus(j.status)).length;
    const queued_count = jobs.filter((j) => j.status === "queued").length;
    return { jobs: out, active_count, queued_count };
  }

  function getJob(id) {
    return jobs.find((j) => j.id === id) || null;
  }

  async function cancelJob(id) {
    const job = getJob(id);
    if (!job) return null;
    if (isFinishedStatus(job.status)) return job;

    if (job.status === "queued") {
      return updateJob(job, {
        status: "cancelled",
        finished_at: new Date().toISOString(),
      });
    }

    cancelledIds.add(job.id);
    if (job.prompt_id) {
      const cfg = loadConfig();
      try {
        const target = normalizeUrl(cfg.target_url);
        await sendComfyCancel(cfg, target, job.prompt_id);
      } catch {
        // best effort
      }
    }
    return updateJob(job, {
      status: "cancelled",
      finished_at: new Date().toISOString(),
    });
  }

  function retryJob(id, { randomize_seed = false } = {}) {
    const orig = getJob(id);
    if (!orig) return null;
    const payload = { ...(orig.payload || {}) };
    if (randomize_seed) {
      payload.seed = -1;
    }
    const [next] = enqueueJobs(
      [
        {
          ...payload,
          chat_id: orig.chat_id,
          mes_id: orig.mes_id,
          scene_index: orig.scene_index,
          workflow_type: orig.workflow_type,
        },
      ],
      { userImagesRoot: orig.user_images_root || null },
    );
    return next;
  }

  function ackJob(id) {
    const job = getJob(id);
    if (!job) return null;
    return updateJob(job, { attached: true });
  }

  function cleanupJobs() {
    const before = jobs.length;
    jobs = jobs.filter((j) => {
      if (j.status === "completed" && j.attached === true) return false;
      if (j.status === "failed" || j.status === "cancelled" || j.status === "interrupted") {
        return false;
      }
      return true;
    });
    const removed_count = before - jobs.length;
    recalcQueuePositions();
    persist();
    return { removed_count, remaining_count: jobs.length };
  }

  async function recoverOnStartup() {
    const cfg = loadConfig();
    let target = null;
    try {
      target = normalizeUrl(cfg.target_url);
    } catch {
      target = null;
    }
    const imagesRoot = getUserImagesRoot(null);

    const stale = jobs.filter((j) => isActiveStatus(j.status));
    for (const job of stale) {
      if (!job.prompt_id || !target) {
        updateJob(job, {
          status: "interrupted",
          finished_at: new Date().toISOString(),
          error: "Server restarted while job was in progress",
          error_type: "SERVER_RESTART",
        });
        continue;
      }
      try {
        const histRes = await fetch(
          `${target}/history/${encodeURIComponent(job.prompt_id)}`,
          {
            method: "GET",
            headers: buildHeaders(cfg),
            redirect: "manual",
            signal: AbortSignal.timeout(8000),
          },
        );
        if (!histRes.ok) {
          throw new Error(`HTTP ${histRes.status}`);
        }
        const histJson = await histRes.json();
        const entry = histJson?.[job.prompt_id];
        const wfBundle = getWorkflowBundle(job.workflow_type);
        const metas = entry
          ? collectOutputMetas(entry, wfBundle?.profile, wfBundle?.node_map)
          : [];
        if (metas.length > 0) {
          const seed = Number.isFinite(Number(job.payload?.seed)) && Number(job.payload.seed) >= 0
            ? Math.floor(Number(job.payload.seed))
            : 0;
          const savedImages = await downloadImages(
            cfg,
            target,
            metas,
            imagesRoot,
            job.chat_id,
            seed,
          );
          if (savedImages.length > 0) {
            updateJob(job, {
              status: "completed",
              progress: 100,
              attached: false,
              finished_at: new Date().toISOString(),
              result: {
                ok: true,
                prompt_id: job.prompt_id,
                images: savedImages,
                image_url: savedImages[0].image_url,
                filename: savedImages[0].filename,
                workflow_type: job.workflow_type,
                seed,
                created_at: new Date().toISOString(),
              },
              error: null,
              error_type: null,
            });
            continue;
          }
        }
      } catch {
        // fall through to mark interrupted
      }
      updateJob(job, {
        status: "interrupted",
        finished_at: new Date().toISOString(),
        error: "Server restarted; job output not found in history",
        error_type: "SERVER_RESTART",
      });
    }
    pump();
  }

  return {
    enqueueJobs,
    listJobs,
    getJob,
    cancelJob,
    retryJob,
    ackJob,
    cleanupJobs,
    recoverOnStartup,
    subscribe,
    broadcast,
    destroy: () => clearInterval(heartbeat),
  };
}
