import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOURCE, assetsOf, cmpVersion, publishRelease, readInputs, sumsOf } from './publish.mjs';

const DIST = 'o/dist';
const COMMIT = 'c'.repeat(40);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const V = '1.0.0';

function build(v = V) {
  const zip = Buffer.from('zip の中身');
  const files = new Map([[`NaTsu-${v}-setup.exe`, Buffer.from('exe')], ['get-installer.ps1', Buffer.from('a')], [`natsu-src-${v}.zip`, zip], ['setup-local-engine.ps1', Buffer.from('b')], ['notes.md', Buffer.from('- 直しました\n')]]);
  files.set('natsu-update.json', Buffer.from(JSON.stringify({ version: v, zip: `natsu-src-${v}.zip`, size: zip.length, sha256: sha(zip) })));
  return files;
}
const lines = (files) => [...files].map(([n, b]) => `${n} ${b.length} ${sha(b)}`).join('\n');

/** 作る側と配る側の GitHub の偽物。calls に「だれの鍵で・何をしたか」を残す */
function world(o = {}) {
  const files = o.files ?? build();
  const w = {
    calls: [], logs: [], files,
    run: { path: '.github/workflows/release.yml', status: 'completed', conclusion: 'success', head_branch: `release/natsu-v${V}`, head_sha: COMMIT, ...o.run },
    tag: { type: 'tag', target: COMMIT, message: `NaTsu\n\n${lines(files)}\n`, ...o.tag },
    artifacts: o.artifacts ?? [{ id: 9, expired: false }],
    releases: o.releases ?? [{ id: 1, tag_name: 'natsu-v0.22.13', draft: false, prerelease: false, assets: [] }, { id: 2, tag_name: 'whisper-vulkan-d1be6fd', draft: false, prerelease: true, assets: [] }],
    stale: o.stale ?? 0,
  };
  const json = (b, status = 200) => new Response(status === 204 ? null : JSON.stringify(b), { status });
  w.fetch = async (url, { method = 'GET', body, headers = {} } = {}) => {
    const who = { 'Bearer SRC': 'src', 'Bearer OWN': 'own' }[headers.authorization] ?? 'anon';
    const p = url.replace('https://api.github.com/', '');
    w.calls.push(`${who} ${method} ${p}`);
    if (o.fail?.test(`${method} ${p}`)) return new Response('秘密の本文', { status: o.status ?? 500 });
    if (p.startsWith(`repos/${SOURCE}/`)) {
      assert.equal(who, 'src'); assert.equal(method, 'GET');
      const q = p.slice(`repos/${SOURCE}/`.length);
      if (q === 'actions/runs/77') return json(w.run);
      if (q.startsWith('actions/runs/77/artifacts')) return json({ artifacts: w.artifacts });
      if (q === 'actions/artifacts/9/zip') return new Response(Buffer.from('zip'));
      if (q.startsWith('git/ref/tags/')) { w.mark = q.slice(13); return json({ object: { type: w.tag.type, sha: 't1' } }); }
      if (q === 'git/tags/t1') return json({ object: { sha: w.tag.target }, message: w.tag.message });
    }
    if (p === `https://github.com/${DIST}/releases/latest/download/natsu-update.json`) {
      assert.equal(who, 'anon', '外の確かめに鍵を付けた');
      const l = w.releases.find((r) => r.latest);
      if (!l || w.stale-- > 0) return new Response('old');
      return new Response(l.bytes.get('natsu-update.json'));
    }
    assert.equal(who, 'own', p);
    const up = /^https:\/\/uploads\.github\.com\/repos\/o\/dist\/releases\/(\d+)\/assets\?name=(.+)$/.exec(p);
    if (up) {
      const r = w.releases.find((x) => x.id === Number(up[1]));
      const b = o.corrupt === up[2] ? Buffer.from('壊れた') : Buffer.from(body);
      r.bytes.set(up[2], b);
      r.assets.push({ name: up[2], size: b.length, digest: `sha256:${sha(b)}` });
      return json({}, 201);
    }
    const q = p.slice(`repos/${DIST}/`.length);
    if (method === 'GET' && q.startsWith('releases?')) return json(q.endsWith('page=1') ? w.releases : []);
    if (method === 'POST' && q === 'releases') {
      const r = { id: 50 + w.releases.length, assets: [], bytes: new Map(), ...JSON.parse(body) };
      w.releases.push(r);
      return json(r, 201);
    }
    const r = w.releases.find((x) => q === `releases/${x.id}`);
    if (r && method === 'DELETE') { w.releases.splice(w.releases.indexOf(r), 1); return json(null, 204); }
    if (r && method === 'PATCH') { const b = JSON.parse(body); Object.assign(r, b, { latest: b.make_latest === 'true' }); return json(r); }
    if (r) return json(r);
    throw new Error(`知らない要求: ${method} ${url}`);
  };
  w.go = (env = {}) => publishRelease({
    env: { VERSION: V, RUN_ID: '77', PUBLISH: 'true', SOURCE_READ_TOKEN: 'SRC', GITHUB_TOKEN: 'OWN', GITHUB_REPOSITORY: DIST, ...env },
    fetch: w.fetch, log: (s) => w.logs.push(s), extract: () => o.received ?? files, sleep: async () => {},
  });
  w.writes = () => w.calls.filter((c) => !/ GET /.test(c));
  w.mine = () => w.releases.filter((r) => r.tag_name === `natsu-v${V}`);
  return w;
}

test('公開: 照らす → 下書き → 5つの資産 → もう一度照らす → 公開 → 外から見る。本文は notes.md、notes.md は資産にしない', async () => {
  const w = world({ stale: 2 });
  assert.deepEqual(await w.go(), { state: 'published', tag: 'natsu-v1.0.0' });
  const [r] = w.mine();
  assert.equal(w.mine().length, 1);
  assert.deepEqual([r.draft, r.latest, r.body, r.target_commitish], [false, true, '- 直しました\n', 'main']);
  assert.deepEqual(r.assets.map((a) => a.name).sort(), assetsOf(V).sort());
  const i = (re) => w.calls.findIndex((c) => re.test(c));
  assert.ok(i(/artifacts\/9\/zip/) < i(/POST repos/) && i(/POST repos/) < i(/uploads/) && i(/uploads/) < i(/PATCH/) && i(/PATCH/) < i(/anon GET/));
  assert.equal(w.calls.filter((c) => /anon/.test(c)).length, 3);
});

test('下書きまで: 公開を頼まなければ公開しない。試しの枝の物も下書きにはできる', async () => {
  for (const run of [{}, { head_branch: `release/try-natsu-v${V}` }]) {
    const w = world({ run });
    assert.deepEqual(await w.go({ PUBLISH: 'false' }), { state: 'draft', tag: 'natsu-v1.0.0' });
    assert.ok(w.mine()[0].draft && !w.calls.some((c) => /PATCH|anon/.test(c)));
    assert.equal(w.mark, run.head_branch ? 'try-natsu-v1.0.0' : 'natsu-v1.0.0');
  }
});

test('前の下書きは消して作り直す（公開済みや、ほかの版には触らない）', async () => {
  const w = world({ releases: [{ id: 1, tag_name: 'natsu-v0.22.13', draft: false, assets: [] }, { id: 3, tag_name: 'natsu-v1.0.0', draft: true, assets: [{ name: 'x' }] }, { id: 4, tag_name: 'natsu-v1.0.1', draft: true, assets: [] }] });
  await w.go();
  assert.deepEqual(w.calls.filter((c) => /DELETE/.test(c)), [`own DELETE repos/${DIST}/releases/3`]);
  assert.deepEqual(w.releases.map((r) => r.tag_name), ['natsu-v0.22.13', 'natsu-v1.0.1', 'natsu-v1.0.0']);
});

test('公開済みなら何も変えない。資産が札と違えば止まる', async () => {
  const w = world();
  await w.go();
  w.calls.length = 0;
  assert.equal((await w.go()).state, 'published');
  assert.deepEqual(w.writes(), []);
  w.mine()[0].assets[0].digest = `sha256:${'0'.repeat(64)}`;
  await assert.rejects(w.go(), /公開済みで、資産が札と違います/);
  assert.deepEqual(w.writes(), []);
});

test('照らしに合わない物は、何も書かずに止まる', async () => {
  const other = build(); other.set('get-installer.ps1', Buffer.from('z'));
  const more = build(); more.set('x.txt', Buffer.from('z'));
  const badInfo = build(); badInfo.set('natsu-update.json', Buffer.from(JSON.stringify({ version: V, zip: `natsu-src-${V}.zip`, size: 1, sha256: '0' })));
  const cases = [
    [{ run: { path: '.github/workflows/ci.yml' } }, /作る作業ではありません/],
    [{ run: { conclusion: 'failure' } }, /全部は通っていません/],
    [{ run: { status: 'in_progress', conclusion: null } }, /全部は通っていません/],
    [{ run: { head_branch: 'release/natsu-v1.0.1' } }, /この版の物ではありません/],
    [{ run: { head_branch: 'main' } }, /この版の物ではありません/],
    [{ run: { head_branch: `release/try-natsu-v${V}` } }, /試しに作った物は公開できません/],
    [{ tag: { type: 'commit' } }, /注釈つきではありません/],
    [{ tag: { target: 'd'.repeat(40) } }, /commit を指していません/],
    [{ tag: { message: 'NaTsu' } }, /札 .* に書かれたファイルが/],
    [{ artifacts: [] }, /作った物が無い/],
    [{ artifacts: [{ id: 9, expired: true }] }, /作った物が無い/],
    [{ received: other }, /get-installer\.ps1 が、札の/],
    [{ received: more }, /受け取ったファイルが/],
    [{ files: badInfo }, /natsu-update\.json）が zip と合いません/],
    [{ releases: [{ id: 1, tag_name: 'natsu-v1.0.0', draft: false, assets: [] }, { id: 2, tag_name: 'natsu-v1.0.1', draft: false, assets: [] }] }, /資産が札と違います/],
    [{ releases: [{ id: 2, tag_name: 'natsu-v1.0.1', draft: false, prerelease: false, assets: [] }] }, /より新しい版だけ/],
  ];
  for (const [o, re] of cases) {
    const w = world(o);
    await assert.rejects(w.go(), re, String(re));
    assert.deepEqual(w.writes(), [], String(re));
  }
});

test('置いた後に違っていれば、公開せずに下書きのまま止まる', async () => {
  const w = world({ corrupt: `natsu-src-${V}.zip` });
  await assert.rejects(w.go(), /公開していません/);
  assert.ok(w.mine()[0].draft && !w.calls.some((c) => /PATCH/.test(c)));
});

test('記録に、答えの本文・札のほかの文・本文を出さない。期限切れの鍵は、そう知らせる', async () => {
  const w = world({ tag: { message: `NaTsu（内輪の話）\n\n${lines(build())}` } });
  await w.go();
  assert.ok(!/内輪|直しました/.test(w.logs.join('\n')));
  await assert.rejects(world({ fail: /actions\/runs\/77$/ }).go(), (e) => /HTTP 500/.test(e.message) && !/秘密/.test(e.message));
  await assert.rejects(world({ fail: /actions\/runs\/77$/, status: 401 }).go(), /鍵の期限が切れたか/);
});

test('公開した後、最新に見えなければ赤で知らせる', async () => {
  await assert.rejects(world({ stale: 99 }).go(), /公開しましたが、最新の版としてまだ見えません/);
});

test('入力と札の読み方', () => {
  const ok = { VERSION: '1.0.0', RUN_ID: '1', PUBLISH: 'false', SOURCE_READ_TOKEN: 'x' };
  assert.deepEqual(readInputs(ok), { version: '1.0.0', runId: '1', publish: false });
  for (const bad of [{ VERSION: 'natsu-v1.0.0' }, { VERSION: '1.0.0\n' }, { RUN_ID: '1/x' }, { RUN_ID: '' }, { PUBLISH: '' }, { SOURCE_READ_TOKEN: '' }]) assert.throws(() => readInputs({ ...ok, ...bad }), undefined, JSON.stringify(bad));
  assert.throws(() => sumsOf(`a 1 ${'0'.repeat(64)}\na 2 ${'0'.repeat(64)}`));
  assert.equal(sumsOf(`../a 1 ${'0'.repeat(64)}\n x`).size, 0);
  assert.ok(cmpVersion('1.0.10', '1.0.9') > 0 && cmpVersion('0.22.13', '1.0.0') < 0);
});

test('既定の unzip で、作る側の artifact の形（平らな zip）を読める', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'natsu-t-'));
  const w = world();
  for (const [n, b] of w.files) writeFileSync(join(dir, n), b);
  execFileSync('zip', ['-q', '../' + dir.split('/').pop() + '.zip', ...w.files.keys()], { cwd: dir });
  const zip = readFileSync(`${dir}.zip`);
  const f = async (url, o) => (/artifacts\/9\/zip$/.test(url) ? new Response(zip) : w.fetch(url, o));
  const r = await publishRelease({ env: { VERSION: V, RUN_ID: '77', PUBLISH: 'false', SOURCE_READ_TOKEN: 'SRC', GITHUB_TOKEN: 'OWN', GITHUB_REPOSITORY: DIST }, fetch: f, log: () => {} });
  assert.equal(r.state, 'draft');
});

test('publish.yml: 承認の要る環境 dist・main だけ・手で始めるだけ・同時に走らない・action は SHA で固定。鍵は1つの段にだけ渡し、artifact に残さない', () => {
  const y = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');
  const code = y.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.match(code, /^on:\n  workflow_dispatch:\n/m);
  assert.ok(!/^  (push|pull_request|schedule|repository_dispatch|workflow_call)/m.test(code));
  assert.match(code, /^    environment: dist$/m);
  assert.match(code, /^    if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(code, /^permissions: \{\}$/m);
  assert.match(code, /^concurrency:\n  group: publish\n  cancel-in-progress: false$/m);
  assert.equal((code.match(/secrets\./g) || []).length, 1);
  assert.ok(!/upload-artifact|npm |inputs\.[a-z_]+ \}\}"/.test(code));
  for (const [, u] of code.matchAll(/uses:\s*(\S+)/g)) assert.match(u, /@[0-9a-f]{40}$/);
  assert.match(code, /default: false/);
});
