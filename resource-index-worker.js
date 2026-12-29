import { scanIndexJob } from './resource-discovery.js';
self.onmessage = async ({ data }) => {
    try {
        const result = await scanIndexJob(data, null, bytes => self.postMessage({ progress: bytes }));
        self.postMessage({ result });
    } catch (error) { self.postMessage({ error: error.message }); }
};
