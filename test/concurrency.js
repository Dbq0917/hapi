'use strict';

const Http = require('http');

const Code = require('@hapi/code');
const Hapi = require('..');
const Hoek = require('@hapi/hoek');
const Lab = require('@hapi/lab');
const Wreck = require('@hapi/wreck');


const internals = {};


const { describe, it } = exports.lab = Lab.script();
const expect = Code.expect;


const gateOptions = {
    maxActive: 2,
    maxQueue: 2,
    maxWait: 100,
    retryAfter: 5
};


describe('concurrency', () => {

    it('rejects invalid concurrency route options', () => {

        const server = Hapi.server();

        expect(() => {

            server.route({
                method: 'GET',
                path: '/',
                handler: () => 'ok',
                options: {
                    concurrency: {
                        maxActive: 0,
                        maxQueue: 1,
                        maxWait: 100,
                        retryAfter: 5
                    }
                }
            });
        }).to.throw(/concurrency\.maxActive/);
    });

    it('allows unlimited concurrency when the gate is disabled', async () => {

        const server = Hapi.server();
        let gate = false;
        server.route({
            method: 'GET',
            path: '/',
            handler: (request) => {

                gate = request._route._concurrency;
                return 'ok';
            }
        });

        const responses = await Promise.all([server.inject('/'), server.inject('/'), server.inject('/')]);
        expect(responses.map((res) => res.statusCode)).to.equal([200, 200, 200]);
        expect(gate).to.equal(null);
    });

    it('caps the number of requests executing the handler at maxActive', async () => {

        const server = Hapi.server();
        let gate = null;
        let running = 0;
        let peak = 0;

        server.route({
            method: 'GET',
            path: '/',
            handler: (request) => {

                gate = request._route._concurrency;
                running++;
                peak = Math.max(peak, running);
                return Hoek.wait(20).then(() => {

                    running--;
                    return 'ok';
                });
            },
            options: { concurrency: gateOptions }
        });

        const responses = await Promise.all(Array.from({ length: 4 }, () => server.inject('/')));
        expect(responses.every((res) => res.statusCode === 200)).to.be.true();
        expect(peak).to.equal(2);
        expect(gate.active).to.equal(0);
        expect(gate.queue).to.have.length(0);
    });

    it('rejects with 503 and a Retry-After header when the waiting queue is full', async () => {

        const server = Hapi.server();
        let gate = null;
        const blockers = [];

        server.route({
            method: 'GET',
            path: '/',
            handler: (request) => {

                gate = request._route._concurrency;
                return new Promise((resolve) => blockers.push(resolve));
            },
            options: { concurrency: gateOptions }
        });

        const inflight = [server.inject('/'), server.inject('/')];
        const queued = [server.inject('/'), server.inject('/')];

        while (!gate || gate.active < 2 || gate.queue.length < 2) {
            await Hoek.wait(1);
        }

        const rejected = await server.inject('/');
        expect(rejected.statusCode).to.equal(503);
        expect(rejected.headers['retry-after']).to.equal(5);
        expect(rejected.result.message).to.equal('Concurrency queue full');

        blockers.forEach((resolve) => resolve('ok'));
        while (blockers.length < 4) {
            await Hoek.wait(1);
        }

        blockers[2]('ok');
        blockers[3]('ok');

        const responses = await Promise.all([...inflight, ...queued]);
        expect(responses.every((res) => res.statusCode === 200)).to.be.true();
        expect(gate.active).to.equal(0);
    });

    it('admits a queued request in arrival order once an active request leaves', async () => {

        const server = Hapi.server();
        let gate = null;
        const order = [];
        const blockers = new Map();

        server.route({
            method: 'GET',
            path: '/{name}',
            handler: (request) => {

                gate = request._route._concurrency;
                order.push(request.params.name);
                return new Promise((resolve) => blockers.set(request.params.name, () => resolve(request.params.name)));
            },
            options: { concurrency: gateOptions }
        });

        const first = server.inject('/first');
        const second = server.inject('/second');
        const third = server.inject('/third');
        const fourth = server.inject('/fourth');

        while (!gate || gate.queue.length < 2) {
            await Hoek.wait(1);
        }

        expect(order).to.equal(['first', 'second']);

        blockers.get('first')();
        const firstRes = await first;
        expect(firstRes.statusCode).to.equal(200);
        expect(firstRes.result).to.equal('first');

        while (order.length < 3) {
            await Hoek.wait(1);
        }

        expect(order).to.equal(['first', 'second', 'third']);

        blockers.get('second')();
        while (order.length < 4) {
            await Hoek.wait(1);
        }

        expect(order).to.equal(['first', 'second', 'third', 'fourth']);

        blockers.get('third')();
        blockers.get('fourth')();

        const rest = await Promise.all([second, third, fourth]);
        expect(rest.map((res) => res.result)).to.equal(['second', 'third', 'fourth']);
    });

    it('rejects a waiting request with 503 when it waits longer than maxWait', async () => {

        const server = Hapi.server();
        let gate = null;
        const blockers = [];

        server.route({
            method: 'GET',
            path: '/',
            handler: (request) => {

                gate = request._route._concurrency;
                return new Promise((resolve) => blockers.push(resolve));
            },
            options: {
                concurrency: {
                    maxActive: 1,
                    maxQueue: 1,
                    maxWait: 30,
                    retryAfter: 7
                }
            }
        });

        const active = server.inject('/');
        const waiting = server.inject('/');

        while (!gate || gate.queue.length < 1) {
            await Hoek.wait(1);
        }

        const timedOut = await waiting;
        expect(timedOut.statusCode).to.equal(503);
        expect(timedOut.headers['retry-after']).to.equal(7);
        expect(timedOut.result.message).to.equal('Concurrency queue wait timed out');
        expect(gate.queue).to.have.length(0);

        blockers[0]('ok');
        const activeRes = await active;
        expect(activeRes.statusCode).to.equal(200);
    });

    it('drops a queued request when the client disconnects without disturbing active requests', async (flags) => {

        const server = Hapi.server();
        let gate = null;
        const entered = [];
        const blockers = [];

        server.route({
            method: 'GET',
            path: '/',
            handler: (request) => {

                gate = request._route._concurrency;
                entered.push(request.info.id);
                return new Promise((resolve) => blockers.push(resolve));
            },
            options: {
                concurrency: {
                    maxActive: 1,
                    maxQueue: 2,
                    maxWait: 60000,
                    retryAfter: 5
                }
            }
        });

        await server.start();
        flags.onCleanup = () => server.stop();

        const uri = server.info.uri + '/';
        const activeReq = Http.request({ hostname: 'localhost', port: server.info.port, method: 'GET', path: '/' });
        activeReq.on('error', Hoek.ignore);
        activeReq.end();

        const abortedReq = Http.request({ hostname: 'localhost', port: server.info.port, method: 'GET', path: '/' });
        abortedReq.on('error', Hoek.ignore);
        abortedReq.end();

        const nextPromise = Wreck.get(uri).then((res) => res.res.statusCode).catch((err) => err.output?.statusCode ?? err);

        while (!gate || gate.queue.length < 2 || entered.length < 1) {
            await Hoek.wait(1);
        }

        const abortedResponse = server.events.once('response');

        abortedReq.destroy();

        const [aborted] = await abortedResponse;
        expect(aborted.response.output.statusCode).to.equal(499);

        // The active request keeps its slot while the aborted waiter frees a queue position

        expect(gate.active).to.equal(1);
        expect(gate.queue).to.have.length(1);
        expect(entered).to.have.length(1);

        // A new arrival fills the freed queue position instead of being rejected

        const replacement = server.inject('/');
        while (gate.queue.length < 2) {
            await Hoek.wait(1);
        }

        // Releasing the active slot admits the queued requests in arrival order

        blockers[0]('ok');
        while (entered.length < 2) {
            await Hoek.wait(1);
        }

        blockers[1]('ok');
        while (entered.length < 3) {
            await Hoek.wait(1);
        }

        blockers[2]('ok');

        const replacementRes = await replacement;
        const nextStatus = await nextPromise;

        expect(replacementRes.statusCode).to.equal(200);
        expect(nextStatus).to.equal(200);
        expect(gate.queue).to.have.length(0);
        expect(entered).to.have.length(3);

        activeReq.destroy();
    });

    it('inherits the gate from server-level route defaults', async () => {

        const server = Hapi.server({
            routes: {
                concurrency: gateOptions
            }
        });

        let gate = null;
        server.route({
            method: 'GET',
            path: '/',
            handler: (request) => {

                gate = request._route._concurrency;
                return 'ok';
            }
        });

        const res = await server.inject('/');
        expect(res.statusCode).to.equal(200);
        expect(gate.maxActive).to.equal(2);
    });
});
