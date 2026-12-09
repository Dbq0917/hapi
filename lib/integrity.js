'use strict';

const Crypto = require('crypto');
const Stream = require('stream');

const Boom = require('@hapi/boom');


const internals = {
    token: /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/,
    forbidden: {
        connection: true,
        'content-length': true,
        host: true,
        'keep-alive': true,
        'proxy-authenticate': true,
        'proxy-authorization': true,
        te: true,
        trailer: true,
        'transfer-encoding': true,
        upgrade: true
    }
};


exports.enabled = function (response) {

    const settings = response.request.route.settings?.response.integrity;

    return !!settings &&
        !response._error &&
        response._isPayloadSupported() &&
        response.statusCode !== 206 &&
        !response.request.headers.range;
};


exports.validate = function (response) {

    if (!exports.enabled(response)) {
        return;
    }

    const settings = response.request.route.settings.response.integrity;
    const trailer = settings.trailer.toLowerCase();

    if (!internals.token.test(trailer) ||
        internals.forbidden[trailer]) {

        throw Boom.badImplementation(`Invalid integrity trailer header name: ${settings.trailer}`);
    }

    try {
        Crypto.createHash(settings.algorithms[0]);
    }
    catch (err) {
        throw Boom.badImplementation(`Unsupported integrity algorithm: ${settings.algorithms[0]}`, err);
    }

    // Trailers require chunked transfer encoding. Done before writeHead() so a failure still
    // produces a clean error response instead of a half-written transmission.

    delete response.headers['content-length'];
    response._header('trailer', trailer);
};


exports.prepare = function (response, res) {

    const settings = response.request.route.settings.response.integrity;
    const trailer = settings.trailer.toLowerCase();
    const hash = Crypto.createHash(settings.algorithms[0]);
    return new exports.IntegrityStream(hash, settings.encoding, trailer, res);
};


internals.IntegrityStream = class extends Stream.Transform {

    constructor(hash, encoding, trailer, res) {

        super();

        this._hash = hash;
        this._encoding = encoding;
        this._trailer = trailer;
        this._res = res;
    }

    _transform(chunk, encoding, callback) {

        this._hash.update(chunk);
        callback(null, chunk);
    }

    _flush(callback) {

        try {
            const value = this._hash.digest(this._encoding);
            if (!this._res.destroyed &&
                !this._res.writableEnded) {

                this._res.addTrailers({ [this._trailer]: value });
            }
        }
        catch (err) {
            return callback(Boom.boomify(err));
        }

        callback();
    }
};


exports.IntegrityStream = internals.IntegrityStream;
