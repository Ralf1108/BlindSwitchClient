// Prepares a release for the tag given (e.g. v1.6.0): checks that the tag, VERSION in connect.js and package.json agree,
// that the classic file is up to date, and writes the release notes (the row of the README's version table) to
// dist/notes.md. Used by .github/workflows/release.yml; locally: node tools/release.mjs v1.6.0
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const tag = process.argv[2] || '';
const fail = msg => { console.error('release: ' + msg); process.exit(1); };
const version = tag.replace(/^v/, '');
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`tag "${tag}" is not like v1.2.3`);
const inCode = (readFileSync('connect.js', 'utf8').match(/export const VERSION = '([^']+)'/) || [])[1];
const inPackage = JSON.parse(readFileSync('package.json', 'utf8')).version;
if (inCode !== version) fail(`VERSION in connect.js is ${inCode}, the tag says ${version}`);
if (inPackage !== version) fail(`package.json says ${inPackage}, the tag says ${version}`);
execFileSync(process.execPath, ['tools/classic.mjs', '--check'], { stdio: 'inherit' });

const row = readFileSync('README.md', 'utf8').split('\n').find(l => l.startsWith(`| ${version} |`));
if (!row) fail(`no line for ${version} in the version table of the README`);
const change = row.split('|').slice(2, -1).join('|').trim();
const notes = `${change}

**Files:** \`blindswitch-client-${version}.zip\` holds \`connect.js\`, \`relay.js\`, \`direct.js\`, \`secure.js\` (ES modules: copy all four,
import \`connect.js\`), \`ethernet.js\` (optional: a virtual Ethernet LAN for emulated PCs), \`blindswitchClient.classic.js\` (one classic script, global \`BlindSwitch\`, also from \`file://\`),
\`LICENSE\` (MIT) and \`README.md\`. \`SHA256SUMS\` has the checksums.

**Without a download:** \`https://cdn.jsdelivr.net/gh/Ralf1108/BlindSwitchClient@${tag}/connect.js\` (the other modules next to it),
or \`.../blindswitchClient.classic.js\`.

See the [README](https://github.com/Ralf1108/BlindSwitchClient/blob/${tag}/README.md) for how to use it.
`;
mkdirSync('dist', { recursive: true });
writeFileSync('dist/notes.md', notes);
console.log(`release ${tag}: ok\n\n${notes}`);
