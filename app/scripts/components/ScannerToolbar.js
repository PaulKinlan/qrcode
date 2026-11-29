import { createLatestValueApplier, describeTrackControls, setTorch, setZoom } from './camera/track-controls.js';

/**
 * ScannerToolbar - the floating bottom pill of scanner controls.
 *
 * Camera controls appear only when they can work: Switch camera with more than one camera, Torch
 * and Zoom only when the live track reports those capabilities, Pause only with a live camera.
 * "Scan image file" and "History" are always available.
 */
export class ScannerToolbar {
  /**
   * @param {HTMLElement} root - the .Toolbar element
   * @param {{onImageFile: (file: File) => void, onHistory: () => void,
   *   onPauseChange: (paused: boolean) => void, onSwitchCamera: () => void,
   *   onError: (message: string) => void}} handlers
   */
  constructor(root, handlers) {
    this.root = root;
    this.handlers = handlers;
    this.track = null;
    this.controls = { torch: false, torchOn: false, zoom: null };
    this.paused = false;

    const $ = (selector) => root.querySelector(selector);
    this.switchButton = $('.Toolbar-switch');
    this.torchButton = $('.Toolbar-torch');
    this.zoomButton = $('.Toolbar-zoom');
    this.zoomPanel = $('.Toolbar-zoomPanel');
    this.zoomRange = $('.Toolbar-zoomRange');
    this.zoomValue = $('.Toolbar-zoomValue');
    this.pauseButton = $('.Toolbar-pause');
    this.imageButton = $('.Toolbar-image');
    this.imageInput = $('.Toolbar-imageInput');
    this.historyButton = $('.Toolbar-history');

    this.applyZoom = createLatestValueApplier(
      (value) => this.track ? setZoom(this.track, value, this.controls.zoom) : undefined,
      () => handlers.onError('This camera refused that zoom level.'),
    );

    this.switchButton.addEventListener('click', () => handlers.onSwitchCamera());
    this.torchButton.addEventListener('click', () => this.toggleTorch());
    this.zoomButton.addEventListener('click', () => this.setZoomPanelOpen(this.zoomPanel.hidden));
    this.zoomRange.addEventListener('input', () => {
      const value = Number(this.zoomRange.value);
      this.showZoomValue(value);
      this.applyZoom(value);
    });
    this.zoomPanel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        this.setZoomPanelOpen(false);
        this.zoomButton.focus();
      }
    });
    this.pauseButton.addEventListener('click', () => this.setPaused(!this.paused));
    this.imageButton.addEventListener('click', () => this.imageInput.click());
    this.imageInput.addEventListener('change', () => {
      const file = this.imageInput.files?.[0];
      // Re-arm so choosing the same file again starts another scan.
      this.imageInput.value = '';
      if (file) handlers.onImageFile(file);
    });
    this.historyButton.addEventListener('click', () => handlers.onHistory());
  }

  /** A live camera exists (camera mode): offer Pause. */
  setCameraAvailable(available) {
    this.pauseButton.hidden = !available;
  }

  /** @param {unknown[]} cameras */
  setCameras(cameras) {
    this.switchButton.hidden = !(Array.isArray(cameras) && cameras.length > 1);
  }

  /**
   * The active video track changed (start, switch, stop): re-read its capabilities.
   * @param {MediaStreamTrack | null} track
   */
  setTrack(track) {
    this.track = track;
    this.controls = describeTrackControls(track);
    this.torchButton.hidden = !this.controls.torch;
    this.torchButton.setAttribute('aria-pressed', String(this.controls.torchOn));
    const { zoom } = this.controls;
    this.zoomButton.hidden = !zoom;
    if (zoom) {
      this.zoomRange.min = String(zoom.min);
      this.zoomRange.max = String(zoom.max);
      this.zoomRange.step = String(zoom.step);
      this.zoomRange.value = String(zoom.value);
      this.showZoomValue(zoom.value);
    } else {
      this.setZoomPanelOpen(false);
    }
  }

  async toggleTorch() {
    if (!this.track || !this.controls.torch) return;
    const next = !this.controls.torchOn;
    try {
      await setTorch(this.track, next);
      this.controls.torchOn = next;
      this.torchButton.setAttribute('aria-pressed', String(next));
    } catch (error) {
      console.warn('Torch change failed:', error);
      this.handlers.onError('The torch could not be changed on this camera.');
    }
  }

  setZoomPanelOpen(open) {
    this.zoomPanel.hidden = !open;
    this.zoomButton.setAttribute('aria-expanded', String(open));
    if (open) this.zoomRange.focus();
  }

  showZoomValue(value) {
    this.zoomValue.textContent = `${Math.round(value * 10) / 10}×`;
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this.pauseButton.setAttribute('aria-pressed', String(this.paused));
    this.pauseButton.classList.toggle('is-paused', this.paused);
    this.handlers.onPauseChange(this.paused);
  }
}
