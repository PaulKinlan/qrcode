import { decode } from '../../qrclient.js';
import { QRCodeCallbackController } from './QRCodeCallbackController.js';
import { isCleartextOffDevice, isSafeUrl, isTransportSafeUrl } from '../../utils/url-utils.js';
import { isCopyableText, parseQrPayload, resultFromUrl } from '../../utils/qr-payload.js';
import { renderResultCard } from './QRResultCard.js';

const EXTERNAL_APPS = {
  'mailto:': 'email app',
  'tel:': 'phone app',
  'sms:': 'messaging app',
};
const isWebProtocol = (protocol) => protocol === 'http:' || protocol === 'https:';

/**
 * QRCodeManager - Manages the QR code success dialog and actions
 */
export class QRCodeManager {
  constructor(element) {
    this.root = document.getElementById(element);
    this.qrcodeData = this.root.querySelector('.QRCodeSuccessDialog-data');
    this.qrcodeNavigate = this.root.querySelector('.QRCodeSuccessDialog-navigate');
    this.qrcodeIgnore = this.root.querySelector('.QRCodeSuccessDialog-ignore');
    this.qrcodeShare = this.root.querySelector('.QRCodeSuccessDialog-share');
    this.qrcodeCopy = this.root.querySelector('.QRCodeSuccessDialog-copy');
    this.qrcodeCallback = this.root.querySelector('.QRCodeSuccessDialog-callback');
    this.qrcodeStatus = this.root.querySelector('.QRCodeSuccessDialog-status');
    // Optional smart-card body (structured Wi-Fi/contact/location fields); older markup and the
    // unit-test harnesses may not have it.
    this.qrcodeFields = this.root.querySelector('.QRCodeSuccessDialog-details') ?? null;
    
    this.callbackController = new QRCodeCallbackController(this.qrcodeCallback);
    this.currentUrl = undefined;
    this.currentResult = undefined;

    this.setupUI();
    this.setupEventListeners();
  }

  setupUI() {
    // Show share button if Web Share API is supported
    if (navigator.share && this.qrcodeShare) {
      this.qrcodeShare.classList.remove('hidden');
    }

    // Show copy button if Clipboard API is supported
    if (navigator.clipboard?.writeText && this.qrcodeCopy) {
      this.qrcodeCopy.classList.remove('hidden');
    }
  }

  blockCleartext(action) {
    console.error(`Plain HTTP link not ${action}`);
    if (this.qrcodeStatus) {
      this.qrcodeStatus.textContent = `Plain HTTP link not ${action}. Use HTTPS or a link on this device.`;
    }
  }

  setupEventListeners() {
    // Escape, back and light-dismiss bypass closeDialog().
    this.root.addEventListener('close', () => {
      // The close event is dispatched asynchronously. A fast still-image scan (paste/drop right
      // after Ignore) can re-open the dialog before it arrives; do not wipe the new result.
      if (this.root.open) return;
      this.qrcodeData.innerText = '';
      if (this.qrcodeStatus) this.qrcodeStatus.textContent = '';
      this.clearFields();
    });

    // Ignore button - close dialog
    this.qrcodeIgnore.addEventListener('click', () => {
      this.closeDialog();
    });

    // Share button
    this.qrcodeShare?.addEventListener('click', async () => {
      // Same protocol gate as Open (bead qrcode-4ow). The share sheet is another sink for the
      // scanned payload: handing it a javascript:/data:/file: value the app itself refuses to
      // navigate to is an inconsistency, not a policy, and the user picking the target
      // application does not make the value safe.
      if (!isTransportSafeUrl(this.currentUrl)) {
        if (isCleartextOffDevice(this.currentUrl)) {
          this.blockCleartext('shared');
          return;
        }
        console.error('Unsafe URL detected, share blocked');
        this.closeDialog();
        return;
      }

      if (navigator.share) {
        try {
          await navigator.share({
            title: this.currentUrl,
            text: this.currentUrl,
            url: this.currentUrl
          });
          this.closeDialog();
        } catch (err) {
          // User cancelled or share failed
          if (err.name !== 'AbortError') {
            console.error('Share failed:', err);
          }
          this.closeDialog();
        }
      }
    });

    // Copy button
    this.qrcodeCopy?.addEventListener('click', async () => {
      // Gated for the same reason as Share (bead qrcode-4ow): the clipboard is a sink, and a
      // refused scheme must not leave the app by another route.
      if (!isTransportSafeUrl(this.currentUrl)) {
        if (isCleartextOffDevice(this.currentUrl)) {
          this.blockCleartext('copied');
          return;
        }
        console.error('Unsafe URL detected, copy blocked');
        this.closeDialog();
        return;
      }

      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(this.currentUrl);
        } catch (err) {
          console.error('Copy failed:', err);
        }
      }
      this.closeDialog();
    });

    // Navigate button
    this.qrcodeNavigate.addEventListener('click', () => {
      // Validate URL for security
      if (!isTransportSafeUrl(this.currentUrl)) {
        if (isCleartextOffDevice(this.currentUrl)) {
          this.blockCleartext('opened');
          return;
        }
        console.error('Unsafe URL detected, navigation blocked');
        this.closeDialog();
        return;
      }

      const protocol = this.currentUrl.protocol;
      const externalApp = EXTERNAL_APPS[protocol] || 'external app';
      // The label table is optional; every allowed non-web protocol must still ask.
      if (!isWebProtocol(protocol) && !window.confirm(
        `Open your ${externalApp} (${protocol}) with this QR content?\n\n` +
        'It may prefill a recipient or message. Check the scanned content before continuing.'
      )) return;

      window.location = this.currentUrl;
      this.closeDialog();
    });
  }

  /**
   * Detect QR code from canvas context
   * @param {CanvasRenderingContext2D} context - Canvas context with QR code image
   * @param {(error: Error) => void} [onFailure] - Called when the decoder itself fails
   *   (worker failure or unreadable frame); not called for an ordinary miss.
   * @returns {object|undefined} Parsed payload (see parseQrPayload) if a QR code was found
   */
  async detectQRCode(context, onFailure) {
    const result = await decode(context, onFailure);

    if (result === undefined) {
      // Nothing decoded (no QR in the frame)
      return undefined;
    }

    // One normalisation path for the whole app (bead qrcode-amy): the composition the unit tests
    // document and cover, decode -> normalizeUrl -> isSafeUrl, is now the shipped one. This used
    // to re-implement normalizeUrl() inline with new URL()/try/catch, so the tested path and the
    // running path could drift apart.
    // parseQrPayload() still runs the payload through normalizeUrl() for everything that is not
    // a recognised structured format, so URL payloads keep exactly that path; input the URL parser
    // rejects is now shown as plain text instead of being dropped.
    return this.acceptPayload(result);
  }

  /**
   * Classify a decoded payload (camera frame, image file, paste, history) and make it current.
   * @param {string} payload
   * @returns {ReturnType<typeof parseQrPayload>} the parsed result, or undefined if empty
   */
  acceptPayload(payload) {
    const parsed = parseQrPayload(payload);
    if (parsed === undefined) return undefined;
    this.currentUrl = parsed.url;
    return parsed;
  }

  /**
   * Show the QR code dialog for a parsed result (or, as before, a normalised URL).
   * @param {URL | ReturnType<typeof parseQrPayload>} detected
   */
  showDialog(detected) {
    const result = detected instanceof URL ? resultFromUrl(detected) : detected;
    if (!result) return;
    this.currentResult = result;
    this.currentUrl = result.url;
    const url = result.url;

    // innerText of plain text: the payload is never parsed as markup.
    this.qrcodeData.innerText = result.display;
    // Structured results show a one-line summary above their fields instead of the tall raw box.
    this.qrcodeData.classList?.toggle('is-summary', result.fields.length > 0);
    if (this.qrcodeStatus) this.qrcodeStatus.textContent = '';
    const heading = this.root.querySelector('.wsk-card--heading-text');
    if (heading) {
      const isAllowedExternalApp = url !== undefined && !isWebProtocol(url.protocol) && isSafeUrl(url);
      const externalApp = url ? EXTERNAL_APPS[url.protocol] || 'external app' : '';
      if (isAllowedExternalApp) {
        heading.textContent = `QR Code found · ${url.protocol} opens ${externalApp}`;
      } else if (result.kind !== 'url') {
        heading.textContent = `QR Code found · ${result.title}`;
      } else {
        heading.textContent = 'QR Code found';
      }
    }

    // Open/Share/Copy act on the result's URL; results without one (Wi-Fi, contact, text) offer
    // per-field copy instead. The click handlers re-gate regardless of what is visible.
    if (this.qrcodeNavigate) {
      this.qrcodeNavigate.hidden = url === undefined;
      this.qrcodeNavigate.textContent = result.kind === 'geo' ? 'Open map' : 'Open';
    }
    if (this.qrcodeShare) this.qrcodeShare.hidden = url === undefined;
    if (this.qrcodeCopy) this.qrcodeCopy.hidden = url === undefined;

    if (this.qrcodeFields) {
      renderResultCard(this.qrcodeFields, result, { onCopy: (value, label) => this.copyField(value, label) });
    }

    // x-callback consumers keep receiving the URL for URL results (http(s), mailto, tel, sms);
    // structured and text results send their original text (still behind the Return confirmation).
    this.callbackController.setQrCode(url && result.kind !== 'geo' ? url : result.raw);
    if (!this.root.open) this.root.showModal();
  }

  /**
   * Copy one structured field (Wi-Fi password, phone number, plain text...). Text that is itself a
   * refused URL never reaches the clipboard, matching the Copy button's gate.
   * @param {string} value
   * @param {string} label
   */
  async copyField(value, label) {
    if (!isCopyableText(value)) {
      if (this.qrcodeStatus) this.qrcodeStatus.textContent = `${label} not copied: this content type is blocked.`;
      return false;
    }
    if (!navigator.clipboard?.writeText) {
      if (this.qrcodeStatus) this.qrcodeStatus.textContent = 'Copying is not available in this browser.';
      return false;
    }
    try {
      await navigator.clipboard.writeText(value);
      if (this.qrcodeStatus) this.qrcodeStatus.textContent = `${label} copied.`;
      return true;
    } catch (err) {
      console.error('Copy failed:', err);
      if (this.qrcodeStatus) this.qrcodeStatus.textContent = `${label} could not be copied.`;
      return false;
    }
  }

  clearFields() {
    if (!this.qrcodeFields) return;
    this.qrcodeFields.replaceChildren();
    this.qrcodeFields.hidden = true;
  }

  /**
   * Close the QR code dialog
   */
  closeDialog() {
    if (this.root.open) this.root.close();
    this.qrcodeData.innerText = '';
    if (this.qrcodeStatus) this.qrcodeStatus.textContent = '';
    this.clearFields();
  }
}
