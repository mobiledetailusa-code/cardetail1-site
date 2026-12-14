const { createHash } = require('node:crypto');

function withBookingBlobCas(store) {
  if (store.getWithMetadata) return store;
  const setJSON = store.setJSON.bind(store);
  store.getWithMetadata = async (key) => {
    const data = await store.get(key, { type: 'json' });
    if (data == null) return null;
    const etag = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    return { data, etag };
  };
  store.setJSON = async (key, value, options = {}) => {
    if (options.onlyIfMatch || options.onlyIfNew) {
      const current = await store.getWithMetadata(key);
      if ((options.onlyIfNew && current) || (options.onlyIfMatch && current?.etag !== options.onlyIfMatch)) {
        return { modified: false };
      }
    }
    const result = await setJSON(key, value);
    return result ?? { modified: true };
  };
  return store;
}

module.exports = { withBookingBlobCas };
