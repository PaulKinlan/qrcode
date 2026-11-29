/**
 * Smart QR payload classification.
 *
 * Every decoded payload passes through parseQrPayload() exactly once before it is displayed. The
 * result is plain data (strings, numbers and at most one URL object): it is rendered with
 * textContent / DOM APIs only, never as HTML (THREAT_MODEL.md §6, invariant 8), and the one URL it
 * may carry is still re-gated by isTransportSafeUrl() at click time by every sink.
 *
 * Classification order matters: structured formats whose prefix also parses as a URL scheme
 * (`WIFI:`, `BEGIN:VCARD`, `MECARD:`, `geo:`) are recognised first, then anything the WHATWG URL
 * parser accepts keeps the long-standing URL path (so `javascript:`/`data:`/`file:` payloads and
 * off-device `http:` URLs are refused exactly as before), and only input the URL parser rejects
 * becomes plain text.
 */
import { isCleartextOffDevice, isTransportSafeUrl, normalizeUrl } from './url-utils.js';

/** Schemes whose text must never be handed to the clipboard, even as "plain text". */
const BLOCKED_TEXT_SCHEMES = new Set(['javascript:', 'vbscript:', 'data:', 'file:', 'blob:']);

const URL_KIND_BY_PROTOCOL = {
  'http:': 'url',
  'https:': 'url',
  'mailto:': 'email',
  'tel:': 'phone',
  'sms:': 'sms',
};

const TITLES = {
  url: 'Link',
  email: 'Email',
  phone: 'Phone number',
  sms: 'Text message',
  wifi: 'Wi-Fi network',
  contact: 'Contact',
  geo: 'Location',
  text: 'Text',
};

const WIFI_SECURITY_LABELS = {
  WPA: 'WPA/WPA2/WPA3',
  WPA2: 'WPA2',
  WPA3: 'WPA3',
  SAE: 'WPA3 (SAE)',
  WEP: 'WEP',
  'WPA2-EAP': 'WPA2-Enterprise',
  NOPASS: 'None (open network)',
};

/**
 * Whether a free-text value may be copied. Text that is itself a URL is held to the same rules as
 * the Copy button: refused schemes and off-device plain HTTP never reach the clipboard.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCopyableText(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  const url = normalizeUrl(value);
  if (!url) return true;
  if (isCleartextOffDevice(url)) return false;
  return !BLOCKED_TEXT_SCHEMES.has(url.protocol);
}

/**
 * Whether the payload a result represents may be copied as a whole (scan history "Copy").
 * URL-bearing results use the transport gate of the result dialog's Copy button.
 * @param {ReturnType<typeof parseQrPayload>} result
 */
export function canCopyPayload(result) {
  if (!result) return false;
  if (result.kind === 'url' || result.kind === 'email' || result.kind === 'phone' || result.kind === 'sms') {
    return isTransportSafeUrl(result.url);
  }
  return isCopyableText(result.raw);
}

/** Split on `separator` where it is not escaped with a backslash. */
function splitUnescaped(text, separator) {
  const parts = [];
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\' && i + 1 < text.length) {
      current += char + text[i + 1];
      i += 1;
    } else if (char === separator) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

const unescapeBackslashes = (value) => value.replace(/\\([\s\S])/g, '$1');

/** `KEY:value` pairs of a `PREFIX:K:v;K:v;;` record (Wi-Fi, MECARD). First occurrence wins. */
function parseKeyValueRecord(body) {
  const pairs = [];
  for (const part of splitUnescaped(body, ';')) {
    const index = part.indexOf(':');
    if (index <= 0) continue;
    pairs.push([part.slice(0, index).trim().toUpperCase(), unescapeBackslashes(part.slice(index + 1))]);
  }
  return pairs;
}

/**
 * Parse a `WIFI:` network-configuration payload (the ZXing "WIFI:T:WPA;S:ssid;P:pass;;" format).
 * @param {string} raw
 * @returns {{ssid: string, security: string, securityLabel: string, password: string,
 *   hidden: boolean, eapMethod: string, identity: string} | null}
 */
export function parseWifi(raw) {
  if (typeof raw !== 'string' || !/^WIFI:/i.test(raw)) return null;
  const fields = {};
  for (const [key, value] of parseKeyValueRecord(raw.slice(5))) {
    if (!(key in fields)) fields[key] = value;
  }
  const ssid = fields.S ?? '';
  if (ssid === '') return null;
  const security = (fields.T ?? '').trim().toUpperCase() || 'NOPASS';
  return {
    ssid,
    security,
    securityLabel: WIFI_SECURITY_LABELS[security] ?? security,
    password: security === 'NOPASS' ? '' : (fields.P ?? ''),
    hidden: /^true$/i.test((fields.H ?? '').trim()),
    eapMethod: fields.E ?? '',
    identity: fields.I ?? '',
  };
}

/** Unfold RFC 6350 continuation lines (CRLF followed by a space or tab). */
const unfoldLines = (text) => text.replace(/\r\n|\r/g, '\n').replace(/\n[ \t]/g, '').split('\n');

/** RFC 6350 text-value unescaping: \n, \, \; and \\. */
const unescapeVcardText = (value) => value.replace(/\\([nN,;\\:])/g, (_, char) => (char === 'n' || char === 'N' ? '\n' : char));

/**
 * Parse a vCard (2.1/3.0/4.0) into the fields the result card shows.
 * @param {string} raw
 * @returns {{name: string, organization: string, title: string, phones: string[],
 *   emails: string[], urls: string[], address: string, note: string} | null}
 */
export function parseVcard(raw) {
  if (typeof raw !== 'string' || !/^\s*BEGIN:VCARD/i.test(raw)) return null;
  const card = { name: '', organization: '', title: '', phones: [], emails: [], urls: [], address: '', note: '' };
  let structuredName = '';
  for (const line of unfoldLines(raw)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    // "item1.EMAIL;TYPE=work" -> "EMAIL"
    const property = line.slice(0, colon).split(';')[0].split('.').pop().trim().toUpperCase();
    const value = line.slice(colon + 1).trim();
    if (value === '') continue;
    switch (property) {
      case 'FN':
        card.name ||= unescapeVcardText(value);
        break;
      case 'N': {
        // Family;Given;Additional;Prefix;Suffix
        const [family = '', given = '', additional = '', prefix = '', suffix = ''] =
          splitUnescaped(value, ';').map(unescapeVcardText);
        structuredName = [prefix, given, additional, family, suffix].map((part) => part.trim()).filter(Boolean).join(' ');
        break;
      }
      case 'ORG':
        card.organization ||= splitUnescaped(value, ';').map(unescapeVcardText).map((part) => part.trim()).filter(Boolean).join(', ');
        break;
      case 'TITLE':
        card.title ||= unescapeVcardText(value);
        break;
      case 'TEL':
        card.phones.push(unescapeVcardText(value).replace(/^tel:/i, ''));
        break;
      case 'EMAIL':
        card.emails.push(unescapeVcardText(value).replace(/^mailto:/i, ''));
        break;
      case 'URL':
        card.urls.push(unescapeVcardText(value));
        break;
      case 'ADR':
        card.address ||= splitUnescaped(value, ';').map(unescapeVcardText).map((part) => part.trim()).filter(Boolean).join(', ');
        break;
      case 'NOTE':
        card.note ||= unescapeVcardText(value);
        break;
      default:
        break;
    }
  }
  card.name ||= structuredName;
  const hasContent = card.name || card.organization || card.phones.length || card.emails.length;
  return hasContent ? card : null;
}

/**
 * Parse a MECARD contact (`MECARD:N:Doe,John;TEL:123;EMAIL:a@b.example;;`) into the vCard shape.
 * @param {string} raw
 */
export function parseMecard(raw) {
  if (typeof raw !== 'string' || !/^MECARD:/i.test(raw)) return null;
  const card = { name: '', organization: '', title: '', phones: [], emails: [], urls: [], address: '', note: '' };
  for (const [key, value] of parseKeyValueRecord(raw.slice(7))) {
    const text = value.trim();
    if (!text) continue;
    if (key === 'N') card.name ||= text.split(',').map((part) => part.trim()).filter(Boolean).reverse().join(' ');
    else if (key === 'ORG') card.organization ||= text;
    else if (key === 'TEL') card.phones.push(text);
    else if (key === 'EMAIL') card.emails.push(text);
    else if (key === 'URL') card.urls.push(text);
    else if (key === 'ADR') card.address ||= text.split(',').map((part) => part.trim()).filter(Boolean).join(', ');
    else if (key === 'NOTE') card.note ||= text;
  }
  const hasContent = card.name || card.organization || card.phones.length || card.emails.length;
  return hasContent ? card : null;
}

const GEO_PATTERN = /^geo:(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)(?:,(-?\d+(?:\.\d+)?))?(?:;[^?]*)?(?:\?(.*))?$/i;

/**
 * Parse an RFC 5870 `geo:` URI. Coordinates are validated numerically, and the map link is built
 * from those numbers only, so nothing from the payload is interpolated into the URL as text.
 * @param {string} raw
 * @returns {{latitude: number, longitude: number, altitude: number | null, label: string,
 *   mapUrl: URL} | null}
 */
export function parseGeo(raw) {
  if (typeof raw !== 'string') return null;
  const match = GEO_PATTERN.exec(raw.trim());
  if (!match) return null;
  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const altitude = match[3] === undefined ? null : Number(match[3]);
  let label = '';
  if (match[4]) {
    try {
      label = new URLSearchParams(match[4]).get('q') ?? '';
    } catch {
      label = '';
    }
  }
  const mapUrl = new URL('https://www.openstreetmap.org/');
  mapUrl.searchParams.set('mlat', String(latitude));
  mapUrl.searchParams.set('mlon', String(longitude));
  mapUrl.hash = `map=16/${latitude}/${longitude}`;
  return { latitude, longitude, altitude, label, mapUrl };
}

const field = (label, value, { copy = true } = {}) => ({
  label,
  value,
  copy: copy && isCopyableText(value),
});

function contactFields(card) {
  const fields = [];
  if (card.name) fields.push(field('Name', card.name));
  if (card.organization) fields.push(field('Organisation', card.organization));
  if (card.title) fields.push(field('Job title', card.title));
  for (const phone of card.phones) fields.push(field('Phone', phone));
  for (const email of card.emails) fields.push(field('Email', email));
  for (const url of card.urls) fields.push(field('Website', url));
  if (card.address) fields.push(field('Address', card.address));
  if (card.note) fields.push(field('Note', card.note));
  return fields;
}

const decodeComponent = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

function urlResult(raw, url) {
  const kind = URL_KIND_BY_PROTOCOL[url.protocol] ?? 'url';
  // display is the URL object itself (the element coerces it), exactly what the dialog showed
  // before smart cards existed.
  const result = { kind, title: TITLES[kind], raw, display: url, url, fields: [], notice: '' };
  if (kind === 'url' && isCleartextOffDevice(url)) {
    result.notice = 'Plain HTTP link: Open, Share and Copy are blocked. Use HTTPS or a link on this device.';
  } else if (kind === 'email') {
    const to = decodeComponent(url.pathname);
    if (to) result.fields.push(field('To', to));
    for (const key of ['cc', 'subject', 'body']) {
      const value = url.searchParams.get(key);
      if (value) result.fields.push(field(key === 'cc' ? 'Cc' : key[0].toUpperCase() + key.slice(1), value));
    }
  } else if (kind === 'phone') {
    const number = decodeComponent(url.pathname);
    if (number) result.fields.push(field('Number', number));
  } else if (kind === 'sms') {
    const number = decodeComponent(url.pathname);
    if (number) result.fields.push(field('Number', number));
    const body = url.searchParams.get('body');
    if (body) result.fields.push(field('Message', body));
  }
  return result;
}

/**
 * Build a URL-kind result from an already-normalised URL (the shape QRCodeManager.showDialog has
 * always accepted).
 * @param {URL} url
 */
export function resultFromUrl(url) {
  return urlResult(String(url), url);
}

/**
 * Classify a decoded QR payload.
 * @param {unknown} raw - the decoded payload text
 * @returns {{kind: string, title: string, raw: string, display: string | URL, url: URL | undefined,
 *   fields: {label: string, value: string, copy: boolean}[], notice: string,
 *   copyValue?: string} | undefined} undefined for an empty payload
 */
export function parseQrPayload(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;

  const wifi = parseWifi(raw.trim());
  if (wifi) {
    const fields = [field('Network', wifi.ssid), field('Security', wifi.securityLabel, { copy: false })];
    if (wifi.password) fields.push(field('Password', wifi.password));
    if (wifi.eapMethod) fields.push(field('EAP method', wifi.eapMethod, { copy: false }));
    if (wifi.identity) fields.push(field('Identity', wifi.identity));
    if (wifi.hidden) fields.push(field('Hidden network', 'Yes', { copy: false }));
    return { kind: 'wifi', title: TITLES.wifi, raw, display: wifi.ssid, url: undefined, fields, notice: '' };
  }

  const card = parseVcard(raw) ?? parseMecard(raw.trim());
  if (card) {
    return {
      kind: 'contact', title: TITLES.contact, raw, display: card.name || card.organization || 'Contact',
      url: undefined, fields: contactFields(card), notice: '',
    };
  }

  if (/^\s*geo:/i.test(raw)) {
    const geo = parseGeo(raw);
    if (geo) {
      const fields = [
        field('Latitude', String(geo.latitude)),
        field('Longitude', String(geo.longitude)),
        field('Coordinates', `${geo.latitude}, ${geo.longitude}`),
      ];
      if (geo.altitude !== null) fields.push(field('Altitude', `${geo.altitude} m`, { copy: false }));
      if (geo.label) fields.splice(0, 0, field('Place', geo.label));
      return { kind: 'geo', title: TITLES.geo, raw, display: raw.trim(), url: geo.mapUrl, fields, notice: '' };
    }
  }

  const url = normalizeUrl(raw);
  if (url) return urlResult(raw, url);

  return {
    kind: 'text', title: TITLES.text, raw, display: raw, url: undefined, fields: [], notice: '',
    copyValue: isCopyableText(raw) ? raw : undefined,
  };
}

/** A one-line, length-bounded preview of a result for lists (scan history). */
export function summarizeResult(result, maxLength = 80) {
  if (!result) return '';
  const text = String(result.display || result.raw || '').replace(/\s+/g, ' ').trim();
  const characters = Array.from(text);
  return characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join('')}…` : text;
}
