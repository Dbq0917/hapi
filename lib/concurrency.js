'use strict';

const Boom = require('@hapi/boom');


const internals = {};


exports = module.exports = internals.Gate = class {

    constructor(config) {

        this.maxActive = config.maxActive;
        this.maxQueue = config.maxQueue;
        this.maxWait = config.maxWait;
        this.retryAfter = config.retryAfter;

        this.active = 0;
        this.queue = [];
    }

    async enter(request) {

        if (this.active < this.maxActive) {
            this.active++;
            return;
        }

        if (this.queue.length >= this.maxQueue) {
            throw internals.unavailable(this, 'Concurrency queue full');
        }

        const waiter = { request };
        waiter.done = new Promise((resolve, reject) => {

            waiter.resolve = resolve;
            waiter.reject = reject;
        });

        this.queue.push(waiter);

        const timer = setTimeout(() => internals.expire(this, waiter), this.maxWait);
        timer.unref();

        const onAbort = () => internals.abort(this, waiter);
        request.raw.req.on('aborted', onAbort);
        request.raw.res.once('close', onAbort);

        try {
            await waiter.done;
        }
        finally {
            clearTimeout(timer);
            request.raw.req.removeListener('aborted', onAbort);
            request.raw.res.removeListener('close', onAbort);
        }
    }

    leave() {

        this.active--;
        internals.fill(this);
    }
};


internals.fill = function (gate) {

    while (gate.active < gate.maxActive &&
        gate.queue.length) {

        const waiter = gate.queue.shift();
        gate.active++;
        waiter.resolve();
    }
};


internals.unavailable = function (gate, message) {

    const error = Boom.serverUnavailable(message);
    error.output.headers['retry-after'] = gate.retryAfter;
    return error;
};


internals.expire = function (gate, waiter) {

    gate.queue.splice(gate.queue.indexOf(waiter), 1);
    waiter.reject(internals.unavailable(gate, 'Concurrency queue wait timed out'));
    internals.fill(gate);
};


internals.abort = function (gate, waiter) {

    const index = gate.queue.indexOf(waiter);
    if (index === -1) {
        return;
    }

    gate.queue.splice(index, 1);

    const error = new Boom.Boom('Request aborted while queued', {
        statusCode: waiter.request.route.settings.response.disconnectStatusCode
    });

    waiter.reject(error);
    internals.fill(gate);
};
