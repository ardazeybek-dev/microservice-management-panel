const { EventEmitter } = require('events');

jest.mock('amqplib', () => ({ connect: jest.fn() }));

const amqp = require('amqplib');
const { pool } = require('../src/config/db');
const { connectRabbitMQ, disconnectRabbitMQ, getChannel } = require('../src/config/rabbitmq');

function fakeConnection() {
    const channel = Object.assign(new EventEmitter(), {
        assertQueue: jest.fn().mockResolvedValue({}),
        prefetch: jest.fn().mockResolvedValue({}),
        consume: jest.fn().mockResolvedValue({}),
        sendToQueue: jest.fn(),
        ack: jest.fn(),
        nack: jest.fn(),
    });
    const connection = Object.assign(new EventEmitter(), {
        createChannel: jest.fn().mockResolvedValue(channel),
        close: jest.fn().mockResolvedValue(),
    });
    return { connection, channel };
}

beforeEach(() => {
    jest.useFakeTimers();
    amqp.connect.mockReset();
    for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation(() => {});
});

afterEach(async () => {
    await disconnectRabbitMQ();
    jest.useRealTimers();
    jest.restoreAllMocks();
});

afterAll(() => pool.end());

describe('RabbitMQ connection', () => {
    test('picks up a broker that starts after the API', async () => {
        const { connection, channel } = fakeConnection();
        amqp.connect
            .mockRejectedValueOnce(new Error('ECONNREFUSED'))
            .mockRejectedValueOnce(new Error('ECONNREFUSED'))
            .mockResolvedValueOnce(connection);

        await expect(connectRabbitMQ()).rejects.toThrow('ECONNREFUSED');
        expect(getChannel()).toBeNull();

        await jest.advanceTimersByTimeAsync(1_000);
        expect(getChannel()).toBeNull();
        await jest.advanceTimersByTimeAsync(2_000);
        expect(getChannel()).toBe(channel);
    });

    test('reconnects and consumes again after the connection drops', async () => {
        const first = fakeConnection();
        const second = fakeConnection();
        amqp.connect.mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection);

        await connectRabbitMQ();
        first.connection.emit('error', new Error('socket hang up'));
        first.connection.emit('close');
        expect(getChannel()).toBeNull();

        await jest.advanceTimersByTimeAsync(1_000);
        expect(getChannel()).toBe(second.channel);
        expect(second.channel.consume).toHaveBeenCalledTimes(1);
    });

    test('does not reconnect after a deliberate shutdown', async () => {
        const { connection } = fakeConnection();
        amqp.connect.mockResolvedValue(connection);

        await connectRabbitMQ();
        await disconnectRabbitMQ();
        connection.emit('close');

        await jest.advanceTimersByTimeAsync(60_000);
        expect(amqp.connect).toHaveBeenCalledTimes(1);
    });

    test('survives the channel closing while a message is being processed', async () => {
        const { connection, channel } = fakeConnection();
        amqp.connect.mockResolvedValue(connection);
        const closed = () => { throw new Error('Channel closed'); };
        channel.ack.mockImplementation(closed);
        channel.nack.mockImplementation(closed);
        jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ id: 1 }] });

        await connectRabbitMQ();
        const consumer = channel.consume.mock.calls[0][1];
        await expect(consumer({ content: Buffer.from('{}'), properties: {} })).resolves.toBeUndefined();
    });
});
