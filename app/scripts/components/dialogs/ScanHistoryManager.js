import { canCopyPayload, parseQrPayload } from '../../utils/qr-payload.js';

const KIND_LABELS = {
  url: 'Link',
  email: 'Email',
  phone: 'Phone',
  sms: 'SMS',
  wifi: 'Wi-Fi',
  contact: 'Contact',
  geo: 'Location',
  text: 'Text',
};

/**
 * ScanHistoryManager - the "Scan history" dialog: the opt-in toggle, the saved list and its
 * one-click Copy / Show / Delete actions, and Clear all.
 *
 * Saved payloads are untrusted scanned content: every string is placed with textContent on
 * elements built with createElement (THREAT_MODEL.md §6, invariant 8), Copy re-applies the result
 * dialog's clipboard gate, and Show re-opens the payload through the same result dialog, whose
 * Open/Share/Copy handlers re-gate at click time.
 */
export class ScanHistoryManager {
  /**
   * @param {string} elementId - id of the history <dialog>
   * @param {{history: import('../../utils/scan-history.js').ScanHistory,
   *   onShow: (raw: string) => void}} options
   */
  constructor(elementId, { history, onShow }) {
    this.root = document.getElementById(elementId);
    this.history = history;
    this.onShow = onShow;
    if (!this.root) return;
    this.toggle = this.root.querySelector('.ScanHistory-enabled');
    this.list = this.root.querySelector('.ScanHistory-list');
    this.empty = this.root.querySelector('.ScanHistory-empty');
    this.clearButton = this.root.querySelector('.ScanHistory-clear');
    this.closeButton = this.root.querySelector('.ScanHistory-close');
    this.status = this.root.querySelector('.ScanHistory-status');
    this.dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

    this.toggle.checked = this.history.enabled;
    this.toggle.addEventListener('change', async () => {
      try {
        await this.history.setEnabled(this.toggle.checked);
        this.setStatus(this.toggle.checked
          ? 'New scans will be saved on this device.'
          : 'Scan history is off and saved scans were deleted.');
      } catch (error) {
        console.error('Scan history preference failed:', error);
        this.setStatus('Scan history could not be updated.');
      }
      await this.refresh();
    });
    this.clearButton.addEventListener('click', async () => {
      await this.run(() => this.history.clear(), 'All saved scans deleted.');
    });
    this.closeButton.addEventListener('click', () => this.root.close());
    this.root.addEventListener('close', () => this.setStatus(''));
  }

  async open() {
    if (!this.root) return;
    await this.refresh();
    if (!this.root.open) this.root.showModal();
  }

  /**
   * Record a scan if the user opted in. Never throws: history must not break scanning.
   * @param {{raw: string, kind: string}} result
   */
  async record(result) {
    try {
      await this.history.record(result);
      if (this.root?.open) await this.refresh();
    } catch (error) {
      console.warn('Scan history could not save this scan:', error);
    }
  }

  setStatus(text) {
    if (this.status) this.status.textContent = text;
  }

  async run(action, successMessage) {
    try {
      await action();
      this.setStatus(successMessage);
    } catch (error) {
      console.error('Scan history action failed:', error);
      this.setStatus('That did not work. Please try again.');
    }
    await this.refresh();
  }

  async refresh() {
    if (!this.root) return;
    let entries = [];
    try {
      entries = await this.history.list();
    } catch (error) {
      console.error('Scan history could not be read:', error);
      this.setStatus('Saved scans could not be read.');
    }
    this.list.replaceChildren(...entries.map((entry) => this.renderEntry(entry)));
    this.empty.hidden = entries.length > 0;
    this.empty.textContent = this.history.enabled
      ? 'No saved scans yet.'
      : 'Scan history is off. Nothing is saved until you turn it on.';
    this.clearButton.disabled = entries.length === 0;
  }

  renderEntry(entry) {
    const item = document.createElement('li');
    item.className = 'ScanHistory-item';

    const meta = document.createElement('div');
    meta.className = 'ScanHistory-meta';
    const kind = document.createElement('span');
    kind.className = 'ScanHistory-kind';
    kind.textContent = KIND_LABELS[entry.kind] ?? 'Scan';
    const time = document.createElement('time');
    const date = new Date(entry.savedAt);
    if (!Number.isNaN(date.getTime())) {
      time.dateTime = date.toISOString();
      time.textContent = this.dateFormat.format(date);
    }
    meta.append(kind, time);

    const preview = document.createElement('p');
    preview.className = 'ScanHistory-preview';
    preview.textContent = entry.preview || entry.raw;

    const actions = document.createElement('div');
    actions.className = 'ScanHistory-actions';
    const label = entry.preview || KIND_LABELS[entry.kind] || 'scan';
    actions.append(
      this.button('Copy', `Copy ${label}`, () => this.copy(entry)),
      this.button('Show', `Show ${label}`, () => {
        this.root.close();
        this.onShow?.(entry.raw);
      }),
      this.button('Delete', `Delete ${label}`, () => this.run(() => this.history.remove(entry.id), 'Scan deleted.')),
    );

    item.append(meta, preview, actions);
    return item;
  }

  button(text, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'wsk-button';
    button.textContent = text;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', onClick);
    return button;
  }

  async copy(entry) {
    const result = parseQrPayload(entry.raw);
    if (!canCopyPayload(result)) {
      this.setStatus(result?.url?.protocol === 'http:'
        ? 'Plain HTTP link not copied. Use HTTPS or a link on this device.'
        : 'This scan cannot be copied: its content type is blocked.');
      return;
    }
    if (!navigator.clipboard?.writeText) {
      this.setStatus('Copying is not available in this browser.');
      return;
    }
    try {
      // URL results copy their normalised form, like the result dialog's Copy button.
      await navigator.clipboard.writeText(result.url && result.kind !== 'geo' ? String(result.url) : entry.raw);
      this.setStatus('Copied.');
    } catch (error) {
      console.error('Copy failed:', error);
      this.setStatus('Could not copy.');
    }
  }
}
