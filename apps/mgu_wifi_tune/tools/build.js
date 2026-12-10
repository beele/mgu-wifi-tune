// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Builds the app's source package (mgu_wifi_tune@<version>.src.tgz), and
 * optionally a full OAP .tgz when an oap-sdk donor is passed (--sdk or
 * MGU_SDK_DONOR).
 */
const path = require('path');

const HERE = path.join(__dirname, '..');
const REPO = path.join(HERE, '..', '..');
const link = require(path.join(REPO, 'tools', 'oap_link.js'));

function donorArg(argv) {
    const i = argv.indexOf('--sdk');
    if (i >= 0) {
        if (!argv[i + 1]) {
            throw new Error('--sdk needs a donor .tgz or .js');
        }
        return path.resolve(argv[i + 1]);
    }
    return process.env.MGU_SDK_DONOR ? path.resolve(process.env.MGU_SDK_DONOR) : null;
}

function main() {
    const donor = donorArg(process.argv.slice(2));
    const m = link.readManifest(HERE);
    const src = path.join(HERE, `${m.id}@${m.version}.src.tgz`);
    const out = { source: path.basename(src), sourceMembers: link.packSource(HERE, src).length };
    if (donor) {
        const r = link.build(HERE, path.join(HERE, `${m.id}@${m.version}.tgz`),
            { donors: [donor], epoch: process.env.SOURCE_DATE_EPOCH });
        Object.assign(out, {
            tgz: path.basename(r.file),
            donor: r.donor,
            entry: r.entry,
            bundleModules: r.moduleCount,
            bundleBytes: r.bytes
        });
    }
    console.log(JSON.stringify(out, null, 2));
}

try {
    main();
} catch (e) {
    console.error(`build: ${e.message}`);
    process.exitCode = 1;
}
