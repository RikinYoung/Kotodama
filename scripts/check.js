'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const directories = ['main', 'preload', 'renderer', 'test'];
const files = [];

for (const directory of directories) {
    const base = path.join(root, directory);
    if (!fs.existsSync(base)) {
        continue;
    }
    const walk = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const target = path.join(current, entry.name);
            if (entry.isDirectory()) {
                walk(target);
            } else if (entry.name.endsWith('.js')) {
                files.push(target);
            }
        }
    };
    walk(base);
}

for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
    console.log(`checked ${path.relative(root, file)}`);
}
