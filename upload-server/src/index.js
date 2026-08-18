import express from 'express';
import routes from './routes.js';
import { cleanupExpiredSessions } from './store.js';

const PORT = parseInt(process.env.PORT, 10) || 8080;

const app = express();
app.use(express.json({ limit: '1mb' }));

// CORS — browsers upload/download directly to this server, usually from a
// different origin than the primary app. The signed URL tokens are the
// security boundary, so allowing any origin is safe for the public endpoints.
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }
    next();
});

app.use(routes);

// Periodically clean up expired upload sessions and their encrypted files.
const CLEANUP_INTERVAL = 15 * 60 * 1000; // 15 minutes
setInterval(() => {
    try {
        cleanupExpiredSessions();
    } catch (e) {
        console.error('Session cleanup error:', e.message);
    }
}, CLEANUP_INTERVAL);
cleanupExpiredSessions();

if (process.env.NODE_ENV !== 'test') {
    app.listen(PORT, () => {
        console.log(`Share.Me upload server listening on http://localhost:${PORT}`);
    });
}

export default app;
