const BASE = '/api';

async function request(url, options = {}) {
    const token = localStorage.getItem('shareme_auth_token');
    const headers = { 'Content-Type': 'application/json', ...options.headers };
    if (token) {
        headers['Authorization'] = 'Bearer ' + token;
    }
    let res;
    try {
        res = await fetch(BASE + url, {
            headers,
            ...options,
        });
    } catch {
        throw new Error('Network error — server may be unavailable');
    }
    let data;
    try {
        data = await res.json();
    } catch {
        throw new Error('Invalid response from server');
    }
    if (!res.ok) {
        throw new Error(data.error || 'Request failed');
    }
    return data;
}

export const api = {
    getConfig() {
        return request('/config');
    },

    // Legacy direct upload (backend receives the file bytes)
    upload(formData, onProgress) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', BASE + '/upload');

            // Attach auth token if available
            const token = localStorage.getItem('shareme_auth_token');
            if (token) {
                xhr.setRequestHeader('Authorization', 'Bearer ' + token);
            }

            xhr.upload.addEventListener('progress', (e) => {
                if (e.lengthComputable && onProgress) {
                    onProgress(e.loaded, e.total);
                }
            });

            xhr.addEventListener('load', () => {
                try {
                    const data = JSON.parse(xhr.responseText);
                    if (xhr.status < 200 || xhr.status >= 300) {
                        reject(new Error(data.error || data.errors?.join(', ') || 'Upload failed'));
                    } else {
                        resolve(data);
                    }
                } catch {
                    reject(new Error('Invalid response from server'));
                }
            });

            xhr.addEventListener('error', () => {
                reject(new Error('Network error — server may be unavailable'));
            });

            xhr.addEventListener('abort', () => {
                reject(new Error('Upload cancelled'));
            });

            xhr.send(formData);
        });
    },

    // Offloaded upload: ask the backend to prepare an upload and hand back
    // signed upload URLs pointing at the upload server. No file bytes sent
    // to the backend.
    requestUpload(body) {
        return request('/upload/request', {
            method: 'POST',
            body: JSON.stringify(body),
        });
    },

    // Finalize an upload after all files have been pushed to the upload server.
    completeUpload(uploadId) {
        return request('/upload/complete', {
            method: 'POST',
            body: JSON.stringify({ uploadId }),
        });
    },

    // Push a single file directly to the upload server.
    uploadToServer(uploadUrl, file, onProgress) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', uploadUrl);

            xhr.upload.addEventListener('progress', (e) => {
                if (e.lengthComputable && onProgress) {
                    onProgress(e.loaded, e.total);
                }
            });

            xhr.addEventListener('load', () => {
                try {
                    const data = JSON.parse(xhr.responseText || '{}');
                    if (xhr.status < 200 || xhr.status >= 300) {
                        reject(new Error(data.error || 'Upload to storage failed'));
                    } else {
                        resolve(data);
                    }
                } catch {
                    reject(new Error('Invalid response from upload server'));
                }
            });

            xhr.addEventListener('error', () => {
                reject(new Error('Network error uploading to storage'));
            });

            xhr.addEventListener('abort', () => {
                reject(new Error('Upload cancelled'));
            });

            const formData = new FormData();
            formData.append('file', file);
            xhr.send(formData);
        });
    },

    getUpload(id) {
        return request('/upload/' + encodeURIComponent(id));
    },

    updateUpload(id, body) {
        return request('/upload/' + encodeURIComponent(id), {
            method: 'PATCH',
            body: JSON.stringify(body),
        });
    },

    verifyPassword(id, password) {
        return request('/upload/' + encodeURIComponent(id) + '/password', {
            method: 'POST',
            body: JSON.stringify({ password }),
        });
    },

    deleteUpload(id) {
        return request('/upload/' + encodeURIComponent(id), {
            method: 'DELETE',
        });
    },

    adminLogin(username, password) {
        return request('/admin/login', {
            method: 'POST',
            body: JSON.stringify({ username, password }),
        });
    },

    adminLogout() {
        return request('/admin/logout', { method: 'POST' });
    },

    adminCheck() {
        return request('/admin/check');
    },

    adminStats() {
        return request('/admin/stats');
    },

    adminUploads(page = 1) {
        return request('/admin/uploads?page=' + page);
    },

    adminUploadDetail(id) {
        return request('/admin/upload/' + encodeURIComponent(id));
    },

    adminDeleteUpload(id) {
        return request('/admin/upload/' + encodeURIComponent(id), {
            method: 'DELETE',
        });
    },

    adminGetSettings() {
        return request('/admin/settings');
    },


    // Auth
    login(username, password) {
        return request('/auth/login', {
            method: 'POST',
            body: JSON.stringify({ username, password }),
        });
    },

    register(username, password) {
        return request('/auth/register', {
            method: 'POST',
            body: JSON.stringify({ username, password }),
        });
    },

    getMe() {
        return request('/auth/me');
    },
    adminUpdateSettings(settings) {
        return request('/admin/settings', {
            method: 'PUT',
            body: JSON.stringify(settings),
        });
    },
};

export function fileDownloadUrl(fileId) {
    return '/api/file/' + fileId;
}

export function zipDownloadUrl(uploadId) {
    return '/api/upload/' + uploadId + '/zip';
}

export function qrDownloadUrl(uploadId) {
    return '/api/upload/' + uploadId + '/qr';
}
