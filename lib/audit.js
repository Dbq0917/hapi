'use strict';

const Fs = require('fs');
const Path = require('path');


const internals = {
    version: 2,
    file: 'requests.log',
    segment: /^requests\.log(?:\.(\d+))?$/
};


exports = module.exports = internals.Audit = class {

    constructor(options) {

        this.dir = options.path;
        this.maxBytes = options.maxBytes;
        this.maxFiles = options.maxFiles;

        this._seq = 0;
        this._fd = null;
        this._size = 0;
    }

    record(request) {

        const info = request.info;

        this.append({
            v: internals.version,
            time: info.completed,
            seq: ++this._seq,
            pid: process.pid,
            id: info.id,
            method: request.method,
            path: request.path,
            status: request.response ? request.response.statusCode : 500,
            ms: info.completed - info.received
        });
    }

    append(entry) {

        const line = Buffer.from(JSON.stringify(entry) + '\n');

        try {
            this._write(line);
        }
        catch (err) {
            // Auditing must never interfere with the request lifecycle
        }
    }

    async read() {

        return await internals.Audit.read(this.dir);
    }

    close() {

        if (this._fd !== null) {
            Fs.closeSync(this._fd);
            this._fd = null;
        }
    }

    _write(line) {

        if (this._fd === null) {
            this._open();
        }

        if (this._size > 0 &&
            this._size + line.length > this.maxBytes) {

            this._rotate();
        }

        Fs.writeSync(this._fd, line);           // Single O_APPEND write keeps lines whole and ordered across processes
        this._size += line.length;
    }

    _open() {

        Fs.mkdirSync(this.dir, { recursive: true });
        this._fd = Fs.openSync(Path.join(this.dir, internals.file), 'a');
        this._size = Fs.fstatSync(this._fd).size;
    }

    _rotate() {

        this.close();

        const base = Path.join(this.dir, internals.file);

        if (this.maxFiles > 1) {
            internals.ignore(() => Fs.unlinkSync(base + '.' + (this.maxFiles - 1)));

            for (let i = this.maxFiles - 2; i >= 1; --i) {
                internals.ignore(() => Fs.renameSync(base + '.' + i, base + '.' + (i + 1)));
            }

            internals.ignore(() => Fs.renameSync(base, base + '.1'));
        }
        else {
            internals.ignore(() => Fs.unlinkSync(base));
        }

        this._open();
    }

    static async read(dir) {

        let names;
        try {
            names = await Fs.promises.readdir(dir);
        }
        catch (err) {
            return [];
        }

        const segments = [];
        for (const name of names) {
            const match = name.match(internals.segment);
            if (match) {
                segments.push({ name, index: match[1] ? Number(match[1]) : 0 });
            }
        }

        segments.sort((a, b) => internals.order(a.index) - internals.order(b.index));

        const entries = [];
        for (const segment of segments) {
            let content;
            try {
                content = await Fs.promises.readFile(Path.join(dir, segment.name), 'utf8');
            }
            catch (err) {
                continue;                           // Segment rotated away or unreadable mid-read
            }

            const lines = content.split('\n');
            if (!content.endsWith('\n')) {
                lines.pop();                        // Torn tail from an interrupted write - drop only that fragment
            }

            for (const line of lines) {
                if (line) {
                    entries.push(internals.parse(line));
                }
            }
        }

        return entries;
    }
};


internals.order = function (index) {

    return index === 0 ? Number.MAX_SAFE_INTEGER : -index;      // Oldest segment first, current file last
};


internals.ignore = function (fn) {

    try {
        fn();
    }
    catch (err) { }
};


internals.parse = function (line) {

    try {
        const entry = JSON.parse(line);
        if (entry &&
            typeof entry === 'object') {

            return entry;
        }
    }
    catch (err) { }

    const parts = line.split('|');                              // Legacy v1 plain text: time|method|path|status
    if (parts.length === 4) {
        return {
            v: 1,
            time: internals.number(parts[0]),
            seq: 0,
            pid: 0,
            id: null,
            method: parts[1],
            path: parts[2],
            status: internals.number(parts[3]),
            ms: 0
        };
    }

    return { corrupt: true, raw: line };                        // Keep damaged lines instead of failing the whole volume
};


internals.number = function (value) {

    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
};
