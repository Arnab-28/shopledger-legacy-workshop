var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('node:fs');
var path = require('node:path');
var vm = require('node:vm');

var storePath = require.resolve('../lib/store');
var source = fs.readFileSync(storePath, 'utf8');

function memoryStore() {
  var files = Object.create(null);
  var directories = new Set();
  var dbPath = path.join(path.dirname(storePath), '..', 'data', 'db.json');
  var lockDir = dbPath + '.lock';
  files[dbPath] = JSON.stringify({ orders: [{ id: 1001 }] });
  var writes = [];
  var interruption;
  var nextDir = 0;
  function fileError(code) {
    var error = new Error(code);
    error.code = code;
    return error;
  }
  var disk = {
    mkdtempSync: function (prefix) {
      var dir = prefix + ++nextDir;
      directories.add(dir);
      return dir;
    },
    readdirSync: function (dir) {
      if (!directories.has(dir)) throw fileError('ENOENT');
      return Object.keys(files).filter(function (file) { return path.dirname(file) === dir; }).map(function (file) {
        return path.basename(file);
      });
    },
    rmdirSync: function (dir) {
      if (disk.readdirSync(dir).length) throw fileError('ENOTEMPTY');
      directories.delete(dir);
    },
    readFileSync: function (file) {
      if (!Object.hasOwn(files, file)) throw fileError('ENOENT');
      return files[file];
    },
    openSync: function (file, flags) {
      if (flags === 'wx' && Object.hasOwn(files, file)) throw fileError('EEXIST');
      files[file] = '';
      return file;
    },
    fsyncSync: function () {},
    closeSync: function () {},
    renameSync: function (oldPath, newPath) {
      if (directories.has(oldPath)) {
        if (directories.has(newPath)) throw fileError('EEXIST');
        disk.readdirSync(oldPath).forEach(function (name) {
          var marker = path.join(oldPath, name);
          files[path.join(newPath, name)] = files[marker];
          delete files[marker];
        });
        directories.delete(oldPath);
        directories.add(newPath);
        return;
      }
      files[newPath] = files[oldPath];
      delete files[oldPath];
    },
    unlinkSync: function (file) {
      if (!Object.hasOwn(files, file)) throw fileError('ENOENT');
      delete files[file];
    },
    writeFileSync: function (file, contents) {
      if (directories.has(path.dirname(file))) {
        files[file] = contents;
        return;
      }
      writes.push(file);
      if (interruption) {
        var error = interruption;
        interruption = null;
        files[file] = contents.slice(0, 10);
        throw error;
      }
      files[file] = contents;
    }
  };

  return {
    dbPath: dbPath,
    writes: writes,
    interruptNextWrite: function (error) { interruption = error; },
    seedLock: function (pid, host) {
      directories.add(lockDir);
      if (pid) files[path.join(lockDir, pid + '-' + (host || 'test-host') + '$owner')] = '';
      files[dbPath + '.tmp'] = '{partial';
    },
    open: function () {
      var exports = {};
      vm.runInNewContext(source, {
        exports: exports,
        __dirname: path.dirname(storePath),
        process: {
          pid: 1234,
          kill: function (pid) { if (pid !== 1234) throw fileError('ESRCH'); }
        },
        require: function (name) {
          if (name === 'fs') return disk;
          if (name === 'os') return { hostname: function () { return 'test-host'; } };
          assert.equal(name, 'path');
          return path;
        }
      }, { filename: storePath });
      return exports;
    }
  };
}

test('an interrupted store write preserves the last readable snapshot and allows a retry', function () {
  var disk = memoryStore();
  var store = disk.open();
  var db = store.read();
  assert.equal(db.orders[0].id, 1001);
  db.orders.push({ id: 1002 });
  var error = new Error('Simulated write interruption');
  disk.interruptNextWrite(error);

  assert.throws(function () { store.write(db); }, error);
  assert.notEqual(disk.writes[0], disk.dbPath);
  assert.deepEqual(Array.from(store.read().orders, function (order) { return order.id; }), [1001]);
  store.write(db);
  assert.deepEqual(Array.from(store.read().orders, function (order) { return order.id; }), [1001, 1002]);
});

test('a competing store instance must reread before it can save over a newer snapshot', function () {
  var disk = memoryStore();
  var first = disk.open();
  var second = disk.open();
  var firstDb = first.read();
  var secondDb = second.read();
  firstDb.orders.push({ id: 1002 });
  secondDb.orders.push({ id: 1003 });

  first.write(firstDb);
  assert.equal(second.read().orders[1].id, 1002);
  assert.throws(function () { second.write(secondDb); }, { code: 'STORE_CONFLICT' });
  assert.deepEqual(Array.from(second.read().orders, function (order) { return order.id; }), [1001, 1002]);

  var latest = second.read();
  latest.orders.push({ id: 1003 });
  second.write(latest);

  var ids = Array.from(first.read().orders, function (order) { return order.id; });
  assert.deepEqual(ids, [1001, 1002, 1003]);
});

test('an abandoned write lock can be reclaimed without overwriting a live writer', function () {
  var disk = memoryStore();
  var store = disk.open();
  var db = store.read();
  db.orders.push({ id: 1002 });
  disk.seedLock(1234);
  assert.throws(function () { store.write(db); }, { code: 'STORE_CONFLICT' });
  assert.equal(store.read().orders.length, 1);

  var abandonedDisk = memoryStore();
  var restarted = abandonedDisk.open();
  var latest = restarted.read();
  latest.orders.push({ id: 1002 });
  abandonedDisk.seedLock(4321);
  restarted.write(latest);
  assert.equal(restarted.read().orders[1].id, 1002);

  var foreignDisk = memoryStore();
  var local = foreignDisk.open();
  foreignDisk.seedLock(4321, 'another-host');
  var foreignRead = local.read();
  assert.throws(function () { local.write(foreignRead); }, { code: 'STORE_CONFLICT' });
});
