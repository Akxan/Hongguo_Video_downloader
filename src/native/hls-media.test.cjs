const { test } = require('node:test');
const assert = require('node:assert/strict');

// Capture the axios config requestHls builds without touching the network.
function loadWithAxiosStub() {
  const axiosPath = require.resolve('axios');
  const hlsPath = require.resolve('./hls-media');
  const previous = require.cache[axiosPath];
  const calls = [];
  require.cache[axiosPath] = { id: axiosPath, filename: axiosPath, loaded: true, exports: async config => { calls.push(config); return {}; } };
  delete require.cache[hlsPath];
  try {
    return { hls: require('./hls-media'), calls };
  } finally {
    if (previous) require.cache[axiosPath] = previous; else delete require.cache[axiosPath];
    delete require.cache[hlsPath];
  }
}

test('HLS requests never pass proxy:true, which axios treats as a broken proxy host', async () => {
  const { hls, calls } = loadWithAxiosStub();
  const url = 'https://v3-reading.qznovelvod.com/fixture/index.m3u8';
  await hls.requestHls(url, { useProxy: true });
  await hls.requestHls(url, { useProxy: false });
  assert.equal(Object.hasOwn(calls[0], 'proxy'), false, 'built-in sources must fall back to the environment proxy');
  assert.equal(calls[1].proxy, false, 'custom sources must stay direct so the DNS guard applies');
  for (const config of calls) assert.equal(typeof config.lookup, 'function', 'the public-address guard must stay attached');
});
