import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import { createReadStream, createWriteStream } from 'fs';
import path from 'path';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Shared secret between the primary backend and this server (used for the
// internal API). A strong value MUST be provided in production.
const PRIVATE_KEY =
    process.env.UPLOAD_SERVER_PRIVATE_KEY || process.env.PRIVATE_KEY || 'insecure-dev-key';

// Publicly reachable base URL used when generating browser-facing upload /
// download URLs. In docker-compose this should be the externally reachable
// address of this service (e.g. https://uploads.example.com).
export const PUBLIC_URL = (
    process.env.UPLOAD_SERVER_PUBLIC_URL ||
    process.env.PUBLIC_URL ||
    ''
).replace(/\/+$/, '');

export const DATA_DIR =
    process.env.UPLOAD_SERVER_DATA_DIR || process.env.DATA_DIR || './data';

// ---------------------------------------------------------------------------
// Derived secrets (one env var drives everything, with optional overrides)
// ---------------------------------------------------------------------------

function sha256(input) {
    return crypto.createHash('sha256').update(String(input)).digest();
}

// Secret used to sign URL tokens. Derived from the private key so a leaked URL
// token can never be used as the internal API key.
const TOKEN_SECRET = sha256(`${PRIVATE_KEY}:shareme-url-token`);

// AES-256 key used to encrypt files at rest.
const ENCRYPTION_KEY = process.env.UPLOAD_SERVER_ENCRYPTION_KEY
    ? sha256(process.env.UPLOAD_SERVER_ENCRYPTION_KEY)
    : sha256(`${PRIVATE_KEY}:shareme-encryption`);

// ---------------------------------------------------------------------------
// Internal API auth (constant-time comparison)
// ---------------------------------------------------------------------------

function timingSafeEqualStr(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

export function internalAuth(req, res, next) {
    const header = req.headers.authorization || '';
    const key = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!key || !timingSafeEqualStr(key, PRIVATE_KEY)) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
}

// ---------------------------------------------------------------------------
// Signed URL tokens
// ---------------------------------------------------------------------------

export function signUrlToken(payload, ttlSeconds) {
    return jwt.sign(payload, TOKEN_SECRET, { expiresIn: ttlSeconds });
}

export function verifyUrlToken(token) {
    return jwt.verify(token, TOKEN_SECRET);
}

export function extractToken(req) {
    if (req.query && req.query.token) return String(req.query.token);
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) return header.slice(7);
    return null;
}

// ---------------------------------------------------------------------------
// Encryption at rest (AES-256-GCM, streaming)
//
// On-disk format: [iv:12][ciphertext][authTag:16]
// ---------------------------------------------------------------------------

export function getFilesDir() {
    const dir = path.join(DATA_DIR, 'files');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

export function fileEncPath(uploadId, fileId) {
    return path.join(getFilesDir(), uploadId, `${fileId}.enc`);
}

export async function encryptStreamToDisk(inputStream, destPath) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
    const out = createWriteStream(destPath);
    out.write(iv);
    inputStream.pipe(cipher).pipe(out);

    await new Promise((resolve, reject) => {
        out.on('finish', resolve);
        out.on('error', reject);
        inputStream.on('error', reject);
        cipher.on('error', reject);
    });

    const tag = cipher.getAuthTag();
    await fs.promises.appendFile(destPath, tag);
}

// Reads `length` bytes at `start` offset. (fs.readFileSync does not reliably
// honor start/end with a path, so we use an fd-based read.)
function readBytes(filePath, start, length) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, start);
        return buf;
    } finally {
        fs.closeSync(fd);
    }
}

// Returns a readable stream of the decrypted file contents. Useful for piping
// into archiver or other consumers that aren't an HTTP response.
export function createDecryptReadStream(srcPath, plaintextSize = null) {
    const stat = fs.statSync(srcPath);
    const fileSize = stat.size;
    const HEADER_LEN = 12;
    const TAG_LEN = 16;

    if (fileSize < HEADER_LEN + TAG_LEN) {
        throw new Error('Encrypted file is corrupt (too small)');
    }

    const iv = readBytes(srcPath, 0, HEADER_LEN);
    const tag = readBytes(srcPath, fileSize - TAG_LEN, TAG_LEN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
    decipher.setAuthTag(tag);

    const body = createReadStream(srcPath, {
        start: HEADER_LEN,
        end: fileSize - TAG_LEN - 1,
    });

    return body.pipe(decipher);
}

// Streams the decrypted file to `res`. `plaintextSize` is used for
// Content-Length and must come from trusted metadata, not the file header.
export async function decryptFileToResponse(srcPath, res, plaintextSize) {
    const stat = fs.statSync(srcPath);
    const fileSize = stat.size;
    const HEADER_LEN = 12;
    const TAG_LEN = 16;

    if (fileSize < HEADER_LEN + TAG_LEN) {
        throw new Error('Encrypted file is corrupt (too small)');
    }

    const iv = readBytes(srcPath, 0, HEADER_LEN);
    const tag = readBytes(srcPath, fileSize - TAG_LEN, TAG_LEN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
    decipher.setAuthTag(tag);

    const body = createReadStream(srcPath, {
        start: HEADER_LEN,
        end: fileSize - TAG_LEN - 1,
    });

    if (plaintextSize != null) {
        res.setHeader('Content-Length', plaintextSize);
    }

    body.pipe(decipher).pipe(res);

    await new Promise((resolve, reject) => {
        res.on('finish', resolve);
        res.on('close', resolve);
        res.on('error', reject);
        body.on('error', reject);
        decipher.on('error', reject);
    });
}
