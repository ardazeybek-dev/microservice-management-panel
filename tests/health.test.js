const request = require('supertest');
const { createApp } = require('../src/app');
const { pool } = require('../src/config/db');

const app = createApp();

afterEach(() => jest.restoreAllMocks());
afterAll(() => pool.end());

describe('health endpoints', () => {
    test('GET /ready answers 200 when the database and schema are available', async () => {
        const res = await request(app).get('/ready');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ready' });
    });

    test('a database outage fails readiness but not liveness', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(pool, 'query').mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1:5432'));

        const ready = await request(app).get('/ready');
        expect(ready.status).toBe(503);
        // The cause goes to the log, not to an unauthenticated caller.
        expect(JSON.stringify(ready.body)).not.toContain('10.0.0.1');

        expect((await request(app).get('/health')).status).toBe(200);
    });
});
