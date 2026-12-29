// Shared by the UI and the isolated index worker. No card code is evaluated.
export function cleanHttpUrl(raw, base = globalThis.location?.href) {
    let value = String(raw ?? '').trim();
    // Only quote delimiters are removed. Percent escapes and signed queries stay intact.
    value = value.replace(/(?:&(?:amp;)*quot;?|&(?:amp;)*apos;?|&#(?:0*34|0*39|x0*22|x0*27);?|["'`])+$/gi, '');
    value = value.replace(/&amp;/gi, '&').replace(/&#(?:0*38|x0*26);/gi, '&');
    try {
        const url = new URL(value, base);
        return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    } catch { return null; }
}

export function isLocalHttpUrl(raw, origin = globalThis.location?.origin, base = origin) {
    const value = cleanHttpUrl(raw, base);
    if (!value) return false;
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return url.origin === origin || host === 'localhost' || host.endsWith('.localhost')
        || /^127\./.test(host) || host === '[::1]' || host === '0.0.0.0'
        || /^\[::ffff:(?:127\.|7f[0-9a-f]{2}:)/.test(host);
}

export function onlineHttpUrl(raw, origin = globalThis.location?.origin, base = origin) {
    const url = cleanHttpUrl(raw, base);
    return url && !isLocalHttpUrl(url, origin, base) ? url : null;
}

export function extractUrlTokens(text) {
    // JSON escaped slashes are syntax, unlike percent-encoded URL characters.
    const input = String(text).replace(/\\\//g, '/').replace(/\\u0026/gi, '&');
    const found = [];
    for (const match of input.matchAll(/https?:\/\/[^\s<>"'`\\]+/gi)) {
        let raw = match[0];
        // Remove only an observed surrounding delimiter, never arbitrary URL punctuation.
        const opening = input[match.index - 1];
        const closing = { '(': ')', '[': ']', '{': '}' }[opening];
        if (closing && raw.endsWith(closing)) raw = raw.slice(0, -1);
        found.push({ raw, context: input.slice(Math.max(0, match.index - 100), match.index + match[0].length + 100) });
    }
    return found;
}

const pause = () => new Promise(resolve => setTimeout(resolve, 0));
const abort = signal => { if (signal?.aborted) throw new DOMException('扫描已取消', 'AbortError'); };

// Skip binary assets and lazy story nodes entirely; only inspect frontend / text indexes.
export async function* indexJobs(root, signal) {
    const stack = [[root, '角色卡']];
    const seen = new WeakSet();
    let visited = 0;
    while (stack.length) {
        abort(signal);
        const [value, field] = stack.pop();
        if (++visited % 100 === 0) await pause();
        if (typeof value === 'string') {
            if (/https?:\/\/|https?:\\\/\\\//i.test(value)) yield { text: value, field };
            continue;
        }
        if (!value || typeof value !== 'object' || seen.has(value)) continue;
        seen.add(value);
        if (value.encoding === 'gzip-base64') {
            const textMime = /^(?:text\/|application\/(?:json|javascript))/.test(value.mime || '');
            if ((!value.mime || textMime) && /(?:frontend|html|media|resources?|registry|index)(?:\.|\[|$)/i.test(field)
                && !/\.story\.nodes(?:\.|$)/i.test(field) && (textMime || !/\.assets(?:\.|$)/i.test(field))) {
                if (typeof value.data === 'string') yield { data: value.data, field };
            }
            // The transport may also carry a separate URL registry and lazy story index.
            for (const key of Object.keys(value)) {
                if (['data', 'encoding', 'mime', 'nodes'].includes(key)) continue;
                stack.push([value[key], `${field}.${key}`]);
            }
            continue;
        }
        for (const key of Object.keys(value)) {
            if (key === 'nodes' && /\.story$/i.test(field)) continue;
            stack.push([value[key], `${field}.${key}`]);
        }
    }
}

// Bounded decompression and chunked extraction keep the main event loop responsive
// even when Worker is unavailable. Only URL rows, never decompressed HTML, are cached.
export async function scanIndexJob(job, signal, onProgress = () => {}) {
    abort(signal);
    const rows = new Map();
    const stats = { raw: 0, decodedBytes: 0 };
    const consume = text => {
        for (const { raw, context } of extractUrlTokens(text)) {
            stats.raw++;
            if (!rows.has(raw)) rows.set(raw, { raw, context: context.slice(0, 200) });
        }
    };
    if (!job.data) {
        for (let offset = 0; offset < job.text.length; offset += 65536) {
            abort(signal);
            // Include the next token boundary, then advance so a long URL is not truncated.
            let end = Math.min(offset + 65536, job.text.length);
            while (end < job.text.length && !/[\s<>"'`\\]/.test(job.text[end])) end++;
            consume(job.text.slice(offset, end));
            offset = end - 65536;
            await pause();
        }
    } else {
        if (job.data.length > 32 * 1024 * 1024) throw Error('压缩文本包过大，已跳过（32 MiB 上限）');
        const binary = atob(job.data);
        const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
        const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
        const decoder = new TextDecoder();
        let pending = '';
        try {
            while (true) {
                abort(signal);
                const { done, value } = await reader.read();
                if (done) break;
                stats.decodedBytes += value.byteLength;
                if (stats.decodedBytes > 64 * 1024 * 1024) throw Error('展开文本超过 64 MiB，已停止扫描');
                pending += decoder.decode(value, { stream: true });
                const split = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('"'), pending.lastIndexOf("'"), pending.lastIndexOf(' '));
                if (split >= 0) { consume(pending.slice(0, split + 1)); pending = pending.slice(split + 1); }
                if (pending.length > 1024 * 1024) throw Error('文本含超长无分隔块，已停止扫描');
                onProgress(stats.decodedBytes);
                await pause();
            }
            consume(pending + decoder.decode());
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    return { rows: [...rows.values()], stats };
}
