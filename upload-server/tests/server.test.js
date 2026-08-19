import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEST_DATA_DIR = path.join(__dirname, '..', 'data', 'test-upload-server');
const TEST_PRIVATE_KEY = 'test-private-key-' + crypto.randomBytes(16).toString('hex');

process.env.UPLOAD_SERVER_PRIVATE_KEY = TEST_PRIVATE_KEY;
process.env.UPLOAD_SERVER_PUBLIC_URL = 'http://localhost:9999';
process.env.UPLOAD_SERVER_DATA_DIR = TEST_DATA_DIR;
process.env.NODE_ENV = 'test';

// Clean data dir before importing the app (store/security read env at import)
if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
fs.mkdirSync(TEST_DATA_DIR, { recursive: true });

const { default: app } = await import('../src/index.js');

function auth(key = TEST_PRIVATE_KEY) {
    return { Authorization: 'Bearer ' + key };
}

// Turn an absolute URL (http://host/path?query) into a path usable by supertest
function urlToPath(absoluteUrl) {
    const u = new URL(absoluteUrl);
    return u.pathname + u.search;
}

async function createSession(files) {
    const res = await request(app)
        .post('/api/v1/upload-session')
        .set(auth())
        .send({ uploadId: 'upload-' + crypto.randomBytes(4).toString('hex'), files });
    expect(res.status).toBe(201);
    return res.body;
}

afterAll(async () => {
    // Let any queued session writes finish before removing the data dir.
    const { flushSessionWrites } = await import('../src/store.js');
    await flushSessionWrites();
    if (fs.existsSync(TEST_DATA_DIR)) fs.rmSync(TEST_DATA_DIR, { recursive: true });
});

describe('Internal API — auth', () => {
    test('rejects requests without the private key', async () => {
        const res = await request(app)
            .post('/api/v1/upload-session')
            .send({ uploadId: 'x', files: [{ fileId: 'f1', name: 'a.txt', size: 3 }] });
        expect(res.status).toBe(401);
    });

    test('rejects requests with the wrong private key', async () => {
        const res = await request(app)
            .post('/api/v1/upload-session')
            .set(auth('wrong-key'))
            .send({ uploadId: 'x', files: [{ fileId: 'f1', name: 'a.txt', size: 3 }] });
        expect(res.status).toBe(401);
    });
});

describe('Upload session', () => {
    test('creates a session and returns signed upload URLs', async () => {
        const body = await createSession([
            { fileId: 'f1', name: 'hello.txt', size: 13 },
        ]);
        expect(body.uploadId).toBeDefined();
        expect(body.files).toHaveLength(1);
        expect(body.files[0].uploadUrl).toContain('/u/f1?token=');
    });

    test('rejects a session without files', async () => {
        const res = await request(app)
            .post('/api/v1/upload-session')
            .set(auth())
            .send({ uploadId: 'x', files: [] });
        expect(res.status).toBe(400);
    });

    test('rejects a duplicate session', async () => {
        const uploadId = 'dup-' + crypto.randomBytes(4).toString('hex');
        await request(app)
            .post('/api/v1/upload-session')
            .set(auth())
            .send({ uploadId, files: [{ fileId: 'f1', name: 'a.txt', size: 3 }] });
        const res = await request(app)
            .post('/api/v1/upload-session')
            .set(auth())
            .send({ uploadId, files: [{ fileId: 'f2', name: 'b.txt', size: 3 }] });
        expect(res.status).toBe(409);
    });

    test('rejects a session exceeding the byte budget', async () => {
        const res = await request(app)
            .post('/api/v1/upload-session')
            .set(auth())
            .send({ uploadId: 'x', files: [{ fileId: 'f1', name: 'a.txt', size: 100 }], maxBytes: 50 });
        expect(res.status).toBe(400);
    });
});

describe('Public upload & verify', () => {
    test('uploads a file with the signed token and verifies it', async () => {
        const session = await createSession([
            { fileId: 'up1', name: 'plain.txt', size: 5 },
        ]);
        const uploadUrl = session.files[0].uploadUrl;

        const upRes = await request(app)
            .post(urlToPath(uploadUrl))
            .attach('file', Buffer.from('hello'), 'plain.txt');
        expect(upRes.status).toBe(201);

        const verifyRes = await request(app)
            .post('/api/v1/verify')
            .set(auth())
            .send({ uploadId: session.uploadId });
        expect(verifyRes.status).toBe(200);
        expect(verifyRes.body.files[0].uploaded).toBe(true);
    });

    test('rejects upload without a token', async () => {
        const res = await request(app)
            .post('/u/somefile')
            .attach('file', Buffer.from('nope'), 'nope.txt');
        expect(res.status).toBe(401);
    });

    test('rejects upload with a token for a different file', async () => {
        const session = await createSession([
            { fileId: 'aa', name: 'a.txt', size: 5 },
            { fileId: 'bb', name: 'b.txt', size: 5 },
        ]);
        const uploadUrlA = session.files[0].uploadUrl;
        const u = new URL(uploadUrlA);
        const tampered = `/u/bb${u.search}`;
        const res = await request(app)
            .post(tampered)
            .attach('file', Buffer.from('hello'), 'a.txt');
        expect(res.status).toBe(403);
    });

    test('rejects re-uploading the same file', async () => {
        const session = await createSession([
            { fileId: 'again', name: 'a.txt', size: 5 },
        ]);
        const uploadUrl = session.files[0].uploadUrl;
        await request(app).post(urlToPath(uploadUrl)).attach('file', Buffer.from('hello'), 'a.txt');
        const second = await request(app).post(urlToPath(uploadUrl)).attach('file', Buffer.from('hello'), 'a.txt');
        expect(second.status).toBe(409);
    });
});

describe('Encryption at rest', () => {
    test('stored file is encrypted (not plaintext)', async () => {
        const session = await createSession([
            { fileId: 'enc1', name: 'secret.txt', size: 13 },
        ]);
        const content = 'top secret!!!';
        await request(app)
            .post(urlToPath(session.files[0].uploadUrl))
            .attach('file', Buffer.from(content), 'secret.txt');

        const encPath = path.join(TEST_DATA_DIR, 'files', session.uploadId, 'enc1.enc');
        expect(fs.existsSync(encPath)).toBe(true);
        const stored = fs.readFileSync(encPath);
        expect(stored.includes(Buffer.from(content))).toBe(false);
        expect(stored.length).toBe(Buffer.byteLength(content) + 28); // iv + tag
    });
});

describe('Public download', () => {
    test('downloads the decrypted file with the signed download token', async () => {
        const session = await createSession([
            { fileId: 'dl1', name: 'download.txt', size: 5 },
        ]);
        const content = 'hello';
        await request(app)
            .post(urlToPath(session.files[0].uploadUrl))
            .attach('file', Buffer.from(content), 'download.txt');

        const dlRes = await request(app)
            .post('/api/v1/download-request')
            .set(auth())
            .send({ fileIds: ['dl1'] });
        expect(dlRes.status).toBe(200);
        const downloadUrl = dlRes.body.files[0].downloadUrl;

        const res = await request(app)
            .get(urlToPath(downloadUrl))
            .buffer(true)
            .parse((r, cb) => {
                const chunks = [];
                r.on('data', (c) => chunks.push(c));
                r.on('end', () => cb(null, Buffer.concat(chunks)));
            });
        expect(res.status).toBe(200);
        expect(res.body.toString()).toBe(content);
        expect(res.headers['content-disposition']).toContain('download.txt');
    });

    test('rejects download without a token', async () => {
        const res = await request(app).get('/f/nope');
        expect(res.status).toBe(401);
    });
});

describe('ZIP download', () => {
    test('downloads all files as a zip', async () => {
        const session = await createSession([
            { fileId: 'z1', name: 'a.txt', size: 3 },
            { fileId: 'z2', name: 'b.txt', size: 3 },
        ]);
        await request(app).post(urlToPath(session.files[0].uploadUrl)).attach('file', Buffer.from('aaa'), 'a.txt');
        await request(app).post(urlToPath(session.files[1].uploadUrl)).attach('file', Buffer.from('bbb'), 'b.txt');

        const zipRes = await request(app)
            .post('/api/v1/download-request')
            .set(auth())
            .send({ uploadId: session.uploadId, zip: true });
        expect(zipRes.status).toBe(200);
        expect(zipRes.body.zipUrl).toContain('/z/');

        const res = await request(app)
            .get(urlToPath(zipRes.body.zipUrl))
            .buffer(true)
            .parse((r, cb) => {
                const chunks = [];
                r.on('data', (c) => chunks.push(c));
                r.on('end', () => cb(null, Buffer.concat(chunks)));
            });
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toBe('application/zip');
        // ZIP local file headers for both entries
        expect(res.body.includes(Buffer.from('a.txt'))).toBe(true);
        expect(res.body.includes(Buffer.from('b.txt'))).toBe(true);
    });
});

describe('Delete', () => {
    test('deletes session files', async () => {
        const session = await createSession([
            { fileId: 'del1', name: 'a.txt', size: 3 },
        ]);
        await request(app).post(urlToPath(session.files[0].uploadUrl)).attach('file', Buffer.from('aaa'), 'a.txt');

        const encPath = path.join(TEST_DATA_DIR, 'files', session.uploadId, 'del1.enc');
        expect(fs.existsSync(encPath)).toBe(true);

        const res = await request(app).delete(`/api/v1/upload/${session.uploadId}`).set(auth());
        expect(res.status).toBe(200);
        expect(fs.existsSync(encPath)).toBe(false);
    });
});
