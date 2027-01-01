// This repository ships without an update mirror or download site. These tests load the real configuration
// (no mirror fixture) and check that every update path only ever uses this repository's GitHub releases.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const appUpdate = require('./app-update');
const { createUpdateInstaller } = require('./app-update-installer');
const { buildR2PortablePlan, assertAllowedRedirect, createWinPortableUpdater } = require('./win-portable-updater');

const OWN_API = 'https://api.github.com/repos/Akxan/Hongguo_Video_downloader/';
const OWN_DOWNLOAD = 'https://github.com/Akxan/Hongguo_Video_downloader/releases/download/';
const UPSTREAM_MIRROR_HOST = 'pub-92abf9eeec714f3ba82e72b12f1d1bad.r2.dev';

test('no update mirror or download site is configured', () => {
  assert.equal(appUpdate.R2_MIRROR_ORIGIN, '');
  assert.equal(appUpdate.R2_MIRROR_HOST, '');
  assert.equal(appUpdate.R2_LATEST_MANIFEST_URL, '');
  assert.equal(appUpdate.r2ReleaseBaseUrl('10.7.7'), '');
  assert.equal(appUpdate.RELEASES_URL, 'https://github.com/Akxan/Hongguo_Video_downloader/releases');
  assert.equal(appUpdate.DOWNLOAD_PAGE_URL, 'https://github.com/Akxan/Hongguo_Video_downloader/releases/latest');
  assert.equal(appUpdate.availableRelease({ tag_name: 'v10.7.7' }, '10.1.0').url,
    'https://github.com/Akxan/Hongguo_Video_downloader/releases/tag/v10.7.7');
});

test('the installer feed is this repository only, never a generic mirror feed', async () => {
  const updater = new EventEmitter();
  const feeds = [];
  updater.setFeedURL = feed => { feeds.push(feed); };
  updater.checkForUpdates = async () => ({ updateInfo: { version: '10.7.7' }, cancellationToken: { cancel() {} } });
  updater.downloadUpdate = async () => ['/synthetic/update.zip'];
  const installer = createUpdateInstaller({
    updater, currentVersion: '10.1.0', isEnabled: () => true, installBlocker: () => '', emit: () => {},
  });
  const result = await installer.download('10.7.7');
  assert.equal(result.success, true);
  assert.ok(feeds.length >= 2, 'the feed is set at creation and again for the download');
  for (const feed of feeds) {
    assert.deepEqual({ ...feed }, { provider: 'github', owner: 'Akxan', repo: 'Hongguo_Video_downloader' });
  }
});

test('the portable updater has no mirror plan and does not trust the upstream mirror host or an empty host', () => {
  assert.equal(buildR2PortablePlan('10.7.7', 'exe'), null);
  assert.equal(buildR2PortablePlan('10.7.7', 'dir'), null);
  assert.throws(() => assertAllowedRedirect({ protocol: 'https:', hostname: UPSTREAM_MIRROR_HOST }));
  assert.throws(() => assertAllowedRedirect({ protocol: 'https:', hostname: '' }));
  assert.throws(() => assertAllowedRedirect({ protocol: 'https:' }));
  assert.doesNotThrow(() => assertAllowedRedirect({ protocol: 'https:', hostname: 'github.com' }));
  assert.doesNotThrow(() => assertAllowedRedirect({ protocol: 'https:', hostname: 'release-assets.githubusercontent.com' }));
});

test('the portable updater downloads and verifies from this repository\'s GitHub release only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-win-portable-own-'));
  try {
    const fakeExePath = path.join(tmpDir, 'hongguo.exe');
    fs.writeFileSync(fakeExePath, Buffer.from('MZold-binary'));
    const payload = Buffer.concat([Buffer.from('MZ'), Buffer.from('new-portable-own-release-content')]);
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const assetName = 'hongguo-downloader-10.7.7-win-x64.exe';
    const seenUrls = [];
    const axios = {
      async get(url, opts = {}) {
        seenUrls.push(url);
        if (url === `${OWN_API}releases/tags/v10.7.7`) {
          return {
            data: {
              tag_name: 'v10.7.7',
              draft: false,
              prerelease: false,
              assets: [
                { name: 'hongguo-downloader-10.7.7-win-x64-setup.exe', size: 1, browser_download_url: `${OWN_DOWNLOAD}v10.7.7/hongguo-downloader-10.7.7-win-x64-setup.exe` },
                { name: assetName, size: payload.length, browser_download_url: `${OWN_DOWNLOAD}v10.7.7/${assetName}` },
                { name: 'SHA256SUMS.txt', browser_download_url: `${OWN_DOWNLOAD}v10.7.7/SHA256SUMS.txt` },
              ],
            },
          };
        }
        if (url === `${OWN_DOWNLOAD}v10.7.7/SHA256SUMS.txt`) return { data: `${sha256}  ${assetName}\n` };
        if (url === `${OWN_DOWNLOAD}v10.7.7/${assetName}` && opts.responseType === 'stream') {
          return { headers: { 'content-length': String(payload.length) }, data: Readable.from([payload]) };
        }
        throw new Error(`unexpected url ${url}`);
      },
    };
    const updater = createWinPortableUpdater({
      axios,
      currentVersion: '10.1.0',
      isEnabled: () => true,
      installBlocker: () => '',
      emit: () => {},
      env: { PORTABLE_EXECUTABLE_FILE: fakeExePath },
      pid: 43210,
      ppid: 12345,
      platform: 'win32',
      tempDir: tmpDir,
    });
    const result = await updater.download('10.7.7');
    assert.equal(result.success, true, result.error);
    assert.ok(seenUrls.length >= 3, 'release metadata, checksums and the asset were requested');
    const foreign = seenUrls.filter(url => !url.startsWith(OWN_API) && !url.startsWith(OWN_DOWNLOAD));
    assert.deepEqual(foreign, [], 'the portable updater must never contact a mirror or another repository');
    assert.equal(seenUrls[0], `${OWN_API}releases/tags/v10.7.7`, 'without a mirror the first request goes to this repository');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('the interface has no entry that opens the original author\'s website', () => {
  // Upstream's strategy center has buttons that open its website, which is also its download site for upstream's
  // own packages. This repository leaves them out; importing by link or JSON and uploading stay available.
  const componentsDir = path.join(__dirname, '..', 'components');
  const offenders = [];
  for (const name of fs.readdirSync(componentsDir)) {
    if (!/\.jsx$/.test(name)) continue;
    const text = fs.readFileSync(path.join(componentsDir, name), 'utf8');
    // The AI settings keep the hub address once, as the default of the strategy-sharing API setting. Nothing opens it.
    const allowedMentions = name === 'AiEngineSettings.jsx' ? 1 : 0;
    const mentions = (text.match(/jaoktom\.cv/g) || []).length;
    if (mentions > allowedMentions || text.includes('#strategies')) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});

test('no message sends users to a website other than this repository\'s release page for a manual download', () => {
  // Upstream's portable updater told users to overwrite manually "from the official website", meaning upstream's
  // download site. This repository's only download entry is its GitHub release page.
  const nativeDir = __dirname;
  const offenders = fs.readdirSync(nativeDir)
    .filter(name => /\.js$/.test(name))
    .filter(name => /前往官网|官网下载|官网手动/.test(fs.readFileSync(path.join(nativeDir, name), 'utf8')));
  assert.deepEqual(offenders, []);
});
