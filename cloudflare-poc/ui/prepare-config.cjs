const fs = require('node:fs');
const file = 'build/web/next.config.js';
const config = fs.readFileSync(file, 'utf8');
const marker = "  output: 'standalone',";
if (!config.includes(marker)) throw new Error('upstream standalone setting changed');
fs.writeFileSync(file, config.replace(marker, ''));
