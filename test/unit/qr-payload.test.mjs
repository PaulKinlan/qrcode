// Smart QR result parsing (app/scripts/utils/qr-payload.js): Wi-Fi, vCard/MECARD, geo:, the URL
// kinds and plain text - plus the security edges: off-device plain http: stays blocked, refused
// schemes keep the URL path (so every sink still refuses them), and field copy never hands a
// refused URL to the clipboard.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canCopyPayload, isCopyableText, parseGeo, parseMecard, parseQrPayload, parseVcard, parseWifi,
  resultFromUrl, summarizeResult,
} from '../../app/scripts/utils/qr-payload.js';
import { isTransportSafeUrl } from '../../app/scripts/utils/url-utils.js';

const fieldMap = (result) => Object.fromEntries(result.fields.map((field) => [field.label, field]));

test('WIFI: payload yields SSID, security and a copyable password', () => {
  const wifi = parseWifi('WIFI:T:WPA;S:Home Network;P:correct horse;;');
  assert.deepEqual(wifi, {
    ssid: 'Home Network', security: 'WPA', securityLabel: 'WPA/WPA2/WPA3', password: 'correct horse',
    hidden: false, eapMethod: '', identity: '',
  });

  const result = parseQrPayload('WIFI:S:Home Network;T:WPA;P:correct horse;H:true;;');
  assert.equal(result.kind, 'wifi');
  assert.equal(result.url, undefined, 'a Wi-Fi record is not navigable');
  assert.equal(result.display, 'Home Network');
  const fields = fieldMap(result);
  assert.equal(fields.Network.value, 'Home Network');
  assert.equal(fields.Network.copy, true);
  assert.equal(fields.Security.value, 'WPA/WPA2/WPA3');
  assert.equal(fields.Security.copy, false);
  assert.equal(fields.Password.value, 'correct horse');
  assert.equal(fields.Password.copy, true);
  assert.equal(fields['Hidden network'].value, 'Yes');
});

test('WIFI: escaped separators, key order, case and open networks', () => {
  const escaped = parseWifi('wifi:P:pa\\;ss\\:w\\\\rd\\,x;S:Caf\\"e\\;Bar;T:WEP;;');
  assert.equal(escaped.ssid, 'Caf"e;Bar');
  assert.equal(escaped.password, 'pa;ss:w\\rd,x');
  assert.equal(escaped.securityLabel, 'WEP');

  const open = parseWifi('WIFI:S:Guest;T:nopass;P:ignored;;');
  assert.equal(open.securityLabel, 'None (open network)');
  assert.equal(open.password, '', 'an open network shows no password');
  assert.equal(parseWifi('WIFI:S:NoType;;').security, 'NOPASS');
  assert.equal(parseWifi('WIFI:S:Lab;T:SAE;P:x;;').securityLabel, 'WPA3 (SAE)');

  assert.equal(parseWifi('WIFI:T:WPA;P:secret;;'), null, 'an SSID is required');
  assert.equal(parseWifi('https://example.com/'), null);
  // A Wi-Fi record that cannot be parsed is not silently dropped: it falls back to the URL path.
  assert.equal(parseQrPayload('WIFI:T:WPA;;').kind, 'url');
});

test('vCard: name, organisation, phones and emails (folded lines, groups, escapes)', () => {
  const vcard = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'N:Lovelace;Ada;;Countess;',
    'FN:Ada Lovelace',
    'ORG:Analytical Engines\\, Ltd;Research',
    'TITLE:Programmer',
    'TEL;TYPE=CELL:+44 20 7946 0000',
    'item1.EMAIL;TYPE=INTERNET:ada@example.com',
    'NOTE:First line\\nsecond li',
    ' ne folded',
    'URL:https://example.com/ada',
    'URL:http://insecure.example/ada',
    'END:VCARD',
  ].join('\r\n');
  const card = parseVcard(vcard);
  assert.equal(card.name, 'Ada Lovelace');
  assert.equal(card.organization, 'Analytical Engines, Ltd, Research');
  assert.equal(card.title, 'Programmer');
  assert.deepEqual(card.phones, ['+44 20 7946 0000']);
  assert.deepEqual(card.emails, ['ada@example.com']);
  assert.equal(card.note, 'First line\nsecond line folded');

  const result = parseQrPayload(vcard);
  assert.equal(result.kind, 'contact');
  assert.equal(result.url, undefined);
  assert.equal(result.display, 'Ada Lovelace');
  const fields = fieldMap(result);
  assert.equal(fields.Name.value, 'Ada Lovelace');
  assert.equal(fields.Organisation.value, 'Analytical Engines, Ltd, Research');
  assert.equal(fields.Phone.value, '+44 20 7946 0000');
  assert.equal(fields.Email.value, 'ada@example.com');
  const websites = result.fields.filter((field) => field.label === 'Website');
  assert.deepEqual(websites.map((field) => [field.value, field.copy]), [
    ['https://example.com/ada', true],
    ['http://insecure.example/ada', false],
  ], 'a plain-HTTP website inside a contact is shown but never copied');
});

test('vCard: N is used when FN is missing; empty cards are not contacts', () => {
  assert.equal(parseVcard('BEGIN:VCARD\nN:Hopper;Grace;Brewster;Rear Admiral;\nEND:VCARD').name,
    'Rear Admiral Grace Brewster Hopper');
  assert.equal(parseVcard('BEGIN:VCARD\nVERSION:4.0\nEND:VCARD'), null);
  assert.equal(parseVcard('not a card'), null);
});

test('MECARD contacts map onto the same contact card', () => {
  const card = parseMecard('MECARD:N:Doe,John;TEL:+15551234;EMAIL:john@example.com;;');
  assert.equal(card.name, 'John Doe');
  assert.deepEqual(card.phones, ['+15551234']);
  assert.deepEqual(card.emails, ['john@example.com']);
  assert.equal(parseQrPayload('MECARD:N:Doe,John;TEL:+15551234;;').kind, 'contact');
});

test('geo: validates coordinates and builds an https map link from numbers only', () => {
  const geo = parseGeo('geo:37.786971,-122.399677;u=35');
  assert.equal(geo.latitude, 37.786971);
  assert.equal(geo.longitude, -122.399677);
  assert.equal(geo.mapUrl.protocol, 'https:');
  assert.equal(geo.mapUrl.hostname, 'www.openstreetmap.org');
  assert.equal(geo.mapUrl.searchParams.get('mlat'), '37.786971');
  assert.equal(geo.mapUrl.searchParams.get('mlon'), '-122.399677');

  const labelled = parseQrPayload('geo:51.5007,-0.1246,12?q=Big%20Ben');
  assert.equal(labelled.kind, 'geo');
  assert.equal(labelled.display, 'geo:51.5007,-0.1246,12?q=Big%20Ben');
  assert.ok(isTransportSafeUrl(labelled.url), 'Open/Share/Copy get a transport-safe https URL');
  const fields = fieldMap(labelled);
  assert.equal(fields.Place.value, 'Big Ben');
  assert.equal(fields.Coordinates.value, '51.5007, -0.1246');
  assert.equal(fields.Altitude.value, '12 m');
  assert.ok(!labelled.url.href.includes('Big'), 'the label is never interpolated into the link');

  assert.equal(parseGeo('geo:91,0'), null, 'latitude out of range');
  assert.equal(parseGeo('geo:0,181'), null, 'longitude out of range');
  assert.equal(parseGeo('geo:abc,def'), null);
  assert.equal(parseGeo('geo:1,2"><img src=x onerror=alert(1)>'), null);
  assert.notEqual(parseQrPayload('geo:91,0').kind, 'geo', 'an invalid geo: URI is not a location card');
});

test('mailto:, tel: and sms: keep their URL (and its consent prompt) and gain readable fields', () => {
  const email = parseQrPayload('mailto:hello@example.com?subject=Hi%20there&body=Line');
  assert.equal(email.kind, 'email');
  assert.equal(email.url.protocol, 'mailto:');
  assert.deepEqual(email.fields.map((field) => [field.label, field.value]), [
    ['To', 'hello@example.com'], ['Subject', 'Hi there'], ['Body', 'Line'],
  ]);

  const phone = parseQrPayload('tel:+1-202-555-0123');
  assert.equal(phone.kind, 'phone');
  assert.equal(fieldMap(phone).Number.value, '+1-202-555-0123');

  const sms = parseQrPayload('sms:+12025550123?body=hello');
  assert.equal(sms.kind, 'sms');
  assert.equal(fieldMap(sms).Message.value, 'hello');
});

test('https and loopback http URLs are links; off-device plain http: stays blocked', () => {
  const https = parseQrPayload('https://example.com/upload-smoke');
  assert.equal(https.kind, 'url');
  assert.equal(String(https.display), 'https://example.com/upload-smoke',
    'the dialog shows the normalised URL, exactly as before smart cards');
  assert.equal(https.notice, '');
  assert.ok(isTransportSafeUrl(https.url));

  for (const href of ['http://localhost:8080/qr', 'http://127.0.0.1/qr', 'http://[::1]/qr']) {
    const local = parseQrPayload(href);
    assert.equal(local.kind, 'url', href);
    assert.ok(isTransportSafeUrl(local.url), href);
    assert.equal(local.notice, '', href);
  }

  for (const href of ['http://example.com/qr', 'http://localhost.attacker.example/', 'HTTP://EXAMPLE.COM']) {
    const cleartext = parseQrPayload(href);
    assert.equal(cleartext.kind, 'url', href);
    assert.equal(isTransportSafeUrl(cleartext.url), false, `${href} must stay refused by every sink`);
    assert.match(cleartext.notice, /Plain HTTP link/);
    assert.equal(canCopyPayload(cleartext), false, `${href} must not be copyable from history`);
    assert.equal(isCopyableText(href), false, `${href} must not be copyable as field text`);
  }
});

test('refused schemes keep the URL path so Open/Share/Copy still refuse them', () => {
  for (const payload of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd']) {
    const result = parseQrPayload(payload);
    assert.equal(result.kind, 'url', payload);
    assert.ok(result.url instanceof URL, payload);
    assert.equal(isTransportSafeUrl(result.url), false, payload);
    assert.equal(result.copyValue, undefined, `${payload} must not offer Copy text`);
    assert.equal(canCopyPayload(result), false, payload);
    assert.equal(isCopyableText(payload), false, payload);
  }
});

test('input the URL parser rejects becomes copyable plain text (previously dropped)', () => {
  const result = parseQrPayload('Meet at 10: room 5 <b>bring snacks</b>');
  assert.equal(result.kind, 'text');
  assert.equal(result.url, undefined);
  assert.equal(result.display, 'Meet at 10: room 5 <b>bring snacks</b>', 'markup stays literal text');
  assert.equal(result.copyValue, 'Meet at 10: room 5 <b>bring snacks</b>');
  assert.equal(canCopyPayload(result), true);
  assert.equal(parseQrPayload(''), undefined);
  assert.equal(parseQrPayload('   '), undefined);
  assert.equal(parseQrPayload(undefined), undefined);
});

test('field copy allows ordinary text that happens to contain a colon', () => {
  assert.equal(isCopyableText('abc:def'), true, 'a password may look like a custom scheme');
  assert.equal(isCopyableText('+44 20 7946 0000'), true);
  assert.equal(isCopyableText(''), false);
  assert.equal(isCopyableText(42), false);
  assert.equal(isCopyableText('vbscript:msgbox(1)'), false);
});

test('resultFromUrl keeps the URL object the dialog has always received', () => {
  const url = new URL('mailto:person@example.com?body=hello');
  const result = resultFromUrl(url);
  assert.equal(result.url, url);
  assert.equal(result.display, url);
  assert.equal(result.kind, 'email');
});

test('summaries are single-line and bounded for the history list', () => {
  const long = parseQrPayload(`${'word '.repeat(40)}\nnext line`);
  const summary = summarizeResult(long, 20);
  assert.equal(Array.from(summary).length, 20);
  assert.ok(summary.endsWith('…'));
  assert.ok(!summary.includes('\n'));
  assert.equal(summarizeResult(parseQrPayload('WIFI:S:Cafe;T:nopass;;')), 'Cafe');
});
