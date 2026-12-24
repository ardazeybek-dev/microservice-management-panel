require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { createApp } = require('./src/app');
const { pool } = require('./src/config/db');
const { connectRabbitMQ, disconnectRabbitMQ } = require('./src/config/rabbitmq');
const { connectRedis, disconnectRedis, isConfigured } = require('./src/config/redis');

const port = process.env.PORT || 3006;

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const DB_WAIT_MS = 60_000;
const DB_RETRY_MS = 2_000;

/** The database often starts at the same time as the API, so give it a minute. */
async function waitForDatabase() {
    const deadline = Date.now() + DB_WAIT_MS;
    for (;;) {
        try {
            await pool.query('SELECT 1');
            return;
        } catch (err) {
            if (Date.now() + DB_RETRY_MS > deadline) throw err;
            console.warn('Waiting for PostgreSQL:', err.message);
            await new Promise((resolve) => setTimeout(resolve, DB_RETRY_MS));
        }
    }
}

async function start() {
    try {
        await waitForDatabase();
        console.log('Connected to PostgreSQL successfully.');
    } catch (err) {
        console.error('Could not connect to PostgreSQL:', err.message);
        process.exit(1);
    }

    // The broker is optional at boot: everything except /rpc-test still works
    // without it, and /rpc-test answers 503 until a background retry succeeds.
    try {
        await connectRabbitMQ();
    } catch (err) {
        console.error('Could not connect to RabbitMQ:', err.message);
        console.error('The server will start, but /rpc-test will return 503.');
    }

    // Redis is a cache and nothing more: without it every permission lookup
    // simply goes to PostgreSQL, exactly as it did before the cache existed.
    if (isConfigured()) {
        try {
            await connectRedis();
            console.log('Connected to Redis; permission lookups are cached.');
        } catch (err) {
            console.error('Could not connect to Redis:', err.message);
            console.error('The server will start and read permissions from PostgreSQL.');
        }
    } else {
        console.log('REDIS_URL is not set; permission caching is disabled.');
    }

    const server = createApp().listen(port, () => {
        console.log(`Backend is ready at http://localhost:${port}`);
    });

    const shutdown = async (signal) => {
        console.log(`\n${signal} received, shutting down.`);
        server.close(() =>
            Promise.allSettled([disconnectRabbitMQ(), disconnectRedis()])
                .then(() => pool.end())
                .then(() => process.exit(0))
        );
        setTimeout(() => process.exit(1), 10_000).unref();
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

start();
