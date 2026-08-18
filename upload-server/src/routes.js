import { Router } from 'express';
import multer from 'multer';
import archiver from 'archiver';
import fs from 'fs';
import { Readable } from 'stream';
import sanitizeFilename from 'sanitize-filename';
import {
    internalAuth,
    signUrlToken,
    verifyUrlToken,
    extractToken,
    PUBLIC_URL,
    fileEncPath,
    encryptStreamToDisk,
    decryptFileToResponse,
    createDecryptReadStream,
} from './security.js';
import {
    getSession,
    createSession,
    updateSession,
    findSessionByFileId,
    deleteRemoteFiles,
} from './store.js';

const router = Router();

const MAX_FILES_PER_SESSION = 20;
const UPLOAD_TOKEN_TTL = 30 * 60; // 30 minutes
const DOWNLOAD_TOKEN_TTL = 60 * 60; // 1 hour
const MAX_UPLOAD_BYTES = parseInt(process.env.UPLOAD_SERVER_MAX_UPLOAD_SIZE || '5368709120', 10); // 5 GB

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

function expiresIn(ttl) {
    return new Date(Date.now() + ttl * 1000).toISOString();
}

// ---------------------------------------------------------------------------
// Internal API (backend -> upload server), protected by the shared private key
// ---------------------------------------------------------------------------

// Create a pending upload session and return signed per-file upload URLs.
router.post('/api/v1/upload-session', internalAuth, async (req, res) => {
    try {
        const { uploadId, files, expiresAt, maxBytes } = req.body || {};

        if (!uploadId || typeof uploadId !== 'string' || uploadId.length > 128) {
            return res.status(400).json({ error: 'Invalid uploadId' });
        }
        if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES_PER_SESSION) {
            return res.status(400).json({ error: `files must be an array of 1-${MAX_FILES_PER_SESSION} items` });
        }
        if (getSession(uploadId)) {
            return res.status(409).json({ error: 'Upload session already exists' });
        }

        const cleanFiles = files.map((f) => {
            const originalName = sanitizeFilename(String(f.name || f.originalName || 'unnamed_file')) || 'unnamed_file';
            const fileId = String(f.fileId || '');
            const size = parseInt(f.size, 10) || 0;
            return { fileId, name: originalName, originalName, size, uploaded: false };
        });

        if (cleanFiles.some((f) => !f.fileId || f.size < 0)) {
            return res.status(400).json({ error: 'Invalid file metadata (fileId and size required)' });
        }

        const total = cleanFiles.reduce((sum, f) => sum + f.size, 0);
        const max = parseInt(maxBytes, 10) || 0;
        if (max && total > max) {
            return res.status(400).json({ error: 'Total upload size exceeds the session limit' });
        }

        const session = {
            uploadId,
            files: cleanFiles,
            createdAt: new Date().toISOString(),
            expiresAt: expiresAt || null,
            maxBytes: max,
            completed: false,
        };
        createSession(session);

        const outFiles = cleanFiles.map((f) => {
            const token = signUrlToken({ sub: f.fileId, uploadId, act: 'upload' }, UPLOAD_TOKEN_TTL);
            return {
                fileId: f.fileId,
                name: f.originalName,
                size: f.size,
                uploadUrl: `${PUBLIC_URL}/u/${f.fileId}?token=${token}`,
                uploadUrlExpiresAt: expiresIn(UPLOAD_TOKEN_TTL),
            };
        });

        res.status(201).json({ uploadId, expiresAt: session.expiresAt, files: outFiles });
    } catch (e) {
        console.error('create session error:', e);
        res.status(500).json({ error: 'Failed to create upload session' });
    }
});

// Verify which files in a session have actually been uploaded.
router.post('/api/v1/verify', internalAuth, async (req, res) => {
    try {
        const { uploadId } = req.body || {};
        const session = getSession(uploadId);
        if (!session) {
            return res.status(404).json({ error: 'Upload session not found' });
        }
        res.json({
            uploadId,
            completed: !!session.completed,
            files: session.files.map((f) => ({
                fileId: f.fileId,
                name: f.originalName,
                size: f.size,
                uploaded: !!f.uploaded,
            })),
        });
    } catch (e) {
        console.error('verify error:', e);
        res.status(500).json({ error: 'Verify failed' });
    }
});

// Issue signed download URLs for individual files or a whole ZIP.
router.post('/api/v1/download-request', internalAuth, async (req, res) => {
    try {
        const { fileIds, uploadId, zip } = req.body || {};

        if (zip) {
            const session = getSession(uploadId);
            if (!session) return res.status(404).json({ error: 'Upload session not found' });
            const token = signUrlToken({ uploadId, act: 'zip' }, DOWNLOAD_TOKEN_TTL);
            return res.json({
                zipUrl: `${PUBLIC_URL}/z/${uploadId}?token=${token}`,
                expiresAt: expiresIn(DOWNLOAD_TOKEN_TTL),
            });
        }

        if (!Array.isArray(fileIds) || fileIds.length === 0) {
            return res.status(400).json({ error: 'fileIds array is required' });
        }

        const files = [];
        for (const fileId of fileIds) {
            const session = findSessionByFileId(fileId);
            const file = session?.files.find((f) => f.fileId === fileId);
            if (!file || !file.uploaded) continue;
            const token = signUrlToken({ sub: fileId, uploadId: session.uploadId, act: 'download' }, DOWNLOAD_TOKEN_TTL);
            files.push({
                fileId,
                name: file.originalName,
                size: file.size,
                downloadUrl: `${PUBLIC_URL}/f/${fileId}?token=${token}`,
                expiresAt: expiresIn(DOWNLOAD_TOKEN_TTL),
            });
        }

        res.json({ files });
    } catch (e) {
        console.error('download request error:', e);
        res.status(500).json({ error: 'Failed to issue download URLs' });
    }
});

// Delete all files for a session.
router.delete('/api/v1/upload/:uploadId', internalAuth, async (req, res) => {
    try {
        const { uploadId } = req.params;
        await deleteRemoteFiles(uploadId);
        res.json({ success: true });
    } catch (e) {
        console.error('delete error:', e);
        res.status(500).json({ error: 'Delete failed' });
    }
});

// ---------------------------------------------------------------------------
// Public endpoints (browser-facing), protected by signed one-time tokens
// ---------------------------------------------------------------------------

// Upload a single file directly from the browser.
router.post('/u/:fileId', upload.single('file'), async (req, res) => {
    try {
        const token = extractToken(req);
        if (!token) return res.status(401).json({ error: 'Missing upload token' });

        let payload;
        try {
            payload = verifyUrlToken(token);
        } catch {
            return res.status(401).json({ error: 'Invalid or expired upload token' });
        }

        const fileId = req.params.fileId;
        if (payload.sub !== fileId || payload.act !== 'upload') {
            return res.status(403).json({ error: 'Token does not match this file' });
        }

        const session = getSession(payload.uploadId);
        if (!session) return res.status(404).json({ error: 'Upload session not found' });
        if (session.expiresAt && new Date(session.expiresAt).getTime() < Date.now()) {
            return res.status(410).json({ error: 'Upload session expired' });
        }

        const fileMeta = session.files.find((f) => f.fileId === fileId);
        if (!fileMeta) return res.status(404).json({ error: 'File not part of this session' });
        if (fileMeta.uploaded) return res.status(409).json({ error: 'File already uploaded' });

        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

        if (req.file.size > fileMeta.size) {
            return res.status(413).json({ error: 'Uploaded file is larger than expected' });
        }

        const dest = fileEncPath(session.uploadId, fileId);
        await encryptStreamToDisk(Readable.from(req.file.buffer), dest);

        updateSession(session.uploadId, {
            files: session.files.map((f) => (f.fileId === fileId ? { ...f, uploaded: true, storedSize: req.file.size } : f)),
        });

        res.status(201).json({ ok: true, fileId });
    } catch (e) {
        console.error('public upload error:', e);
        res.status(500).json({ error: 'Upload failed' });
    }
});

// Download a single file (decrypted on the fly).
router.get('/f/:fileId', async (req, res) => {
    try {
        const token = extractToken(req);
        if (!token) return res.status(401).json({ error: 'Missing download token' });

        let payload;
        try {
            payload = verifyUrlToken(token);
        } catch {
            return res.status(401).json({ error: 'Invalid or expired download token' });
        }

        const fileId = req.params.fileId;
        if (payload.sub !== fileId || payload.act !== 'download') {
            return res.status(403).json({ error: 'Token does not match this file' });
        }

        const session = getSession(payload.uploadId);
        const fileMeta = session?.files.find((f) => f.fileId === fileId);
        if (!session || !fileMeta || !fileMeta.uploaded) {
            return res.status(404).json({ error: 'File not found' });
        }

        const encPath = fileEncPath(session.uploadId, fileId);
        if (!fs.existsSync(encPath)) {
            return res.status(404).json({ error: 'File not found on disk' });
        }

        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileMeta.originalName)}"`);

        await decryptFileToResponse(encPath, res, fileMeta.size);
    } catch (e) {
        console.error('public download error:', e);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Download failed' });
        } else {
            res.destroy();
        }
    }
});

// Download all files of a session as a single ZIP (decrypted on the fly).
router.get('/z/:uploadId', async (req, res) => {
    try {
        const token = extractToken(req);
        if (!token) return res.status(401).json({ error: 'Missing token' });

        let payload;
        try {
            payload = verifyUrlToken(token);
        } catch {
            return res.status(401).json({ error: 'Invalid or expired token' });
        }

        const uploadId = req.params.uploadId;
        if (payload.uploadId !== uploadId || payload.act !== 'zip') {
            return res.status(403).json({ error: 'Token does not match this upload' });
        }

        const session = getSession(uploadId);
        if (!session) return res.status(404).json({ error: 'Upload session not found' });

        const uploadedFiles = session.files.filter((f) => f.uploaded);
        if (uploadedFiles.length === 0) {
            return res.status(404).json({ error: 'No files found' });
        }

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="shareme-${uploadId}.zip"`);

        const archive = archiver('zip', { zlib: { level: 5 } });
        archive.pipe(res);

        for (const file of uploadedFiles) {
            const encPath = fileEncPath(uploadId, file.fileId);
            if (!fs.existsSync(encPath)) continue;
            const stream = createDecryptReadStream(encPath, file.size);
            // A corrupt/unreadable file must not crash the server — surface the
            // error on the archive instead.
            stream.on('error', () => archive.destroy(new Error(`Failed to read ${file.originalName}`)));
            archive.append(stream, { name: file.originalName });
        }

        archive.finalize();

        archive.on('error', (err) => {
            console.error('zip error:', err);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Zip generation failed' });
            } else {
                res.destroy();
            }
        });
    } catch (e) {
        console.error('zip download error:', e);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Zip download failed' });
        }
    }
});

// Simple healthcheck.
router.get('/healthz', (req, res) => {
    res.json({ ok: true, service: 'shareme-upload-server' });
});

export default router;
