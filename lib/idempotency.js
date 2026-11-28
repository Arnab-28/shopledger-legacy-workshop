var crypto = require('crypto');

exports.begin = function (db, scope, key, payload) {
  if (key === undefined) return { remember: function () {} };
  if (!/^[a-z0-9._:-]{1,128}$/i.test(key)) {
    return { status: 400, error: 'Invalid Idempotency-Key' };
  }

  var entryKey = scope + ':' + key;
  var signature = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  var existing = db.completedRequests && db.completedRequests[entryKey];
  if (existing) {
    if (existing.signature !== signature) {
      return { status: 409, error: 'Idempotency-Key was already used for a different request' };
    }
    return { response: existing.response };
  }

  return {
    remember: function (response) {
      if (!db.completedRequests) db.completedRequests = {};
      db.completedRequests[entryKey] = { signature: signature, response: response };
    }
  };
};
