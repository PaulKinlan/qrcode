// Smart result cards must stay XSS-safe (THREAT_MODEL.md §6, invariant 8): scanned values reach the
// DOM only through textContent on createElement'd nodes, and per-field copy keeps the clipboard
// gate. Uses a tiny fake DOM that throws if any HTML-parsing sink is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderResultCard } from '../../app/scripts/components/dialogs/QRResultCard.js';
import { parseQrPayload } from '../../app/scripts/utils/qr-payload.js';

const HTML_SINKS = ['innerHTML', 'outerHTML', 'insertAdjacentHTML'];

function fakeDocument() {
  const make = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      attributes: {},
      listeners: {},
      textContent: '',
      hidden: false,
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      addEventListener(type, fn) { this.listeners[type] = fn; },
    };
    for (const sink of HTML_SINKS) {
      Object.defineProperty(node, sink, {
        get() { throw new Error(`${sink} read`); },
        set() { throw new Error(`${sink} must never be used for scanned content`); },
      });
    }
    return node;
  };
  return { createElement: make, root: make('div') };
}

const walk = (node, visit) => {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
};

test('hostile field values render as literal text through textContent only', () => {
  const doc = fakeDocument();
  const hostile = '<img src=x onerror=alert(1)>';
  const result = parseQrPayload(`WIFI:S:${hostile};T:WPA;P:</dd><script>alert(2)</script>;;`);
  const copies = [];
  renderResultCard(doc.root, result, { doc, onCopy: (value, label) => copies.push([label, value]) });
  assert.equal(doc.root.hidden, false);
  const texts = [];
  walk(doc.root, (node) => { if (node.textContent) texts.push(node.textContent); });
  assert.ok(texts.includes(hostile), 'the SSID is shown verbatim as text');
  assert.ok(texts.includes('</dd><script>alert(2)</script>'), 'the password is shown verbatim as text');

  const buttons = [];
  walk(doc.root, (node) => { if (node.tagName === 'BUTTON') buttons.push(node); });
  assert.deepEqual(buttons.map((button) => button.attributes['aria-label']), ['Copy network', 'Copy password']);
  assert.ok(buttons.every((button) => button.type === 'button'));
  buttons[1].listeners.click();
  assert.deepEqual(copies, [['Password', '</dd><script>alert(2)</script>']]);
});

test('URL results with no fields hide the card; plain text offers Copy text; http shows a notice', () => {
  const doc = fakeDocument();
  renderResultCard(doc.root, parseQrPayload('https://example.com/'), { doc });
  assert.equal(doc.root.hidden, true);
  assert.equal(doc.root.children.length, 0);

  renderResultCard(doc.root, parseQrPayload('hello world'), { doc });
  assert.equal(doc.root.hidden, false);
  assert.equal(doc.root.children[0].tagName, 'BUTTON');
  assert.equal(doc.root.children[0].textContent, 'Copy text');

  renderResultCard(doc.root, parseQrPayload('http://example.com/'), { doc });
  assert.equal(doc.root.children.length, 1);
  assert.match(doc.root.children[0].textContent, /Plain HTTP link/);
  renderResultCard(null, parseQrPayload('hello world'), { doc }); // optional container: no throw
});

test('no shipped script uses an HTML-parsing DOM sink', () => {
  const root = fileURLToPath(new URL('../../app/scripts', import.meta.url));
  const files = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) visit(full);
      else if (entry.endsWith('.js')) files.push(full);
    }
  };
  visit(root);
  assert.ok(files.length > 15, 'the scan covers the script tree');
  for (const file of files) {
    const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write\s*\(/,
      `${file} must render scanned content with textContent / DOM APIs only`);
  }
});

// QRCodeManager imports qrclient.js, which constructs a Worker at module load.
globalThis.Worker = class {
  addEventListener() {}
  removeEventListener() {}
  postMessage() {}
  terminate() {}
};
const { QRCodeManager } = await import('../../app/scripts/components/dialogs/QRCodeManager.js');

function mountManager() {
  const doc = fakeDocument();
  const listeners = new Map();
  const button = (name) => ({
    name, hidden: false, textContent: '',
    classList: { add() {}, remove() {}, contains: () => false },
    querySelector: () => ({ innerText: '' }),
    addEventListener: (type, fn) => listeners.set(name, fn),
  });
  const nodes = new Map([
    ['.QRCodeSuccessDialog-data', { innerText: '' }],
    ['.QRCodeSuccessDialog-status', { textContent: '' }],
    ['.QRCodeSuccessDialog-details', doc.root],
    ['.QRCodeSuccessDialog-navigate', button('navigate')],
    ['.QRCodeSuccessDialog-ignore', button('ignore')],
    ['.QRCodeSuccessDialog-share', button('share')],
    ['.QRCodeSuccessDialog-copy', button('copy')],
    ['.QRCodeSuccessDialog-callback', button('callback')],
    ['.wsk-card--heading-text', { textContent: '' }],
  ]);
  const root = {
    open: false,
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    querySelector: (selector) => nodes.get(selector) ?? null,
  };
  const copied = [];
  const saved = Object.fromEntries(['window', 'navigator', 'document']
    .map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const install = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  install('document', { getElementById: () => root, createElement: doc.createElement });
  install('window', { location: new URL('https://scanner.example/') });
  install('navigator', { clipboard: { writeText: async (text) => copied.push(text) } });
  const manager = new QRCodeManager('qrcode');
  return {
    manager, nodes, root, copied, listeners,
    restore() {
      for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

test('a Wi-Fi result hides Open/Share/Copy, shows fields, and copies the password on request', async () => {
  const mounted = mountManager();
  try {
    const result = mounted.manager.acceptPayload('WIFI:S:Cafe;T:WPA;P:s3cret;;');
    mounted.manager.showDialog(result);
    assert.equal(mounted.root.open, true);
    assert.equal(mounted.manager.currentUrl, undefined);
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-navigate').hidden, true);
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-share').hidden, true);
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-copy').hidden, true);
    assert.equal(mounted.nodes.get('.wsk-card--heading-text').textContent, 'QR Code found · Wi-Fi network');
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-data').innerText, 'Cafe');
    // The main Copy sink still refuses: there is no URL to hand over.
    await mounted.listeners.get('copy')();
    assert.deepEqual(mounted.copied, []);
    assert.equal(await mounted.manager.copyField('s3cret', 'Password'), true);
    assert.deepEqual(mounted.copied, ['s3cret']);
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-status').textContent, 'Password copied.');
    assert.equal(mounted.manager.callbackController.qrcodeUrl, 'WIFI:S:Cafe;T:WPA;P:s3cret;;');
  } finally { mounted.restore(); }
});

test('field copy refuses off-device plain HTTP and refused schemes', async () => {
  const mounted = mountManager();
  try {
    for (const value of ['http://example.com/', 'javascript:alert(1)']) {
      assert.equal(await mounted.manager.copyField(value, 'Website'), false, value);
    }
    assert.deepEqual(mounted.copied, []);
    assert.match(mounted.nodes.get('.QRCodeSuccessDialog-status').textContent, /not copied/);
  } finally { mounted.restore(); }
});

test('a geo: result opens an https map link and an http URL keeps its refusal', async () => {
  const mounted = mountManager();
  try {
    const geo = mounted.manager.acceptPayload('geo:48.8584,2.2945');
    mounted.manager.showDialog(geo);
    assert.equal(mounted.manager.currentUrl.protocol, 'https:');
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-navigate').textContent, 'Open map');
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-navigate').hidden, false);

    const http = mounted.manager.acceptPayload('http://example.com/qr');
    mounted.manager.showDialog(http);
    await mounted.listeners.get('copy')();
    assert.deepEqual(mounted.copied, []);
    assert.match(mounted.nodes.get('.QRCodeSuccessDialog-status').textContent, /Plain HTTP link not copied/);
    mounted.manager.closeDialog();
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-details').hidden, true, 'closing clears the card');
  } finally { mounted.restore(); }
});

test('a late close event never wipes a result that was re-opened in the meantime', () => {
  const mounted = mountManager();
  try {
    mounted.manager.showDialog(mounted.manager.acceptPayload('WIFI:S:First;T:nopass;;'));
    mounted.root.close(); // the platform queues 'close' instead of dispatching it here
    mounted.manager.showDialog(mounted.manager.acceptPayload('WIFI:S:Second;T:nopass;;'));
    mounted.root.listeners.close();
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-data').innerText, 'Second');
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-details').hidden, false);
    mounted.root.close();
    mounted.root.listeners.close();
    assert.equal(mounted.nodes.get('.QRCodeSuccessDialog-data').innerText, '', 'a real close still clears');
  } finally { mounted.restore(); }
});
