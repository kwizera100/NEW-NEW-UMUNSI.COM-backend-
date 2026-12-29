// IndexNow — instant URL submission to Bing/Yandex and other engines.
// Docs: https://www.indexnow.org/documentation
const https = require('https');

const INDEXNOW_KEY = process.env.INDEXNOW_KEY || '863ff29706554445aa7678f52758384d';
const INDEXNOW_HOST = process.env.INDEXNOW_HOST || 'www.umunsi.com';
const INDEXNOW_KEY_LOCATION =
  process.env.INDEXNOW_KEY_LOCATION || `https://${INDEXNOW_HOST}/${INDEXNOW_KEY}.txt`;
const SITE_URL = process.env.INDEXNOW_SITE_URL || `https://${INDEXNOW_HOST}`;

// Fire-and-forget submission (max 10,000 URLs per request). Never throws —
// indexing must never break the editorial flow.
const submitUrlsToIndexNow = (urls) => {
  const urlList = [...new Set((urls || []).filter(Boolean))];
  if (!urlList.length) return;

  const payload = JSON.stringify({
    host: INDEXNOW_HOST,
    key: INDEXNOW_KEY,
    keyLocation: INDEXNOW_KEY_LOCATION,
    urlList,
  });

  const req = https.request(
    {
      hostname: 'api.indexnow.org',
      path: '/indexnow',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 10000,
    },
    (res) => {
      res.resume();
      if (res.statusCode >= 400) {
        console.error(`IndexNow submission failed: HTTP ${res.statusCode} (${urlList.length} urls)`);
      }
    }
  );
  req.on('timeout', () => req.destroy(new Error('IndexNow request timed out')));
  req.on('error', (err) => console.error('IndexNow submission error:', err?.message || err));
  req.write(payload);
  req.end();
};

const submitPostToIndexNow = (post) => {
  if (!post || post.status !== 'PUBLISHED' || !post.slug) return;
  submitUrlsToIndexNow([`${SITE_URL}/article/${post.slug}`]);
};

module.exports = { submitUrlsToIndexNow, submitPostToIndexNow };
