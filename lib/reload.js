 'use strict';

const Call = require('@hapi/call');

const Ext = require('./ext');


const internals = {
    decorationTypes: ['handler', 'request', 'response', 'server', 'toolkit']
};


// Captures the plugin-independent baseline of a core so plugin artifacts can
// be rolled back deterministically during a hot reload.

exports.capture = function (core) {

    const snapshot = {
        extensionsSeq: core.extensionsSeq,
        route: internals.captureGroup(core.extensions.route),
        server: internals.captureGroup(core.extensions.server),
        decorations: new Map(),
        requestApply: core.decorations.requestApply ? new Map(core.decorations.requestApply) : null,
        toolkitScoped: new Map(core.toolkit._scoped),
        requestProto: Object.getOwnPropertyNames(core.Request.prototype),
        responseProto: Object.getOwnPropertyNames(core.Response.prototype),
        toolkitProto: Object.getOwnPropertyNames(core.toolkit.toolkit().prototype),
        registrations: Object.keys(core.registrations),
        plugins: Object.keys(core.plugins),
        dependencyCount: core.dependencies.length,
        methodNames: Object.keys(core.methods.methods),
        realms: new Set(core.realms)
    };

    for (const type of internals.decorationTypes) {
        snapshot.decorations.set(type, new Map(core.decorations[type]));
    }

    return snapshot;
};


// Restores a core to its captured baseline and returns a fresh router that
// already carries the default special routes.

exports.restore = function (core, snapshot) {

    const router = new Call.Router(core.settings.router);
    core.router = router;
    core._defaultRoutes();

    core.realms = new Set(snapshot.realms);

    for (const name of Object.keys(core.registrations)) {
        if (!snapshot.registrations.includes(name)) {
            delete core.registrations[name];
        }
    }

    for (const name of Object.keys(core.plugins)) {
        if (!snapshot.plugins.includes(name)) {
            delete core.plugins[name];
        }
    }

    core.dependencies = core.dependencies.slice(0, snapshot.dependencyCount);

    for (const type of internals.decorationTypes) {
        core.decorations[type] = new Map(snapshot.decorations.get(type));
    }

    core.decorations.requestApply = snapshot.requestApply ? new Map(snapshot.requestApply) : null;

    internals.restoreProto(core.Request.prototype, snapshot.requestProto);
    internals.restoreProto(core.Response.prototype, snapshot.responseProto);
    internals.restoreProto(core.toolkit.toolkit().prototype, snapshot.toolkitProto);
    core.toolkit.resetScoped(snapshot.toolkitScoped);

    core.extensionsSeq = snapshot.extensionsSeq;
    internals.restoreGroup(core, core.extensions.route, snapshot.route);
    internals.restoreGroup(core, core.extensions.server, snapshot.server);

    internals.restoreMethods(core, snapshot.methodNames);

    return router;
};


internals.captureGroup = function (group) {

    const captured = {};
    for (const type of Object.keys(group)) {
        captured[type] = group[type].nodes ? [...group[type].nodes] : null;
    }

    return captured;
};


internals.restoreGroup = function (core, group, captured) {

    for (const type of Object.keys(group)) {
        const ext = new Ext(type, core);
        const nodes = captured[type];
        if (nodes) {
            for (const node of nodes) {
                ext.add({
                    type,
                    method: node.func,
                    options: {
                        bind: node.bind,
                        timeout: node.timeout,
                        sandbox: node.sandbox ? 'plugin' : undefined
                    },
                    realm: node.realm,
                    server: node.server
                });
            }
        }

        group[type] = ext;
    }
};


internals.restoreProto = function (proto, baseline) {

    const keep = new Set(baseline);
    for (const name of Object.getOwnPropertyNames(proto)) {
        if (!keep.has(name)) {
            delete proto[name];
        }
    }
};


internals.restoreMethods = function (core, baseline) {

    const keep = new Set(baseline);
    for (const name of Object.keys(core.methods.methods)) {
        if (!keep.has(name)) {
            delete core.methods.methods[name];
        }
    }
};
