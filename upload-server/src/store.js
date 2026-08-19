import fs from 'fs';
import path from 'path';
import { DATA_DIR, getFilesDir } from './security.js';

// ---------------------------------------------------------------------------
// Lightweight file-backed session store for pending/active uploads.
//
// Each session describes one logical upload (multiple files) and tracks which
// files have actually been uploaded. Persisted as JSON so restarts don't lose
// active uploads.
// ---------------------------------------------------------------------------

const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const TMP_FILE = SESSIONS_FILE + '.tmp';

let sessions = null;

// Serialized, non-blocking write queue — keeps session persistence off the
// event loop so large concurrent uploads aren't stalled by disk I/O.
let writeChain = Promise.resolve();

function load() {
    if (sessions) return;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
        sessions = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    } catch {
        sessions = {};
    }
}

function persist() {
    load();
    const payload = JSON.stringify(sessions);
    writeChain = writeChain
        .then(() => fs.promises.writeFile(TMP_FILE, payload))
        .then(() => fs.promises.rename(TMP_FILE, SESSIONS_FILE))
        .catch((e) => console.error('Session persist error:', e.message));
}

// Resolves when all queued session writes have been flushed to disk.
export function flushSessionWrites() {
    return writeChain;
}

export function getSession(uploadId) {
    load();
    return sessions[uploadId] || null;
}

export function getSessions() {
    load();
    return sessions;
}

export function createSession(session) {
    load();
    sessions[session.uploadId] = session;
    persist();
}

export function updateSession(uploadId, patch) {
    load();
    if (!sessions[uploadId]) return null;
    sessions[uploadId] = { ...sessions[uploadId], ...patch };
    persist();
    return sessions[uploadId];
}

export function deleteSession(uploadId) {
    load();
    if (!sessions[uploadId]) return false;
    delete sessions[uploadId];
    persist();
    return true;
}

export function findSessionByFileId(fileId) {
    load();
    for (const session of Object.values(sessions)) {
        if (session.files.some((f) => f.fileId === fileId)) {
            return session;
        }
    }
    return null;
}

// Removes session records (and their encrypted files) that have expired, or
// that have been abandoned (created too long ago and never completed).
export function cleanupExpiredSessions() {
    load();
    const now = Date.now();
    const MAX_AGE_MS = parseInt(process.env.UPLOAD_SERVER_MAX_SESSION_AGE_MINUTES || '1440', 10) * 60 * 1000; // 24h default
    let changed = false;
    for (const [uploadId, session] of Object.entries(sessions)) {
        const expiredByRetention = session.expiresAt && new Date(session.expiresAt).getTime() < now;
        const abandoned = new Date(session.createdAt).getTime() + MAX_AGE_MS < now;
        if (expiredByRetention || abandoned) {
            deleteRemoteFiles(uploadId).catch(() => { });
            delete sessions[uploadId];
            changed = true;
        }
    }
    if (changed) persist();
}

export async function deleteRemoteFiles(uploadId) {
    const session = getSession(uploadId);
    if (!session) return;
    for (const file of session.files) {
        try {
            const p = path.join(getFilesDir(), uploadId, `${file.fileId}.enc`);
            if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
            // Ignore file delete errors
        }
    }
    try {
        const dir = path.join(getFilesDir(), uploadId);
        if (fs.existsSync(dir)) fs.rmdirSync(dir, { recursive: true });
    } catch {
        // Ignore
    }
    deleteSession(uploadId);
}
