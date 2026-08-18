// HTTP client for the Share.Me upload server.
//
// The upload server is an optional high-bandwidth storage backend. When
// configured (UPLOAD_SERVER_URL + UPLOAD_SERVER_PRIVATE_KEY) the primary
// backend no longer stores or streams file bytes — it issues short-lived
// signed upload/download URLs and lets browsers talk to the upload server
// directly.

const BASE_URL = (process.env.UPLOAD_SERVER_URL || '').replace(/\/+$/, '');
const PRIVATE_KEY = process.env.UPLOAD_SERVER_PRIVATE_KEY || '';

async function request(method, path, body) {
    const res = await fetch(BASE_URL + path, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + PRIVATE_KEY,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    let data = null;
    try {
        data = await res.json();
    } catch {
        // Non-JSON response
    }

    if (!res.ok) {
        throw new Error(data?.error || `Upload server request failed (${res.status})`);
    }
    return data;
}

export const uploadServer = {
    isEnabled() {
        return !!(BASE_URL && PRIVATE_KEY);
    },

    baseUrl() {
        return BASE_URL;
    },

    // Create a pending upload session and get signed per-file upload URLs.
    async createUploadSession({ uploadId, files, expiresAt, maxBytes }) {
        return request('POST', '/api/v1/upload-session', { uploadId, files, expiresAt, maxBytes });
    },

    // Check which files in a session have actually been uploaded.
    async verifyUpload(uploadId) {
        return request('POST', '/api/v1/verify', { uploadId });
    },

    // Get signed download URLs for a set of file ids.
    async requestDownloadUrls(fileIds) {
        return request('POST', '/api/v1/download-request', { fileIds });
    },

    // Get a signed URL for a ZIP of an entire upload.
    async requestZipUrl(uploadId) {
        return request('POST', '/api/v1/download-request', { uploadId, zip: true });
    },

    // Delete all stored files for an upload. Best-effort.
    async deleteUpload(uploadId) {
        try {
            await request('DELETE', `/api/v1/upload/${encodeURIComponent(uploadId)}`);
            return true;
        } catch (e) {
            console.error('Upload server delete failed:', e.message);
            return false;
        }
    },
};
