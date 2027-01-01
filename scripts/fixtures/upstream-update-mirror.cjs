// This repository ships with no update mirror: src/native/app-update.js leaves it unset, so updates only come from
// this repository's GitHub releases. The mirror-first code paths inherited from upstream still exist, and upstream's
// tests exercise them together with logic this repository does use (verification, staging, replacement, fallback).
// Those tests load this fixture so that a mirror exists for their own process only. The shipped configuration is
// covered by scripts/check-app-update.cjs and src/native/update-no-mirror.test.cjs.
const target = require.resolve('../../src/native/app-update');
const real = require(target);
const ORIGIN = 'https://pub-92abf9eeec714f3ba82e72b12f1d1bad.r2.dev';
require.cache[target].exports = {
  ...real,
  R2_MIRROR_ORIGIN: ORIGIN,
  R2_MIRROR_HOST: new URL(ORIGIN).hostname,
  R2_LATEST_MANIFEST_URL: `${ORIGIN}/latest.json`,
  r2ReleaseBaseUrl(version) {
    const tag = real.r2ReleaseTag(version);
    return tag ? `${ORIGIN}/${tag}/` : '';
  },
};
module.exports = { ORIGIN };
