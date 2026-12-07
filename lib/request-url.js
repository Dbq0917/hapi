'use strict';

const Querystring = require('querystring');
const Url = require('url');

const Boom = require('@hapi/boom');


const internals = {};


exports = module.exports = internals.Url = class {

    constructor(request) {

        this._request = request;
    }

    set(source, stripTrailingSlash, { fast }) {

        const url = this.parse(source, { stripTrailingSlash, _fast: fast });
        const request = this._request;

        request.query = this.parseQuery(url.searchParams);
        request.path = url.pathname;
    }

    parse(source, options) {

        const request = this._request;

        if (source[0] === '/') {

            // Relative URL

            if (options._fast) {
                const url = {
                    pathname: source,
                    searchParams: ''
                };

                const q = source.indexOf('?');
                const h = source.indexOf('#');

                if (q !== -1 &&
                    (h === -1 || q < h)) {

                    url.pathname = source.slice(0, q);
                    const query = h === -1 ? source.slice(q + 1) : source.slice(q + 1, h);
                    url.searchParams = Querystring.parse(query);
                }
                else {
                    url.pathname = h === -1 ? source : source.slice(0, h);
                }

                this.normalizePath(url, options);
                return url;
            }

            const host = request.info.host || internals.Url.formatHost(request._core.info.host, request._core.info.port);

            request._url = new Url.URL(`${request._core.info.protocol}://${host}${source}`);
        }
        else {

            // Absolute URI (proxied)

            request._url = new Url.URL(source);
            request.info.hostname = request._url.hostname;
            request.info.host = request._url.host;
        }

        this.normalizePath(request._url, options);
        request._urlError = null;

        return request._url;
    }

    normalizePath(url, options) {

        const request = this._request;
        let path = request._core.router.normalize(url.pathname);

        if (options.stripTrailingSlash &&
            path.length > 1 &&
            path[path.length - 1] === '/') {

            path = path.slice(0, -1);
        }

        url.pathname = path;
    }

    parseQuery(searchParams) {

        let query = Object.create(null);

        // Flatten map

        if (searchParams instanceof Url.URLSearchParams) {
            for (let [key, value] of searchParams) {
                const entry = query[key];
                if (entry !== undefined) {
                    value = [].concat(entry, value);
                }

                query[key] = value;
            }
        }
        else {
            query = Object.assign(query, searchParams);
        }

        // Custom parser

        const parser = this._request._core.settings.query.parser;
        if (parser) {
            query = parser(query);
            if (!query ||
                typeof query !== 'object') {

                throw Boom.badImplementation('Parsed query must be an object');
            }
        }

        return query;
    }

    static formatHost(host, port) {

        // An IPv6 address contains at least two colons.

        return /:[^:]*:/.test(host) ? `[${host}]:${port}` : `${host}:${port}`;
    }
};
