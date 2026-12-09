'use strict';

const Crypto = require('crypto');
const Http = require('http');
const Stream = require('stream');
const Zlib = require('zlib');

const Code = require('@hapi/code');
const Hapi = require('..');
const Integrity = require('../lib/integrity');
const Lab = require('@hapi/lab');
const Teamwork = require('@hapi/teamwork');


const internals = {};


const { describe, it } = exports.lab = Lab.script();
const expect = Code.expect;


describe('response integrity', () => {

    it('streams a plain payload with a checksum trailer declared up front', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: () => 'hello integrity'
        });

        const res = await server.inject('/');

        expect(res.statusCode).to.equal(200);
        expect(res.headers.trailer).to.equal('content-checksum');
        expect(res.headers['content-length']).to.not.exist();
        expect(res.headers['transfer-encoding']).to.equal('chunked');
        expect(res.payload).to.equal('hello integrity');
        expect(Object.keys(res.trailers)).to.have.length(1);
        expect(res.trailers).to.equal({
            'content-checksum': Crypto.createHash('sha256').update('hello integrity').digest('hex')
        });
    });

    it('checksums the exact bytes written for a large streamed payload', async () => {

        const size = 20 * 1024 * 1024;
        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: () => new internals.ChunkedSource(size, 256 * 1024)
        });

        const { raw, headers, trailers } = await internals.rawRequest(server, '/');

        expect(headers.trailer).to.equal('content-checksum');
        expect(headers['transfer-encoding']).to.equal('chunked');
        expect(raw.length).to.equal(size);
        expect(trailers['content-checksum']).to.equal(Crypto.createHash('sha256').update(raw).digest('hex'));
    });

    it('does not buffer the whole payload in memory while streaming', async () => {

        if (!global.gc) {
            return;                                                      // Requires node --expose-gc to measure live memory accurately
        }

        const size = 20 * 1024 * 1024;
        const chunkSize = 256 * 1024;
        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: () => new internals.ChunkedSource(size, chunkSize)
        });

        global.gc();
        await new Promise((resolve) => setTimeout(resolve, 10));
        const baseline = process.memoryUsage().arrayBuffers;
        let peakDelta = 0;
        const retainer = () => {

            global.gc();                                                  // Measure reachable memory only, ignoring freed-but-uncollected buffers
            peakDelta = Math.max(peakDelta, process.memoryUsage().arrayBuffers - baseline);
        };

        const interval = setInterval(retainer, 2);
        const { received } = await internals.rawRequest(server, '/', { discard: true });
        clearInterval(interval);

        expect(received).to.equal(size);
        expect(peakDelta).to.be.below(size * 0.3);                                  // Under 30% of the full-buffer approach
    });

    it('supports base64 encoded checksums', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: { encoding: 'base64' } } },
            handler: () => 'digest me'
        });

        const res = await server.inject('/');
        expect(res.trailers['content-checksum']).to.equal(Crypto.createHash('sha256').update('digest me').digest('base64'));
    });

    it('supports alternate algorithms and trailer names', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: { algorithms: ['sha1'], trailer: 'x-hash' } } },
            handler: () => 'alternate'
        });

        const res = await server.inject('/');
        expect(res.headers.trailer).to.equal('x-hash');
        expect(res.trailers['x-hash']).to.equal(Crypto.createHash('sha1').update('alternate').digest('hex'));
    });

    it('checksums an empty payload with the digest of the empty string', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: (request, h) => h.response('')
        });

        const res = await server.inject('/');
        expect(res.statusCode).to.equal(200);
        expect(res.trailers['content-checksum']).to.equal(Crypto.createHash('sha256').update('').digest('hex'));
    });

    it('takes over a user provided Trailer header with the declared name', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: (request, h) => h.response('x').header('trailer', 'x-other')
        });

        const res = await server.inject('/');
        expect(res.headers.trailer).to.equal('content-checksum');
        expect(Object.keys(res.trailers)).to.equal(['content-checksum']);
    });

    it('checksums the compressed bytes when compression is enabled', async () => {

        const server = Hapi.server({ compression: { minBytes: 1 } });
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: () => 'compressible payload repeated'.repeat(100)
        });

        const res = await server.inject({ url: '/', headers: { 'accept-encoding': 'gzip' } });

        expect(res.headers['content-encoding']).to.equal('gzip');
        const inflated = await internals.promisify(Zlib.gunzip, res.rawPayload);
        expect(inflated.toString()).to.equal('compressible payload repeated'.repeat(100));
        expect(res.trailers['content-checksum']).to.equal(Crypto.createHash('sha256').update(res.rawPayload).digest('hex'));
    });

    it('keeps headers byte-for-byte identical when the feature is not enabled', async () => {

        const plain = Hapi.server();
        plain.route({ method: 'GET', path: '/', handler: () => 'plain response' });

        const enabled = Hapi.server();
        enabled.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: false } },
            handler: () => 'plain response'
        });

        const res1 = await plain.inject('/');
        const res2 = await enabled.inject('/');

        expect(res2.headers).to.equal(res1.headers);
        expect(res2.trailers).to.equal({});
        expect(res1.headers.trailer).to.not.exist();
    });

    it('does not emit trailers for HEAD requests', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: () => 'headless'
        });

        const res = await server.inject({ method: 'HEAD', url: '/' });
        expect(res.headers.trailer).to.not.exist();
        expect(res.headers['transfer-encoding']).to.not.exist();
        expect(res.trailers).to.equal({});
    });

    it('does not emit trailers for 204 responses', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: (request, h) => h.response().code(204)
        });

        const res = await server.inject('/');
        expect(res.headers.trailer).to.not.exist();
        expect(res.trailers).to.equal({});
    });

    it('does not emit trailers for range requests', async () => {

        const payload = Buffer.alloc(1024, 7);
        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: (request, h) => h.response(payload)
        });

        const res = await server.inject({ url: '/', headers: { range: 'bytes=0-99' } });

        expect(res.statusCode).to.equal(206);
        expect(res.headers.trailer).to.not.exist();
        expect(res.trailers).to.equal({});
    });

    it('fails the request at response time when the trailer name is a forbidden header', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: { trailer: 'content-length' } } },
            handler: () => 'forbidden'
        });

        const res = await server.inject('/');
        expect(res.statusCode).to.equal(500);
        expect(res.headers.trailer).to.not.exist();
        expect(res.headers['transfer-encoding']).to.not.exist();
        expect(res.headers['content-length']).to.exist();
    });

    it('fails the request at response time when the trailer name is not a valid token', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: { trailer: 'x-bad name' } } },
            handler: () => 'invalid token'
        });

        const res = await server.inject('/');
        expect(res.statusCode).to.equal(500);
    });

    it('fails the request at response time when the algorithm is unsupported', async () => {

        const server = Hapi.server();
        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: { algorithms: ['nope-not-a-hash'] } } },
            handler: () => 'bad algorithm'
        });

        const res = await server.inject('/');
        expect(res.statusCode).to.equal(500);
    });

    it('rejects invalid route configuration', () => {

        const server = Hapi.server();
        const registerEmptyTrailer = () => {

            server.route({
                method: 'GET',
                path: '/',
                options: { response: { integrity: { trailer: '' } } },
                handler: () => 'x'
            });
        };

        const registerInvalidEncoding = () => {

            server.route({
                method: 'GET',
                path: '/',
                options: { response: { integrity: { encoding: 'binary' } } },
                handler: () => 'x'
            });
        };

        expect(registerEmptyTrailer).to.throw(/Invalid routeConfig options/);
        expect(registerInvalidEncoding).to.throw(/Invalid routeConfig options/);
    });

    it('does not crash when the client aborts before the trailer is written', async () => {

        const server = Hapi.server();
        const team = new Teamwork.Team();

        server.route({
            method: 'GET',
            path: '/',
            options: { response: { integrity: {} } },
            handler: () => new internals.SlowSource(team)
        });

        await server.start();

        const res = await new Promise((resolve, reject) => {

            const req = Http.get({ port: server.info.port, path: '/' }, resolve);
            req.on('error', reject);
        });

        res.once('data', () => res.destroy());
        await team.work;
        await server.stop();
    });

    it('skips addTrailers when the response is already destroyed', () => {

        const hash = Crypto.createHash('sha256');
        hash.update('destroyed');

        const res = new Stream.Writable({
            write(chunk, encoding, callback) {

                callback();
            }
        });
        res.destroy();

        const stream = new Integrity.IntegrityStream(hash, 'hex', 'content-checksum', res);
        stream.end('ignored');
    });

    it('skips addTrailers when the response has already ended', () => {

        const hash = Crypto.createHash('sha256');
        hash.update('ended');

        const res = new Stream.Writable({
            write(chunk, encoding, callback) {

                callback();
            }
        });
        res.end();

        const stream = new Integrity.IntegrityStream(hash, 'hex', 'content-checksum', res);
        stream.end('ignored');
    });

    it('surfaces trailer errors through the stream callback', async () => {

        const hash = Crypto.createHash('sha256');
        hash.update('boom');

        const res = new Stream.Writable({
            write(chunk, encoding, callback) {

                callback();
            }
        });
        res.addTrailers = () => {

            throw new Error('trailers rejected');
        };

        const stream = new Integrity.IntegrityStream(hash, 'hex', 'content-checksum', res);
        stream.end('ignored');

        await expect(new Promise((resolve, reject) => {

            stream.on('error', reject);
            stream.on('finish', resolve);
        })).to.reject(/trailers rejected/);
    });
});


internals.ChunkedSource = class extends Stream.Readable {

    constructor(total, chunkSize) {

        super();
        this._remaining = total;
        this._chunkSize = chunkSize;
    }

    _read() {

        if (this._remaining === 0) {
            this.push(null);
            return;
        }

        const size = Math.min(this._chunkSize, this._remaining);
        this._remaining -= size;
        this.push(Buffer.alloc(size, (this._remaining % 26) + 97));
    }
};


internals.SlowSource = class extends Stream.Readable {

    constructor(team) {

        super();
        this._team = team;
        this._done = false;
    }

    _read() {

        if (this._done) {
            return;
        }

        this._done = true;
        this.push(Buffer.alloc(64 * 1024, 120));

        setTimeout(() => {

            this.push(null);
            this._team.attend();
        }, 30);
    }
};


internals.rawRequest = function (server, path, options = {}) {

    return new Promise(async (resolve, reject) => {

        await server.start();

        const req = Http.get({ port: server.info.port, path, headers: { Connection: 'close' } }, (res) => {

            const chunks = [];
            let received = 0;
            res.on('data', (chunk) => {

                received += chunk.length;
                if (!options.discard) {
                    chunks.push(chunk);
                }

                options.observed?.push(process.memoryUsage().arrayBuffers);
            });
            res.on('end', async () => {

                await server.stop();
                resolve({
                    raw: Buffer.concat(chunks),
                    received,
                    headers: res.headers,
                    trailers: res.trailers
                });
            });
            res.on('error', reject);
        });

        req.on('error', reject);
    });
};


internals.promisify = function (method, value) {

    return new Promise((resolve, reject) => {

        method(value, (err, result) => {

            if (err) {
                reject(err);
                return;
            }

            resolve(result);
        });
    });
};
