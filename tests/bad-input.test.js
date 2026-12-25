const {
    app,
    pool,
    request,
    createUserAndLogin,
    bootstrapSupervisorToken,
    resetPermissions,
    uniqueEmail,
    auth,
} = require('./helpers');

// Every request here is the caller's mistake. A 500 would blame the server,
// page whoever is on call, and tell the caller nothing about what to fix.
let supervisor;

beforeAll(async () => {
    await resetPermissions();
    supervisor = await createUserAndLogin('Supervisor');
    jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterAll(async () => {
    jest.restoreAllMocks();
    await pool.end();
});

const post = (url, body) => request(app).post(url).set(auth(supervisor.token)).send(body);
const get = (url) => request(app).get(url).set(auth(supervisor.token));

describe('request bodies', () => {
    it('answers 400 to a body that is not JSON', async () => {
        const res = await request(app).post('/auth/login')
            .set('Content-Type', 'application/json')
            .send('{"email": ');
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/json/i);
    });

    it('answers 413 to a body above the size limit', async () => {
        const res = await post('/records', { data: { text: 'x'.repeat(1_100_000) } });
        expect(res.status).toBe(413);
        expect(res.body.error).toMatch(/large/i);
    });
});

describe('records', () => {
    it('refuses an array, which is not a JSON object', async () => {
        expect((await post('/records', { data: [1, 2] })).status).toBe(400);
    });

    it('refuses text PostgreSQL cannot store', async () => {
        expect((await post('/records', { data: { note: 'a\u0000b' } })).status).toBe(400);
    });

    it('treats a negative limit as the smallest page', async () => {
        const res = await get('/records?limit=-5');
        expect(res.status).toBe(200);
        expect(res.body.limit).toBe(1);
    });

    it('answers 400 to an offset no table can reach', async () => {
        expect((await get('/records?offset=99999999999999999999')).status).toBe(400);
    });
});

describe('accounts', () => {
    it.each([
        ['a numeric password', { email: 'a@example.test', password: 12345678, role: 'Student' }],
        ['a list as the email', { email: ['a@example.test'], password: 'TestPassword123', role: 'Student' }],
    ])('refuses %s', async (_label, body) => {
        expect((await post('/auth/register', body)).status).toBe(400);
        expect((await request(app).post('/auth/login').send(body)).status).toBe(400);
    });

    it('refuses a password longer than bcrypt reads', async () => {
        // bcrypt stops at 72 bytes, so everything after that would be ignored
        // at login without anyone being told.
        const res = await post('/auth/register', {
            email: uniqueEmail(),
            password: 'ş'.repeat(40),
            role: 'Student',
        });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/72/);
    });

    it('refuses an email longer than the column', async () => {
        const res = await post('/auth/register', {
            email: `${'a'.repeat(300)}@example.test`,
            password: 'TestPassword123',
            role: 'Student',
        });
        expect(res.status).toBe(400);
    });
});

describe('ids and permission lists', () => {
    it('answers 400 to ids outside the integer range', async () => {
        const token = await bootstrapSupervisorToken();
        const removed = await request(app).delete('/documents/99999999999').set(auth(token));
        const saved = await request(app).put('/admin/permissions/99999999999')
            .set(auth(token))
            .send({ permissions: [] });
        expect([removed.status, saved.status]).toEqual([400, 400]);
    });

    it('does not read a number out of the start of an id', async () => {
        const token = await bootstrapSupervisorToken();
        const created = await post('/documents', { title: 'Keep me', content: 'Still here.' });
        expect(created.status).toBe(201);

        const removed = await request(app).delete(`/documents/${created.body.id}abc`).set(auth(token));
        const saved = await request(app).put('/admin/permissions/1x')
            .set(auth(token))
            .send({ permissions: [] });
        expect([removed.status, saved.status]).toEqual([400, 400]);

        const list = await request(app).get('/documents').set(auth(token));
        expect(list.body.documents.map((d) => d.id)).toContain(created.body.id);
    });

    it('answers 400 to nested permission lists', async () => {
        const res = await request(app).put('/admin/permissions/1')
            .set(auth(supervisor.token))
            .send({ permissions: [['records:read'], ['records:read', 'x']] });
        expect(res.status).toBe(400);
    });
});

describe('uploads', () => {
    it('accepts a file whose name is longer than the disk allows', async () => {
        const res = await request(app).post('/ai-analyze')
            .set(auth(supervisor.token))
            .attach('document', Buffer.from('hello'), `${'a'.repeat(300)}.txt`);
        // 503 without an API key: the upload itself went through.
        expect(res.status).not.toBe(500);
    });
});
