import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const info = {
    id: 'anima-bridge',
    name: 'Anima ComfyUI Bridge',
    description: 'HTTP bridge giữa SillyTavern UI và ComfyUI (Mock hoặc Colab).',
};

const DATA_DIR = path.resolve(process.cwd(), 'plugins', 'anima-bridge', 'data');
const CREDENTIALS_FILE = path.join(DATA_DIR, 'credentials.json');

const DEFAULT_CONFIG = {
    target_url: 'http://127.0.0.1:8188',
    cf_access_client_id: '',
    cf_access_client_secret: '',
    poll_interval_ms: 500,
    timeout_ms: 180000,
};

function sanitizeSlug(value, fallback = 'default') {
    const clean = String(value || '')
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
    return clean || fallback;
}

function normalizeUrl(raw) {
    const parsed = new URL(String(raw || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('target_url phải dùng http:// hoặc https://');
    }
    return parsed.toString().replace(/\/+$/, '');
}

function loadConfig() {
    try {
        if (!fs.existsSync(CREDENTIALS_FILE)) return { ...DEFAULT_CONFIG };
        const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        return { ...DEFAULT_CONFIG, ...parsed };
    } catch (err) {
        console.warn('[anima-bridge] Failed to read credentials.json, using defaults:', err.message);
        return { ...DEFAULT_CONFIG };
    }
}

function saveConfig(nextCfg) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(nextCfg, null, 2), { mode: 0o600 });
}

function publicConfig(cfg) {
    return {
        target_url: cfg.target_url,
        has_cf_token: Boolean(cfg.cf_access_client_id && cfg.cf_access_client_secret),
        poll_interval_ms: cfg.poll_interval_ms,
        timeout_ms: cfg.timeout_ms,
    };
}

function buildHeaders(cfg, extra = {}) {
    const headers = { ...extra };
    if (cfg.cf_access_client_id && cfg.cf_access_client_secret) {
        headers['CF-Access-Client-Id'] = cfg.cf_access_client_id;
        headers['CF-Access-Client-Secret'] = cfg.cf_access_client_secret;
    }
    return headers;
}

function classifyHttpError(res, bodyText = '') {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if ([301, 302, 303, 307, 308, 401, 403].includes(res.status)) {
        return 'AUTH_ERROR';
    }
    if (ct.includes('text/html') && /cloudflare\s*access|cf-access/i.test(bodyText)) {
        return 'AUTH_ERROR';
    }
    if ([502, 503, 504, 530].includes(res.status)) {
        return 'TUNNEL_OFFLINE';
    }
    return 'COMFYUI_HTTP_ERROR';
}

async function readJsonBody(req) {
    if (req.body !== undefined && typeof req.body === 'object' && req.body !== null) {
        return req.body;
    }
    if (req.readableEnded || req.complete) {
        return {};
    }
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8').trim();
            if (!text) return resolve({});
            try {
                resolve(JSON.parse(text));
            } catch {
                reject(new Error('Invalid JSON request body'));
            }
        });
        req.on('error', reject);
    });
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function getUserImagesRoot(req) {
    const dir = req.user?.directories?.userImages;
    if (dir && typeof dir === 'string') return path.resolve(dir);
    return path.resolve(process.cwd(), 'data', 'default-user', 'user', 'images');
}

export async function init(router) {
    router.get('/config', (_req, res) => {
        res.json(publicConfig(loadConfig()));
    });

    router.get('/health', async (_req, res) => {
        const cfg = loadConfig();
        try {
            const target = normalizeUrl(cfg.target_url);
            const r = await fetch(`${target}/system_stats`, {
                method: 'GET',
                headers: buildHeaders(cfg),
                redirect: 'manual',
                signal: AbortSignal.timeout(8000),
            });

            if (!r.ok) {
                const text = await r.text().catch(() => '');
                const errorType = classifyHttpError(r, text);
                return res.status(502).json({
                    ok: false,
                    status: r.status,
                    error_type: errorType,
                    error: `Target returned HTTP ${r.status}`,
                    ...publicConfig(cfg),
                });
            }

            const stats = await r.json().catch(() => null);
            if (!stats) {
                return res.status(502).json({
                    ok: false,
                    status: r.status,
                    error_type: 'AUTH_ERROR',
                    error: 'Response was not valid JSON (possible redirect/HTML login page)',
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
                error_type: 'NETWORK_ERROR',
                error: err.message || String(err),
                ...publicConfig(cfg),
            });
        }
    });

    router.post('/config/credentials', async (req, res) => {
        try {
            const body = await readJsonBody(req);
            const current = loadConfig();
            const next = {
                ...current,
                target_url: body.target_url ? normalizeUrl(body.target_url) : current.target_url,
            };
            if (typeof body.cf_access_client_id === 'string') {
                next.cf_access_client_id = body.cf_access_client_id.trim();
            }
            if (typeof body.cf_access_client_secret === 'string' && body.cf_access_client_secret.trim() !== '') {
                next.cf_access_client_secret = body.cf_access_client_secret.trim();
            }
            if (body.poll_interval_ms !== undefined) {
                next.poll_interval_ms = Math.max(200, Number(body.poll_interval_ms) || DEFAULT_CONFIG.poll_interval_ms);
            }
            if (body.timeout_ms !== undefined) {
                next.timeout_ms = Math.min(600000, Math.max(5000, Number(body.timeout_ms) || DEFAULT_CONFIG.timeout_ms));
            }
            saveConfig(next);
            return res.json({ ok: true, ...publicConfig(next) });
        } catch (err) {
            return res.status(400).json({ ok: false, error: err.message || String(err) });
        }
    });

    router.post('/generate', async (req, res) => {
        const cfg = loadConfig();
        try {
            const body = await readJsonBody(req);
            const target = normalizeUrl(cfg.target_url);

            const workflowType = body.workflow_type === 'anima_snapref_v3' ? 'anima_snapref_v3' : 'anima_t2i';
            const positivePrompt = String(body.positive_prompt || '').trim();
            const negativePrompt = String(body.negative_prompt || '').trim();
            const rawSeed = Number(body.seed);
            const seed = Number.isFinite(rawSeed) && rawSeed >= 0
                ? Math.floor(rawSeed)
                : Math.floor(Math.random() * 2147483647);
            const width = Math.min(2048, Math.max(128, Number(body.width) || 512));
            const height = Math.min(2048, Math.max(128, Number(body.height) || 320));
            const steps = Math.max(1, Number(body.steps) || 4);
            const cfgScale = Number.isFinite(Number(body.cfg)) ? Number(body.cfg) : 2.0;

            // Prototype payload (workflow template + node_map sẽ thay ở phase sau)
            const promptPayload = {
                _mock_meta: {
                    workflow_type: workflowType,
                    positive_prompt: positivePrompt,
                    negative_prompt: negativePrompt,
                    seed,
                    width,
                    height,
                    steps,
                    cfg: cfgScale,
                },
            };

            // 1. POST /prompt
            const submitRes = await fetch(`${target}/prompt`, {
                method: 'POST',
                headers: buildHeaders(cfg, { 'Content-Type': 'application/json' }),
                redirect: 'manual',
                body: JSON.stringify({
                    prompt: promptPayload,
                    client_id: crypto.randomUUID(),
                }),
                signal: AbortSignal.timeout(15000),
            });

            if (!submitRes.ok) {
                const text = await submitRes.text().catch(() => '');
                return res.status(502).json({
                    ok: false,
                    error_type: classifyHttpError(submitRes, text),
                    error: `POST /prompt failed (HTTP ${submitRes.status}): ${text.slice(0, 300)}`,
                });
            }

            const submitJson = await submitRes.json();
            if (submitJson.node_errors && Object.keys(submitJson.node_errors).length > 0) {
                return res.status(400).json({
                    ok: false,
                    error_type: 'NODE_ERRORS',
                    node_errors: submitJson.node_errors,
                });
            }

            const promptId = submitJson.prompt_id;
            if (!promptId) {
                return res.status(502).json({
                    ok: false,
                    error_type: 'INVALID_RESPONSE',
                    error: 'ComfyUI did not return prompt_id',
                });
            }

            // 2. Poll GET /history/{prompt_id}
            const deadline = Date.now() + cfg.timeout_ms;
            let imageMeta = null;
            while (Date.now() < deadline) {
                const histRes = await fetch(`${target}/history/${encodeURIComponent(promptId)}`, {
                    method: 'GET',
                    headers: buildHeaders(cfg),
                    redirect: 'manual',
                    signal: AbortSignal.timeout(10000),
                });
                if (!histRes.ok) {
                    const text = await histRes.text().catch(() => '');
                    return res.status(502).json({
                        ok: false,
                        error_type: classifyHttpError(histRes, text),
                        error: `GET /history failed (HTTP ${histRes.status})`,
                    });
                }

                const histJson = await histRes.json();
                const entry = histJson?.[promptId];
                if (entry) {
                    if (entry.status?.status_str === 'error') {
                        return res.status(502).json({
                            ok: false,
                            error_type: 'COMFYUI_EXECUTION_ERROR',
                            error: JSON.stringify(entry.status),
                        });
                    }
                    const outputs = Object.values(entry.outputs || {});
                    for (const out of outputs) {
                        if (Array.isArray(out?.images) && out.images.length > 0) {
                            imageMeta = out.images[0];
                            break;
                        }
                    }
                    if (imageMeta) break;
                }
                await sleep(cfg.poll_interval_ms);
            }

            if (!imageMeta) {
                return res.status(504).json({
                    ok: false,
                    error_type: 'TIMEOUT',
                    error: `Timed out waiting for prompt_id ${promptId}`,
                });
            }

            // 3. GET /view
            const qs = new URLSearchParams({
                filename: imageMeta.filename,
                subfolder: imageMeta.subfolder || '',
                type: imageMeta.type || 'output',
            });
            const viewRes = await fetch(`${target}/view?${qs.toString()}`, {
                method: 'GET',
                headers: buildHeaders(cfg),
                redirect: 'manual',
                signal: AbortSignal.timeout(30000),
            });
            if (!viewRes.ok) {
                const text = await viewRes.text().catch(() => '');
                return res.status(502).json({
                    ok: false,
                    error_type: classifyHttpError(viewRes, text),
                    error: `GET /view failed (HTTP ${viewRes.status})`,
                });
            }

            const imgBuffer = Buffer.from(await viewRes.arrayBuffer());

            // 4. Lưu vào thư mục /user/images/anima_gen/<safe_chat_id>/
            const imagesRoot = getUserImagesRoot(req);
            const baseDir = path.resolve(imagesRoot, 'anima_gen');
            const safeChat = sanitizeSlug(body.chat_id, 'default_chat');
            const targetDir = path.resolve(baseDir, safeChat);
            if (!targetDir.startsWith(baseDir + path.sep)) {
                return res.status(400).json({ ok: false, error: 'Invalid chat_id path' });
            }

            fs.mkdirSync(targetDir, { recursive: true });
            const outFilename = `${Date.now()}_${seed}_${crypto.randomBytes(3).toString('hex')}.png`;
            fs.writeFileSync(path.join(targetDir, outFilename), imgBuffer);

            const imageUrl = `/user/images/anima_gen/${safeChat}/${outFilename}`;
            return res.json({
                ok: true,
                prompt_id: promptId,
                image_url: imageUrl,
                filename: outFilename,
                workflow_type: workflowType,
                seed,
                width,
                height,
                steps,
                cfg: cfgScale,
                positive_prompt: positivePrompt,
                negative_prompt: negativePrompt,
                created_at: new Date().toISOString(),
            });
        } catch (err) {
            return res.status(500).json({
                ok: false,
                error_type: 'BRIDGE_ERROR',
                error: err.message || String(err),
            });
        }
    });

    router.post('/cancel/:prompt_id', async (req, res) => {
        const cfg = loadConfig();
        try {
            const target = normalizeUrl(cfg.target_url);
            await fetch(`${target}/interrupt`, {
                method: 'POST',
                headers: buildHeaders(cfg),
                redirect: 'manual',
                signal: AbortSignal.timeout(5000),
            });
            return res.json({ ok: true });
        } catch (err) {
            return res.status(502).json({ ok: false, error: err.message || String(err) });
        }
    });

    console.log('[anima-bridge] Server plugin initialized at /api/plugins/anima-bridge/*');
}

export async function exit() {
    // Cleanup hook
}