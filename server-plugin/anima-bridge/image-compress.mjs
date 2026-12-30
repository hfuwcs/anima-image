import zlib from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_INFLATE_BYTES = 64 * 1024 * 1024; // 64 MB safety cap against PNG bombs
const METADATA_CHUNK_TYPES = new Set(["tEXt", "iTXt", "zTXt"]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildPngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, "ascii");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

export function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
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

/**
 * Pure Node.js lossless PNG optimizer (zero external dependencies).
 * Re-compresses the combined IDAT stream at zlib level 9 and optionally strips text metadata chunks.
 */
export function optimizePngLossless(buf, { stripMetadata = false } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { buffer: buf, changed: false };
  }

  const chunks = [];
  const idatParts = [];
  let offset = 8;

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;
    if (chunkEnd > buf.length) {
      return { buffer: buf, changed: false };
    }
    const data = buf.subarray(dataStart, dataEnd);
    if (type === "IDAT") {
      idatParts.push(data);
      chunks.push({ type, isIdat: true });
    } else if (stripMetadata && METADATA_CHUNK_TYPES.has(type)) {
      // Skip text/metadata chunk when explicitly requested
    } else {
      chunks.push({ type, raw: buf.subarray(offset, chunkEnd) });
    }
    offset = chunkEnd;
    if (type === "IEND") break;
  }

  if (idatParts.length === 0 || offset !== buf.length) {
    return { buffer: buf, changed: false };
  }

  const combinedIdat =
    idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
  let inflated;
  try {
    inflated = zlib.inflateSync(combinedIdat, {
      maxOutputLength: MAX_INFLATE_BYTES,
    });
  } catch {
    return { buffer: buf, changed: false };
  }

  const defDefault = zlib.deflateSync(inflated, {
    level: 9,
    memLevel: 9,
    strategy: zlib.constants.Z_DEFAULT_STRATEGY,
  });
  const defFiltered = zlib.deflateSync(inflated, {
    level: 9,
    memLevel: 9,
    strategy: zlib.constants.Z_FILTERED,
  });
  const bestIdat =
    defFiltered.length < defDefault.length ? defFiltered : defDefault;

  // Rebuild PNG with a single optimized IDAT chunk
  const outParts = [PNG_SIGNATURE];
  let wroteIdat = false;
  for (const ch of chunks) {
    if (ch.isIdat) {
      if (!wroteIdat) {
        outParts.push(buildPngChunk("IDAT", bestIdat));
        wroteIdat = true;
      }
    } else {
      outParts.push(ch.raw);
    }
  }

  const rebuilt = Buffer.concat(outParts);
  if (rebuilt.length < buf.length) {
    return { buffer: rebuilt, changed: true };
  }
  return { buffer: buf, changed: false };
}

let cachedBackends = null;

async function detectOptionalBackends() {
  if (cachedBackends) return cachedBackends;
  let sharpMod = null;
  let jimpMod = null;
  try {
    const m = await import("sharp");
    sharpMod = m.default || m;
    if (typeof sharpMod !== "function") sharpMod = null;
  } catch {
    sharpMod = null;
  }
  if (!sharpMod) {
    try {
      const m = await import("jimp");
      jimpMod = m.Jimp || m.default || m;
      if (typeof jimpMod?.read !== "function") jimpMod = null;
    } catch {
      jimpMod = null;
    }
  }
  cachedBackends = { sharp: sharpMod, jimp: jimpMod };
  return cachedBackends;
}

export async function getCompressionBackendName() {
  const { sharp, jimp } = await detectOptionalBackends();
  if (sharp) return "sharp";
  if (jimp) return "jimp";
  return "zlib-png";
}

function clampQuality(raw, fallback = 85) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(10, n));
}

function normalizeFormat(raw) {
  const f = String(raw || "auto").trim().toLowerCase();
  if (f === "webp" || f === "jpeg" || f === "jpg" || f === "png" || f === "auto") {
    return f === "jpg" ? "jpeg" : f;
  }
  return "auto";
}

/**
 * Automatically compresses a generated image buffer before saving to disk.
 * Never throws: if compression fails or yields a larger file, returns the original buffer.
 *
 * Backend preference:
 *   1. `sharp` (if installed in host node_modules) -> WebP/JPEG/PNG
 *   2. `jimp`  (if installed in host node_modules) -> JPEG (when requested) / PNG
 *   3. Built-in `node:zlib` lossless PNG optimizer (zero external dependencies)
 */
export async function compressImageBuffer(inputBuffer, options = {}) {
  const original = Buffer.isBuffer(inputBuffer)
    ? inputBuffer
    : Buffer.from(inputBuffer || []);
  const detected = detectImageFormat(original) || { ext: "png", mime: "image/png" };

  if (options.enabled === false || original.length === 0) {
    return {
      buffer: original,
      ext: detected.ext,
      mime: detected.mime,
      original_size: original.length,
      final_size: original.length,
      compressed: false,
      method: "disabled",
    };
  }

  const format = normalizeFormat(options.format);
  const quality = clampQuality(options.quality, 85);
  const stripMetadata = Boolean(options.stripMetadata);
  const { sharp, jimp } = await detectOptionalBackends();

  // 1. sharp (if installed in host node_modules)
  // Priority: when input is PNG and stripMetadata=false, preserve PNG metadata by keeping PNG format in "auto" mode.
  if (sharp) {
    try {
      const targetFmt =
        format === "auto"
          ? detected.ext === "png" && !stripMetadata
            ? "png"
            : "webp"
          : format;
      let pipeline = sharp(original);
      if (!stripMetadata) {
        pipeline = pipeline.withMetadata();
      }
      let out;
      let ext = targetFmt;
      let mime = `image/${targetFmt}`;
      if (targetFmt === "webp") {
        out = await pipeline.webp({ quality, effort: 4 }).toBuffer();
        ext = "webp";
        mime = "image/webp";
      } else if (targetFmt === "jpeg") {
        out = await pipeline
          .jpeg({ quality, mozjpeg: true })
          .toBuffer();
        ext = "jpg";
        mime = "image/jpeg";
      } else {
        out = await pipeline
          .png({ compressionLevel: 9, adaptiveFiltering: true })
          .toBuffer();
        ext = "png";
        mime = "image/png";
      }
      if (out.length > 0 && out.length < original.length) {
        return {
          buffer: out,
          ext,
          mime,
          original_size: original.length,
          final_size: out.length,
          compressed: true,
          method: `sharp-${ext}`,
        };
      }
    } catch {
      // Fall through cleanly to next backend
    }
  }

  // 2. jimp fallback (when user explicitly requests JPEG and sharp isn't installed)
  if (jimp && format === "jpeg" && detected.ext !== "jpg") {
    try {
      const img = await jimp.read(original);
      const out = await img.getBuffer("image/jpeg", { quality });
      if (out && out.length > 0 && out.length < original.length) {
        return {
          buffer: out,
          ext: "jpg",
          mime: "image/jpeg",
          original_size: original.length,
          final_size: out.length,
          compressed: true,
          method: "jimp-jpg",
        };
      }
    } catch {
      // Fall through cleanly to pure-Node PNG optimizer
    }
  }

  // 3. Built-in zero-dependency lossless PNG optimizer
  if (detected.ext === "png") {
    try {
      const res = optimizePngLossless(original, { stripMetadata });
      if (res.changed && res.buffer.length < original.length) {
        return {
          buffer: res.buffer,
          ext: "png",
          mime: "image/png",
          original_size: original.length,
          final_size: res.buffer.length,
          compressed: true,
          method: "zlib-png",
        };
      }
    } catch {
      // Keep original buffer
    }
  }

  return {
    buffer: original,
    ext: detected.ext,
    mime: detected.mime,
    original_size: original.length,
    final_size: original.length,
    compressed: false,
    method: "none",
  };
}
