import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEST_UPLOAD_DIR = path.join(__dirname, '..', 'data', 'test-uploads-us');
const TEST_DB_PATH = path.join(__dirname, '..', 'data', 'test-upload-server.db');

const PRIVATE_KEY = 'test-private-key-upload-server';

process.env.UPLOAD_DIRECTORY = TEST_UPLOAD_DIR;
process.env.DATABASE_PATH = TEST_DB_PATH;
process.env.UPLOAD_SERVER_PRIVATE_KEY = PRIVATE_KEY;
process.env.SESSION_SECRET = 'test-session-' + crypto.randomBytes(16).toString('hex');
process.env.PORT = '0';

// Clean up before tests
if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
if (fs.existsSync(TEST_UPLOAD_DIR)) fs.rmSync(TEST_UPLOAD_DIR, { recursive: true });
fs.mkdirSync(TEST_UPLOAD_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// In-process fake upload server implementing the same HTTP contract as the
// real upload-server package. The backend talks to it over real HTTP, which
// also exercises the uploadServer client.
// ---------------------------------------------------------------------------
const sessions = new Map();
const callLog = { deletes: [], downloads: [] };
let serverUrl = '';

const fakeApp = express();
fakeApp.use(express.json());
fakeApp.use((req, res, next) => {
    if (req.headers.authorization !== 'Bearer ' + PRIVATE_KEY) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
});

fakeApp.post('/api/v1/upload-session', (req, res) => {
    const { uploadId, files } = req.body;
    sessions.set(uploadId, { files: files.map((f) => ({ ...f, uploaded: false })) });
    res.status(201).json({
        uploadId,
        expiresAt: null,
        files: files.map((f) => ({
            fileId: f.fileId,
            name: f.name,
            size: f.size,
            uploadUrl: `${serverUrl}/u/${f.fileId}?token=fake-upload-token`,
            uploadUrlExpiresAt: new Date(Date.now() + 600000).toISOString(),
        })),
    });
});

fakeApp.post('/api/v1/verify', (req, res) => {
    const session = sessions.get(req.body.uploadId);
    if (!session) return res.status(404).json({ error: 'Upload session not found' });
    res.json({
        uploadId: req.body.uploadId,
        completed: false,
        files: session.files.map((f) => ({ fileId: f.fileId, name: f.name, size: f.size, uploaded: true })),
    });
});

fakeApp.post('/api/v1/download-request', (req, res) => {
    if (req.body.zip) {
        callLog.downloads.push('zip:' + req.body.uploadId);
        return res.json({ zipUrl: `${serverUrl}/z/${req.body.uploadId}?token=fake-zip-token` });
    }
    const fileIds = req.body.fileIds || [];
    callLog.downloads.push(...fileIds);
    res.json({
        files: fileIds.map((id) => ({
            fileId: id,
            name: 'file',
            size: 1,
            downloadUrl: `${serverUrl}/f/${id}?token=fake-dl-token`,
        })),
    });
});

fakeApp.delete('/api/v1/upload/:uploadId', (req, res) => {
    callLog.deletes.push(req.params.uploadId);
    sessions.delete(req.params.uploadId);
    res.json({ success: true });
});

// Start the fake server and capture its URL before importing the backend app.
const fakeHttp = fakeApp.listen(0);
const fakePort = fakeHttp.address().port;
serverUrl = `http://127.0.0.1:${fakePort}`;
process.env.UPLOAD_SERVER_URL = serverUrl;

const { default: app } = await import('../src/index.js');

function extractCookies(res) {
    const setCookie = res.headers['set-cookie'];
    if (!setCookie) return [];
    return setCookie.map((c) => c.split(';')[0]);
}

function cookieHeader(cookies) {
    return cookies.join('; ');
}

beforeEach(() => {
    sessions.clear();
    callLog.deletes.length = 0;
    callLog.downloads.length = 0;
});

afterAll(async () => {
    await new Promise((resolve) => fakeHttp.close(resolve));
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
    if (fs.existsSync(TEST_UPLOAD_DIR)) fs.rmSync(TEST_UPLOAD_DIR, { recursive: true });
});

describe('Client config', () => {
    test('GET /api/config advertises the upload server when enabled', async () => {
        const res = await request(app).get('/api/config');
        expect(res.status).toBe(200);
        expect(res.body.uploadServer.enabled).toBe(true);
        expect(res.body.uploadServer.url).toBe(serverUrl);
    });
});

describe('Offloaded upload flow', () => {
    test('POST /api/upload/request returns signed upload URLs without file bytes', async () => {
        const res = await request(app)
            .post('/api/upload/request')
            .send({
                files: [{ name: 'a.txt', size: 5 }, { name: 'b.txt', size: 7 }],
                retention_type: 'permanent',
            });
        expect(res.status).toBe(201);
        expect(res.body.id).toBeDefined();
        expect(res.body.fileCount).toBe(2);
        expect(res.body.files).toHaveLength(2);
        expect(res.body.files[0].uploadUrl).toContain('/u/');
        expect(res.body.files[0].originalName).toBe('a.txt');

        // delete token cookie set for completing/deleting later
        const cookies = extractCookies(res);
        expect(cookies.some((c) => c.startsWith('delete_token='))).toBe(true);

        // the upload session was created on the upload server
        expect(sessions.has(res.body.id)).toBe(true);
        expect(sessions.get(res.body.id).files).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'a.txt', size: 5 }),
            expect.objectContaining({ name: 'b.txt', size: 7 }),
        ]));
    });

    test('POST /api/upload/request rejects invalid file metadata', async () => {
        const res = await request(app)
            .post('/api/upload/request')
            .send({ files: [{ name: '', size: 'not-a-number' }], retention_type: 'permanent' });
        expect(res.status).toBe(400);
    });

    test('POST /api/upload/complete finalizes an upload with the delete token', async () => {
        const reqRes = await request(app)
            .post('/api/upload/request')
            .send({ files: [{ name: 'c.txt', size: 4 }], retention_type: 'permanent' });
        const uploadId = reqRes.body.id;
        const cookies = extractCookies(reqRes);

        const res = await request(app)
            .post('/api/upload/complete')
            .set('Cookie', cookieHeader(cookies))
            .send({ uploadId });
        expect(res.status).toBe(200);
        expect(res.body.sharePath).toBe(`/d/${uploadId}`);
        expect(res.body.fileCount).toBe(1);
        expect(sessions.get(uploadId)).toBeDefined();
    });

    test('POST /api/upload/complete rejects without the delete token', async () => {
        const reqRes = await request(app)
            .post('/api/upload/request')
            .send({ files: [{ name: 'd.txt', size: 4 }], retention_type: 'permanent' });
        const uploadId = reqRes.body.id;

        const res = await request(app)
            .post('/api/upload/complete')
            .send({ uploadId });
        expect(res.status).toBe(403);
    });
});

describe('Metadata with upload-server download URLs', () => {
    let uploadId;
    let cookies;

    beforeAll(async () => {
        const reqRes = await request(app)
            .post('/api/upload/request')
            .send({ files: [{ name: 'meta.txt', size: 5 }], retention_type: 'permanent' });
        uploadId = reqRes.body.id;
        cookies = extractCookies(reqRes);
        await request(app)
            .post('/api/upload/complete')
            .set('Cookie', cookieHeader(cookies))
            .send({ uploadId });
    });

    test('GET /api/upload/:id attaches signed download URLs to files', async () => {
        const res = await request(app).get(`/api/upload/${uploadId}`);
        expect(res.status).toBe(200);
        expect(res.body.files).toHaveLength(1);
        expect(res.body.files[0].downloadUrl).toContain('/f/');
        expect(callLog.downloads).toContain(res.body.files[0].id);
    });
});

describe('Downloads redirect to the upload server', () => {
    let uploadId;
    let fileId;
    let cookies;

    beforeAll(async () => {
        const reqRes = await request(app)
            .post('/api/upload/request')
            .send({ files: [{ name: 'redir.txt', size: 5 }], retention_type: 'permanent' });
        uploadId = reqRes.body.id;
        cookies = extractCookies(reqRes);
        await request(app)
            .post('/api/upload/complete')
            .set('Cookie', cookieHeader(cookies))
            .send({ uploadId });

        const meta = await request(app).get(`/api/upload/${uploadId}`);
        fileId = meta.body.files[0].id;
    });

    test('GET /api/file/:fileId redirects to the signed upload-server URL', async () => {
        const res = await request(app).get(`/api/file/${fileId}`);
        expect(res.status).toBe(302);
        expect(res.headers.location).toContain(`/f/${fileId}`);
        expect(callLog.downloads).toContain(fileId);
    });

    test('GET /api/upload/:id/zip redirects to a signed zip URL', async () => {
        const res = await request(app).get(`/api/upload/${uploadId}/zip`);
        expect(res.status).toBe(302);
        expect(res.headers.location).toContain(`/z/${uploadId}`);
        expect(callLog.downloads).toContain('zip:' + uploadId);
    });
});

describe('Delete purges the upload server', () => {
    test('DELETE /api/upload/:id calls deleteUpload on the upload server', async () => {
        const reqRes = await request(app)
            .post('/api/upload/request')
            .send({ files: [{ name: 'del.txt', size: 4 }], retention_type: 'permanent' });
        const uploadId = reqRes.body.id;
        const cookies = extractCookies(reqRes);
        await request(app)
            .post('/api/upload/complete')
            .set('Cookie', cookieHeader(cookies))
            .send({ uploadId });

        const res = await request(app)
            .delete(`/api/upload/${uploadId}`)
            .set('Cookie', cookieHeader(cookies));
        expect(res.status).toBe(200);
        expect(callLog.deletes).toContain(uploadId);
    });
});
