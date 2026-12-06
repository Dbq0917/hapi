'use strict';

const ChildProcess = require('child_process');
const Fs = require('fs');
const Os = require('os');
const Path = require('path');

const Code = require('@hapi/code');
const Hapi = require('..');
const Lab = require('@hapi/lab');

const Audit = require('../lib/audit');


const internals = {};


const { describe, it } = exports.lab = Lab.script();
const expect = Code.expect;


internals.tmpdir = () => Fs.mkdtempSync(Path.join(Os.tmpdir(), 'hapi-audit-'));

internals.entry = (overrides) => {

    return Object.assign({
        v: 2,
        time: 1699000000000,
        seq: 1,
        pid: 4321,
        id: 'request-id',
        method: 'get',
        path: '/',
        status: 200,
        ms: 3
    }, overrides);
};


describe('Audit', () => {

    it('is disabled by default', () => {

        const server = Hapi.server();
        expect(server.audit).to.equal(null);
    });

    it('applies option defaults', () => {

        const server = Hapi.server({ audit: { path: internals.tmpdir() } });
        expect(server.settings.audit.maxBytes).to.equal(10 * 1024 * 1024);
        expect(server.settings.audit.maxFiles).to.equal(5);
    });

    it('validates options', () => {

        expect(() => Hapi.server({ audit: { maxBytes: 1024 } })).to.throw();
        expect(() => Hapi.server({ audit: { path: '/', maxBytes: 10 } })).to.throw();
    });

    it('records an entry when a request completes', async () => {

        const dir = internals.tmpdir();
        const server = Hapi.server({ audit: { path: dir } });
        server.route({ method: 'GET', path: '/', handler: () => 'ok' });

        const res = await server.inject('/');
        expect(res.statusCode).to.equal(200);

        const entries = await server.audit.read();
        expect(entries).to.have.length(1);
        expect(entries[0].v).to.equal(2);
        expect(entries[0].method).to.equal('get');
        expect(entries[0].path).to.equal('/');
        expect(entries[0].status).to.equal(200);
        expect(entries[0].id).to.be.a.string();
        expect(entries[0].seq).to.equal(1);
        expect(entries[0].pid).to.equal(process.pid);
        expect(entries[0].ms).to.be.a.number();

        await server.stop();
        expect(Fs.readdirSync(dir)).to.equal(['requests.log']);
    });

    it('does not fail the request when the volume cannot be written', async () => {

        const blocked = Path.join(internals.tmpdir(), 'blocked');
        Fs.writeFileSync(blocked, 'not a directory');

        const server = Hapi.server({ audit: { path: blocked } });
        server.route({ method: 'GET', path: '/', handler: () => 'ok' });

        const res = await server.inject('/');
        expect(res.statusCode).to.equal(200);
        await server.stop();
    });

    it('closes an unused audit on stop', async () => {

        const server = Hapi.server({ audit: { path: internals.tmpdir() } });
        await server.stop();
        expect(server.audit).to.be.an.object();
    });

    it('resumes appending to the same volume after restart', async () => {

        const dir = internals.tmpdir();

        const server1 = Hapi.server({ audit: { path: dir } });
        server1.route({ method: 'GET', path: '/a', handler: () => 'a' });
        await server1.inject('/a');
        await server1.stop();

        const server2 = Hapi.server({ audit: { path: dir } });
        server2.route({ method: 'GET', path: '/b', handler: () => 'b' });
        await server2.inject('/b');
        await server2.stop();

        const entries = await Audit.read(dir);
        expect(entries.map((entry) => entry.path)).to.equal(['/a', '/b']);
        expect(entries[0].time).to.be.at.most(entries[1].time);
    });

    it('keeps entries whole and ordered with concurrent writers', async () => {

        const dir = internals.tmpdir();
        const worker = `
            const Audit = require(${JSON.stringify(Path.join(__dirname, '..', 'lib', 'audit'))});
            const audit = new Audit({ path: ${JSON.stringify(dir)}, maxBytes: 1048576, maxFiles: 5 });
            for (let i = 1; i <= 100; ++i) {
                audit.append({ v: 2, time: Date.now(), seq: i, pid: process.pid, id: 'x', method: 'get', path: '/w', status: 200, ms: 0 });
            }
            audit.close();
        `;

        const run = () => {

            return new Promise((resolve, reject) => {

                const child = ChildProcess.spawn(process.execPath, ['-e', worker], { stdio: 'inherit' });
                child.once('error', reject);
                child.once('exit', (code) => {

                    if (code !== 0) {
                        return reject(new Error('Worker exited with ' + code));
                    }

                    resolve();
                });
            });
        };

        await Promise.all([run(), run()]);

        const entries = await Audit.read(dir);
        expect(entries).to.have.length(200);

        const byPid = new Map();
        for (const entry of entries) {
            expect(entry.corrupt).to.not.exist();
            if (!byPid.has(entry.pid)) {
                byPid.set(entry.pid, []);
            }

            byPid.get(entry.pid).push(entry.seq);
        }

        expect(byPid.size).to.equal(2);
        for (const seqs of byPid.values()) {
            expect(seqs).to.equal(Array.from({ length: 100 }, (v, i) => i + 1));
        }
    });

    it('reads legacy plain text volumes with defaults for missing fields', async () => {

        const dir = internals.tmpdir();
        Fs.writeFileSync(Path.join(dir, 'requests.log'), '1699000000000|get|/old|200\nstale|post|/older|oops\n');

        const entries = await Audit.read(dir);
        expect(entries).to.equal([
            { v: 1, time: 1699000000000, seq: 0, pid: 0, id: null, method: 'get', path: '/old', status: 200, ms: 0 },
            { v: 1, time: 0, seq: 0, pid: 0, id: null, method: 'post', path: '/older', status: 0, ms: 0 }
        ]);
    });

    it('drops only a torn final line', async () => {

        const dir = internals.tmpdir();
        const good = JSON.stringify(internals.entry({ id: 'survives' }));
        Fs.writeFileSync(Path.join(dir, 'requests.log'), good + '\n' + '{"v":2,"time":1699000000001,"seq":2');
        Fs.writeFileSync(Path.join(dir, 'unrelated.txt'), 'ignore me');

        const entries = await Audit.read(dir);
        expect(entries).to.have.length(1);
        expect(entries[0].id).to.equal('survives');
    });

    it('keeps corrupt lines without losing other entries', async () => {

        const dir = internals.tmpdir();
        const good = JSON.stringify(internals.entry());
        Fs.writeFileSync(Path.join(dir, 'requests.log'), [good, 'not an entry', '123', 'null', good].join('\n') + '\n');

        const entries = await Audit.read(dir);
        expect(entries).to.have.length(5);
        expect(entries[0].id).to.equal('request-id');
        expect(entries[1]).to.equal({ corrupt: true, raw: 'not an entry' });
        expect(entries[2]).to.equal({ corrupt: true, raw: '123' });
        expect(entries[3]).to.equal({ corrupt: true, raw: 'null' });
        expect(entries[4].id).to.equal('request-id');
    });

    it('rotates the volume by size and reads segments oldest first', async () => {

        const dir = internals.tmpdir();
        const audit = new Audit({ path: dir, maxBytes: 1024, maxFiles: 3 });

        for (let i = 1; i <= 40; ++i) {
            audit.append(internals.entry({ seq: i, id: 'id-' + i }));
        }

        audit.close();

        expect(Fs.readdirSync(dir).sort()).to.equal(['requests.log', 'requests.log.1', 'requests.log.2']);

        const entries = await Audit.read(dir);
        expect(entries.length).to.be.above(20);
        expect(entries[entries.length - 1].seq).to.equal(40);

        for (let i = 1; i < entries.length; ++i) {
            expect(entries[i].seq).to.equal(entries[i - 1].seq + 1);
        }
    });

    it('discards the previous segment when maxFiles is 1', async () => {

        const dir = internals.tmpdir();
        const audit = new Audit({ path: dir, maxBytes: 100, maxFiles: 1 });

        audit.append(internals.entry({ seq: 1 }));
        audit.append(internals.entry({ seq: 2 }));
        audit.close();

        expect(Fs.readdirSync(dir)).to.equal(['requests.log']);

        const entries = await Audit.read(dir);
        expect(entries).to.have.length(1);
        expect(entries[0].seq).to.equal(2);
    });

    it('records a default status when the request has no response', async () => {

        const dir = internals.tmpdir();
        const audit = new Audit({ path: dir, maxBytes: 1024, maxFiles: 1 });
        audit.record({ info: { completed: 10, received: 5, id: 'x' }, method: 'get', path: '/', response: null });
        audit.close();

        const entries = await audit.read();
        expect(entries).to.have.length(1);
        expect(entries[0].status).to.equal(500);
        expect(entries[0].ms).to.equal(5);
    });

    it('returns an empty list for a missing volume', async () => {

        const entries = await Audit.read(Path.join(internals.tmpdir(), 'missing'));
        expect(entries).to.equal([]);
    });

    it('skips unreadable segments', async () => {

        const dir = internals.tmpdir();
        Fs.writeFileSync(Path.join(dir, 'requests.log'), JSON.stringify(internals.entry()) + '\n');
        Fs.mkdirSync(Path.join(dir, 'requests.log.1'));

        const entries = await Audit.read(dir);
        expect(entries).to.have.length(1);
        expect(entries[0].id).to.equal('request-id');
    });
});
