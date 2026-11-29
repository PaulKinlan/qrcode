/**
 * Structured "smart" result card body.
 *
 * Renders a parsed QR payload (app/scripts/utils/qr-payload.js) as a definition list of labelled
 * fields with per-field Copy buttons. Every value is untrusted scanned content, so it is only ever
 * assigned through textContent on elements created with createElement: no HTML parsing sink is
 * used anywhere in this module (THREAT_MODEL.md §6, invariant 8).
 */

/**
 * @param {HTMLElement | null | undefined} container
 * @param {ReturnType<import('../../utils/qr-payload.js').parseQrPayload>} result
 * @param {{onCopy: (value: string, label: string) => void, doc?: Document}} options
 */
export function renderResultCard(container, result, { onCopy, doc = globalThis.document } = {}) {
  if (!container) return;
  container.replaceChildren();
  const fields = result?.fields ?? [];
  const hasCopyValue = typeof result?.copyValue === 'string';
  if (!result || (!fields.length && !hasCopyValue && !result.notice)) {
    container.hidden = true;
    return;
  }
  container.hidden = false;

  if (result.notice) {
    const notice = doc.createElement('p');
    notice.className = 'QRCodeSuccessDialog-notice';
    notice.textContent = result.notice;
    container.append(notice);
  }

  if (fields.length) {
    const list = doc.createElement('dl');
    list.className = 'QRCodeSuccessDialog-fields';
    for (const field of fields) {
      const row = doc.createElement('div');
      row.className = 'QRCodeSuccessDialog-field';
      const term = doc.createElement('dt');
      term.textContent = field.label;
      const detail = doc.createElement('dd');
      const value = doc.createElement('span');
      value.className = 'QRCodeSuccessDialog-fieldValue';
      value.textContent = field.value;
      detail.append(value);
      if (field.copy) {
        detail.append(copyButton(doc, 'Copy', `Copy ${field.label.toLowerCase()}`, () => onCopy?.(field.value, field.label)));
      }
      row.append(term, detail);
      list.append(row);
    }
    container.append(list);
  }

  if (hasCopyValue) {
    container.append(copyButton(doc, 'Copy text', 'Copy text', () => onCopy?.(result.copyValue, 'Text')));
  }
}

function copyButton(doc, text, label, onClick) {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'wsk-button QRCodeSuccessDialog-fieldCopy';
  button.textContent = text;
  if (label !== text) button.setAttribute('aria-label', label);
  button.addEventListener('click', onClick);
  return button;
}
