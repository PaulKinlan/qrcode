import { CameraSource } from './CameraSource.js';

/**
 * WebCamManager - Manages real-time webcam access and camera switching
 */
export class WebCamManager {
  constructor(cameraRoot) {
    this.cameraRoot = cameraRoot;
    this.width = null;
    this.height = null;
    
    this.cameraToggleInput = cameraRoot.querySelector('.Camera-toggle-input');
    this.cameraToggle = cameraRoot.querySelector('.Camera-toggle');
    this.cameraVideo = cameraRoot.querySelector('.Camera-video');
    
    this.source = new CameraSource(this.cameraVideo);
    this.initializationStarted = false;
    this.camerasLoaded = false;

    this.setupEventListeners();
    // A background tab must not request a camera before it becomes visible.
    if (document.visibilityState !== 'hidden') this.initializeCamera();
  }

  setupEventListeners() {
    // Handle camera toggle switch
    this.cameraToggleInput.addEventListener('change', (e) => {
      const cameraIdx = e.target.checked ? 1 : 0;
      this.source.stop();
      this.onTrackChanged(null);
      this.afterCameraStart(this.source.setCamera(cameraIdx));
    });

    // Stop camera when page becomes hidden, restart when visible
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.stop();
      } else if (!this.initializationStarted) {
        this.initializeCamera();
      } else {
        this.start();
      }
    });
  }

  async initializeCamera() {
    if (this.initializationStarted) return;
    this.initializationStarted = true;
    // Set up source callbacks
    this.source.onDimensionsChanged = () => {
      this.onDimensionsChanged();
      this.resize();
    };

    this.source.onframeready = (imageData) => {
      this.onframeready(imageData);
    };

    // A camera that cannot start must reach the user, not just the console: CameraManager
    // forwards this to the coordinator, which shows it on the scan alert.
    this.source.onFailure = (error) => this.onFailure(error);

    // Get available cameras
    await this.source.getCameras((cameras) => {
      if (cameras.length <= 1) {
        // Hide camera toggle if only one camera
        this.cameraToggle.style.display = 'none';
      }
      this.camerasLoaded = true;
      this.onCamerasChanged(cameras);
      // Enumeration can finish after the tab was hidden; start only while visible.
      if (document.visibilityState !== 'hidden') this.start();
    });
  }

  /**
   * Resize video display
   * @param {number} w - Container width
   * @param {number} h - Container height
   */
  resize(w, h) {
    if (w && h) {
      this.width = w;
      this.height = h;
    }

    if (!this.width || !this.height) {
      return;
    }

    const videoDimensions = this.getDimensions();
    this.cameraVideo.style.transform = 
      `translate(-50%, -50%) scale(${videoDimensions.scaleFactor})`;
  }

  /**
   * Get video dimensions with scale factor
   * @returns {Object} Width, height, and scale factor
   */
  getDimensions() {
    const dimensions = this.source.getDimensions();
    const heightRatio = dimensions.height / this.height;
    const widthRatio = dimensions.width / this.width;
    const scaleFactor = 1 / Math.min(heightRatio, widthRatio);
    
    dimensions.scaleFactor = Number.isFinite(scaleFactor) ? scaleFactor : 1;
    return dimensions;
  }

  /**
   * Switch to the other camera (the toolbar's "Switch camera" button). The flip checkbox stays the
   * single source of truth for which camera is selected.
   */
  switchCamera() {
    this.cameraToggleInput.checked = !this.cameraToggleInput.checked;
    this.cameraToggleInput.dispatchEvent(new Event('change'));
  }

  /**
   * Freeze or resume the preview. While paused the coordinator also stops decoding frames.
   * @param {boolean} paused
   */
  setPaused(paused) {
    this.paused = Boolean(paused);
    if (this.paused) {
      this.cameraVideo.pause?.();
    } else {
      this.cameraVideo.play?.()?.catch?.(() => {});
    }
  }

  /**
   * After any (re)start: keep a frozen preview frozen, and report the live track so the toolbar
   * can offer the torch/zoom controls this camera supports.
   * @param {Promise<void>} started
   */
  async afterCameraStart(started) {
    await started;
    if (this.paused) this.cameraVideo.pause?.();
    this.onTrackChanged(this.source.getVideoTrack?.() ?? null);
  }

  /**
   * Stop the camera
   */
  stop() {
    this.source.stop();
    this.onTrackChanged(null);
  }

  /**
   * Start the camera
   */
  async start() {
    if (document.visibilityState === 'hidden') return;
    if (!this.initializationStarted) return this.initializeCamera();
    if (!this.camerasLoaded) return;
    const cameraIdx = this.cameraToggleInput.checked ? 1 : 0;
    await this.afterCameraStart(this.source.setCamera(cameraIdx));
    // If the tab hid while getUserMedia was pending, release its result too.
    if (document.visibilityState === 'hidden') this.stop();
  }

  // Callback methods to be overridden
  onDimensionsChanged() {}
  onframeready() {}
  onFailure() {}
  onCamerasChanged() {}
  onTrackChanged() {}
}
