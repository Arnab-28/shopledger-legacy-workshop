var fs = require('fs');
var os = require('os');
var path = require('path');

var DB_FILE = path.join(__dirname, '..', 'data', 'db.json');
var TEMP_FILE = DB_FILE + '.tmp';
var LOCK_DIR = DB_FILE + '.lock';
var LOCK_HOST = encodeURIComponent(os.hostname());
var snapshots = new WeakMap();

function conflict() {
  var error = new Error('Inventory or ledger changed while saving. Try again.');
  error.code = 'STORE_CONFLICT';
  return error;
}

function removeIfPresent(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function releaseLock(dir, owner) {
  if (owner) removeIfPresent(path.join(dir, owner));
  try {
    fs.rmdirSync(dir);
  } catch (error) {
    // Another writer may have replaced the now-empty directory with its own lock.
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
  }
}

function lockOwners() {
  try {
    return fs.readdirSync(LOCK_DIR);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function isDeadOwner(owner) {
  var match = /^(\d+)-([^$]+)\$/.exec(owner);
  if (!match || match[2] !== LOCK_HOST) return false;
  try {
    process.kill(Number(match[1]), 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function acquireLock() {
  var candidate = fs.mkdtempSync(LOCK_DIR + '-');
  var owner = process.pid + '-' + LOCK_HOST + '$' + path.basename(candidate);
  var acquired = false;
  try {
    fs.writeFileSync(path.join(candidate, owner), '');
    // Publish a nonempty directory so reclaiming a dead owner's empty lock cannot remove a live lock.
    try {
      fs.renameSync(candidate, LOCK_DIR);
    } catch (error) {
      var owners = lockOwners();
      if (owners && owners.length) {
        if (owners.length !== 1 || !isDeadOwner(owners[0])) throw conflict();
        releaseLock(LOCK_DIR, owners[0]);
      } else if (owners) {
        releaseLock(LOCK_DIR);
      }
      try {
        fs.renameSync(candidate, LOCK_DIR);
      } catch (retryError) {
        if (lockOwners()) throw conflict();
        throw retryError;
      }
    }
    acquired = true;
    return owner;
  } finally {
    if (!acquired) releaseLock(candidate, owner);
  }
}

function ensureStructure(db) {
  if (!db.products) db.products = [];
  if (!db.orders) db.orders = [];
  if (!db.customers) db.customers = [];
  if (!db.settlements) db.settlements = [];
  if (!db.auditLog) db.auditLog = [];
  if (!db.nextOrderId) db.nextOrderId = 1001;
  if (!db.nextSettlementId) db.nextSettlementId = 501;
  return db;
}

exports.read = function () {
  var raw = fs.readFileSync(DB_FILE, 'utf8');
  var parsed = JSON.parse(raw);
  snapshots.set(parsed, raw);
  return ensureStructure(parsed);
};

exports.write = function (db) {
  ensureStructure(db);
  var owner = acquireLock();

  try {
    var current;
    try {
      current = fs.readFileSync(DB_FILE, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (current !== snapshots.get(db)) throw conflict();

    var next = JSON.stringify(db, null, 2);
    var temp = fs.openSync(TEMP_FILE, 'w', 0o600);
    try {
      fs.writeFileSync(temp, next);
      fs.fsyncSync(temp);
    } finally {
      fs.closeSync(temp);
    }
    fs.renameSync(TEMP_FILE, DB_FILE);
    snapshots.set(db, next);
  } finally {
    try {
      removeIfPresent(TEMP_FILE);
    } finally {
      releaseLock(LOCK_DIR, owner);
    }
  }
};

exports.appendAudit = function (db, action, details) {
  if (!db.auditLog) db.auditLog = [];
  db.auditLog.unshift({
    ts: new Date().toISOString(),
    action: action,
    details: details || ''
  });
  if (db.auditLog.length > 100) {
    db.auditLog = db.auditLog.slice(0, 100);
  }
};
