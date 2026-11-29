/**
 * CameraSource - Manages camera access and video streaming
 * Modernized to use only standard getUserMedia APIs (no deprecated prefixes)
 */

// getUserMedia rejects with a DOMException whose name is stable but whose message is
// browser- and locale-specific, so the names we can explain get our own words and anything
// else falls back to the browser's message. Every reason names the way out (upload instead),
// because a camera fault leaves the scanning screen looking like it is still working.
const CAMERA_FAILURE_REASONS = {
  NotAllowedError:
    'Camera access is blocked. Allow the camera for this site, or upload an image instead.',
  PermissionDeniedError:
    'Camera access is blocked. Allow the camera for this site, or upload an image instead.',
  NotFoundError:
    'No camera was found on this device. Upload an image instead.',
  DevicesNotFoundError: 'No camera was found on this device. Upload an image instead.',
  NotReadableError:
    'The camera could not be started - another app may be using it. Upload an image instead.',
  TrackStartError:
    'The camera could not be started - another app may be using it. Upload an image instead.',
  OverconstrainedError:
    'This camera does not support the resolution QR Snapper asked for. Upload an image instead.',
  SecurityError: 'The browser blocked camera access on this page. Upload an image instead.',
};

/**
 * Explain a getUserMedia failure in words the user can act on.
 * @param {unknown} error
 * @returns {string}
 */
export function cameraFailureReason(error) {
  const name = error?.name;
  if (name && Object.hasOwn(CAMERA_FAILURE_REASONS, name)) return CAMERA_FAILURE_REASONS[name];
  const message = typeof error?.message === 'string' ? error.message.trim() : '';
  if (!message) return 'The camera could not be started. Upload an image instead.';
  // Browser messages have no guaranteed punctuation; join them as their own sentence.
  const sentence = /[.!?]$/.test(message) ? message : `${message}.`;
  return `${sentence} Upload an image instead.`;
}

export class CameraSource {
  constructor(videoElement) {
    this.videoElement = videoElement;
    this.stream = null;
    this.animationFrameId = null;
    this.cameras = null;
    this.currentCamera = -1;

    // Modern API check - no more webkit/moz/ms prefixes needed in 2026
    this.hasMediaDevices =
      "mediaDevices" in navigator &&
      "enumerateDevices" in navigator.mediaDevices &&
      "getUserMedia" in navigator.mediaDevices;
  }

  /**
   * Get list of available video input devices (cameras)
   * @param {Function} cb - Callback function to receive camera list
   */
  async getCameras(cb) {
    cb = cb || function () {};

    if (!this.hasMediaDevices) {
      // No camera support
      this.cameras = [];
      cb(this.cameras);
      return;
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices.filter(
        (device) => device.kind === "videoinput"
      );

      this.cameras = [];
      videoDevices.forEach((device) => {
        const isRearFacing =
          device.label.toLowerCase().includes("back") ||
          device.label.toLowerCase().includes("rear") ||
          device.label.toLowerCase().includes("environment");
        // Tag the facing mode so setCamera can request the camera by
        // `facingMode`. This is the cross-platform-reliable selector and works
        // even when `deviceId` is unavailable (e.g. iOS Safari before the user
        // grants camera permission, and the selfie-camera failure in #58 where
        // selecting the front camera by `deviceId` alone does not open it).
        device.facing = isRearFacing ? "environment" : "user";
        // Prefer rear/environment facing cameras (better for QR scanning)
        if (isRearFacing) {
          // Move rear-facing cameras to the front of the list
          this.cameras.unshift(device);
        } else {
          this.cameras.push(device);
        }
      });

      cb(this.cameras);
    } catch (error) {
      console.error("Enumeration Error", error);
      this.cameras = [];
      cb(this.cameras);
    }
  }

  /**
   * Set and start the camera at the specified index
   * @param {number} idx - Index of camera in the cameras array
   */
  async setCamera(idx) {
    if (this.currentCamera === idx || this.cameras === null) {
      return;
    }

    this.currentCamera = idx;
    const videoSource = this.cameras[idx];

    // Cancel any pending frame analysis
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
    }

    let params;
    if (videoSource === undefined && this.cameras.length === 0) {
      // No source information, assume user-facing
      params = { video: true, audio: false };
    } else {
      // Select the camera by facingMode rather than by deviceId alone.
      // iOS Safari does not reliably expose stable deviceIds and selecting the
      // selfie (front) camera via a deviceId constraint fails to open it
      // (issue #58). facingMode is the portable way to pick a camera, so it is
      // the primary selector; deviceId stays only as a best-effort hint for
      // platforms with several same-facing cameras.
      const video = {
        facingMode: { ideal: videoSource.facing || "environment" },
        // Prefer higher resolution for QR code scanning
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      };
      if (videoSource.deviceId) {
        video.deviceId = { ideal: videoSource.deviceId };
      }
      params = { video, audio: false };
    }

    try {
      const cameraStream = await navigator.mediaDevices.getUserMedia(params);
      this.stream = cameraStream;

      this.videoElement.addEventListener(
        "loadeddata",
        () => {
          const onframe = () => {
            if (this.videoElement.videoWidth > 0) {
              this.onframeready(this.videoElement);
            }
            if (this.currentCamera !== -1) {
              // If the camera is still running
              this.animationFrameId = requestAnimationFrame(onframe);
            }
          };

          this.onDimensionsChanged();
          this.animationFrameId = requestAnimationFrame(onframe);
        },
        { once: true }
      );

      this.videoElement.srcObject = this.stream;
      this.videoElement.load();
      await this.videoElement.play();
    } catch (error) {
      console.error("Camera access error:", error);
      // Surface it: a silent catch leaves a blank panel and "Point at a QR code" on screen
      // while nothing is scanning, which is the failure mode this catch used to create.
      this.onFailure(new Error(cameraFailureReason(error)));
    }
  }

  /**
   * Stop the camera stream
   */
  stop() {
    this.currentCamera = -1;
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
    }
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
    }
  }

  /**
   * The live video track, for optional torch/zoom controls.
   * @returns {MediaStreamTrack | null}
   */
  getVideoTrack() {
    if (this.currentCamera === -1) return null;
    const track = this.stream?.getVideoTracks?.()[0];
    return track && track.readyState !== 'ended' ? track : null;
  }

  /**
   * Get video dimensions
   * @returns {Object} Width and height of video
   */
  getDimensions() {
    return {
      width: this.videoElement.videoWidth,
      height: this.videoElement.videoHeight,
    };
  }

  // Callback methods to be overridden
  onDimensionsChanged() {}
  onframeready() {}
  onFailure() {}
}
