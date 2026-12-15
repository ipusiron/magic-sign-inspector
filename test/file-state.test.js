import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { webcrypto, createHash } from 'node:crypto';
import { read } from './helper.js';

// Use the application's actual handlers, with explicit controls for asynchronous completion.
function handlers(names, globals = {}) {
  const app = read('js/app.js');
  const source = names.map(name => {
    const match = app.match(new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?^}', 'm'));
    assert.ok(match, name);
    return match[0];
  }).join('\n');
  return vm.runInNewContext(source + '\n({' + names.join(',') + '})', globals);
}

function batch() {
  const state = { dict: { entries: [] } };
  let release;
  const api = handlers(['runBatch', 'resetBatch'], {
    STATE: state, BATCH_LIMIT: 10, renderBatch() {}, debugLog() {},
    readBatchSegments: file => file.name === 'slow' ?
      new Promise(resolve => { release = resolve; }) : Promise.resolve([]),
    scanOneFile: async (_segments, size) => {
      if (size === 99) throw new Error('worker failed');
      return { hits: [], trailerChecked: true };
    },
    sha256Of: async () => '', identifyAppendedInBatch: async () => [],
    summarizeFile: row => row
  });
  return { ...api, state, complete: () => release([]) };
}

test('a later batch owns the table and CSV even when an earlier read finishes last', async () => {
  const b = batch();
  const earlier = b.runBatch([{ name: 'slow' }, { name: 'also obsolete' }]);
  await b.runBatch([{ name: 'latest' }]);
  b.complete();
  await earlier;
  assert.deepEqual(Array.from(b.state.batch, row => row.name), ['latest']);
});

test('clear during the first read prevents an old batch from repopulating the table', async () => {
  const b = batch();
  const pending = b.runBatch([{ name: 'slow' }]);
  b.resetBatch();
  b.complete();
  await pending;
  assert.equal(b.state.batch.length, 0);
  assert.equal(b.state.batchJob, null);
});

test('a failed scan is not a successful file with zero matches, and later files still run', async () => {
  const b = batch();
  await b.runBatch([{ name: 'bad', size: 99 }, { name: 'good' }]);
  assert.deepEqual(Array.from(b.state.batchFailures), ['bad']);
  assert.deepEqual(Array.from(b.state.batch, row => row.name), ['good']);
});

test('a worker error closes the worker and rejects instead of producing a result', async () => {
  let closed = false;
  class Worker {
    postMessage() { this.onerror({ preventDefault() {} }); }
    terminate() { closed = true; }
  }
  const { scanOneFile } = handlers(['scanOneFile'], { Worker });
  await assert.rejects(scanOneFile([], 1, [], {}), /Scan failed/);
  assert.equal(closed, true);
});

test('only the active reader may replace a file, and a failed read preserves the pair', async () => {
  const state = { hex: { clear() {}, closeFind() { this.closed = true; } } };
  const alerts = [];
  let finish;
  const noop = () => {};
  const { openFile } = handlers(['openFile'], {
    STATE: state, qs: () => ({ classList: { add: noop, remove: noop }, remove: noop }),
    cancelScan: noop, showLoading: noop, hideLoading: noop, showFileInfo: noop,
    scheduleBackgroundTasks: noop, renderHits: noop, renderAppended: noop,
    renderExtensionCheck: noop, renderEntropyChart: noop, initializeHexViewProgressive: noop,
    setProgress: noop, t: k => k, toast: noop, alert: k => alerts.push(k), setTimeout: fn => fn(),
    readFileWithChunking: file => {
      if (!file.size) throw new Error('empty');
      return file.name === 'first' ? new Promise(resolve => { finish = resolve; }) : file.data;
    }
  });
  const first = openFile({ name: 'first', size: 2 });
  const latest = { name: 'second', size: 1, data: new ArrayBuffer(1) };
  await openFile(latest);
  finish(new ArrayBuffer(2));
  await first;
  await openFile({ name: 'empty', size: 0 });
  assert.equal(state.file, latest);
  assert.equal(state.buffer, latest.data);
  assert.equal(state.hex.closed, true);
  assert.deepEqual(alerts, ['toast.readError']);
});

test('a superseded hash cannot replace current hashes or their completion status', async () => {
  const status = { dataset: {} };
  const hashes = {};
  const context = { crypto: webcrypto, document: { querySelector: () => status },
    window: { I18n: { t: k => k } } };
  vm.runInNewContext(read('js/fileinfo.js'), context);
  context.updateHashUI = (algorithm, value) => { hashes[algorithm] = value; };
  await context.calculateFileHashes(Buffer.from('abc'));
  const expected = {};
  for (const algorithm of ['SHA1', 'SHA256', 'MD5']) {
    expected[algorithm] = createHash(algorithm).update('abc').digest('hex');
  }
  assert.deepEqual(hashes, expected);
  assert.equal(status.dataset.i18n, 'info.done');
  await context.calculateFileHashes(Buffer.from('old'), () => false);
  assert.deepEqual(hashes, expected);
  context.crypto = {};
  await context.calculateFileHashes(Buffer.from('old'), () => false);
  assert.equal(status.dataset.i18n, 'info.done');
  assert.deepEqual(hashes, expected);
});

test('storage rejection leaves the full dictionary available and turns off autosave', async () => {
  const state = {};
  const box = { checked: true };
  const note = { dataset: {} };
  const { loadDefaultDict, saveLocal } = handlers(['loadDefaultDict', 'saveLocal', 'disableAutosave', 'showStorageNote'], {
    STATE: state, qs: id => id === '#setAutosave' ? box : note, t: k => k,
    localStorage: { getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); } },
    fetch: async () => ({ json: async () => ({ entries: [{ name: 'one' }, { name: 'two' }] }) }),
    loadEnhancedDictionaries: async () => {}, debugLog() {}
  });
  await loadDefaultDict();
  assert.equal(box.checked, false);
  assert.equal(state.dict.entries.length, 2);
  box.checked = true;
  saveLocal();
  assert.equal(box.checked, false);
  assert.equal(note.dataset.i18n, 'edit.sessionOnly');
  assert.equal(state.dict.entries.length, 2);
});

test('touch startup survives storage denial and a vertical gesture never changes tabs', () => {
  const listeners = {};
  const panels = { addEventListener: (name, handler) => { listeners[name] = handler; } };
  let changes = 0;
  const tabs = [{}, { click: () => { changes++; } }];
  const { initMobileTouchHandlers } = handlers(['initMobileTouchHandlers'], {
    isMobileDevice: () => true,
    document: { addEventListener() {} }, setTimeout() {},
    localStorage: { getItem() { throw new Error('blocked'); } },
    qs: selector => selector === '.tab-panels' ? panels : tabs[0],
    qsa: () => tabs
  });
  initMobileTouchHandlers();
  function swipe(dy) {
    const touch = { identifier: 1, clientX: 170, clientY: 0 };
    listeners.touchstart({ touches: [touch], target: { closest: () => null, parentElement: panels } });
    listeners.touchend({ touches: [], changedTouches: [{ ...touch, clientX: 60, clientY: dy }] });
  }
  swipe(180);
  assert.equal(changes, 0);
  swipe(2);
  assert.equal(changes, 1);
});
