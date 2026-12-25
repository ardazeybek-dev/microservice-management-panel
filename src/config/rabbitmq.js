const { setTimeout: wait } = require('timers/promises');
const amqp = require('amqplib');
const { DatabaseError } = require('pg');
const { pool } = require('./db');

const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://localhost';
const TASK_QUEUE = 'task_queue';
/** Messages that can never be stored, kept with the reason so that someone can look at them. */
const FAILED_QUEUE = `${TASK_QUEUE}.failed`;

/** How long a message waits before it is tried again while the database is away. */
const TASK_RETRY_MS = Number(process.env.TASK_RETRY_MS) || 5_000;
/** Without a limit the broker hands over the whole backlog at once, and a retry would hold all of it. */
const PREFETCH = 20;

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

let connection = null;
let channel = null;
let retryTimer = null;
let retries = 0;
let stopped = false;

/**
 * Whether the same message can succeed later. PostgreSQL answered with a code
 * for its data (22xxx, 23xxx and so on) when the message itself is the problem.
 * A lost connection (08), a rolled back transaction (40), full resources (53),
 * an operator's restart (57) and anything that is not from PostgreSQL pass.
 */
function isTemporary(err) {
    if (err instanceof SyntaxError) return false;
    return !(err instanceof DatabaseError) || /^(08|40|53|57)/.test(err.code);
}

/**
 * Persists one message and, when it carries a replyTo queue, sends the result
 * back — that is the RPC half.
 *
 * `ch` is the channel the message arrived on. A delivery can only be
 * acknowledged there, so a reconnect in the middle must not swap it out.
 */
async function handleTask(ch, msg) {
    try {
        const payload = JSON.parse(msg.content.toString());
        const result = await pool.query(
            'INSERT INTO records (data) VALUES ($1) RETURNING id',
            [payload]
        );

        if (msg.properties.replyTo) {
            ch.sendToQueue(
                msg.properties.replyTo,
                Buffer.from(JSON.stringify({
                    result: 'PROCESSED AND LOGGED TO DATABASE',
                    recordId: result.rows[0].id,
                })),
                { correlationId: msg.properties.correlationId }
            );
        }
        ch.ack(msg);
    } catch (err) {
        console.error('Queue processing error:', err.message);
        try {
            if (isTemporary(err)) {
                await wait(TASK_RETRY_MS);
                ch.nack(msg, false, true);
            } else {
                // Requeueing would loop forever and dropping would hide the loss.
                ch.sendToQueue(FAILED_QUEUE, msg.content, { persistent: true, headers: { 'x-error': err.message } });
                ch.ack(msg);
            }
        } catch {
            // The channel closed while the message was being processed. The
            // broker redelivers anything that was never acknowledged.
        }
    }
}

async function open() {
    const conn = await amqp.connect(RABBITMQ_URL);

    // Attached before anything else can fail: without an 'error' listener a
    // dropped connection would crash the process.
    conn.on('error', (err) => console.error('RabbitMQ connection error:', err.message));
    conn.on('close', () => {
        if (connection !== conn) return;
        connection = null;
        channel = null;
        if (stopped) return;
        console.warn('RabbitMQ connection closed.');
        scheduleReconnect();
    });

    try {
        const ch = await conn.createChannel();
        ch.on('error', (err) => console.error('RabbitMQ channel error:', err.message));
        await ch.assertQueue(TASK_QUEUE, { durable: true });
        await ch.assertQueue(FAILED_QUEUE, { durable: true });
        await ch.prefetch(PREFETCH);
        await ch.consume(TASK_QUEUE, (msg) => (msg ? handleTask(ch, msg) : undefined));

        connection = conn;
        channel = ch;
        retries = 0;
    } catch (err) {
        await conn.close().catch(() => {});
        throw err;
    }

    console.log('Connected to RabbitMQ successfully.');
    return channel;
}

/** Retries with exponential backoff until it succeeds or the app shuts down. */
function scheduleReconnect() {
    if (stopped || retryTimer) return;
    const delay = Math.min(RETRY_MIN_MS * 2 ** retries, RETRY_MAX_MS);
    retries += 1;

    retryTimer = setTimeout(async () => {
        retryTimer = null;
        try {
            await open();
        } catch (err) {
            console.error('RabbitMQ reconnect failed:', err.message);
            scheduleReconnect();
        }
    }, delay);
    retryTimer.unref();
}

/**
 * Connects and starts consuming task_queue. Rejects when the first attempt
 * fails, but keeps retrying in the background, so a broker that starts later
 * than the API is picked up without a restart.
 */
async function connectRabbitMQ() {
    stopped = false;
    try {
        return await open();
    } catch (err) {
        scheduleReconnect();
        throw err;
    }
}

async function disconnectRabbitMQ() {
    stopped = true;
    clearTimeout(retryTimer);
    retryTimer = null;
    const conn = connection;
    connection = null;
    channel = null;
    if (conn) await conn.close().catch(() => {});
}

function getChannel() {
    return channel;
}

module.exports = { connectRabbitMQ, disconnectRabbitMQ, getChannel, TASK_QUEUE, FAILED_QUEUE };
