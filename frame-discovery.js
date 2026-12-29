// Track ownership by document, so moving a live window does not restart its game.
export class CardFrameTracker {
    constructor({ root, enabled, attach, detach, restricted = () => {} }) {
        Object.assign(this, { root, enabled, attach, detach, restricted });
        this.frames = new Map();
        this.documents = new Map();
        this.retired = new WeakSet();
        this.epoch = 0;
    }
    start() {
        if (this.documents.has(this.root)) return;
        this.watch(this.root);
        this.refresh();
    }
    watch(doc) {
        this.documents.get(doc)?.disconnect();
        const observer = new doc.defaultView.MutationObserver(() => this.schedule());
        observer.observe(doc.documentElement, { childList: true, subtree: true });
        this.documents.set(doc, observer);
    }
    schedule() {
        if (this.scheduled) return;
        this.scheduled = true;
        queueMicrotask(() => { this.scheduled = false; this.refresh(); });
    }
    refresh() {
        if (!this.enabled()) { this.clear(false); return; }
        const reachable = new Set();
        const visit = doc => {
            for (const frame of doc.querySelectorAll('iframe')) {
                if (this.retired.has(frame)) continue;
                if (doc === this.root && !this.frames.has(frame) && !frame.closest('#chat')) continue;
                reachable.add(frame);
                let entry = this.frames.get(frame);
                if (!entry) {
                    entry = { document: null, onLoad: () => this.refresh(), epoch: this.epoch };
                    this.frames.set(frame, entry);
                    frame.addEventListener('load', entry.onLoad);
                }
                let next = null;
                try { next = frame.contentDocument; } catch { /* protected cross-origin window */ }
                if (!next) {
                    if (!entry.reported) { entry.reported = true; this.restricted(frame, true); }
                } else if (entry.reported) {
                    entry.reported = false;
                    this.restricted(frame, false);
                }
                if (entry.document !== next || entry.root !== next?.documentElement) {
                    if (entry.document) this.releaseDocument(entry.document);
                    entry.document = next;
                    entry.root = next?.documentElement;
                    if (next?.documentElement) { this.watch(next); this.attach(frame, next); }
                }
                if (next?.documentElement) visit(next);
            }
        };
        visit(this.root);
        for (const [frame, entry] of this.frames) {
            if (reachable.has(frame) && frame.isConnected) continue;
            if (entry.document) this.releaseDocument(entry.document);
            if (entry.reported) this.restricted(frame, false);
            frame.removeEventListener('load', entry.onLoad);
            this.frames.delete(frame);
        }
    }
    owns(doc) {
        if (doc === this.root) return true;
        for (const [frame, entry] of this.frames) {
            if (entry.document === doc && entry.epoch === this.epoch && frame.isConnected) {
                try { return frame.contentDocument === doc; } catch { return false; }
            }
        }
        return false;
    }
    releaseDocument(doc) {
        this.documents.get(doc)?.disconnect();
        this.documents.delete(doc);
        this.detach(doc);
    }
    clear(retire = true) {
        this.epoch++;
        for (const [frame, entry] of this.frames) {
            if (retire) this.retired.add(frame);
            frame.removeEventListener('load', entry.onLoad);
            if (entry.document) this.releaseDocument(entry.document);
            if (entry.reported) this.restricted(frame, false);
        }
        this.frames.clear();
    }
    stop() {
        this.clear(false);
        this.documents.get(this.root)?.disconnect();
        this.documents.delete(this.root);
    }
}
