/*
 * publish.mjs — 作り終えた NaTsu の1つの版を、このリポジトリのリリースに置く（.github/workflows/publish.yml から動かす）
 *
 * 作る側のリポジトリが、作った物を「dist-files」にまとめ、注釈つきの札にファイルの名前・大きさ・SHA-256 を書く。
 * ここでは、その実行が全部通っていること、札がその実行の commit を指すこと、受け取った物が札の SHA-256 と同じことを
 * 確かめてから、下書きを作る。公開を頼まれたときだけ公開し、外の人と同じ見え方で最新になったことを確かめる。
 *
 * この作業の記録はだれでも読める。出してよいのは、札とファイルの名前・大きさ・SHA-256・結果だけ。
 */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SOURCE = 'Kishi-Satoshi/natsu';
const API = 'https://api.github.com';
const NOTES = 'notes.md';   // リリースの本文。札の SHA-256 で照らすが、資産としては置かない

export class Stop extends Error {}
const must = (ok, why) => { if (!ok) throw new Stop(why); };
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** 配る資産の名前。これより多くても少なくても止める */
export const assetsOf = (v) => [`NaTsu-${v}-setup.exe`, 'get-installer.ps1', `natsu-src-${v}.zip`, 'natsu-update.json', 'setup-local-engine.ps1'];

export function cmpVersion(a, b) {
  const [x, y] = [a, b].map((s) => s.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

export function readInputs(env) {
  const version = String(env.VERSION ?? '');
  const runId = String(env.RUN_ID ?? '');
  must(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version), '版は 1.0.0 の形で入れてください');
  must(/^\d{1,20}$/.test(runId), '作業の番号は数字だけです');
  must(['true', 'false'].includes(env.PUBLISH), '公開するかの印が読めません');
  must(env.SOURCE_READ_TOKEN, '作る側を読む鍵 SOURCE_READ_TOKEN が、環境 dist にありません');
  return { version, runId, publish: env.PUBLISH === 'true' };
}

/** 札の注の「名前 大きさ SHA-256」の行 */
export function sumsOf(message) {
  const out = new Map();
  for (const l of String(message).split('\n')) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*) (\d+) ([0-9a-f]{64})$/.exec(l);
    if (!m) continue;
    must(!out.has(m[1]), `札に ${m[1]} が2つあります`);
    out.set(m[1], { size: Number(m[2]), sha256: m[3] });
  }
  return out;
}

function client({ fetch, token }) {
  return async (path, { method = 'GET', body, headers = {}, raw = false, label = path, missing = false } = {}) => {
    const url = path.startsWith('https://') ? path : `${API}/${path}`;
    const r = await fetch(url, { method, body, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'natsu-releases', ...headers } });
    if (missing && r.status === 404) return null;
    must(r.status !== 401, `${label}: 鍵の期限が切れたか、取り消されています（HTTP 401）`);
    must(r.ok, `${label}: HTTP ${r.status}`);   // 答えの本文は出さない（この記録はだれでも読める）
    if (raw) return Buffer.from(await r.arrayBuffer());
    return r.status === 204 ? null : r.json();
  };
}

function unzip(buf) {
  const dir = mkdtempSync(join(tmpdir(), 'natsu-dist-'));
  writeFileSync(join(dir, 'a.zip'), buf);
  const out = join(dir, 'out');
  execFileSync('unzip', ['-q', join(dir, 'a.zip'), '-d', out], { stdio: 'ignore' });
  return new Map(readdirSync(out).map((n) => [n, readFileSync(join(out, n))]));
}

/** 作る側の実行と札を確かめ、照らし終えたファイルを返す */
async function receive({ src, version, runId, publish, log, extract }) {
  const run = await src(`repos/${SOURCE}/actions/runs/${runId}`, { label: '作る側の実行' });
  must(String(run.path).split('@')[0] === '.github/workflows/release.yml', 'その番号は、配る物を作る作業ではありません');
  must(run.status === 'completed' && run.conclusion === 'success', '作る側の実行が、全部は通っていません');
  const tag = `natsu-v${version}`;
  const trial = run.head_branch === `release/try-${tag}`;
  must(trial || run.head_branch === `release/${tag}`, 'その実行は、この版の物ではありません');
  must(!(trial && publish), '試しに作った物は公開できません（下書きまで）');
  const mark = trial ? `try-${tag}` : tag;
  const ref = await src(`repos/${SOURCE}/git/ref/tags/${mark}`, { label: `札 ${mark}` });
  must(ref.object.type === 'tag', `札 ${mark} が、注釈つきではありません`);
  const obj = await src(`repos/${SOURCE}/git/tags/${ref.object.sha}`, { label: `札 ${mark}` });
  must(obj.object.sha === run.head_sha, `札 ${mark} が、その実行の commit を指していません`);
  const sums = sumsOf(obj.message);
  const want = [...assetsOf(version), NOTES].sort();
  must(JSON.stringify([...sums.keys()].sort()) === JSON.stringify(want), `札 ${mark} に書かれたファイルが、配る物と違います`);
  const { artifacts } = await src(`repos/${SOURCE}/actions/runs/${runId}/artifacts?name=dist-files&per_page=100`, { label: '作った物の一覧' });
  must(artifacts.length === 1 && !artifacts[0].expired, '作った物が無いか、保存の期限が切れています。作り直してください');
  const files = extract(await src(`repos/${SOURCE}/actions/artifacts/${artifacts[0].id}/zip`, { label: '作った物', raw: true }));
  must(JSON.stringify([...files.keys()].sort()) === JSON.stringify(want), '受け取ったファイルが、配る物と違います');
  for (const n of want) {
    const s = sums.get(n);
    const b = files.get(n);
    must(b.length === s.size && sha256(b) === s.sha256, `${n} が、札の大きさか SHA-256 と違います`);
    if (n !== NOTES) log(`${n} ${s.size} ${s.sha256}`);
  }
  // アプリが更新を当てる前に見るのと同じ照らしを、置く前に1回通す
  const info = JSON.parse(files.get('natsu-update.json').toString('utf8'));
  const zip = `natsu-src-${version}.zip`;
  must(info.version === version && info.zip === zip && info.sha256 === sums.get(zip).sha256 && info.size === sums.get(zip).size, '更新の情報（natsu-update.json）が zip と合いません');
  return { tag, sums, files };
}

/** リリースの資産が、札の一覧とちょうど同じか */
function sameAssets(rel, sums, version) {
  const names = rel.assets.map((a) => a.name).sort();
  return JSON.stringify(names) === JSON.stringify(assetsOf(version).sort())
    && rel.assets.every((a) => a.size === sums.get(a.name).size && a.digest === `sha256:${sums.get(a.name).sha256}`);
}

export async function publishRelease({ env, fetch, log, extract = unzip, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  const { version, runId, publish } = readInputs(env);
  const dist = env.GITHUB_REPOSITORY;
  const src = client({ fetch, token: env.SOURCE_READ_TOKEN });
  const own = client({ fetch, token: env.GITHUB_TOKEN });
  const { tag, sums, files } = await receive({ src, version, runId, publish, log, extract });

  const all = [];
  for (let page = 1; ; page++) {
    const part = await own(`repos/${dist}/releases?per_page=100&page=${page}`, { label: 'リリースの一覧' });
    all.push(...part);
    if (part.length < 100) break;
  }
  const mine = all.filter((r) => r.tag_name === tag);
  let rel = mine.find((r) => !r.draft);
  if (rel) {
    must(sameAssets(rel, sums, version), `${tag} は公開済みで、資産が札と違います。何も変えていません`);
    log(`${tag} は公開済みで、資産は札と同じです（何も変えない）`);
    if (!publish) return { state: 'published', tag };
  } else {
    const newest = all.filter((r) => !r.draft && !r.prerelease).map((r) => /^natsu-v(\d+\.\d+\.\d+)$/.exec(r.tag_name)?.[1]).filter(Boolean).sort(cmpVersion).pop();
    must(!newest || cmpVersion(version, newest) > 0, `公開済みの最新（${newest}）より新しい版だけを置けます`);
    // 公開していない下書きは、だれにも届いていない。残っていれば消して、照らし終えた物で作り直す
    for (const r of mine) await own(`repos/${dist}/releases/${r.id}`, { method: 'DELETE', label: '前の下書きを消す' });
    rel = await own(`repos/${dist}/releases`, { method: 'POST', label: '下書きを作る',
      body: JSON.stringify({ tag_name: tag, target_commitish: 'main', name: tag, body: files.get(NOTES).toString('utf8'), draft: true, prerelease: false }) });
    for (const n of assetsOf(version)) {
      await own(`https://uploads.github.com/repos/${dist}/releases/${rel.id}/assets?name=${encodeURIComponent(n)}`,
        { method: 'POST', label: `${n} を置く`, body: files.get(n), headers: { 'content-type': 'application/octet-stream' } });
    }
    rel = await own(`repos/${dist}/releases/${rel.id}`, { label: '下書きを読む' });
    must(rel.draft && sameAssets(rel, sums, version), '置いた資産が札と違います。公開していません（下書きのまま）');
    log(`下書きを作り、資産が札と同じことを確かめました: ${tag}`);
    if (!publish) return { state: 'draft', tag };
    await own(`repos/${dist}/releases/${rel.id}`, { method: 'PATCH', label: '公開する', body: JSON.stringify({ draft: false, make_latest: 'true' }) });
    log(`公開しました: ${tag}`);
  }

  // アプリと同じ場所を、鍵を付けずに読む
  const newer = all.some((r) => !r.draft && !r.prerelease && /^natsu-v\d+\.\d+\.\d+$/.test(r.tag_name) && cmpVersion(r.tag_name.slice(7), version) > 0);
  if (!newer) {
    const url = `https://github.com/${dist}/releases/latest/download/natsu-update.json`;
    for (let i = 0; ; i++) {
      const r = await fetch(url, { headers: { 'user-agent': 'natsu-releases', 'cache-control': 'no-cache' } }).catch(() => null);
      if (r?.ok && sha256(Buffer.from(await r.arrayBuffer())) === sums.get('natsu-update.json').sha256) break;
      must(i < 11, `${tag} は公開しましたが、最新の版としてまだ見えません。リリースのページを確かめてください`);
      await sleep(10000);
    }
    log(`外から見て、最新の版が ${tag} になりました`);
  }
  return { state: 'published', tag };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const say = (s) => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n`); };
  try {
    const r = await publishRelease({ env: process.env, fetch: globalThis.fetch, log: (s) => console.log(s) });
    say(r.state === 'published' ? `## ${r.tag} は公開されています` : `## ${r.tag} の下書きを作りました（まだ公開していません）`);
  } catch (e) {
    const why = e instanceof Stop ? e.message : `思わぬ失敗（${e.name}）`;
    console.log(`::error::${why}`);
    say(`## 止まりました\n\n${why}`);
    process.exitCode = 1;
  }
}
