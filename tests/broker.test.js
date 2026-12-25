/**
 * What happens to messages, against a real broker. Runs only when
 * TEST_RABBITMQ_URL is given, because it empties task_queue: point it at a
 * throwaway broker, never at the one a dev server uses.
 */
const amqp = require('amqplib');
const { DatabaseError } = require('pg');
const { app, pool, request, createUserAndLogin, resetPermissions, auth } = require('./helpers');
const { connectRabbitMQ, disconnectRabbitMQ, TASK_QUEUE, FAILED_QUEUE } = require('../src/config/rabbitmq');

const live = process.env.TEST_RABBITMQ_URL ? describe : describe.skip;

let connection;
let channel;

const recordsWith = async (task) =>
    (await pool.query('SELECT id FROM records WHERE data @> $1', [{ task }])).rowCount;

async function eventually(check, what) {
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
        const value = await check();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${what}`);
}

const publish = (content) => channel.sendToQueue(TASK_QUEUE, Buffer.from(content), { persistent: true });
const failedMessage = () => eventually(() => channel.get(FAILED_QUEUE, { noAck: true }), 'a failed message');

live('messages on task_queue', () => {
    beforeAll(async () => {
        connection = await amqp.connect(process.env.TEST_RABBITMQ_URL);
        channel = await connection.createChannel();
        await connectRabbitMQ();
        await channel.purgeQueue(FAILED_QUEUE);
        await channel.purgeQueue(TASK_QUEUE);
    });

    beforeEach(() => {
        for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation(() => {});
    });

    afterEach(() => jest.restoreAllMocks());

    afterAll(async () => {
        await disconnectRabbitMQ();
        await connection.close();
    });

    test('a request makes the full round trip and is stored', async () => {
        await resetPermissions();
        const { token } = await createUserAndLogin('Supervisor');
        const res = await request(app).get('/rpc-test').set(auth(token));

        expect(res.status).toBe(200);
        const { rowCount } = await pool.query('SELECT 1 FROM records WHERE id = $1', [res.body.response.recordId]);
        expect(rowCount).toBe(1);
    });

    test('a message is not lost when the database is briefly away', async () => {
        const down = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        const stopping = Object.assign(new DatabaseError('terminating connection', 0, 'error'), { code: '57P01' });
        const query = jest.spyOn(pool, 'query').mockRejectedValueOnce(down).mockRejectedValueOnce(stopping);

        publish(JSON.stringify({ task: 'survives' }));

        await eventually(() => query.mock.calls.length >= 3, 'the third attempt');
        await eventually(() => recordsWith('survives'), 'the record');
        expect(await recordsWith('survives')).toBe(1);
        expect(await channel.get(FAILED_QUEUE, { noAck: true })).toBe(false);
    });

    test('a message that can never be stored is set aside with the reason', async () => {
        publish('{ not json');
        const broken = await failedMessage();
        expect(broken.content.toString()).toBe('{ not json');
        expect(broken.properties.headers['x-error']).toMatch(/JSON/);

        // Valid JSON, but PostgreSQL cannot keep a NUL inside JSONB.
        publish(JSON.stringify({ task: 'nul', text: 'a\0b' }));
        expect((await failedMessage()).properties.headers['x-error']).toMatch(/Unicode/i);

        // And the queue moves on.
        publish(JSON.stringify({ task: 'next' }));
        await eventually(() => recordsWith('next'), 'the next record');
    });
});

afterAll(() => pool.end());
