import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

function parseArgs(argv) {
    const opts = {
        host: process.env.HOST || '127.0.0.1',
        port: Number(process.env.PORT || 8188),
        delayMs: Number(process.env.MOCK_DELAY_MS || 800),
        requireAuth: process.env.REQUIRE_AUTH === 'true',
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--host' && argv[i + 1]) opts.host = argv[++i];
        else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
        else if (arg === '--delay' && argv[i + 1]) opts.delayMs = Number(argv[++i]);
        else if (arg === '--require-auth') opts.requireAuth = true;
    }
    return opts;
}

const CONFIG = parseArgs(process.argv.slice(2));
const jobs = new Map();
const jobQueue = [];
const fileToJob = new Map();
let jobCounter = 0;

function advanceQueue(now = Date.now()) {
    let running = null;
    for (const job of jobQueue) {
        if (job.state === 'running') {
            if (now >= job.ready_at) {
                job.state = job.will_fail ? 'error' : 'completed';
            } else {
                running = job;
            }
        }
    }
    if (!running) {
        for (const job of jobQueue) {
            if (job.state === 'pending') {
                job.state = 'running';
                job.started_at = now;
                job.ready_at = now + CONFIG.delayMs;
                running = job;
                break;
            }
        }
    }
    return running;
}

// ---- Minimal CRC32 + PNG encoder ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgbBuf) {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const stride = width * 3;
    const raw = Buffer.alloc(height * (1 + stride));
    for (let y = 0; y < height; y++) {
        const dst = y * (1 + stride);
        raw[dst] = 0;
        rgbBuf.copy(raw, dst + 1, y * stride, y * stride + stride);
    }
    return Buffer.concat([
        signature,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

// ---- Minimal 5x7 bitmap font ----
const FONT_5X7 = {
    ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
    'A': ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
    'B': ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
    'C': ['.####', '#....', '#....', '#....', '#....', '#....', '.####'],
    'D': ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
    'E': ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
    'F': ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
    'G': ['.####', '#....', '#....', '#..##', '#...#', '#...#', '.###.'],
    'H': ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
    'I': ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
    'J': ['..###', '...#.', '...#.', '...#.', '#..#.', '#..#.', '.##..'],
    'K': ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
    'L': ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
    'M': ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
    'N': ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
    'O': ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
    'P': ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
    'Q': ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
    'R': ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
    'S': ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
    'T': ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
    'U': ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
    'V': ['#...#', '#...#', '#...#', '#...#', '.#.#.', '.#.#.', '..#..'],
    'W': ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
    'X': ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
    'Y': ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
    'Z': ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
    '0': ['.###.', '#..##', '#.#.#', '#.#.#', '#.#.#', '##..#', '.###.'],
    '1': ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
    '2': ['.###.', '#...#', '....#', '..##.', '.#...', '#....', '#####'],
    '3': ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
    '4': ['#..#.', '#..#.', '#..#.', '#####', '...#.', '...#.', '...#.'],
    '5': ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
    '6': ['.###.', '#....', '####.', '#...#', '#...#', '#...#', '.###.'],
    '7': ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
    '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
    '9': ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
    ':': ['.....', '..#..', '..#..', '.....', '..#..', '..#..', '.....'],
    '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
    '_': ['.....', '.....', '.....', '.....', '.....', '.....', '#####'],
    '.': ['.....', '.....', '.....', '.....', '.....', '.....', '..#..'],
    ',': ['.....', '.....', '.....', '.....', '..#..', '..#..', '.#...'],
    '(': ['...#.', '..#..', '.#...', '.#...', '.#...', '..#..', '...#.'],
    ')': ['.#...', '..#..', '...#.', '...#.', '...#.', '..#..', '.#...'],
    '/': ['....#', '...#.', '...#.', '..#..', '.#...', '.#...', '#....'],
    '+': ['.....', '..#..', '..#..', '#####', '..#..', '..#..', '.....'],
    '=': ['.....', '.....', '#####', '.....', '#####', '.....', '.....'],
    '!': ['..#..', '..#..', '..#..', '..#..', '..#..', '.....', '..#..'],
    '?': ['.###.', '#...#', '....#', '..##.', '..#..', '.....', '..#..'],
    '[': ['.###.', '.#...', '.#...', '.#...', '.#...', '.#...', '.###.'],
    ']': ['.###.', '...#.', '...#.', '...#.', '...#.', '...#.', '.###.'],
    '#': ['.#.#.', '#####', '.#.#.', '.#.#.', '#####', '.#.#.', '.....'],
    '*': ['.....', '#.#.#', '.###.', '#####', '.###.', '#.#.#', '.....'],
    '|': ['..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
    '&': ['.##..', '#..#.', '.#.#.', '..#..', '#.#.#', '#..#.', '.##.#'],
};

function setPx(buf, w, h, x, y, r, g, b) {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3;
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
}

function drawRect(buf, w, h, x, y, rw, rh, r, g, b) {
    for (let dy = 0; dy < rh; dy++) {
        for (let dx = 0; dx < rw; dx++) {
            setPx(buf, w, h, x + dx, y + dy, r, g, b);
        }
    }
}

function drawText(buf, w, h, text, x, y, scale, r, g, b) {
    const upper = String(text || '').toUpperCase();
    let cx = x;
    for (const ch of upper) {
        const glyph = FONT_5X7[ch] || FONT_5X7['?'];
        for (let row = 0; row < 7; row++) {
            const line = glyph[row];
            for (let col = 0; col < 5; col++) {
                if (line[col] === '#') {
                    drawRect(buf, w, h, cx + col * scale, y + row * scale, scale, scale, r, g, b);
                }
            }
        }
        cx += 6 * scale;
        if (cx > w - 12) break;
    }
}

function wrapLines(text, maxChars, maxLines) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return ['(EMPTY)'];
    const lines = [];
    for (let i = 0; i < clean.length && lines.length < maxLines; i += maxChars) {
        lines.push(clean.slice(i, i + maxChars));
    }
    return lines;
}

function renderMockPng(job, nodeInfo = null) {
    const w = 512;
    const h = 408;
    const buf = Buffer.alloc(w * h * 3);
    const isSnapRef = job.workflow_type === 'anima_snapref_v3' || job.workflow_type === 'snapref';
    const isMiniMax = job.workflow_type === 'minimax_h3';
    const accent = isSnapRef ? [170, 70, 210] : isMiniMax ? [210, 120, 40] : [35, 145, 175];

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const isGrid = (x % 32 === 0) || (y % 32 === 0);
            setPx(buf, w, h, x, y, isGrid ? 28 : 20, isGrid ? 33 : 24, isGrid ? 44 : 33);
        }
    }

    drawRect(buf, w, h, 0, 0, w, 48, accent[0], accent[1], accent[2]);
    drawRect(buf, w, h, 0, 0, w, 4, 240, 245, 255);
    drawRect(buf, w, h, 0, h - 4, w, 4, accent[0], accent[1], accent[2]);
    drawRect(buf, w, h, 0, 0, 4, h, accent[0], accent[1], accent[2]);
    drawRect(buf, w, h, w - 4, 0, 4, h, accent[0], accent[1], accent[2]);

    drawText(buf, w, h, `MOCK COMFYUI | ${job.workflow_type}`, 18, 17, 2, 255, 255, 255);
    drawText(buf, w, h, `ID: ${job.prompt_id.slice(0, 18)}`, 18, 62, 2, 180, 200, 230);
    drawText(buf, w, h, `SEED: ${job.seed}  SIZE: ${job.width}X${job.height}`, 18, 84, 2, 150, 230, 180);
    drawText(
        buf,
        w,
        h,
        `SMPL: ${job.sampler}/${job.scheduler} CFG:${job.cfg}`,
        18,
        106,
        2,
        175,
        215,
        255,
    );

    const nodeLabel = nodeInfo
        ? `NODE: ${nodeInfo.nodeId} ${nodeInfo.title || ''}`.trim()
        : 'NODE: mock_output';
    drawText(buf, w, h, nodeLabel, 18, 128, 2, 140, 240, 210);

    if (isSnapRef && job.snapref_params) {
        const sp = job.snapref_params;
        drawText(
            buf,
            w,
            h,
            `MODE: ${sp.mode} FID:${Number(sp.fidelity).toFixed(2)} 2CH:${sp.two_characters ? 'Y' : 'N'}`,
            18,
            150,
            2,
            235,
            175,
            255,
        );
    } else {
        drawText(buf, w, h, `WORKFLOW: ${String(job.workflow_type || 'anima_t2i').toUpperCase()}`, 18, 150, 2, 170, 180, 200);
    }

    const refNames = Array.isArray(job.uploaded_refs) && job.uploaded_refs.length > 0
        ? job.uploaded_refs.map((r) => (typeof r === 'string' ? r : r.name)).join(', ')
        : 'NONE';
    drawText(buf, w, h, `REFS: ${refNames}`, 18, 172, 2, 255, 225, 160);

    drawRect(buf, w, h, 18, 194, w - 36, 2, 70, 85, 110);
    drawText(buf, w, h, 'POSITIVE:', 18, 208, 2, 255, 210, 110);

    const promptLines = wrapLines(job.positive_prompt, 38, 4);
    promptLines.forEach((line, idx) => {
        drawText(buf, w, h, line, 18, 232 + idx * 22, 2, 235, 240, 245);
    });

    drawText(buf, w, h, 'LOCAL MOCK - 0 CU CONSUMED', 18, h - 32, 2, 120, 140, 165);
    return encodePng(w, h, buf);
}

function sendJson(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
    });
    res.end(body);
}

function readBody(req, maxBytes = 10 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error('Payload too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

function inferDimensionsFromResolutionSelector(inputs) {
    if (!inputs || typeof inputs !== 'object') return null;
    const rawAspect = String(inputs.aspect_ratio || '');
    const mp = Number(inputs.megapixels);
    if (!Number.isFinite(mp) || mp <= 0) return null;
    const match = rawAspect.match(/(\d+(?:\.\d+)?)\s*[:/xX]\s*(\d+(?:\.\d+)?)/);
    if (!match) return null;
    const rw = Number(match[1]);
    const rh = Number(match[2]);
    if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return null;
    const totalPixels = mp * 1_000_000;
    const h = Math.round(Math.sqrt(totalPixels * (rh / rw)) / 8) * 8;
    const w = Math.round((h * (rw / rh)) / 8) * 8;
    return { width: w, height: h };
}

function extractMetaFromPrompt(promptObj) {
    const meta = promptObj?._mock_meta;
    if (meta && typeof meta === 'object') {
        return {
            workflow_type: String(meta.workflow_type || 'anima_t2i'),
            positive_prompt: String(meta.positive_prompt || ''),
            negative_prompt: String(meta.negative_prompt || ''),
            seed: Number(meta.seed ?? 0),
            width: Number(meta.width ?? 512),
            height: Number(meta.height ?? 320),
            cfg: Number(meta.cfg ?? 2.3),
            sampler: String(meta.sampler || 'hybrid'),
            scheduler: String(meta.scheduler || 'beta'),
            snapref_params: meta.snapref_params || null,
            uploaded_refs: Array.isArray(meta.uploaded_refs) ? meta.uploaded_refs : [],
            output_node_ids: [],
            output_node_titles: {},
        };
    }

    let positive_prompt = '';
    let negative_prompt = '';
    let seed = 0;
    let width = 512;
    let height = 320;
    let cfg = 4.0;
    let sampler = 'hybrid';
    let scheduler = 'beta';
    let snapref_params = null;
    const uploaded_refs = [];
    const active_loras = [];
    const output_node_ids = [];
    const output_node_titles = {};
    let hasSnapRef = false;
    let hasMiniMax = false;

    if (promptObj && typeof promptObj === 'object') {
        for (const [nodeId, node] of Object.entries(promptObj)) {
            if (!node || typeof node !== 'object' || typeof node.class_type !== 'string') continue;
            const ct = node.class_type;
            const inputs = node.inputs && typeof node.inputs === 'object' ? node.inputs : {};
            const title = String(node._meta?.title || ct);
            const titleLower = title.toLowerCase();

            if (ct === 'SaveImage' || ct === 'PreviewImage') {
                output_node_ids.push(String(nodeId));
                output_node_titles[String(nodeId)] = title;
            } else if (ct === 'PrimitiveStringMultiline') {
                if (typeof inputs.value === 'string' && !positive_prompt && !titleLower.includes('negative')) {
                    positive_prompt = inputs.value;
                } else if (typeof inputs.value === 'string' && !negative_prompt && titleLower.includes('negative')) {
                    negative_prompt = inputs.value;
                }
            } else if (ct === 'CLIPTextEncode') {
                if (typeof inputs.text === 'string') {
                    if (titleLower.includes('negative')) {
                        if (!negative_prompt) negative_prompt = inputs.text;
                    } else if (!positive_prompt) {
                        positive_prompt = inputs.text;
                    }
                }
            } else if (ct === 'RandomNoise') {
                if (inputs.noise_seed !== undefined && Number.isFinite(Number(inputs.noise_seed))) {
                    seed = Number(inputs.noise_seed);
                }
            } else if (ct === 'KSampler') {
                if (inputs.seed !== undefined && Number.isFinite(Number(inputs.seed))) {
                    seed = Number(inputs.seed);
                }
                if (inputs.cfg !== undefined && Number.isFinite(Number(inputs.cfg))) {
                    cfg = Number(inputs.cfg);
                }
                if (typeof inputs.sampler_name === 'string') sampler = inputs.sampler_name;
                if (typeof inputs.scheduler === 'string') scheduler = inputs.scheduler;
            } else if (ct === 'KSamplerSelect') {
                if (typeof inputs.sampler_name === 'string') sampler = inputs.sampler_name;
            } else if (ct === 'BasicScheduler') {
                if (typeof inputs.scheduler === 'string') scheduler = inputs.scheduler;
            } else if (ct === 'CFGGuider') {
                if (inputs.cfg !== undefined && Number.isFinite(Number(inputs.cfg))) {
                    cfg = Number(inputs.cfg);
                }
            } else if (ct === 'EmptyLatentImage') {
                if (Number.isFinite(Number(inputs.width))) width = Number(inputs.width);
                if (Number.isFinite(Number(inputs.height))) height = Number(inputs.height);
            } else if (ct === 'ResolutionSelector') {
                const dims = inferDimensionsFromResolutionSelector(inputs);
                if (dims) {
                    width = dims.width;
                    height = dims.height;
                }
            } else if (ct === 'LoadImage') {
                if (typeof inputs.image === 'string' && inputs.image.trim()) {
                    uploaded_refs.push(inputs.image.trim());
                }
            } else if (ct === 'SnapRefSimple') {
                hasSnapRef = true;
                snapref_params = {
                    mode: inputs.mode ?? 'default',
                    fidelity: inputs.fidelity ?? 1.0,
                    two_characters: Boolean(inputs.two_characters),
                };
                if (typeof inputs.image === 'string' && inputs.image.trim()) {
                    uploaded_refs.push(inputs.image.trim());
                }
            } else if (ct === 'Power Lora Loader (rgthree)') {
                for (const [k, v] of Object.entries(inputs)) {
                    if (/^lora_\d+$/i.test(k) && v && typeof v === 'object' && v.on) {
                        active_loras.push({ slot: k, lora: v.lora, strength: v.strength });
                    }
                }
            } else if (ct === 'MiniMaxH3ImageConditioning') {
                hasMiniMax = true;
            }
        }
    }

    const workflow_type = hasSnapRef ? 'snapref' : hasMiniMax ? 'minimax_h3' : 'anima_t2i';

    return {
        workflow_type,
        positive_prompt,
        negative_prompt,
        seed,
        width,
        height,
        cfg,
        sampler,
        scheduler,
        snapref_params,
        active_loras,
        uploaded_refs,
        output_node_ids,
        output_node_titles,
    };
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    if (CONFIG.requireAuth) {
        const id = req.headers['cf-access-client-id'];
        const secret = req.headers['cf-access-client-secret'];
        if (!id || !secret) {
            return sendJson(res, 403, { error: 'Missing CF-Access Service Token headers' });
        }
    }

    try {
        if (req.method === 'GET' && pathname === '/system_stats') {
            return sendJson(res, 200, {
                system: { os: 'mock-node', comfyui_version: '0.0.0-mock', python_version: 'mock' },
                devices: [{ name: 'Mock GPU (0 CU)', type: 'mock', index: 0, vram_total: 0, vram_free: 0 }],
            });
        }

        if (req.method === 'POST' && pathname === '/upload/image') {
            const raw = await readBody(req, 20 * 1024 * 1024);
            const match = raw.toString('latin1').match(/filename="([^"]+)"/);
            const rawName = match ? match[1] : `ref_${Date.now()}.png`;
            const safeName = rawName.replace(/[^a-zA-Z0-9_.-]/g, '_');
            console.log(`[mock] POST /upload/image -> ${safeName} (${raw.length} bytes)`);
            return sendJson(res, 200, { name: safeName, subfolder: '', type: 'input' });
        }

        if (req.method === 'POST' && pathname === '/prompt') {
            const raw = await readBody(req);
            let body;
            try {
                body = JSON.parse(raw.toString('utf8'));
            } catch {
                return sendJson(res, 400, { error: 'Invalid JSON body' });
            }
            const rawPromptStr = JSON.stringify(body.prompt || {});
            if (rawPromptStr.includes('__MOCK_NODE_ERROR__')) {
                console.log('[mock] POST /prompt -> simulated node_errors');
                return sendJson(res, 400, {
                    error: 'Mock node error',
                    node_errors: {
                        '1': { errors: [{ message: 'Simulated node validation failure' }] },
                    },
                });
            }

            advanceQueue();
            const promptId = crypto.randomUUID();
            const meta = extractMetaFromPrompt(body.prompt);
            const willFail = rawPromptStr.includes('__MOCK_ERROR__')
                || body.prompt?._mock_fail === true
                || body._mock_fail === true;

            const id8 = promptId.slice(0, 8);
            const outputEntries = meta.output_node_ids.length > 0
                ? meta.output_node_ids.map((nodeId) => ({
                    nodeId,
                    title: meta.output_node_titles[nodeId] || nodeId,
                    filename: `mock_${id8}_n${nodeId}.png`,
                }))
                : [{
                    nodeId: 'mock_output',
                    title: 'Mock Output',
                    filename: `mock_${id8}.png`,
                }];

            jobCounter += 1;
            const job = {
                number: jobCounter,
                prompt_id: promptId,
                raw_prompt: body.prompt || {},
                output_entries: outputEntries,
                will_fail: willFail,
                state: 'pending',
                created_at: new Date().toISOString(),
                started_at: null,
                ready_at: null,
                ...meta,
            };
            jobs.set(promptId, job);
            jobQueue.push(job);
            for (const entry of outputEntries) {
                fileToJob.set(entry.filename, { job, nodeId: entry.nodeId, title: entry.title });
            }
            advanceQueue();
            console.log(
                `[mock] POST /prompt -> ${promptId} (${job.workflow_type}, state=${job.state}, seed=${job.seed}, outputs=${outputEntries.length}, refs=${job.uploaded_refs.length}, will_fail=${willFail})`,
            );
            return sendJson(res, 200, { prompt_id: promptId, number: job.number, node_errors: {} });
        }

        if (req.method === 'GET' && pathname === '/queue') {
            advanceQueue();
            const queue_running = [];
            const queue_pending = [];
            for (const job of jobQueue) {
                const item = [job.number, job.prompt_id, job.raw_prompt, {}, []];
                if (job.state === 'running') queue_running.push(item);
                else if (job.state === 'pending') queue_pending.push(item);
            }
            return sendJson(res, 200, { queue_running, queue_pending });
        }

        if (req.method === 'GET' && pathname.startsWith('/history/')) {
            advanceQueue();
            const promptId = decodeURIComponent(pathname.slice('/history/'.length));
            const job = jobs.get(promptId);
            if (!job || job.state === 'pending' || job.state === 'running') {
                return sendJson(res, 200, {});
            }
            if (job.state === 'interrupted') {
                return sendJson(res, 200, {
                    [promptId]: {
                        status: {
                            status_str: 'error',
                            completed: false,
                            messages: [['execution_interrupted', { prompt_id: promptId }]],
                        },
                        outputs: {},
                    },
                });
            }
            if (job.state === 'error') {
                return sendJson(res, 200, {
                    [promptId]: {
                        status: {
                            status_str: 'error',
                            completed: false,
                            messages: [['execution_error', { exception_message: 'Simulated execution error' }]],
                        },
                        outputs: {},
                    },
                });
            }
            const outputs = {};
            for (const entry of job.output_entries) {
                outputs[entry.nodeId] = {
                    images: [{ filename: entry.filename, subfolder: '', type: 'output' }],
                };
            }
            return sendJson(res, 200, {
                [promptId]: {
                    status: { status_str: 'success', completed: true },
                    outputs,
                },
            });
        }

        if (req.method === 'GET' && pathname === '/view') {
            const filename = url.searchParams.get('filename') || '';
            const entry = fileToJob.get(filename);
            const job = entry ? entry.job : {
                prompt_id: 'unknown',
                workflow_type: 'anima_t2i',
                seed: 0,
                width: 512,
                height: 320,
                cfg: 4.0,
                sampler: 'hybrid',
                scheduler: 'beta',
                snapref_params: null,
                uploaded_refs: [],
                positive_prompt: 'MISSING JOB METADATA',
                created_at: new Date().toISOString(),
            };
            const png = renderMockPng(job, entry || null);
            res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
            return res.end(png);
        }

        if (req.method === 'POST' && pathname === '/interrupt') {
            await readBody(req);
            const running = advanceQueue();
            if (running) {
                running.state = 'interrupted';
                running.ready_at = Date.now();
                console.log(`[mock] POST /interrupt -> interrupted ${running.prompt_id}`);
                advanceQueue();
            } else {
                console.log('[mock] POST /interrupt -> no running job');
            }
            return sendJson(res, 200, {});
        }

        if (req.method === 'POST' && pathname === '/queue') {
            const raw = await readBody(req);
            let body = {};
            try {
                body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
            } catch {
                return sendJson(res, 400, { error: 'Invalid JSON body' });
            }
            advanceQueue();
            let removed = 0;
            if (body.clear === true) {
                for (let i = jobQueue.length - 1; i >= 0; i--) {
                    if (jobQueue[i].state === 'pending') {
                        const [job] = jobQueue.splice(i, 1);
                        jobs.delete(job.prompt_id);
                        removed += 1;
                    }
                }
            } else if (Array.isArray(body.delete)) {
                const toDelete = new Set(body.delete.map(String));
                for (let i = jobQueue.length - 1; i >= 0; i--) {
                    const job = jobQueue[i];
                    if (job.state === 'pending' && toDelete.has(job.prompt_id)) {
                        jobQueue.splice(i, 1);
                        jobs.delete(job.prompt_id);
                        removed += 1;
                    }
                }
            }
            advanceQueue();
            console.log(`[mock] POST /queue -> removed ${removed} pending job(s)`);
            return sendJson(res, 200, {});
        }

        return sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
        console.error('[mock] Error:', err);
        return sendJson(res, 500, { error: err.message || 'Internal error' });
    }
});

server.listen(CONFIG.port, CONFIG.host, () => {
    console.log(
        `[mock-comfyui] Listening on http://${CONFIG.host}:${CONFIG.port} ` +
        `(delay=${CONFIG.delayMs}ms, requireAuth=${CONFIG.requireAuth})`,
    );
});