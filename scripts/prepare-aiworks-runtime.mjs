// Run only on the isolated deployment copy, before its owner supplies a credential.
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const stage = resolve(process.argv[2]);
if (dirname(stage) !== resolve(project, 'work/aiworks-release') || !basename(stage).startsWith('hai-you-zhe-jiang-jiu')) {
  throw new Error('Expected an isolated AI Works staging directory.');
}
const ownerImport = "import owner from './aiworks-owner.json' with { type: 'json' };";

// Retain the same official HTTP client and result validation as the main app.
// The hosted build has neither a local CLI binary nor an OS credential store.
function position(text, marker) {
  const start = text.indexOf(marker);
  if (start < 0 || start !== text.lastIndexOf(marker)) {
    throw new Error('Source layout changed. Update the AI Works HTTP adapter before packaging.');
  }
  return start;
}

const api = await readFile(join(project, 'src/zhihu.mjs'), 'utf8');
const sharedErrors = api.slice(position(api, 'const model ='), position(api, 'async function runCli('));
const sharedHttp = api.slice(position(api, 'function httpTransport('), position(api, 'export function createZhihuProvider('));
const providerBody = api.slice(position(api, '  let nextSearch = 0;'));
const init = `export function createZhihuProvider({ fetchImpl = fetch, signal, searchIntervalMs = 1200 } = {}) {
  function missingCredential() {
    throw providerError(503, 'ZHIHU_AUTH', '尚未配置作品的知乎服务端凭据。');
  }
  const transport = owner.ZHIHU_ACCESS_SECRET
    ? httpTransport(owner.ZHIHU_ACCESS_SECRET, fetchImpl, signal)
    : { search: missingCredential, answer: missingCredential };
`;
const hostedApi = ["import { setTimeout as wait } from 'node:timers/promises';", ownerImport, '',
  sharedErrors, sharedHttp, init + providerBody].join('\n');

const defaults = "accessSecret = process.env.ZHIHU_ACCESS_SECRET, environmentId = process.env.TCB_ENV || ''";
const sessions = await readFile(join(project, 'src/sessions.mjs'), 'utf8');
if (!sessions.includes(defaults)) throw new Error('Update the AI Works session configuration before packaging.');
const hostedSessions = ownerImport + '\n' + sessions.replace(defaults, "accessSecret = owner.ZHIHU_ACCESS_SECRET, environmentId = 'aiworks'");

await writeFile(join(stage, 'src/zhihu.mjs'), hostedApi);
await writeFile(join(stage, 'src/sessions.mjs'), hostedSessions);
await writeFile(join(stage, 'src/aiworks-owner.json'), '{"ZHIHU_ACCESS_SECRET":null}\n', { mode: 0o600 });
