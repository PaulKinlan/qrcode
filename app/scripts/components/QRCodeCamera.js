import { CameraManager } from './camera/CameraManager.js';
import { QRCodeManager } from './dialogs/QRCodeManager.js';
import { QRCodeHelpManager } from './dialogs/QRCodeHelpManager.js';
import { ScanHistoryManager } from './dialogs/ScanHistoryManager.js';
import { ScannerToolbar } from './ScannerToolbar.js';
import { decode } from '../qrclient.js';
import { decodeImageFile, dragHasFiles, pickImageFile } from '../utils/image-input.js';
import {
  ScanHistory, createIndexedDbStore, createMemoryStore, createStoragePreference,
} from '../utils/scan-history.js';

/**
 * QRCodeCamera - Main application coordinator
 * Connects camera, QR detection, and UI components
 */
export class QRCodeCamera {
  constructor() {
    this.cameraManager = new CameraManager('camera');
    this.qrCodeManager = new QRCodeManager('qrcode');
    // Optional page markup (bead qrcode-dqr): decoder failures are reported here when the
    // element exists, and must never crash the frame loop when it does not.
    this.scanError = document.getElementById('camera-error');
    this.qrCodeHelpManager = new QRCodeHelpManager('about');
    
    this.paused = false;
    this.scanningImage = false;
    this.instructions = document.querySelector('.Camera-instructions');
    this.instructionsDefaultText = this.instructions?.textContent ?? '';

    this.setupHelpButton();
    this.setupCameraCallback();
    this.setupHistory();
    this.setupToolbar();
    this.setupImageInputs();
  }

  setupHistory() {
    let storage;
    try {
      storage = globalThis.localStorage;
    } catch {
      storage = undefined; // Storage disabled: the toggle still works for this page load.
    }
    const store = globalThis.indexedDB ? createIndexedDbStore(globalThis.indexedDB) : createMemoryStore();
    this.scanHistory = new ScanHistory({ store, preference: createStoragePreference(storage) });
    this.historyManager = new ScanHistoryManager('history', {
      history: this.scanHistory,
      onShow: (raw) => {
        const result = this.qrCodeManager.acceptPayload(raw);
        if (result) this.qrCodeManager.showDialog(result);
      },
    });
  }

  setupToolbar() {
    const root = document.querySelector('.Toolbar');
    if (!root) return;
    const source = this.cameraManager.sourceManager;
    const live = Boolean(this.cameraManager.hasCamera);
    this.toolbar = new ScannerToolbar(root, {
      onImageFile: (file) => this.scanImageFile(file),
      onHistory: () => this.historyManager.open(),
      onSwitchCamera: () => source.switchCamera?.(),
      onPauseChange: (paused) => this.setPaused(paused),
      onError: (message) => this.showScanError(message),
    });
    this.toolbar.setCameraAvailable(live);
    if (live) {
      source.onCamerasChanged = (cameras) => this.toolbar.setCameras(cameras);
      source.onTrackChanged = (track) => this.toolbar.setTrack(track);
    }
  }

  /**
   * Freeze the preview and stop decoding (or resume both).
   * @param {boolean} paused
   */
  setPaused(paused) {
    this.paused = Boolean(paused);
    this.cameraManager.sourceManager?.setPaused?.(this.paused);
    if (this.instructions) {
      this.instructions.textContent = this.paused ? 'Scanning paused' : this.instructionsDefaultText;
    }
  }

  /**
   * Image drag-and-drop anywhere on the page, and Ctrl/Cmd+V paste of an image. Both feed the
   * same on-device decode as the "Scan image file" button.
   */
  setupImageInputs() {
    const dropZone = document.querySelector('.DropZone');
    let depth = 0;
    const showDropZone = (visible) => {
      if (dropZone) dropZone.hidden = !visible;
    };
    document.addEventListener('dragenter', (event) => {
      if (!dragHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      depth += 1;
      showDropZone(true);
    });
    document.addEventListener('dragover', (event) => {
      if (!dragHasFiles(event.dataTransfer)) return;
      // Without this the browser navigates away to the dropped file.
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
    document.addEventListener('dragleave', (event) => {
      if (!dragHasFiles(event.dataTransfer)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) showDropZone(false);
    });
    document.addEventListener('drop', (event) => {
      if (!dragHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      depth = 0;
      showDropZone(false);
      const file = pickImageFile(event.dataTransfer);
      if (file) this.scanImageFile(file);
    });
    document.addEventListener('paste', (event) => {
      const file = pickImageFile(event.clipboardData);
      if (!file) return; // Text pastes are left alone.
      event.preventDefault();
      this.scanImageFile(file);
    });
  }

  /**
   * Decode a QR code from an image file, dropped image or pasted image - on this device only.
   * @param {File} file
   */
  async scanImageFile(file) {
    if (this.scanningImage) return;
    this.scanningImage = true;
    if (this.historyManager?.root?.open) this.historyManager.root.close();
    this.showImageStatus('Scanning image…', { persist: true });
    try {
      let failed = false;
      const payload = await decodeImageFile(file, {
        decode,
        onFailure: () => { failed = true; },
      });
      if (failed) {
        this.showImageStatus('Scanning failed. Please try again.');
        return;
      }
      const result = payload === undefined ? undefined : this.qrCodeManager.acceptPayload(payload);
      if (result === undefined) {
        this.showImageStatus('No QR code was found in that image. Try a sharper or closer image.');
        return;
      }
      this.showImageStatus('');
      this.qrCodeManager.showDialog(result);
      this.historyManager?.record(result);
    } catch (error) {
      console.error('Image scan failed:', error);
      this.showImageStatus(error?.message || 'Unable to load the selected image.');
    } finally {
      this.scanningImage = false;
    }
  }

  setupHelpButton() {
    const helpButton = document.querySelector('.about');
    // .about is a real <button type=button> (bead qrcode-e4c): Enter/Space activation is the
    // browser's native click, so one listener serves pointer and keyboard alike.
    helpButton.addEventListener('click', () => {
      this.qrCodeHelpManager.showDialog();
    });
  }

  setupCameraCallback() {
    // A source failure carries the reason (unsupported file, the size/decoded-pixel limits, a
    // camera fault). Showing the markup's fixed "try again" hides the one thing the user can
    // act on, because re-selecting the same file fails identically.
    this.cameraManager.onFailure = (error) => {
      this.showScanError(error?.message);
    };
    let isDecoding = false;
    this.cameraManager.onframe = async (context) => {
      // Keep the camera preview running, but do not decode or vibrate behind a modal result.
      // Scanning resumes naturally after Ignore, Escape, back or light-dismiss.
      // A paused preview and an in-flight still-image scan also hold the frame decoder.
      if (isDecoding || this.paused || this.scanningImage || this.qrCodeManager.root.open) {
        return;
      }

      isDecoding = true;
      
      try {
        let failed = false;
        const url = await this.qrCodeManager.detectQRCode(context, () => {
          failed = true;
          this.showScanError();
        });
        if (!failed && this.scanError) this.scanError.hidden = true;
        
        if (url !== undefined) {
          // QR code found!
          
          // Haptic feedback if available
          if ('vibrate' in navigator) {
            navigator.vibrate([200]);
          }

          this.qrCodeManager.showDialog(url);
          this.historyManager?.record(url);
        }
      } finally {
        isDecoding = false;
      }
    };
  }

  /**
   * Feedback for still-image scans. Kept apart from #camera-error, which the live frame loop
   * clears on every healthy frame, so the message would otherwise vanish before it is read.
   * @param {string} message - empty to hide
   * @param {{persist?: boolean}} [options]
   */
  showImageStatus(message, { persist = false } = {}) {
    const status = document.getElementById('image-status');
    if (!status) return;
    clearTimeout(this.imageStatusTimer);
    status.textContent = message;
    status.hidden = !message;
    if (message && !persist) {
      this.imageStatusTimer = setTimeout(() => { status.hidden = true; }, 6000);
    }
  }

  /**
   * Surface a failure on the alert, preferring the specific reason over the markup's
   * generic text. The markup's own text is captured once so a later failure without a
   * reason can fall back to it instead of leaving a stale, unrelated reason on screen.
   * @param {string} [reason]
   */
  showScanError(reason) {
    if (!this.scanError) return;
    if (reason) {
      this.scanErrorDefaultText ??= this.scanError.textContent;
      // textContent, never innerHTML: the alert shows a failure reason, not authored markup.
      this.scanError.textContent = reason;
    } else if (this.scanErrorDefaultText !== undefined) {
      // Nothing specific to say: put back the markup's own text rather than leave a stale reason.
      this.scanError.textContent = this.scanErrorDefaultText;
    }
    this.scanError.hidden = false;
  }
}
