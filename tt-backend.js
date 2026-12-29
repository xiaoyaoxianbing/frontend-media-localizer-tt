/**
 * TauriTavern native backend for 前端卡资源本地化.
 *
 * SillyTavern (ST) runs a Node.js server with `plugins/` support, so this extension delegates
 * downloading / file serving / index management to `server-plugin/index.mjs`. TauriTavern (TT)
 * has no `plugins/` loader: its backend is Rust and only exposes Tauri commands plus a fixed set
 * of ST-compatible HTTP routes that are intercepted inside the WebView.
 *
 * This module implements the same business contract as `server-plugin/index.mjs` using only
 * capabilities TT does expose to third-party extensions:
 *
 * - remote bytes:  `fetch('/proxy/<encoded-url>')` (the ST-compatible CORS proxy route, which runs
 *                  in Rust). The first request to a new origin triggers TT's one-time source
 *                  approval dialog, and the grant is persisted by TT.
 * - local storage: `POST /api/files/upload` / `/api/files/delete` / `/api/files/verify`, which map
 *                  to TT's `upload_user_file` / `delete_user_file` / `verify_user_files`.
 *                  Stored files are served natively by TT's Host Resource Service at
 *                  `/user/files/<name>`, including HTTP Range support for audio and video.
 * - index:         `window.__TAURITAVERN__.api.extension.store` (per-card JSON manifest),
 *                  which lives in the data root and travels with backups.
 *
 * The public surface mirrors the server plugin's routes so `index.js` can dispatch the same
 * `/api/plugins/frontend-media-localizer/...` calls to either backend.
 */

export const TT_BACKEND_VERSION = '2.0.0';

const API_BASE = '/api/plugins/frontend-media-localizer';
const USER_FILES_ROUTE = '/user/files/';
const LOCAL_FILE_PREFIX = 'fml_';
const STORE_NAMESPACE = 'frontend-media-localizer';
const STORE_MANIFEST_KEY = 'manifest';
const CARD_TABLE_PATTERN = /^card-[a-f0-9]{16}$/;

const MEDIA_TYPES = ['image', 'audio', 'video'];
const SUPPORTED_TYPES = new Set(MEDIA_TYPES);
const SAFE_ID = /^[a-f0-9]{64}$/;

/** 单资源上限：字节要经 base64 走一次 IPC 才能落盘，过大的文件在移动端会拖垮 WebView 内存。 */
const MAX_RESOURCE_BYTES = 32 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_REMOTE_REQUEST_INTERVAL_MS = 1000;
const MIN_REMOTE_REQUEST_INTERVAL_MS = 100;
const MAX_REMOTE_REQUEST_INTERVAL_MS = 60 * 60 * 1000;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico', 'apng', 'jxl']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba', 'mid', 'midi']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi', 'ogv', 'mpd']);

const MIME_BY_EXTENSION = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon', apng: 'image/apng',
    jxl: 'image/jxl',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4',
    aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/opus', weba: 'audio/webm', mid: 'audio/midi',
    midi: 'audio/midi',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
    m4v: 'video/x-m4v', avi: 'video/x-msvideo', ogv: 'video/ogg', mpd: 'application/dash+xml',
};

const EXTENSION_BY_MIME = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/x-icon': 'ico',
    'image/vnd.microsoft.icon': 'ico', 'image/apng': 'apng', 'image/jxl': 'jxl',
    'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
    'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/flac': 'flac',
    'audio/x-flac': 'flac', 'audio/opus': 'opus', 'audio/webm': 'weba', 'audio/midi': 'mid',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
    'video/x-m4v': 'm4v', 'video/x-msvideo': 'avi', 'video/ogg': 'ogv',
};

const TYPE_BY_EXTENSION = new Map([
    ...[...IMAGE_EXTENSIONS].map(extension => [extension, 'image']),
    ...[...AUDIO_EXTENSIONS].map(extension => [extension, 'audio']),
    ...[...VIDEO_EXTENSIONS].map(extension => [extension, 'video']),
]);

/** 与 server-plugin 相同的单资源串行 + 按站点最小间隔。 */
const remoteRequestSchedules = new Map();
let remoteRequestGate = Promise.resolve();

export function hasTauriTavernHost() {
    try {
        return Boolean(globalThis.__TAURITAVERN__) && typeof globalThis.__TAURITAVERN__ === 'object';
    } catch {
        return false;
    }
}

function hostAbi() {
    return globalThis.__TAURITAVERN__;
}

async function waitForHostReady() {
    const abi = hostAbi();
    if (!abi) throw new Error('TauriTavern host ABI is unavailable');
    if (abi.ready) await abi.ready;
    return abi;
}

function requireStore(abi) {
    const store = abi?.api?.extension?.store;
    if (!store) {
        throw new Error('TauriTavern 扩展存储不可用：请升级到提供 api.extension.store 的版本');
    }
    return store;
}

/* ------------------------------------------------------------------ *
 * 纯工具
 * ------------------------------------------------------------------ */

function sha256Hex(text) {
    const bytes = new TextEncoder().encode(String(text));
    // 纯 JS SHA-256：WebView 的自定义 scheme 未必是安全上下文，crypto.subtle 可能不存在。
    const K = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const rotr = (value, bits) => (value >>> bits) | (value << (32 - bits));
    const length = bytes.length;
    const paddedLength = (((length + 8) >> 6) + 1) << 6;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[length] = 0x80;
    const bitLength = length * 8;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
    view.setUint32(paddedLength - 4, bitLength >>> 0);
    const words = new Uint32Array(64);
    for (let offset = 0; offset < paddedLength; offset += 64) {
        for (let index = 0; index < 16; index++) words[index] = view.getUint32(offset + index * 4);
        for (let index = 16; index < 64; index++) {
            const s0 = rotr(words[index - 15], 7) ^ rotr(words[index - 15], 18) ^ (words[index - 15] >>> 3);
            const s1 = rotr(words[index - 2], 17) ^ rotr(words[index - 2], 19) ^ (words[index - 2] >>> 10);
            words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, h] = H;
        for (let index = 0; index < 64; index++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + K[index] + words[index]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
        H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map(value => value.toString(16).padStart(8, '0')).join('');
}

function base64UrlEncode(text) {
    const bytes = new TextEncoder().encode(String(text));
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function normalizeMime(value) {
    return String(value ?? '').split(';', 1)[0].trim().toLowerCase();
}

function typeFromMime(contentType) {
    const major = normalizeMime(contentType).split('/', 1)[0];
    return SUPPORTED_TYPES.has(major) ? major : null;
}

function isGenericBinaryMime(contentType) {
    const normalized = normalizeMime(contentType);
    return !normalized || normalized === 'application/octet-stream' || normalized === 'binary/octet-stream';
}

function extensionFromUrl(value) {
    try {
        const extension = new URL(value).pathname.split('.').pop()?.toLowerCase() || '';
        return /^[a-z0-9]{1,10}$/.test(extension) && TYPE_BY_EXTENSION.has(extension) ? extension : '';
    } catch {
        return '';
    }
}

function typeFromUrl(value) {
    const extension = extensionFromUrl(value);
    return extension ? TYPE_BY_EXTENSION.get(extension) : null;
}

function extensionFor(url, contentType, type) {
    const fromMime = EXTENSION_BY_MIME[normalizeMime(contentType)];
    if (fromMime) return fromMime;
    const fromUrl = extensionFromUrl(url);
    if (fromUrl) return fromUrl;
    // Host Resource Service 按扩展名给 Content-Type；未知扩展不要用 .img（部分 MIME 库会当成磁盘镜像）。
    return type === 'image' ? 'png' : type === 'audio' ? 'mp3' : 'mp4';
}

function mimeForExtension(extension) {
    return MIME_BY_EXTENSION[String(extension || '').toLowerCase()] || 'application/octet-stream';
}

function parseHttpUrl(value) {
    const url = new URL(String(value ?? '').trim());
    if (!/^https?:$/.test(url.protocol)) throw new Error('仅支持 http/https 资源');
    if (url.username || url.password) throw new Error('资源地址不能包含账号密码');
    url.hash = '';
    return url;
}

function safeCardName(value) {
    const cleaned = String(value ?? '').trim()
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
        .replace(/[. ]+$/g, '')
        .slice(0, 120);
    return cleaned || 'Unnamed Character';
}

function cardTable(card) {
    return `card-${sha256Hex(safeCardName(card)).slice(0, 16)}`;
}

function resourceId(url) {
    return sha256Hex(url);
}

function fileNameFor(card, source, extension) {
    const cardKey = sha256Hex(safeCardName(card)).slice(0, 8);
    const sourceKey = resourceId(source).slice(0, 32);
    return `${LOCAL_FILE_PREFIX}${cardKey}_${sourceKey}.${extension}`;
}

function localRouteFor(filename, source) {
    return `${USER_FILES_ROUTE}${filename}?source=${base64UrlEncode(source)}`;
}

function userFileUrl(filename) {
    return `${USER_FILES_ROUTE}${filename}`;
}

function emptyManifest(card) {
    return { version: 1, card: safeCardName(card), updatedAt: new Date().toISOString(), resources: {} };
}

function clampInterval(value, fallback = DEFAULT_REMOTE_REQUEST_INTERVAL_MS) {
    const parsed = Number(value);
    return Number.isFinite(parsed)
        ? Math.min(MAX_REMOTE_REQUEST_INTERVAL_MS, Math.max(MIN_REMOTE_REQUEST_INTERVAL_MS, Math.round(parsed)))
        : fallback;
}

function normalizeRatePolicy(value) {
    const rules = [];
    const seen = new Set();
    for (const item of Array.isArray(value?.rules) ? value.rules.slice(0, 100) : []) {
        const domain = String(item?.domain ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
        if (!domain || seen.has(domain) || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)) continue;
        seen.add(domain);
        rules.push({ domain, intervalMs: clampInterval(item?.intervalMs) });
    }
    rules.sort((left, right) => right.domain.length - left.domain.length);
    return { defaultIntervalMs: clampInterval(value?.defaultIntervalMs), rules };
}

function rateLimitForUrl(url, policy) {
    const hostname = new URL(url).hostname.toLowerCase();
    const rule = policy.rules.find(item => hostname === item.domain || hostname.endsWith(`.${item.domain}`));
    return { key: rule?.domain || hostname, intervalMs: rule?.intervalMs ?? policy.defaultIntervalMs };
}

async function waitForRemoteRequestSlot(url, policy) {
    const { key, intervalMs } = rateLimitForUrl(url, policy);
    const schedule = remoteRequestSchedules.get(key) ?? { lastStartedAt: 0 };
    const turn = remoteRequestGate.then(async () => {
        const delay = Math.max(0, schedule.lastStartedAt + intervalMs - Date.now());
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        schedule.lastStartedAt = Date.now();
    });
    remoteRequestGate = turn.catch(() => {});
    remoteRequestSchedules.set(key, schedule);
    await turn;
}

/** 单资源串行：与 ST 服务端插件一致，避免把图床打爆。 */
async function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await worker(items[index], index);
        }
    }));
    return results;
}

function messageOf(error) {
    return String(error?.message ?? error ?? '未知错误');
}

/**
 * 旧版 WebView 可能没有 AbortSignal.timeout（Chrome < 103）；用 AbortController 兜底。
 * TT 面向的 Android 老设备并不保证该方法存在。
 */
function timeoutSignal(ms) {
    try {
        if (typeof AbortSignal?.timeout === 'function') return AbortSignal.timeout(ms);
    } catch { /* fall through */ }
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            try {
                controller.abort(new DOMException('TimeoutError', 'TimeoutError'));
            } catch {
                controller.abort();
            }
        }, ms);
        controller.signal.addEventListener?.('abort', () => clearTimeout(timer), { once: true });
        return controller.signal;
    } catch {
        return undefined;
    }
}

/** TT 的错误文案往往只说“失败”，这里把两条常见原因翻译成用户能看懂的话。 */
function friendlyError(message) {
    const text = String(message ?? '').trim();
    if (/cancel|取消/i.test(text)) return `来源授权已取消：TauriTavern 需要你首次允许该网站`;
    if (/redirect|same origin|同源/i.test(text)) return `图床跳转到其他域名，被 TauriTavern 代理拒绝（只跟随同源重定向）`;
    if (/timed? ?out|超时|aborted/i.test(text)) return `请求超时：可能是网络或图床响应太慢`;
    return text || '未知错误';
}

/** TT 的部分路由用 text/plain 报错，先读文本再尽量解析 JSON，避免丢掉真实原因。 */
async function readErrorBody(response) {
    const text = await response.text().catch(() => '');
    if (!text) return '';
    try {
        const parsed = JSON.parse(text);
        return String(parsed?.error ?? parsed?.message ?? text);
    } catch {
        return text.slice(0, 300);
    }
}

/** `HEAD`/`204` 响应没有正文；取消可选正文时不要假设 body 一定存在。 */
async function cancelBody(response) {
    try {
        await response?.body?.cancel();
    } catch { /* 已经结束或不可取消 */ }
}

/* ------------------------------------------------------------------ *
 * base64 编解码（分块，避免大文件出现多份完整拷贝）
 * ------------------------------------------------------------------ */

function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
}

function concatBytes(left, right) {
    if (!left.length) return right;
    if (!right.length) return left;
    const merged = new Uint8Array(left.length + right.length);
    merged.set(left);
    merged.set(right, left.length);
    return merged;
}

/** 按 3 字节对齐累积，跨分块编码后直接拼接；尾部按 1/2 字节补齐填充。 */
function encodeChunksToBase64(chunks) {
    const parts = [];
    let pending = new Uint8Array(0);
    for (const chunk of chunks) {
        const merged = pending.length ? concatBytes(pending, chunk) : chunk;
        const usable = merged.length - (merged.length % 3);
        if (usable > 0) parts.push(bytesToBase64(merged.subarray(0, usable)));
        pending = merged.subarray(usable);
    }
    if (pending.length) {
        // 尾部补齐到 3 字节后完整编码（保留 '=' 填充），否则 Rust 端的标准 base64 解码会拒绝。
        const padded = new Uint8Array(3);
        padded.set(pending);
        const encoded = bytesToBase64(padded);
        parts.push(pending.length === 1 ? `${encoded.slice(0, 2)}==` : `${encoded.slice(0, 3)}=`);
    }
    return parts.join('');
}

/** 边读边编码：不在内存里保留原始字节，峰值只剩 base64 文本与单个分块。 */
async function encodeReaderToBase64(reader, maxBytes, emptyMessage = '下载到的资源为空') {
    const parts = [];
    let pending = new Uint8Array(0);
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            size += value.byteLength;
            if (size > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new Error(`资源超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限，TauriTavern 版不下载超大媒体`);
            }
            const merged = pending.length ? concatBytes(pending, value) : value;
            const usable = merged.length - (merged.length % 3);
            if (usable > 0) parts.push(bytesToBase64(merged.subarray(0, usable)));
            pending = merged.subarray(usable);
        }
    } finally {
        try { reader.releaseLock(); } catch { /* 已在 cancel 中释放 */ }
    }
    if (size <= 0) throw new Error(emptyMessage);
    if (pending.length) {
        const padded = new Uint8Array(3);
        padded.set(pending);
        const encoded = bytesToBase64(padded);
        parts.push(pending.length === 1 ? `${encoded.slice(0, 2)}==` : `${encoded.slice(0, 3)}=`);
    }
    return { base64: parts.join(''), size };
}

async function readResponseAsBase64(response, maxBytes) {
    if (!response.body) throw new Error('响应没有正文');
    return encodeReaderToBase64(response.body.getReader(), maxBytes);
}

async function blobToBase64(blob) {
    if (!blob?.size) throw new Error('资源内容为空');
    if (blob.size > MAX_RESOURCE_BYTES) {
        throw new Error(`资源超过 ${Math.round(MAX_RESOURCE_BYTES / 1024 / 1024)} MB 上限，TauriTavern 版不下载超大媒体`);
    }
    return encodeReaderToBase64(blob.stream().getReader(), MAX_RESOURCE_BYTES, '资源内容为空');
}

/* ------------------------------------------------------------------ *
 * 后端
 * ------------------------------------------------------------------ */

/** 仅供单元测试使用的内部实现。 */
export const __testing = {
    sha256Hex,
    encodeChunksToBase64,
    bytesToBase64,
    normalizeRatePolicy,
    rateLimitForUrl,
    safeCardName,
    cardTable,
    fileNameFor,
    extensionFor,
    typeFromUrl,
    typeFromMime,
    parseHttpUrl,
    localRouteFor,
    base64UrlEncode,
    MAX_RESOURCE_BYTES,
    TT_BACKEND_VERSION,
};

export function createTauriTavernBackend() {
    if (!hasTauriTavernHost()) throw new Error('不在 TauriTavern 环境中');

    let storeRef = null;

    async function store() {
        if (!storeRef) storeRef = requireStore(await waitForHostReady());
        return storeRef;
    }

    /* ---- ST 兼容路由：文件读写 ---- */

    async function verifyUserFiles(filenames) {
        const unique = [...new Set(filenames.filter(Boolean))];
        if (!unique.length) return new Map();
        const response = await fetch('/api/files/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ urls: unique.map(userFileUrl) }),
        });
        if (!response.ok) throw new Error((await readErrorBody(response)) || `校验本地文件失败（HTTP ${response.status}）`);
        const body = await response.json().catch(() => ({}));
        const map = new Map();
        for (const [url, exists] of Object.entries(body && typeof body === 'object' ? body : {})) {
            map.set(String(url).replace(`${USER_FILES_ROUTE}`, ''), Boolean(exists));
        }
        return map;
    }

    async function uploadUserFile(filename, base64) {
        // 走 ST 兼容路由（TT 内部即 upload_user_file），避免依赖具体命令名。
        const response = await fetch('/api/files/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: filename, data: base64 }),
        });
        if (!response.ok) throw new Error((await readErrorBody(response)) || `保存本地文件失败（HTTP ${response.status}）`);
        const body = await response.json().catch(() => ({}));
        if (body?.error) throw new Error(String(body.error));
        return String(body?.path || userFileUrl(filename));
    }

    async function deleteUserFile(filename) {
        if (!filename) return;
        const response = await fetch('/api/files/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: userFileUrl(filename) }),
        });
        if (response.ok) return;
        if (response.status === 404) return; // 已不存在时删除是幂等的
        throw new Error((await readErrorBody(response)) || `删除本地文件失败（HTTP ${response.status}）`);
    }

    /* ---- manifest ---- */

    async function readManifest(card) {
        const api = await store();
        const table = cardTable(card);
        const result = await api.tryGetJson({ namespace: STORE_NAMESPACE, table, key: STORE_MANIFEST_KEY });
        if (!result?.found) return emptyManifest(card);
        const value = result.value;
        if (!value || typeof value !== 'object' || typeof value.resources !== 'object' || !value.resources) {
            return emptyManifest(card);
        }
        return { ...emptyManifest(card), ...value, resources: value.resources };
    }

    async function writeManifest(card, manifest) {
        const api = await store();
        const table = cardTable(card);
        const value = {
            version: 1,
            card: safeCardName(card),
            updatedAt: new Date().toISOString(),
            resources: manifest.resources ?? {},
        };
        await api.setJson({ namespace: STORE_NAMESPACE, table, key: STORE_MANIFEST_KEY, value });
    }

    function publicRecord(card, record) {
        if (!record) return null;
        const exists = record.exists !== false && Boolean(record.filename);
        return {
            ...record,
            card: safeCardName(card),
            localUrl: exists ? localRouteFor(record.filename, record.source) : null,
            exists,
        };
    }

    /* ---- 网络 ---- */

    function proxyPath(url) {
        return `/proxy/${encodeURIComponent(url)}`;
    }

    async function fetchThroughProxy(url, init, policy, timeoutMs) {
        await waitForRemoteRequestSlot(url, policy);
        return fetch(proxyPath(url), {
            ...init,
            cache: 'no-store',
            signal: timeoutSignal(timeoutMs),
        });
    }

    function reportedSize(response) {
        const length = Number(response.headers.get('content-length'));
        if (Number.isFinite(length) && length >= 0) return length;
        const range = response.headers.get('content-range')?.match(/\/(\d+)$/);
        return range ? Number(range[1]) : null;
    }

    async function probeOne(item, policy) {
        const url = String(item?.url ?? '');
        const result = { url, id: resourceId(url), type: typeFromUrl(url) ?? item?.hint ?? null, size: null, contentType: null, error: null };
        try {
            const parsed = parseHttpUrl(url);
            let response = await fetchThroughProxy(parsed.href, { method: 'HEAD' }, policy, PROBE_TIMEOUT_MS);
            result.contentType = normalizeMime(response.headers.get('content-type')) || null;
            result.type = typeFromMime(result.contentType) ?? result.type;
            result.size = reportedSize(response);
            await cancelBody(response);
            if (!response.ok || result.size === null || !result.type) {
                response = await fetchThroughProxy(parsed.href, { method: 'GET', headers: { Range: 'bytes=0-0' } }, policy, PROBE_TIMEOUT_MS);
                result.contentType = normalizeMime(response.headers.get('content-type')) || result.contentType;
                result.type = typeFromMime(result.contentType) ?? result.type;
                result.size = reportedSize(response) ?? result.size;
                await cancelBody(response);
                if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`);
            }
            if (result.contentType && !typeFromMime(result.contentType) && !isGenericBinaryMime(result.contentType)) {
                result.error = `Unsupported content type: ${result.contentType}`;
            }
            if (!SUPPORTED_TYPES.has(result.type)) result.error = 'Not an image, audio, or video resource.';
        } catch (error) {
            result.error = friendlyError(messageOf(error));
        }
        return result;
    }

    async function downloadOne(card, item, manifest, policy) {
        const url = String(item?.url ?? '');
        const parsed = parseHttpUrl(url);
        const id = resourceId(url);
        const existing = manifest.resources[id];
        if (existing?.filename) {
            const verified = await verifyUserFiles([existing.filename]);
            if (verified.get(existing.filename)) return { ...existing, id, status: 'downloaded', exists: true, skipped: true };
        }

        const response = await fetchThroughProxy(parsed.href, { method: 'GET' }, policy, DOWNLOAD_TIMEOUT_MS);
        if (!response.ok || !response.body) {
            await cancelBody(response);
            throw new Error(`HTTP ${response.status}`);
        }
        const contentType = normalizeMime(response.headers.get('content-type'));
        if (contentType && !typeFromMime(contentType) && !isGenericBinaryMime(contentType)) {
            await cancelBody(response);
            throw new Error(`Unsupported content type: ${contentType}`);
        }
        const type = typeFromMime(contentType) ?? typeFromUrl(parsed.href) ?? typeFromUrl(url) ?? item?.type;
        if (!SUPPORTED_TYPES.has(type)) {
            await cancelBody(response);
            throw new Error(`Unsupported content type: ${contentType || 'unknown'}`);
        }
        const declared = reportedSize(response);
        if (declared !== null && declared > MAX_RESOURCE_BYTES) {
            await cancelBody(response);
            throw new Error(`资源超过 ${Math.round(MAX_RESOURCE_BYTES / 1024 / 1024)} MB 上限，TauriTavern 版不下载超大媒体`);
        }

        const { base64, size } = await readResponseAsBase64(response, MAX_RESOURCE_BYTES);
        const extension = extensionFor(url, contentType, type);
        const filename = fileNameFor(card, url, extension);
        await uploadUserFile(filename, base64);

        const record = {
            id,
            source: url,
            type,
            contentType: contentType || mimeForExtension(extension),
            size,
            filename,
            downloadedAt: new Date().toISOString(),
            status: 'downloaded',
        };
        manifest.resources[id] = record;
        return record;
    }

    /* ---- 路由实现 ---- */

    let storeProbeCache = { at: 0, ok: false, error: null };

    /** 每 5 秒被轮询一次，用 60 秒缓存确认扩展存储真的可用，避免 UI 假“已就绪”。 */
    async function probeStoreHealth() {
        const now = Date.now();
        if (now - storeProbeCache.at < 60_000) return storeProbeCache;
        try {
            const api = await store();
            await api.listTables({ namespace: STORE_NAMESPACE });
            storeProbeCache = { at: now, ok: true, error: null };
        } catch (error) {
            storeProbeCache = { at: now, ok: false, error: friendlyError(messageOf(error)) };
        }
        return storeProbeCache;
    }

    async function status() {
        const health = await probeStoreHealth();
        return {
            enabled: true,
            writable: health.ok,
            version: TT_BACKEND_VERSION,
            root: 'user/files',
            backend: 'tauritavern',
            error: health.error ?? undefined,
        };
    }

    async function probe(payload) {
        const resources = Array.isArray(payload?.resources) ? payload.resources.slice(0, 500) : [];
        const policy = normalizeRatePolicy(payload?.ratePolicy);
        return { resources: await mapLimit(resources, 1, item => probeOne(item, policy)) };
    }

    async function download(payload) {
        const card = safeCardName(payload?.card);
        const resources = Array.isArray(payload?.resources) ? payload.resources.slice(0, 12) : [];
        const policy = normalizeRatePolicy(payload?.ratePolicy);
        const manifest = await readManifest(card);
        const results = await mapLimit(resources, 1, async item => {
            try {
                const record = await downloadOne(card, item, manifest, policy);
                return { ok: true, resource: publicRecord(card, record) };
            } catch (error) {
                return { ok: false, url: String(item?.url ?? ''), error: friendlyError(messageOf(error)) };
            }
        });
        await writeManifest(card, manifest);
        return { card, results };
    }

    async function importBlob(formData) {
        if (!(formData instanceof FormData)) throw new Error('导入数据格式不正确');
        const file = formData.get('file');
        if (!(file instanceof Blob) || !file.size) throw new Error('导入的资源为空');
        const card = safeCardName(formData.get('card'));
        const rawSource = formData.get('source');
        if (typeof rawSource !== 'string' || !rawSource.trim()) throw new Error('导入的资源缺少原始地址');
        const source = parseHttpUrl(rawSource).href;
        const type = String(formData.get('type') ?? '');
        if (!SUPPORTED_TYPES.has(type)) throw new Error('Unsupported media type.');
        const contentType = normalizeMime(formData.get('contentType') || file.type);
        if (contentType && !typeFromMime(contentType) && !isGenericBinaryMime(contentType)) {
            throw new Error(`Unsupported content type: ${contentType}`);
        }
        const declaredType = typeFromMime(contentType) ?? typeFromUrl(source);
        if (declaredType && declaredType !== type) throw new Error('导入的资源类型与声明的类型不一致');

        const extension = extensionFor(source, contentType, type);
        const filename = fileNameFor(card, source, extension);
        const { base64, size } = await blobToBase64(file);
        const path = await uploadUserFile(filename, base64);

        const id = resourceId(source);
        const manifest = await readManifest(card);
        const record = {
            id,
            source,
            type,
            contentType: contentType || mimeForExtension(extension),
            size,
            filename,
            downloadedAt: new Date().toISOString(),
            status: 'downloaded',
            importedBy: 'tt-browser-blob',
        };
        manifest.resources[id] = record;
        await writeManifest(card, manifest);
        return { ok: true, card, resource: publicRecord(card, record), path };
    }

    async function library(cardName) {
        const card = safeCardName(cardName);
        const manifest = await readManifest(card);
        const records = Object.values(manifest.resources);
        let repaired = 0;
        if (records.length) {
            const verified = await verifyUserFiles(records.map(record => record.filename));
            for (const record of records) {
                const exists = Boolean(record.filename && verified.get(record.filename));
                record.exists = exists;
                if (exists) {
                    record.status = 'downloaded';
                } else if (record.filename) {
                    record.status = 'online';
                    record.missingDetectedAt = new Date().toISOString();
                    repaired++;
                }
            }
            if (repaired > 0) await writeManifest(card, manifest);
        }
        return { card, root: 'user/files', repaired, resources: records.map(record => publicRecord(card, record)) };
    }

    async function cards() {
        const api = await store();
        const tables = (await api.listTables({ namespace: STORE_NAMESPACE }))
            .filter(table => CARD_TABLE_PATTERN.test(String(table)));
        if (!tables.length) return { cards: [] };
        const manifests = await Promise.all(tables.map(async table => {
            const result = await api.tryGetJson({ namespace: STORE_NAMESPACE, table, key: STORE_MANIFEST_KEY });
            return result?.found && result.value && typeof result.value.resources === 'object' ? result.value : null;
        }));
        const allRecords = manifests.filter(Boolean).flatMap(manifest => Object.values(manifest.resources));
        const verified = await verifyUserFiles(allRecords.map(record => record.filename));
        const output = [];
        for (const manifest of manifests) {
            if (!manifest) continue;
            const counts = { image: 0, audio: 0, video: 0 };
            let size = 0;
            for (const record of Object.values(manifest.resources)) {
                if (!record?.filename || !SUPPORTED_TYPES.has(record.type)) continue;
                if (!verified.get(record.filename)) continue;
                counts[record.type]++;
                size += Number(record.size) || 0;
            }
            const count = counts.image + counts.audio + counts.video;
            if (count > 0) {
                output.push({ card: safeCardName(manifest.card), count, size, counts });
            }
        }
        output.sort((left, right) => left.card.localeCompare(right.card));
        return { cards: output };
    }

    async function removeResources(payload) {
        const card = safeCardName(payload?.card);
        const ids = Array.isArray(payload?.ids) ? payload.ids.filter(id => SAFE_ID.test(String(id))) : [];
        const manifest = await readManifest(card);
        let deleted = 0;
        for (const id of ids) {
            const record = manifest.resources[id];
            if (!record?.filename) continue;
            await deleteUserFile(record.filename);
            record.filename = null;
            record.status = 'online';
            record.deletedAt = new Date().toISOString();
            deleted++;
        }
        await writeManifest(card, manifest);
        return { ok: true, deleted };
    }

    async function deleteCard(payload) {
        const card = safeCardName(payload?.card);
        const manifest = await readManifest(card);
        for (const record of Object.values(manifest.resources)) {
            if (!record?.filename) continue;
            await deleteUserFile(record.filename).catch(() => {});
            record.filename = null;
            record.status = 'online';
            record.deletedAt = new Date().toISOString();
        }
        const api = await store();
        // 表不存在时 Rust 端返回 NotFound；删除幂等，忽略即可。
        await api.deleteTable({ namespace: STORE_NAMESPACE, table: cardTable(card) }).catch(() => {});
        return { ok: true };
    }

    function openFolder() {
        throw new Error('TauriTavern 没有打开系统文件夹的入口；资源保存在应用数据目录的 user/files/ 下，可在“管理所有卡资源”里查看或导出');
    }

    function registerLocal() {
        throw new Error('TauriTavern 版不支持“写入已授权目录”，请使用第 1/2 步或直接扫描下载');
    }

    /** 与 server-plugin 的路由表一致：按路径分派。 */
    async function request(pathname, options = {}) {
        const url = new URL(pathname, location.origin);
        const path = url.pathname.startsWith(API_BASE) ? url.pathname.slice(API_BASE.length) : url.pathname;
        const method = String(options.method || 'GET').toUpperCase();
        const body = options.body;
        const json = () => {
            if (typeof body === 'string' && body.trim()) {
                try { return JSON.parse(body); } catch { throw new Error('请求体不是合法 JSON'); }
            }
            return {};
        };

        if (method === 'GET' && path === '/status') return status();
        if (method === 'GET' && path === '/library') return library(url.searchParams.get('card'));
        if (method === 'GET' && path === '/cards') return cards();
        if (method === 'POST' && path === '/probe') return probe(json());
        if (method === 'POST' && path === '/download') return download(json());
        if (method === 'POST' && path === '/import-blob') return importBlob(body);
        if (method === 'POST' && path === '/register-local') return registerLocal();
        if (method === 'POST' && path === '/delete') return removeResources(json());
        if (method === 'POST' && path === '/delete-card') return deleteCard(json());
        if (method === 'POST' && path === '/open') return openFolder();
        throw new Error(`未实现的资源本地化后端接口：${method} ${path}`);
    }

    return {
        kind: 'tauritavern',
        label: 'TauriTavern 原生后端',
        version: TT_BACKEND_VERSION,
        supportsFolderPicker: false,
        requiresServerPlugin: false,
        maxResourceBytes: MAX_RESOURCE_BYTES,
        request,
        // 供 index.js 构造本地路由与识别已本地化 URL
        localRoutePrefix: `${USER_FILES_ROUTE}${LOCAL_FILE_PREFIX}`,
        localRouteFor,
        cardTable,
    };
}
