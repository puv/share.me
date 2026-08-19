import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { getDb, initDb } from '../db.js';
import { upload } from '../middleware/upload.js';
import { userAuth } from '../middleware/auth.js';
import { generateUniqueId, generateDeleteToken, validateAlias } from '../utils/id.js';
import { hashDeleteToken, verifyDeleteToken } from '../utils/deleteToken.js';
import { validateUploadBody, sanitizeFilename } from '../utils/validation.js';
import { generateQrDataUrl } from '../utils/qr.js';
import { uploadServer } from '../utils/uploadServer.js';

const router = Router();

// Size limits (fallback defaults, overridden by DB settings)
const DEFAULT_GUEST_MAX_UPLOAD = 50 * 1024 * 1024; // 50 MB
const DEFAULT_USER_MAX_UPLOAD = 1024 * 1024 * 1024; // 1 GB

// Retention ranking for comparison
const RETENTION_RANK = { one_download: 1, days: 2, weeks: 3, months: 4, years: 5, permanent: 6 };

// Multipliers to convert retention types to days for value comparison
const RETENTION_DAYS = { days: 1, weeks: 7, months: 30, years: 365 };

function parseRetentionSetting(raw) {
    if (!raw || raw === 'permanent' || raw === 'one_download') {
        return { type: raw || 'permanent', value: null };
    }
    const match = raw.match(/^(\d+)(days|weeks|months|years)$/);
    if (match) {
        return { type: match[2], value: parseInt(match[1], 10) };
    }
    // Fallback for old format (bare type name)
    if (RETENTION_RANK[raw]) {
        return { type: raw, value: null };
    }
    return { type: 'permanent', value: null };
}

// Returns true if the requested retention is within the max allowed
function isRetentionAllowed(requestedType, requestedValue, maxSettingRaw) {
    const max = parseRetentionSetting(maxSettingRaw);
    const requestedRank = RETENTION_RANK[requestedType] || 0;
    const maxRank = RETENTION_RANK[max.type] || 6;

    // If max is permanent, everything is allowed
    if (max.type === 'permanent') return true;

    // If requested rank is higher, deny
    if (requestedRank > maxRank) return false;

    // If same type and max has a value, compare values
    if (requestedType === max.type && max.value !== null && requestedValue !== null) {
        return requestedValue <= max.value;
    }

    return true;
}

async function getSettings(db) {
    const result = await db.execute('SELECT key, value FROM settings');
    const settings = {};
    for (const row of result.rows) {
        settings[row.key] = row.value;
    }
    return settings;
}

// Attach short-lived signed download URLs (from the upload server) to file
// metadata rows so browsers can fetch bytes directly from the upload server.
async function attachDownloadUrls(files) {
    if (!uploadServer.isEnabled() || !files || files.length === 0) return files;
    try {
        const res = await uploadServer.requestDownloadUrls(files.map((f) => f.id));
        const map = new Map((res.files || []).map((f) => [f.fileId, f.downloadUrl]));
        return files.map((f) => ({ ...f, downloadUrl: map.get(f.id) || null }));
    } catch (e) {
        console.error('Failed to attach download URLs:', e.message);
        return files;
    }
}

// Middleware to check upload size before multer processes files
async function uploadSizeGuard(req, res, next) {
    try {
        const db = getDb();
        const settings = await getSettings(db);
        const guestMax = parseInt(settings.guest_max_upload_size || DEFAULT_GUEST_MAX_UPLOAD, 10);
        const userMax = parseInt(settings.user_max_upload_size || DEFAULT_USER_MAX_UPLOAD, 10);
        const maxSize = req.user ? userMax : guestMax;
        const contentLength = parseInt(req.headers['content-length'], 10);

        if (contentLength && contentLength > maxSize) {
            const limitMB = (maxSize / (1024 * 1024)).toFixed(0);
            return res.status(413).json({
                error: `Upload too large. ${req.user ? 'User' : 'Guest'} limit is ${limitMB} MB per upload.`,
            });
        }
        next();
    } catch (e) {
        next(e);
    }
}

// POST /api/upload/request - prepare an upload that will be sent directly to
// the upload server. Returns signed per-file upload URLs. No file bytes are
// sent to this backend.
router.post('/request', userAuth, async (req, res) => {
    try {
        if (!uploadServer.isEnabled()) {
            return res.status(501).json({ error: 'Upload server not configured' });
        }
        const db = getDb();

        // Validate body
        const errors = validateUploadBody(req.body);
        if (errors.length > 0) {
            return res.status(400).json({ errors });
        }

        // Validate file metadata (names + sizes only)
        const requestedFiles = Array.isArray(req.body.files) ? req.body.files : null;
        if (!requestedFiles || requestedFiles.length === 0) {
            return res.status(400).json({ error: 'At least one file is required' });
        }
        if (requestedFiles.length > 20) {
            return res.status(400).json({ error: 'Too many files. Maximum is 20.' });
        }

        const files = [];
        for (const f of requestedFiles) {
            const name = sanitizeFilename(String(f.name ?? f.originalName ?? ''));
            const size = parseInt(f.size, 10);
            if (!name || !Number.isFinite(size) || size < 0) {
                return res.status(400).json({ error: 'Invalid file metadata (name and size required)' });
            }
            files.push({ fileId: crypto.randomBytes(8).toString('hex'), name, size });
        }

        // Load settings from DB for size and retention limits
        const settings = await getSettings(db);
        const guestMaxSize = parseInt(settings.guest_max_upload_size || DEFAULT_GUEST_MAX_UPLOAD, 10);
        const userMaxSize = parseInt(settings.user_max_upload_size || DEFAULT_USER_MAX_UPLOAD, 10);
        const maxSize = req.user ? userMaxSize : guestMaxSize;
        const guestMaxRetention = settings.guest_max_retention || 'permanent';
        const userMaxRetention = settings.user_max_retention || 'permanent';
        const maxRetention = req.user ? userMaxRetention : guestMaxRetention;

        // Validate retention against admin limits
        const retentionType = req.body.retention_type;
        const retentionVal = parseInt(req.body.retention_value, 10) || null;
        if (!isRetentionAllowed(retentionType, retentionVal, maxRetention)) {
            return res.status(400).json({
                error: `Retention type "${retentionType}" exceeds the ${req.user ? 'user' : 'guest'} maximum.`,
            });
        }

        // Check total declared size against user tier
        const totalSize = files.reduce((sum, f) => sum + f.size, 0);
        if (totalSize > maxSize) {
            const limitMB = (maxSize / (1024 * 1024)).toFixed(0);
            return res.status(413).json({
                error: `Total upload size exceeds ${req.user ? 'user' : 'guest'} limit of ${limitMB} MB.`,
            });
        }

        // Validate alias if provided
        if (req.body.alias) {
            if (!validateAlias(req.body.alias)) {
                return res.status(400).json({ error: 'Invalid alias. Use lowercase letters, numbers, hyphens, underscores. Max 40 chars.' });
            }
            const existing = await db.execute({
                sql: 'SELECT id FROM uploads WHERE alias = ? AND deleted = 0',
                args: [req.body.alias],
            });
            if (existing.rows.length > 0) {
                return res.status(409).json({ error: 'Alias already taken' });
            }
        }

        // Generate upload ID
        const uploadId = await generateUniqueId(db, 'uploads', 'id');

        // Calculate expiration
        let expiresAt = null;
        const retentionValue = parseInt(req.body.retention_value, 10);
        if (['days', 'weeks', 'months', 'years'].includes(retentionType)) {
            const multipliers = { days: 1, weeks: 7, months: 30, years: 365 };
            const days = retentionValue * (multipliers[retentionType] || 1);
            const expiry = new Date();
            expiry.setDate(expiry.getDate() + days);
            expiresAt = expiry.toISOString();
        }

        // Hash password if provided
        let passwordHash = null;
        if (req.body.password) {
            passwordHash = await bcrypt.hash(req.body.password, 10);
        }

        // Generate delete token
        const deleteToken = generateDeleteToken();
        const deleteTokenHash = hashDeleteToken(deleteToken);

        // Insert upload record as pending (not yet active)
        await db.execute({
            sql: `INSERT INTO uploads (id, alias, retention_type, retention_value, password_hash, delete_token_hash, expires_at, user_id, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
            args: [uploadId, req.body.alias || null, retentionType, retentionValue || null, passwordHash, deleteTokenHash, expiresAt, req.user?.id || null],
        });

        // Insert file records (stored_name = upload server file id)
        for (const file of files) {
            await db.execute({
                sql: `INSERT INTO files (id, upload_id, original_name, stored_name, size)
              VALUES (?, ?, ?, ?, ?)`,
                args: [file.fileId, uploadId, file.name, file.fileId, file.size],
            });
        }

        // Ask the upload server to create a session and sign upload URLs
        const session = await uploadServer.createUploadSession({
            uploadId,
            files: files.map((f) => ({ fileId: f.fileId, name: f.name, size: f.size })),
            expiresAt,
            maxBytes: maxSize,
        });

        // Set delete token cookie (used to complete and later delete the upload)
        res.cookie('delete_token', deleteToken, {
            httpOnly: true,
            sameSite: 'lax',
            maxAge: 365 * 24 * 60 * 60 * 1000, // 1 year
            path: '/',
        });

        res.status(201).json({
            id: uploadId,
            alias: req.body.alias || null,
            expiresAt,
            retentionType,
            fileCount: files.length,
            sessionExpiresAt: session.expiresAt || null,
            files: (session.files || []).map((f) => ({
                fileId: f.fileId,
                originalName: f.name,
                size: f.size,
                uploadUrl: f.uploadUrl,
                uploadUrlExpiresAt: f.uploadUrlExpiresAt || null,
            })),
        });
    } catch (e) {
        console.error('Upload request error:', e);
        res.status(500).json({ error: 'Failed to prepare upload' });
    }
});

// POST /api/upload/complete - finalize an upload after its files have been
// uploaded directly to the upload server.
router.post('/complete', async (req, res) => {
    try {
        if (!uploadServer.isEnabled()) {
            return res.status(501).json({ error: 'Upload server not configured' });
        }
        const db = getDb();
        const { uploadId } = req.body || {};
        if (!uploadId) {
            return res.status(400).json({ error: 'uploadId is required' });
        }

        const result = await db.execute({
            sql: 'SELECT * FROM uploads WHERE id = ? AND deleted = 0',
            args: [uploadId],
        });
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Upload not found' });
        }
        const upload = result.rows[0];

        if (upload.status === 'active') {
            return res.status(409).json({ error: 'Upload already completed' });
        }

        // Only the requester (holder of the matching delete token) may finalize
        const token = req.cookies?.delete_token;
        if (!token || !upload.delete_token_hash || !(await verifyDeleteToken(token, upload.delete_token_hash))) {
            return res.status(403).json({ error: 'Not authorized to complete this upload' });
        }

        // Check expiration
        if (upload.expires_at && new Date(upload.expires_at) <= new Date()) {
            return res.status(410).json({ error: 'Upload has expired' });
        }

        // Verify every file made it to the upload server
        const verification = await uploadServer.verifyUpload(upload.id);
        const fileStatuses = verification.files || [];
        const missing = fileStatuses.filter((f) => !f.uploaded);
        if (missing.length > 0) {
            return res.status(400).json({
                error: 'Not all files were uploaded to storage',
                missing: missing.map((f) => f.fileId),
            });
        }

        await db.execute({
            sql: 'UPDATE uploads SET status = ? WHERE id = ?',
            args: ['active', upload.id],
        });

        // Generate QR code
        const shareUrl = `${req.protocol}://${req.get('host')}/d/${uploadId}`;
        let qrDataUrl = null;
        try {
            qrDataUrl = await generateQrDataUrl(shareUrl);
        } catch (e) {
            // QR generation failure is non-fatal
        }

        const sharePath = upload.alias ? `/d/${upload.alias}` : `/d/${uploadId}`;

        res.json({
            id: uploadId,
            alias: upload.alias,
            shareUrl: `${req.protocol}://${req.get('host')}${sharePath}`,
            sharePath,
            expiresAt: upload.expires_at,
            retentionType: upload.retention_type,
            qrCode: qrDataUrl,
            fileCount: fileStatuses.length,
        });
    } catch (e) {
        console.error('Upload complete error:', e);
        res.status(500).json({ error: 'Failed to finalize upload' });
    }
});

// POST /api/upload
router.post('/', userAuth, uploadSizeGuard, upload.array('files', 20), async (req, res) => {
    try {
        const db = getDb();

        // Validate body
        const errors = validateUploadBody(req.body);
        if (errors.length > 0) {
            return res.status(400).json({ errors });
        }

        // Validate files
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ error: 'At least one file is required' });
        }

        // Load settings from DB for size and retention limits
        const settings = await getSettings(db);
        const guestMaxSize = parseInt(settings.guest_max_upload_size || DEFAULT_GUEST_MAX_UPLOAD, 10);
        const userMaxSize = parseInt(settings.user_max_upload_size || DEFAULT_USER_MAX_UPLOAD, 10);
        const maxSize = req.user ? userMaxSize : guestMaxSize;
        const guestMaxRetention = settings.guest_max_retention || 'permanent';
        const userMaxRetention = settings.user_max_retention || 'permanent';
        const maxRetention = req.user ? userMaxRetention : guestMaxRetention;

        // Validate retention against admin limits
        const retentionType = req.body.retention_type;
        const retentionVal = parseInt(req.body.retention_value, 10) || null;
        if (!isRetentionAllowed(retentionType, retentionVal, maxRetention)) {
            return res.status(400).json({
                error: `Retention type "${retentionType}" exceeds the ${req.user ? 'user' : 'guest'} maximum.`,
            });
        }

        // Check total upload size against user tier
        const totalSize = req.files.reduce((sum, f) => sum + f.size, 0);
        if (totalSize > maxSize) {
            // Delete uploaded files since they exceed the limit
            for (const file of req.files) {
                try { fs.unlinkSync(file.path); } catch { /* ignore */ }
            }
            const limitMB = (maxSize / (1024 * 1024)).toFixed(0);
            return res.status(413).json({
                error: `Total upload size exceeds ${req.user ? 'user' : 'guest'} limit of ${limitMB} MB.`,
            });
        }

        // Validate alias if provided
        if (req.body.alias) {
            if (!validateAlias(req.body.alias)) {
                return res.status(400).json({ error: 'Invalid alias. Use lowercase letters, numbers, hyphens, underscores. Max 40 chars.' });
            }
            const existing = await db.execute({
                sql: 'SELECT id FROM uploads WHERE alias = ? AND deleted = 0',
                args: [req.body.alias],
            });
            if (existing.rows.length > 0) {
                return res.status(409).json({ error: 'Alias already taken' });
            }
        }

        // Generate upload ID
        const uploadId = await generateUniqueId(db, 'uploads', 'id');

        // Calculate expiration
        let expiresAt = null;
        const retentionValue = parseInt(req.body.retention_value, 10);

        if (['days', 'weeks', 'months', 'years'].includes(retentionType)) {
            const multipliers = { days: 1, weeks: 7, months: 30, years: 365 };
            const days = retentionValue * (multipliers[retentionType] || 1);
            const expiry = new Date();
            expiry.setDate(expiry.getDate() + days);
            expiresAt = expiry.toISOString();
        }
        // one_download and permanent have null expires_at

        // Hash password if provided
        let passwordHash = null;
        if (req.body.password) {
            passwordHash = await bcrypt.hash(req.body.password, 10);
        }

        // Generate delete token
        const deleteToken = generateDeleteToken();
        const deleteTokenHash = hashDeleteToken(deleteToken);

        // Insert upload record
        await db.execute({
            sql: `INSERT INTO uploads (id, alias, retention_type, retention_value, password_hash, delete_token_hash, expires_at, user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [uploadId, req.body.alias || null, retentionType, retentionValue || null, passwordHash, deleteTokenHash, expiresAt, req.user?.id || null],
        });

        // Insert file records
        for (const file of req.files) {
            const fileId = crypto.randomBytes(8).toString('hex');
            const originalName = sanitizeFilename(file.originalname);
            await db.execute({
                sql: `INSERT INTO files (id, upload_id, original_name, stored_name, size)
              VALUES (?, ?, ?, ?, ?)`,
                args: [fileId, uploadId, originalName, file.filename, file.size],
            });
        }

        // Set delete token cookie
        res.cookie('delete_token', deleteToken, {
            httpOnly: true,
            sameSite: 'lax',
            maxAge: 365 * 24 * 60 * 60 * 1000, // 1 year
            path: '/',
        });

        // Generate QR code
        const shareUrl = `${req.protocol}://${req.get('host')}/d/${uploadId}`;
        let qrDataUrl = null;
        try {
            qrDataUrl = await generateQrDataUrl(shareUrl);
        } catch (e) {
            // QR generation failure is non-fatal
        }

        const sharePath = req.body.alias ? `/d/${req.body.alias}` : `/d/${uploadId}`;

        res.status(201).json({
            id: uploadId,
            alias: req.body.alias || null,
            shareUrl: `${req.protocol}://${req.get('host')}${sharePath}`,
            sharePath,
            expiresAt,
            retentionType,
            qrCode: qrDataUrl,
            fileCount: req.files.length,
        });
    } catch (e) {
        console.error('Upload error:', e);
        res.status(500).json({ error: 'Upload failed' });
    }
});

// GET /api/upload/:id - get upload metadata (no password protected fields)
router.get('/:id', async (req, res) => {
    try {
        const db = getDb();
        const id = req.params.id;

        // Look up by ID or alias
        const uploadResult = await db.execute({
            sql: `SELECT * FROM uploads WHERE (id = ? OR alias = ?) AND deleted = 0`,
            args: [id, id],
        });

        if (uploadResult.rows.length === 0) {
            return res.status(404).json({ error: 'Upload not found or expired' });
        }

        const upload = uploadResult.rows[0];

        // Check expiration
        if (upload.expires_at && new Date(upload.expires_at) <= new Date()) {
            return res.status(404).json({ error: 'Upload has expired' });
        }

        // Check one_download
        if (upload.retention_type === 'one_download' && upload.download_count >= 1) {
            return res.status(404).json({ error: 'Upload has expired' });
        }

        const hasPassword = !!upload.password_hash;

        // Files list only if no password
        let files = [];
        if (!hasPassword) {
            const filesResult = await db.execute({
                sql: 'SELECT id, original_name, size FROM files WHERE upload_id = ?',
                args: [upload.id],
            });
            files = await attachDownloadUrls(filesResult.rows);
        }

        // Check if requester is the owner (has matching delete token)
        let isOwner = false;
        const token = req.cookies?.delete_token;
        if (token && upload.delete_token_hash) {
            try {
                isOwner = await verifyDeleteToken(token, upload.delete_token_hash);
            } catch (e) {
                isOwner = false;
            }
        }

        res.json({
            id: upload.id,
            alias: upload.alias,
            created_at: upload.created_at,
            expires_at: upload.expires_at,
            retention_type: upload.retention_type,
            retention_value: upload.retention_value,
            hasPassword,
            download_count: upload.download_count,
            files,
            isOwner,
        });
    } catch (e) {
        console.error('Get upload error:', e);
        res.status(500).json({ error: 'Failed to fetch upload' });
    }
});

// POST /api/upload/:id/password - verify password
router.post('/:id/password', async (req, res) => {
    try {
        const db = getDb();
        const id = req.params.id;
        const { password } = req.body;

        if (!password) {
            return res.status(400).json({ error: 'Password is required' });
        }

        const result = await db.execute({
            sql: `SELECT * FROM uploads WHERE (id = ? OR alias = ?) AND deleted = 0`,
            args: [id, id],
        });

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Upload not found' });
        }

        const upload = result.rows[0];

        if (!upload.password_hash) {
            return res.status(400).json({ error: 'Upload is not password protected' });
        }

        const valid = await bcrypt.compare(password, upload.password_hash);
        if (!valid) {
            return res.status(401).json({ error: 'Incorrect password' });
        }

        // Return full metadata
        const filesResult = await db.execute({
            sql: 'SELECT id, original_name, size FROM files WHERE upload_id = ?',
            args: [upload.id],
        });
        const files = await attachDownloadUrls(filesResult.rows);

        // Set a session token for this upload
        const sessionToken = crypto.randomBytes(16).toString('hex');
        await db.execute({
            sql: `INSERT INTO sessions (id, data, expires_at) VALUES (?, ?, datetime('now', '+1 hour'))`,
            args: [sessionToken, JSON.stringify({ uploadId: upload.id })],
        });

        res.cookie('upload_session', sessionToken, {
            httpOnly: true,
            sameSite: 'lax',
            maxAge: 60 * 60 * 1000, // 1 hour
            path: '/',
        });

        // Check if requester is the owner
        let isOwner = false;
        const deleteToken = req.cookies?.delete_token;
        if (deleteToken && upload.delete_token_hash) {
            try {
                isOwner = await verifyDeleteToken(deleteToken, upload.delete_token_hash);
            } catch (e) {
                isOwner = false;
            }
        }

        res.json({
            id: upload.id,
            alias: upload.alias,
            created_at: upload.created_at,
            expires_at: upload.expires_at,
            retention_type: upload.retention_type,
            retention_value: upload.retention_value,
            hasPassword: true,
            download_count: upload.download_count,
            files,
            isOwner,
        });
    } catch (e) {
        console.error('Password verify error:', e);
        res.status(500).json({ error: 'Password verification failed' });
    }
});

// GET /api/upload/:id/qr - get QR code as PNG
router.get('/:id/qr', async (req, res) => {
    try {
        const db = getDb();
        const id = req.params.id;

        const result = await db.execute({
            sql: 'SELECT id, alias FROM uploads WHERE (id = ? OR alias = ?) AND deleted = 0',
            args: [id, id],
        });

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Upload not found' });
        }

        const upload = result.rows[0];
        const shareUrl = `${req.protocol}://${req.get('host')}/d/${upload.alias || upload.id}`;

        const { generateQrPngBuffer } = await import('../utils/qr.js');
        const pngBuffer = await generateQrPngBuffer(shareUrl);

        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Content-Disposition', `attachment; filename="shareme-qr-${upload.alias || upload.id}.png"`);
        res.send(pngBuffer);
    } catch (e) {
        console.error('QR error:', e);
        res.status(500).json({ error: 'QR code generation failed' });
    }
});

// GET /api/upload/:id/zip - stream ZIP download
router.get('/:id/zip', async (req, res) => {
    try {
        const db = getDb();
        const id = req.params.id;

        const uploadResult = await db.execute({
            sql: `SELECT * FROM uploads WHERE (id = ? OR alias = ?) AND deleted = 0`,
            args: [id, id],
        });

        if (uploadResult.rows.length === 0) {
            return res.status(404).json({ error: 'Upload not found' });
        }

        const upload = uploadResult.rows[0];

        // Check password session
        if (upload.password_hash) {
            const sessionToken = req.cookies?.upload_session;
            if (!sessionToken) {
                return res.status(401).json({ error: 'Password required' });
            }
            const sessionResult = await db.execute({
                sql: "SELECT data FROM sessions WHERE id = ? AND expires_at > datetime('now')",
                args: [sessionToken],
            });
            if (sessionResult.rows.length === 0) {
                return res.status(401).json({ error: 'Session expired. Please re-enter password.' });
            }
            const sessionData = JSON.parse(sessionResult.rows[0].data);
            if (sessionData.uploadId !== upload.id) {
                return res.status(401).json({ error: 'Invalid session' });
            }
        }

        const filesResult = await db.execute({
            sql: 'SELECT id, original_name, stored_name, size FROM files WHERE upload_id = ?',
            args: [upload.id],
        });

        if (filesResult.rows.length === 0) {
            return res.status(404).json({ error: 'No files found' });
        }

        // When the upload server is configured, hand the browser a signed ZIP
        // URL so the bytes never pass through this backend.
        if (uploadServer.isEnabled()) {
            const resData = await uploadServer.requestZipUrl(upload.id);
            if (!resData?.zipUrl) {
                return res.status(404).json({ error: 'ZIP not available on upload server' });
            }
            await db.execute({
                sql: 'UPDATE uploads SET download_count = download_count + 1 WHERE id = ?',
                args: [upload.id],
            });
            await db.execute({
                sql: 'UPDATE files SET download_count = download_count + 1 WHERE upload_id = ?',
                args: [upload.id],
            });
            res.redirect(302, resData.zipUrl);
            if (upload.retention_type === 'one_download') {
                const { deleteUploadFiles } = await import('../utils/cleanup.js');
                const dir = fs.existsSync('/app') ? '/app/uploads' : path.join(process.cwd(), 'uploads');
                await deleteUploadFiles(upload.id, dir);
                await db.execute({
                    sql: 'UPDATE uploads SET deleted = 1 WHERE id = ?',
                    args: [upload.id],
                });
            }
            return;
        }

        const uploadDir = fs.existsSync('/app') ? '/app/uploads' : path.join(process.cwd(), 'uploads');
        const { createZipStream } = await import('../utils/zip.js');

        const files = filesResult.rows;
        const archive = createZipStream(files, (storedName) => path.join(uploadDir, storedName));

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="shareme-${upload.alias || upload.id}.zip"`);

        archive.pipe(res);

        archive.on('error', (err) => {
            console.error('Zip error:', err);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Zip generation failed' });
            }
        });

        // Increment download counts
        await db.execute({
            sql: 'UPDATE uploads SET download_count = download_count + 1 WHERE id = ?',
            args: [upload.id],
        });
        await db.execute({
            sql: 'UPDATE files SET download_count = download_count + 1 WHERE upload_id = ?',
            args: [upload.id],
        });

        // Handle one_download
        if (upload.retention_type === 'one_download') {
            archive.on('finish', async () => {
                try {
                    const { deleteUploadFiles } = await import('../utils/cleanup.js');
                    await deleteUploadFiles(upload.id, uploadDir);
                    await db.execute({
                        sql: 'UPDATE uploads SET deleted = 1 WHERE id = ?',
                        args: [upload.id],
                    });
                } catch (e) {
                    console.error('One-download cleanup error:', e);
                }
            });
        }
    } catch (e) {
        console.error('ZIP download error:', e);
        res.status(500).json({ error: 'ZIP download failed' });
    }
});

// PATCH /api/upload/:id - update upload settings (owner only)
router.patch('/:id', async (req, res) => {
    try {
        const db = getDb();
        const id = req.params.id;

        const result = await db.execute({
            sql: 'SELECT * FROM uploads WHERE (id = ? OR alias = ?) AND deleted = 0',
            args: [id, id],
        });

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Upload not found' });
        }

        const upload = result.rows[0];

        // Verify ownership via delete token
        const token = req.cookies?.delete_token;
        if (!token) {
            return res.status(403).json({ error: 'Not authorized' });
        }
        const valid = await verifyDeleteToken(token, upload.delete_token_hash);
        if (!valid) {
            return res.status(403).json({ error: 'Not authorized' });
        }

        const updates = {};
        const { retention_type, retention_value, password, alias } = req.body;

        // Update retention
        if (retention_type) {
            const allowed = ['one_download', 'days', 'weeks', 'months', 'years', 'permanent'];
            if (!allowed.includes(retention_type)) {
                return res.status(400).json({ error: 'Invalid retention type' });
            }
            updates.retention_type = retention_type;

            if (['days', 'weeks', 'months', 'years'].includes(retention_type)) {
                const val = parseInt(retention_value, 10);
                if (!val || val < 1) {
                    return res.status(400).json({ error: 'Retention value must be a positive number' });
                }
                updates.retention_value = val;

                // Recalculate expiration
                const now = new Date();
                const multipliers = { days: 1, weeks: 7, months: 30, years: 365 };
                const days = val * (multipliers[retention_type] || 1);
                now.setDate(now.getDate() + days);
                updates.expires_at = now.toISOString();
            } else {
                updates.retention_value = null;
                updates.expires_at = null;
            }
        }

        // Update password
        if (password !== undefined) {
            if (password === '' || password === null) {
                updates.password_hash = null;
            } else {
                updates.password_hash = await bcrypt.hash(password, 10);
            }
        }

        // Update alias
        if (alias !== undefined) {
            if (alias === '' || alias === null) {
                updates.alias = null;
            } else {
                if (!validateAlias(alias)) {
                    return res.status(400).json({ error: 'Invalid alias. Use lowercase letters, numbers, hyphens, underscores. Max 40 chars.' });
                }
                const existing = await db.execute({
                    sql: 'SELECT id FROM uploads WHERE alias = ? AND id != ? AND deleted = 0',
                    args: [alias, upload.id],
                });
                if (existing.rows.length > 0) {
                    return res.status(409).json({ error: 'Alias already taken' });
                }
                updates.alias = alias;
            }
        }

        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ error: 'No valid fields to update' });
        }

        const setClauses = Object.keys(updates).map(k => `${k} = ?`).join(', ');
        const values = Object.values(updates);

        await db.execute({
            sql: `UPDATE uploads SET ${setClauses} WHERE id = ?`,
            args: [...values, upload.id],
        });

        res.json({ success: true, updated: Object.keys(updates) });
    } catch (e) {
        console.error('Update upload error:', e);
        res.status(500).json({ error: 'Update failed' });
    }
});

// DELETE /api/upload/:id - delete upload (by cookie token or admin)
router.delete('/:id', async (req, res) => {
    try {
        const db = getDb();
        const id = req.params.id;

        const result = await db.execute({
            sql: 'SELECT * FROM uploads WHERE (id = ? OR alias = ?) AND deleted = 0',
            args: [id, id],
        });

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Upload not found' });
        }

        const upload = result.rows[0];
        let authorized = false;

        // Admin session check
        if (req.session && req.session.isAdmin) {
            authorized = true;
        }

        // Delete token check
        if (!authorized) {
            const token = req.cookies?.delete_token;
            if (token) {
                const valid = await verifyDeleteToken(token, upload.delete_token_hash);
                if (valid) {
                    authorized = true;
                }
            }
        }

        if (!authorized) {
            return res.status(403).json({ error: 'Not authorized to delete this upload' });
        }

        const uploadDir = fs.existsSync('/app') ? '/app/uploads' : path.join(process.cwd(), 'uploads');
        const { deleteUploadFiles } = await import('../utils/cleanup.js');
        await deleteUploadFiles(upload.id, uploadDir);

        await db.execute({
            sql: 'UPDATE uploads SET deleted = 1 WHERE id = ?',
            args: [upload.id],
        });

        res.json({ success: true });
    } catch (e) {
        console.error('Delete upload error:', e);
        res.status(500).json({ error: 'Delete failed' });
    }
});

export default router;
